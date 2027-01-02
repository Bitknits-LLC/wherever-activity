import { describe, expect, it } from 'vitest';
import { deliver, episodeRef, event, activity, segment, uniqueFeed } from './helpers';

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const daysAgo = (days: number) => ago(days * 24 * 60);

async function ok(batch: unknown[]) {
  const res = await deliver(batch);
  expect(res.status).toBe(200);
}

describe('GET /activity/*', () => {
  it('requires the read token', async () => {
    expect((await activity('summary', 'wrong')).status).toBe(401);
  });

  it('lists the endpoints on an unknown path', async () => {
    const { status, body } = await activity('nope');
    expect(status).toBe(404);
    expect(body.endpoints).toContain('/activity/episodes');
  });

  it('keeps the latest update per segment and sums segments per episode', async () => {
    const feed = uniqueFeed();
    const episode = episodeRef(feed, 1);
    const seg = segment({ startedAt: ago(30), updatedAt: ago(25), position: 300, listenTimeReal: 300, listenTimePlayback: 450, playbackRate: 1.5 });
    const later = { ...seg, updatedAt: ago(20), position: 600, listenTimeReal: 600, listenTimePlayback: 900, closed: true };
    const second = segment({ startedAt: ago(10), updatedAt: ago(5), segmentStart: 900, position: 1200, listenTimeReal: 300, listenTimePlayback: 450 });
    await ok([
      event('playback.started', { episode, segment: seg, surface: 'feed' }),
      event('playback.progress', { episode, segment: seg }),
      // Delivered out of order: latest updatedAt still wins.
      event('playback.paused', { episode, segment: later, reason: 'user' }),
      event('playback.progress', { episode, segment: { ...seg, updatedAt: ago(22), position: 500, listenTimeReal: 500 } }),
      event('playback.started', { episode, segment: second, surface: 'feed' }),
    ]);

    const { body } = await activity('episodes');
    const ep = body.episodes.find((e: any) => e.feedUrl === feed);
    expect(ep).toMatchObject({
      guid: 'guid-1',
      title: 'Episode 1',
      listenMinutes: 15,
      progress: 0.33,
      segments: 2,
      finished: false,
      abandoned: false,
      playbackRate: 1.5,
    });
  });

  it('pages through episodes without gaps or repeats', async () => {
    const feed = uniqueFeed();
    const tied = ago(3);
    await ok(
      [1, 2, 3, 4, 5].map((n) =>
        event('playback.paused', {
          episode: episodeRef(feed, n),
          // Episodes 2 to 4 tie on lastListened; the order must still hold across pages.
          segment: segment({ position: 60, listenTimeReal: 60, startedAt: ago(6), updatedAt: n === 1 ? ago(4) : n === 5 ? ago(2) : tied }),
        }),
      ),
    );

    const all = (await activity('episodes?limit=1000')).body;
    expect(all.nextOffset).toBeNull();
    const key = (e: any) => `${e.feedUrl} ${e.guid}`;
    const paged: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const { body }: { body: any } = await activity(`episodes?limit=2&offset=${offset}`);
      expect(body.episodes.length).toBeLessThanOrEqual(2);
      paged.push(...body.episodes.map(key));
      offset = body.nextOffset;
    }
    expect(paged).toEqual(all.episodes.map(key));
    expect(paged.filter((k) => k.startsWith(feed))).toHaveLength(5);

    const n = all.episodes.length;
    expect((await activity(`episodes?limit=${n}`)).body.nextOffset).toBeNull();
    expect((await activity(`episodes?limit=${n - 1}`)).body.nextOffset).toBe(n - 1);
    expect((await activity(`episodes?offset=${n}`)).body).toMatchObject({ episodes: [], nextOffset: null });
    expect((await activity('episodes?limit=nope&offset=-3')).body.episodes.map(key)).toEqual(all.episodes.map(key));
  });

  it('returns 200 episodes by default and the rest on the next page', async () => {
    const feed = uniqueFeed();
    // Old enough to stay off the first page the other tests read from shared storage.
    const then = daysAgo(300);
    const batch = Array.from({ length: 205 }, (_, i) =>
      event('playback.paused', {
        episode: episodeRef(feed, i),
        segment: segment({ position: 60, listenTimeReal: 60, startedAt: then, updatedAt: then }),
      }),
    );
    for (let i = 0; i < batch.length; i += 50) await ok(batch.slice(i, i + 50));

    const first = (await activity('episodes?days=365')).body;
    expect(first.episodes).toHaveLength(200);
    expect(first.nextOffset).toBe(200);
    const second = (await activity('episodes?days=365&offset=200')).body;
    const mine = [...first.episodes, ...second.episodes].filter((e: any) => e.feedUrl === feed);
    expect(new Set(mine.map((e: any) => e.guid)).size).toBe(205);
  });

  it('marks finished at playback.ended or 95%, and abandoned when idle and short', async () => {
    const feed = uniqueFeed();
    const ended = episodeRef(feed, 1);
    const nearly = episodeRef(feed, 2);
    const stalled = episodeRef(feed, 3);
    await ok([
      event('playback.ended', { episode: ended, segment: segment({ position: 100, listenTimeReal: 100, updatedAt: ago(5) }) }),
      event('playback.paused', { episode: nearly, segment: segment({ position: 3500, listenTimeReal: 3500, updatedAt: ago(5) }) }),
      event('playback.paused', {
        episode: stalled,
        segment: segment({ position: 600, listenTimeReal: 600, startedAt: daysAgo(10), updatedAt: daysAgo(10) }),
      }),
    ]);

    const { body } = await activity('episodes');
    const byTitle = Object.fromEntries(body.episodes.filter((e: any) => e.feedUrl === feed).map((e: any) => [e.title, e]));
    expect(byTitle['Episode 1']).toMatchObject({ finished: true, abandoned: false });
    expect(byTitle['Episode 2']).toMatchObject({ finished: true, abandoned: false });
    expect(byTitle['Episode 3']).toMatchObject({ finished: false, abandoned: true });

    const shows = await activity('shows');
    expect(shows.body.shows.find((s: any) => s.feedUrl === feed)).toMatchObject({
      episodesStarted: 3,
      episodesFinished: 2,
      completionRate: 0.67,
    });
  });

  it('counts Mark Done as finished with at most 5 minutes left and 75% heard', async () => {
    const feed = uniqueFeed();
    const tail = episodeRef(feed, 1); // 1 h, 4 min left
    const early = episodeRef(feed, 2); // 1 h, 54 min left
    const long = episodeRef(feed, 3); // 3 h at 90%: 18 min left
    const brief = episodeRef(feed, 4); // 6 min, 1 min heard
    const play = (episode: object, position: number, mediaDuration = 3600) =>
      event('playback.paused', { episode, segment: segment({ position, listenTimeReal: position, mediaDuration, updatedAt: ago(5) }) });
    await ok([
      play(tail, 3360),
      play(early, 360),
      play(long, 9720, 10800),
      play(brief, 60, 360),
      ...[tail, early, long, brief].map((episode) => event('episode.markedDone', { episode })),
    ]);

    const { body } = await activity('episodes');
    const byTitle = Object.fromEntries(body.episodes.filter((e: any) => e.feedUrl === feed).map((e: any) => [e.title, e]));
    expect(byTitle['Episode 1']).toMatchObject({ finished: true, markedDone: true });
    expect(byTitle['Episode 2']).toMatchObject({ finished: false, markedDone: true });
    expect(byTitle['Episode 3']).toMatchObject({ finished: false, markedDone: true });
    expect(byTitle['Episode 4']).toMatchObject({ finished: false, markedDone: true });

    const shows = await activity('shows');
    expect(shows.body.shows.find((s: any) => s.feedUrl === feed)).toMatchObject({ episodesStarted: 4, episodesFinished: 1 });
  });

  it('caps a segment position at what its listen time could cover', async () => {
    const feed = uniqueFeed();
    const episode = episodeRef(feed, 1);
    // Mark Done from an older client: 42 s heard from 58 s, playhead parked at the end.
    await ok([
      event('playback.paused', {
        episode,
        segment: segment({ segmentStart: 58, position: 1370, mediaDuration: 1370, listenTimeReal: 42, closed: true }),
        reason: 'user',
      }),
    ]);
    const { body } = await activity('episodes');
    expect(body.episodes.find((e: any) => e.feedUrl === feed)).toMatchObject({ progress: 0.08, finished: false });
  });

  it('builds the library from the latest snapshot plus later follows and unfollows', async () => {
    const [kept, dropped, added, stale] = [uniqueFeed(), uniqueFeed(), uniqueFeed(), uniqueFeed()];
    await ok([
      // Before the snapshot, so the snapshot (which lacks it) wins.
      event('show.followed', { show: { url: stale, title: 'Stale' } }, { time: ago(60) }),
      event(
        'library.snapshot',
        { subscriptions: [{ url: kept, title: 'Kept' }, { url: dropped, title: 'Dropped' }] },
        { time: ago(50) },
      ),
      event('show.unfollowed', { show: { url: dropped, title: 'Dropped' } }, { time: ago(40) }),
      event('show.followed', { show: { url: added, title: 'Added' } }, { time: ago(30) }),
    ]);

    const { body } = await activity('library');
    const urls = body.follows.map((f: any) => f.feedUrl);
    expect(urls).toContain(kept);
    expect(urls).toContain(added);
    expect(urls).not.toContain(dropped);
    expect(urls).not.toContain(stale);
    expect(body.follows.find((f: any) => f.feedUrl === kept).title).toBe('Kept');

    const shows = await activity('shows');
    expect(shows.body.followedWithoutPlays.map((f: any) => f.feedUrl)).toContain(added);
  });

  it('dates a follow from its earliest unbroken observation, not the latest snapshot', async () => {
    const [held, refollowed, gapped] = [uniqueFeed(), uniqueFeed(), uniqueFeed()];
    const install = 'since-test';
    const snapshot = (time: string, urls: string[]) =>
      event('library.snapshot', { subscriptions: urls.map((url) => ({ url })) }, { time, install });
    await ok([
      snapshot(ago(300), [held, refollowed, gapped]),
      event('show.unfollowed', { show: { url: refollowed } }, { time: ago(250), install }),
      event('show.followed', { show: { url: refollowed } }, { time: ago(200), install }),
      // A snapshot that lacks a show breaks the run, like an unfollow.
      snapshot(ago(150), [held, refollowed]),
      snapshot(ago(100), [held, refollowed, gapped]),
      snapshot(ago(10), [held, refollowed, gapped]),
    ]);

    const { body } = await activity('library');
    const since = (url: string) => body.follows.find((f: any) => f.feedUrl === url).since;
    const heldFollow = body.follows.find((f: any) => f.feedUrl === held);
    expect(heldFollow.since).toBeNull();
    expect(heldFollow.followedBeforeRecording).toBe(true);
    expect(Date.parse(since(refollowed))).toBeGreaterThan(Date.parse(ago(201)));
    expect(Date.parse(since(refollowed))).toBeLessThan(Date.parse(ago(199)));
    expect(Date.parse(since(gapped))).toBeGreaterThan(Date.parse(ago(101)));
    expect(Date.parse(since(gapped))).toBeLessThan(Date.parse(ago(99)));
  });

  it('titles a played-only show from the episode feedTitle', async () => {
    const feed = uniqueFeed();
    const episode = episodeRef(feed, 1, { feedTitle: 'Played Only' });
    const seg = segment({ startedAt: ago(10), updatedAt: ago(5), position: 300, listenTimeReal: 300, listenTimePlayback: 300 });
    await ok([event('playback.started', { episode, segment: seg, surface: 'feed' })]);

    const shows = await activity('shows');
    expect(shows.body.shows.find((s: any) => s.feedUrl === feed).title).toBe('Played Only');
    const episodes = await activity('episodes');
    expect(episodes.body.episodes.find((e: any) => e.feedUrl === feed).showTitle).toBe('Played Only');
  });

  it('unions follows across installs', async () => {
    const feed = uniqueFeed();
    await ok([
      event('show.followed', { show: { url: feed, title: 'Both' } }, { install: 'phone' }),
      event('show.followed', { show: { url: feed, title: 'Both' } }, { install: 'desktop' }),
    ]);
    const { body } = await activity('library');
    expect(body.follows.find((f: any) => f.title === 'Both' && f.installs.length === 2)).toBeTruthy();
  });

  it('hashes private feed and enclosure URLs, even from events before the flag', async () => {
    const feed = `${uniqueFeed()}?token=secret-abc`;
    const episode = episodeRef(feed, 1);
    await ok([
      // Played before the feed was marked private: no flag on this event.
      event('playback.paused', { episode, segment: segment({ position: 60, listenTimeReal: 60 }) }),
      event('show.followed', { show: { url: feed, title: 'Members Only', private: true } }),
      event('queue.added', { episode: { ...episode, private: true }, index: 0 }),
    ]);

    for (const path of ['episodes', 'library', 'intents', 'shows', 'summary']) {
      const { body } = await activity(path);
      expect(JSON.stringify(body)).not.toContain('secret-abc');
    }
    const { body } = await activity('episodes');
    const ep = body.episodes.find((e: any) => e.showTitle === 'Members Only');
    expect(ep.feedUrl).toMatch(/^private:[0-9a-f]{16}$/);
    expect(ep.enclosureUrl).toMatch(/^private:[0-9a-f]{16}$/);
    expect(ep.private).toBe(true);
    expect(ep.title).toBe('Episode 1');

    const library = await activity('library');
    expect(library.body.follows.find((f: any) => f.title === 'Members Only').feedUrl).toBe(ep.feedUrl);
  });

  it('reports searches and queue changes as intents', async () => {
    const query = `query-${crypto.randomUUID()}`;
    const feed = uniqueFeed();
    await ok([
      event('search.performed', { query, resultCount: 4 }),
      event('queue.added', { episode: episodeRef(feed, 1), index: 2 }),
    ]);
    const { body } = await activity('intents');
    expect(body.intents.find((i: any) => i.query === query)).toMatchObject({ type: 'search.performed', resultCount: 4 });
    expect(body.intents.find((i: any) => i.feedUrl === feed)).toMatchObject({ type: 'queue.added', episodeTitle: 'Episode 1' });
  });

  it('reports views that no play followed', async () => {
    const [browsed, played] = [uniqueFeed(), uniqueFeed()];
    const install = 'browse-test';
    await ok([
      event('show.viewed', { show: { url: browsed, title: 'Browsed' }, surface: 'page' }, { time: ago(35), install }),
      event('show.viewed', { show: { url: played, title: 'Played' }, surface: 'page' }, { time: ago(30), install }),
      event('playback.started', { episode: episodeRef(played, 1), segment: segment({}), surface: 'show' }, { time: ago(25), install }),
    ]);
    const { body } = await activity('browsing');
    const feeds = body.viewedWithoutPlay.map((v: any) => v.feedUrl);
    expect(feeds).toContain(browsed);
    expect(feeds).not.toContain(played);
  });

  it('collapses repeat views and leaves out skims unless asked', async () => {
    const [skimmed, read] = [uniqueFeed(), uniqueFeed()];
    const install = 'skim-test';
    const at = (secondsAgo: number) => new Date(Date.now() - 3_600_000 - secondsAgo * 1000).toISOString();
    const view = (feed: string, secondsAgo: number) =>
      event('episode.viewed', { episode: episodeRef(feed, 1) }, { time: at(secondsAgo), install });
    await ok([
      view(skimmed, 100),
      view(read, 98),
      view(skimmed, 60), // read's dwell: 38 s
      event('app.backgrounded', {}, { time: at(58), install }), // skimmed's dwell: 2 s, both views
    ]);

    const { body } = await activity('browsing');
    const feeds = body.viewedWithoutPlay.map((v: any) => v.feedUrl);
    expect(feeds).toContain(read);
    expect(feeds).not.toContain(skimmed);
    expect(body.viewedWithoutPlay.find((v: any) => v.feedUrl === read)).toMatchObject({ views: 1, dwellSeconds: 38 });
    expect(body.skimmed.views).toBeGreaterThanOrEqual(2);

    const all = await activity('browsing?skims=1');
    expect(all.body.viewedWithoutPlay.find((v: any) => v.feedUrl === skimmed)).toMatchObject({ views: 2, dwellSeconds: 2, skimmed: true });
  });

  it('summarizes listening by local hour and weekday', async () => {
    const { body } = await activity('summary?days=7');
    expect(body.days).toBe(7);
    expect(body.timezone).toBe('America/Vancouver');
    expect(body.listenMinutesByHour).toHaveLength(24);
    expect(Object.keys(body.listenMinutesByWeekday)).toEqual(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
    expect(body.listenMinutes).toBeGreaterThan(0);
    expect(body.activeDays).toBeGreaterThan(0);
  });
});
