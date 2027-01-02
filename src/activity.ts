// GET /activity/*: bounded, summarized JSON for an agent. Every response goes
// through the privacy pass in privacy.ts.

import { bearer, json, methodNotAllowed, safeEqual } from './http';
import { loadPrivateFeeds, redact } from './privacy';
import type { Env } from './types';

const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;
export const DEFAULT_EPISODES = 200;
export const MAX_EPISODES = 1000;
/** An episode counts as finished at playback.ended or 95% of the media. */
const FINISHED_FRACTION = 0.95;
/**
 * Mark Done also finishes an episode when only the tail is left (outro and
 * closing ads run a few minutes whatever the length) and most of it was heard.
 * Mark Done earlier is a dismissal, not a listen.
 */
const MARKED_DONE_TAIL_SECONDS = 300;
const MARKED_DONE_MIN_FRACTION = 0.75;
/** Unfinished, idle this long, and short of 90%: abandoned. */
const ABANDONED_IDLE_DAYS = 7;
const ABANDONED_FRACTION = 0.9;

type Handler = (db: D1Database, url: URL, env: Env) => Promise<unknown>;

const ROUTES: Record<string, Handler> = {
  '/activity/summary': summary,
  '/activity/shows': shows,
  '/activity/episodes': episodes,
  '/activity/library': library,
  '/activity/intents': intents,
  '/activity/browsing': browsing,
};

export type ActivityEndpoint = 'summary' | 'shows' | 'episodes' | 'library' | 'intents' | 'browsing';

/**
 * One read endpoint's result, privacy pass applied. The HTTP route and the MCP tools both
 * call this, so they share bounds, defaults, and redaction.
 */
export async function readActivity(env: Env, endpoint: ActivityEndpoint, url: URL): Promise<unknown> {
  const route = ROUTES[`/activity/${endpoint}`];
  const [body, privateFeeds] = await Promise.all([route(env.DB, url, env), loadPrivateFeeds(env.DB)]);
  return redact(body, env, privateFeeds);
}

export async function handleActivity(request: Request, env: Env, pathname: string): Promise<Response> {
  if (!env.READ_TOKEN || !env.HASH_KEY) return json({ error: 'not configured' }, 503);
  const token = bearer(request);
  if (!token || !(await safeEqual(token, env.READ_TOKEN))) {
    return json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }
  if (request.method !== 'GET') return methodNotAllowed('GET');
  if (!ROUTES[pathname]) return json({ error: 'not found', endpoints: Object.keys(ROUTES) }, 404);

  const endpoint = pathname.slice('/activity/'.length) as ActivityEndpoint;
  const body = await readActivity(env, endpoint, new URL(request.url));
  return json(body, 200, { 'Cache-Control': 'no-store' });
}

function windowStart(url: URL): { days: number; since: string } {
  const raw = Number(url.searchParams.get('days') ?? DEFAULT_DAYS);
  const days = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), MAX_DAYS) : DEFAULT_DAYS;
  return { days, since: new Date(Date.now() - days * 86_400_000).toISOString() };
}

/** `limit` and `offset`, falling back to the defaults on anything that isn't a usable number. */
function pageBounds(url: URL): { limit: number; offset: number } {
  const limit = Math.floor(Number(url.searchParams.get('limit') ?? DEFAULT_EPISODES));
  const offset = Math.floor(Number(url.searchParams.get('offset') ?? 0));
  return {
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, MAX_EPISODES) : DEFAULT_EPISODES,
    offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
  };
}

function minutes(seconds: number | null | undefined): number {
  return Math.round((seconds ?? 0) / 60);
}

export interface HourSlice {
  hour: number;
  weekday: string;
  /** Local date, YYYY-MM-DD. */
  day: string;
  seconds: number;
}

/**
 * Splits a segment's listen time across the local hours between its start and
 * last update, in proportion to the wall-clock time spent in each. A segment
 * can run for hours, so attributing it all to the hour it started skews the
 * by-hour and by-weekday views.
 */
export function spreadByLocalHour(startedAt: string, updatedAt: string, listenSeconds: number, timeZone: string): HourSlice[] {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    hourCycle: 'h23',
    minute: 'numeric',
    second: 'numeric',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const local = (t: number) => Object.fromEntries(parts.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const slice = (p: Record<string, string>, seconds: number): HourSlice => ({
    hour: Number(p.hour),
    weekday: p.weekday,
    day: `${p.year}-${p.month}-${p.day}`,
    seconds,
  });

  const start = Date.parse(startedAt);
  const end = Date.parse(updatedAt);
  if (!(end > start)) return [slice(local(start), listenSeconds)];

  const span = end - start;
  const slices: HourSlice[] = [];
  for (let t = start; t < end; ) {
    const p = local(t);
    // The next local hour boundary; minutes and seconds are offset-independent
    // for every zone whose offset is a whole number of minutes.
    const next = t - (Number(p.minute) * 60 + Number(p.second)) * 1000 - (t % 1000) + 3_600_000;
    const stop = Math.min(next, end);
    slices.push(slice(p, (listenSeconds * (stop - t)) / span));
    t = stop;
  }
  return slices;
}

/** `/wherever/web/<installId>` → the install ID's first 8 characters. */
function installLabel(source: string): string {
  return (source.split('/').pop() ?? source).slice(0, 8);
}

const EPISODES_CTE = `
  marked AS (
    SELECT DISTINCT json_extract(data, '$.episode.feedUrl') || char(31) ||
      coalesce(json_extract(data, '$.episode.guid'), json_extract(data, '$.episode.enclosureUrl')) AS episode_key
    FROM events WHERE type = 'episode.markedDone'
  ),
  ep AS (
    SELECT el.*,
      (el.episode_key IN (SELECT episode_key FROM marked)) AS marked_done,
      coalesce(
        el.ended
        OR (el.media_duration > 0 AND el.furthest >= ${FINISHED_FRACTION} * el.media_duration)
        OR (el.media_duration > 0
            AND el.media_duration - el.furthest <= ${MARKED_DONE_TAIL_SECONDS}
            AND el.furthest >= ${MARKED_DONE_MIN_FRACTION} * el.media_duration
            AND el.episode_key IN (SELECT episode_key FROM marked)),
        0) AS finished
    FROM episode_listens el
    WHERE el.last_listened >= ?1
  )`;

interface ShowRow {
  feed_url: string;
  title: string | null;
  listen_real: number;
  listen_playback: number;
  episodes_started: number;
  episodes_finished: number;
  last_listened: string;
}

async function showRows(db: D1Database, since: string, limit: number): Promise<ShowRow[]> {
  const { results } = await db
    .prepare(
      `WITH ${EPISODES_CTE},
       win AS (
         SELECT feed_url, sum(listen_real) AS listen_real, sum(listen_playback) AS listen_playback
         FROM segments WHERE updated_at >= ?1 GROUP BY feed_url
       )
       SELECT ep.feed_url, st.title,
         coalesce(win.listen_real, 0) AS listen_real,
         coalesce(win.listen_playback, 0) AS listen_playback,
         count(*) AS episodes_started,
         sum(ep.finished) AS episodes_finished,
         max(ep.last_listened) AS last_listened
       FROM ep
       LEFT JOIN win ON win.feed_url = ep.feed_url
       LEFT JOIN show_titles st ON st.url = ep.feed_url
       GROUP BY ep.feed_url
       ORDER BY listen_real DESC
       LIMIT ?2`,
    )
    .bind(since, limit)
    .all<ShowRow>();
  return results;
}

async function summary(db: D1Database, url: URL, env: Env): Promise<unknown> {
  const { days, since } = windowStart(url);
  const [segments, showList, installs] = await Promise.all([
    db
      .prepare(
        'SELECT started_at, updated_at, listen_real, listen_playback, episode_key FROM segments WHERE updated_at >= ?1',
      )
      .bind(since)
      .all<{ started_at: string; updated_at: string; listen_real: number; listen_playback: number; episode_key: string }>(),
    showRows(db, since, 500),
    db
      .prepare('SELECT source, count(*) AS events, max(time) AS last_seen FROM events WHERE time >= ?1 GROUP BY source')
      .bind(since)
      .all<{ source: string; events: number; last_seen: string }>(),
  ]);

  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const byHour = new Array<number>(24).fill(0);
  const byWeekday = new Array<number>(7).fill(0);
  const activeDays = new Set<string>();
  let real = 0;
  let playback = 0;
  for (const s of segments.results) {
    real += s.listen_real ?? 0;
    playback += s.listen_playback ?? 0;
    for (const slice of spreadByLocalHour(s.started_at, s.updated_at, s.listen_real ?? 0, env.TIMEZONE)) {
      byHour[slice.hour] += slice.seconds;
      byWeekday[weekdays.indexOf(slice.weekday)] += slice.seconds;
      activeDays.add(slice.day);
    }
  }

  const show = (r: ShowRow) => ({
    feedUrl: r.feed_url,
    title: r.title,
    listenMinutes: minutes(r.listen_real),
    episodesStarted: r.episodes_started,
    episodesFinished: r.episodes_finished,
  });

  return {
    days,
    timezone: env.TIMEZONE,
    listenMinutes: minutes(real),
    listenMinutesAtPlaybackRate: minutes(playback),
    activeDays: activeDays.size,
    episodes: new Set(segments.results.map((s) => s.episode_key)).size,
    shows: showList.length,
    listenMinutesByHour: byHour.map(minutes),
    listenMinutesByWeekday: Object.fromEntries(weekdays.map((d, i) => [d, minutes(byWeekday[i])])),
    topShowsByListenTime: showList.slice(0, 10).map(show),
    topShowsByCompletion: showList
      .filter((r) => r.episodes_started >= 2)
      .sort((a, b) => b.episodes_finished / b.episodes_started - a.episodes_finished / a.episodes_started)
      .slice(0, 10)
      .map(show),
    installs: installs.results.map((i) => ({ install: installLabel(i.source), events: i.events, lastSeen: i.last_seen })),
  };
}

async function shows(db: D1Database, url: URL): Promise<unknown> {
  const { days, since } = windowStart(url);
  const [rows, follows, supply] = await Promise.all([
    showRows(db, since, 200),
    db
      .prepare('SELECT l.url, st.title FROM library l LEFT JOIN show_titles st ON st.url = l.url GROUP BY l.url')
      .all<{ url: string; title: string | null }>(),
    db.prepare('SELECT feed_url, episodes_found FROM supply').all<{ feed_url: string; episodes_found: number }>(),
  ]);
  const followed = new Set(follows.results.map((f) => f.url));
  const found = new Map(supply.results.map((s) => [s.feed_url, s.episodes_found]));
  const listened = new Set(rows.map((r) => r.feed_url));

  return {
    days,
    shows: rows.map((r) => ({
      feedUrl: r.feed_url,
      title: r.title,
      followed: followed.has(r.feed_url),
      listenMinutes: minutes(r.listen_real),
      episodesStarted: r.episodes_started,
      episodesFinished: r.episodes_finished,
      completionRate: r.episodes_started ? Math.round((r.episodes_finished / r.episodes_started) * 100) / 100 : null,
      typicalPlaybackRate: r.listen_real ? Math.round((r.listen_playback / r.listen_real) * 100) / 100 : null,
      episodesFound: found.get(r.feed_url) ?? null,
      lastListened: r.last_listened,
    })),
    followedWithoutPlays: follows.results
      .filter((f) => !listened.has(f.url))
      .map((f) => ({ feedUrl: f.url, title: f.title, episodesFound: found.get(f.url) ?? null })),
  };
}

/**
 * Newest first, one page at a time. `nextOffset` is null on the last page. An
 * episode played between two page requests moves to the front, so a page can
 * repeat a row from the one before it.
 */
async function episodes(db: D1Database, url: URL): Promise<unknown> {
  const { days, since } = windowStart(url);
  const { limit, offset } = pageBounds(url);
  const idleBefore = new Date(Date.now() - ABANDONED_IDLE_DAYS * 86_400_000).toISOString();
  const { results } = await db
    .prepare(
      `WITH ${EPISODES_CTE}
       SELECT ep.*, st.title AS show_title FROM ep
       LEFT JOIN show_titles st ON st.url = ep.feed_url
       ORDER BY ep.last_listened DESC, ep.episode_key
       LIMIT ?2 OFFSET ?3`,
    )
    // One row past the page says whether there is another.
    .bind(since, limit + 1, offset)
    .all<{
      feed_url: string;
      show_title: string | null;
      guid: string | null;
      enclosure_url: string;
      title: string | null;
      listen_real: number;
      furthest: number;
      media_duration: number | null;
      segment_count: number;
      first_listened: string;
      last_listened: string;
      finished: number;
      marked_done: number;
      playback_rate: number | null;
    }>();

  return {
    days,
    nextOffset: results.length > limit ? offset + limit : null,
    episodes: results.slice(0, limit).map((e) => {
      const progress = e.media_duration ? Math.min(1, Math.round((e.furthest / e.media_duration) * 100) / 100) : null;
      const finished = e.finished === 1;
      return {
        feedUrl: e.feed_url,
        showTitle: e.show_title,
        guid: e.guid,
        enclosureUrl: e.enclosure_url,
        title: e.title,
        listenMinutes: minutes(e.listen_real),
        progress,
        mediaDuration: e.media_duration,
        segments: e.segment_count,
        firstListened: e.first_listened,
        lastListened: e.last_listened,
        finished,
        markedDone: e.marked_done === 1,
        abandoned:
          !finished && e.last_listened < idleBefore && (progress === null || progress < ABANDONED_FRACTION),
        playbackRate: e.playback_rate ? Math.round(e.playback_rate * 100) / 100 : null,
      };
    }),
  };
}

/**
 * Snapshots carry no follow date, so a follow already in an install's first
 * snapshot has no known start: `since` is null and `followedBeforeRecording`
 * is set, rather than reporting the snapshot's time as a follow date.
 */
async function library(db: D1Database): Promise<unknown> {
  const { results } = await db
    .prepare(
      `SELECT l.url, l.podcast_guid, l.source, l.since, st.title,
              (SELECT min(time) FROM events WHERE type = 'library.snapshot' AND source = l.source) AS first_snapshot
       FROM library l LEFT JOIN show_titles st ON st.url = l.url
       ORDER BY st.title`,
    )
    .all<{ url: string; podcast_guid: string | null; source: string; since: string; title: string | null; first_snapshot: string | null }>();

  const byUrl = new Map<
    string,
    { feedUrl: string; title: string | null; podcastGuid: string | null; installs: string[]; since: string | null; followedBeforeRecording?: true }
  >();
  for (const r of results) {
    const before = r.since === r.first_snapshot;
    const entry = byUrl.get(r.url);
    if (entry) {
      entry.installs.push(installLabel(r.source));
      if (before) {
        entry.since = null;
        entry.followedBeforeRecording = true;
      } else if (entry.since !== null && r.since < entry.since) {
        entry.since = r.since;
      }
    } else {
      byUrl.set(r.url, {
        feedUrl: r.url,
        title: r.title,
        podcastGuid: r.podcast_guid,
        installs: [installLabel(r.source)],
        since: before ? null : r.since,
        ...(before ? { followedBeforeRecording: true as const } : {}),
      });
    }
  }
  return { follows: [...byUrl.values()] };
}

async function intents(db: D1Database, url: URL): Promise<unknown> {
  const { days, since } = windowStart(url);
  const { results } = await db
    .prepare('SELECT * FROM intents WHERE time >= ?1 ORDER BY time DESC LIMIT 200')
    .bind(since)
    .all<{
      type: string;
      time: string;
      origin: string | null;
      feed_url: string | null;
      enclosure_url: string | null;
      episode_title: string | null;
      query: string | null;
      result_count: number | null;
    }>();
  return {
    days,
    intents: results.map((r) =>
      r.type === 'search.performed'
        ? { type: r.type, time: r.time, origin: r.origin, query: r.query, resultCount: r.result_count }
        : {
            type: r.type,
            time: r.time,
            origin: r.origin,
            feedUrl: r.feed_url,
            enclosureUrl: r.enclosure_url,
            episodeTitle: r.episode_title,
          },
    ),
  };
}

/** Events that end a view: the next thing the listener did. */
const VIEW_ENDERS = [
  'episode.viewed',
  'show.viewed',
  'playback.started',
  'app.backgrounded',
  'search.performed',
  'queue.added',
  'show.followed',
  'show.unfollowed',
  'episode.markedDone',
];
/** A view that lasted less than this before the next action is a skim. */
const SKIM_SECONDS = 10;

/**
 * Views no play followed, one entry per show or episode with its view count
 * and longest dwell (seconds until the next action; null when nothing
 * followed). Swiping through a chart opens an episode every second or two, so
 * entries whose every view was a skim are left out unless `?skims=1`, and
 * counted in `skimmed`.
 */
async function browsing(db: D1Database, url: URL): Promise<unknown> {
  const { days, since } = windowStart(url);
  const includeSkims = url.searchParams.get('skims') === '1';
  const enders = VIEW_ENDERS.map((t) => `'${t}'`).join(', ');
  const { results } = await db
    .prepare(
      `SELECT b.*, coalesce(b.show_title, st.title) AS title,
              (SELECT min(n.time) FROM events n
               WHERE n.source = b.source AND n.time > b.time AND n.type IN (${enders})) AS next_time
       FROM browsing b LEFT JOIN show_titles st ON st.url = b.feed_url
       WHERE b.time >= ?1 ORDER BY b.time DESC LIMIT 1000`,
    )
    .bind(since)
    .all<{
      type: string;
      time: string;
      feed_url: string | null;
      title: string | null;
      episode_title: string | null;
      enclosure_url: string | null;
      surface: string | null;
      next_time: string | null;
    }>();

  interface Entry {
    type: string;
    time: string;
    feedUrl: string | null;
    showTitle: string | null;
    episodeTitle?: string | null;
    enclosureUrl?: string | null;
    surface?: string;
    views: number;
    dwellSeconds: number | null;
    skimmed?: true;
  }
  const entries = new Map<string, Entry>();
  for (const r of results) {
    const dwell = r.next_time ? Math.round((Date.parse(r.next_time) - Date.parse(r.time)) / 1000) : null;
    const key = `${r.type}\u001f${r.feed_url}\u001f${r.type === 'episode.viewed' ? r.enclosure_url : ''}`;
    const entry = entries.get(key);
    if (entry) {
      // Rows arrive newest first, so the entry keeps the latest view's time.
      entry.views += 1;
      if (dwell === null || entry.dwellSeconds === null) entry.dwellSeconds = null;
      else entry.dwellSeconds = Math.max(entry.dwellSeconds, dwell);
      if (!entry.surface && r.surface) entry.surface = r.surface;
    } else {
      entries.set(key, {
        type: r.type,
        time: r.time,
        feedUrl: r.feed_url,
        showTitle: r.title,
        ...(r.type === 'episode.viewed' ? { episodeTitle: r.episode_title, enclosureUrl: r.enclosure_url } : {}),
        ...(r.surface ? { surface: r.surface } : {}),
        views: 1,
        dwellSeconds: dwell,
      });
    }
  }

  const all = [...entries.values()];
  const isSkim = (e: Entry) => e.dwellSeconds !== null && e.dwellSeconds < SKIM_SECONDS;
  const skims = all.filter(isSkim);
  for (const e of skims) e.skimmed = true;
  return {
    days,
    viewedWithoutPlay: includeSkims ? all : all.filter((e) => !isSkim(e)),
    skimmed: { entries: skims.length, views: skims.reduce((n, e) => n + e.views, 0), thresholdSeconds: SKIM_SECONDS },
  };
}
