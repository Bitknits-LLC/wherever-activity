-- The raw log. Events are stored as received; every other object here is a
-- view over it and can be dropped and recreated as the questions change.
CREATE TABLE events (
  id TEXT PRIMARY KEY,          -- CloudEvents id, the idempotency key
  type TEXT NOT NULL,           -- event name without the audio.wherever. prefix
  source TEXT NOT NULL,         -- /wherever/web/<installId>
  time TEXT NOT NULL,           -- when the event occurred (ISO 8601, UTC)
  dataschema TEXT,              -- per-event schema version
  received_at TEXT NOT NULL,    -- when the Worker stored it
  data TEXT NOT NULL            -- the data object as JSON text
);

CREATE INDEX events_type_time ON events (type, time);
CREATE INDEX events_time ON events (time);

-- Feed URLs any event marked "private": true. Maintained on ingest so the read
-- API's privacy pass is a lookup, not a scan of every payload.
CREATE TABLE private_feeds (
  url TEXT PRIMARY KEY,
  first_seen TEXT NOT NULL
);

-- One row per playback update. Every segment field is cumulative.
CREATE VIEW segment_updates AS
SELECT
  e.id AS event_id,
  e.type,
  e.source,
  e.time,
  json_extract(e.data, '$.segment.segmentId') AS segment_id,
  json_extract(e.data, '$.episode.feedUrl') AS feed_url,
  json_extract(e.data, '$.episode.guid') AS guid,
  json_extract(e.data, '$.episode.enclosureUrl') AS enclosure_url,
  json_extract(e.data, '$.episode.feedUrl') || char(31) ||
    coalesce(json_extract(e.data, '$.episode.guid'),
             json_extract(e.data, '$.episode.enclosureUrl')) AS episode_key,
  json_extract(e.data, '$.episode.title') AS episode_title,
  json_extract(e.data, '$.segment.segmentStart') AS segment_start,
  json_extract(e.data, '$.segment.position') AS position,
  json_extract(e.data, '$.segment.mediaDuration') AS media_duration,
  json_extract(e.data, '$.segment.playbackRate') AS playback_rate,
  json_extract(e.data, '$.segment.listenTimeReal') AS listen_real,
  json_extract(e.data, '$.segment.listenTimePlayback') AS listen_playback,
  json_extract(e.data, '$.segment.startedAt') AS started_at,
  json_extract(e.data, '$.segment.updatedAt') AS updated_at,
  json_extract(e.data, '$.segment.closed') AS closed
FROM events e
WHERE e.type LIKE 'playback.%'
  AND json_extract(e.data, '$.segment.segmentId') IS NOT NULL;

-- The latest update per segment: fields are cumulative, so latest wins.
CREATE VIEW segments AS
SELECT * FROM (
  SELECT su.*,
    ROW_NUMBER() OVER (
      PARTITION BY segment_id
      ORDER BY updated_at DESC, listen_real DESC, time DESC
    ) AS rn
  FROM segment_updates su
) WHERE rn = 1;

CREATE VIEW ended_episodes AS
SELECT DISTINCT
  json_extract(data, '$.episode.feedUrl') || char(31) ||
    coalesce(json_extract(data, '$.episode.guid'),
             json_extract(data, '$.episode.enclosureUrl')) AS episode_key
FROM events
WHERE type = 'playback.ended';

CREATE VIEW episode_listens AS
SELECT
  s.episode_key,
  s.feed_url,
  s.guid,
  max(s.enclosure_url) AS enclosure_url,
  max(s.episode_title) AS title,
  sum(s.listen_real) AS listen_real,
  sum(s.listen_playback) AS listen_playback,
  max(s.position) AS furthest,
  max(s.media_duration) AS media_duration,
  count(*) AS segment_count,
  min(s.started_at) AS first_listened,
  max(s.updated_at) AS last_listened,
  (s.episode_key IN (SELECT episode_key FROM ended_episodes)) AS ended,
  CASE WHEN sum(s.listen_real) > 0
    THEN CAST(sum(s.listen_playback) AS REAL) / sum(s.listen_real) END AS playback_rate
FROM segments s
GROUP BY s.episode_key;

-- The latest title seen for each feed, from any show or episode context.
CREATE VIEW show_titles AS
SELECT url, title FROM (
  SELECT url, title, ROW_NUMBER() OVER (PARTITION BY url ORDER BY time DESC) AS rn
  FROM (
    SELECT json_extract(data, '$.show.url') AS url,
           json_extract(data, '$.show.title') AS title, time
    FROM events
    WHERE json_extract(data, '$.show.url') IS NOT NULL
      AND json_extract(data, '$.show.title') IS NOT NULL
    UNION ALL
    SELECT json_extract(s.value, '$.url'), json_extract(s.value, '$.title'), e.time
    FROM events e, json_each(e.data, '$.subscriptions') s
    WHERE e.type = 'library.snapshot'
      AND json_extract(s.value, '$.title') IS NOT NULL
  )
) WHERE rn = 1;

-- Follow state per install: the latest snapshot, then follows and unfollows
-- after it. Without a snapshot, follows and unfollows alone.
CREATE VIEW library AS
WITH latest_snapshot AS (
  SELECT source, time, data FROM (
    SELECT source, time, data,
      ROW_NUMBER() OVER (PARTITION BY source ORDER BY time DESC) AS rn
    FROM events WHERE type = 'library.snapshot'
  ) WHERE rn = 1
),
facts AS (
  SELECT ls.source, json_extract(s.value, '$.url') AS url,
         json_extract(s.value, '$.podcastGuid') AS podcast_guid,
         ls.time, 1 AS followed
  FROM latest_snapshot ls, json_each(ls.data, '$.subscriptions') s
  UNION ALL
  SELECT e.source, json_extract(e.data, '$.show.url'),
         json_extract(e.data, '$.show.podcastGuid'),
         e.time, (e.type = 'show.followed')
  FROM events e
  LEFT JOIN latest_snapshot ls ON ls.source = e.source
  WHERE e.type IN ('show.followed', 'show.unfollowed')
    AND (ls.time IS NULL OR e.time > ls.time)
)
SELECT source, url, podcast_guid, time AS since FROM (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY source, url ORDER BY time DESC) AS rn
  FROM facts
) WHERE rn = 1 AND followed = 1;

CREATE VIEW plays AS
SELECT
  e.id AS event_id,
  e.source,
  e.time,
  json_extract(e.data, '$.episode.feedUrl') AS feed_url,
  json_extract(e.data, '$.episode.feedUrl') || char(31) ||
    coalesce(json_extract(e.data, '$.episode.guid'),
             json_extract(e.data, '$.episode.enclosureUrl')) AS episode_key,
  json_extract(e.data, '$.episode.title') AS episode_title,
  json_extract(e.data, '$.surface') AS surface,
  json_extract(e.data, '$.origin') AS origin,
  json_extract(e.data, '$.preview') AS preview
FROM events e
WHERE e.type = 'playback.started';

CREATE VIEW intents AS
SELECT
  e.id AS event_id,
  e.type,
  e.source,
  e.time,
  json_extract(e.data, '$.origin') AS origin,
  json_extract(e.data, '$.episode.feedUrl') AS feed_url,
  json_extract(e.data, '$.episode.enclosureUrl') AS enclosure_url,
  json_extract(e.data, '$.episode.title') AS episode_title,
  json_extract(e.data, '$.query') AS query,
  json_extract(e.data, '$.resultCount') AS result_count
FROM events e
WHERE e.type IN ('queue.added', 'queue.removed', 'episode.markedDone', 'search.performed');

-- Views with no play of the same show (or episode) in the following day.
CREATE VIEW browsing AS
SELECT
  e.id AS event_id,
  e.type,
  e.source,
  e.time,
  coalesce(json_extract(e.data, '$.show.url'), json_extract(e.data, '$.episode.feedUrl')) AS feed_url,
  json_extract(e.data, '$.show.title') AS show_title,
  json_extract(e.data, '$.episode.title') AS episode_title,
  json_extract(e.data, '$.episode.enclosureUrl') AS enclosure_url,
  json_extract(e.data, '$.surface') AS surface
FROM events e
WHERE (e.type = 'show.viewed' AND NOT EXISTS (
        SELECT 1 FROM plays p
        WHERE p.feed_url = json_extract(e.data, '$.show.url')
          AND p.time >= e.time AND p.time <= strftime('%Y-%m-%dT%H:%M:%fZ', e.time, '+1 day')))
   OR (e.type = 'episode.viewed' AND NOT EXISTS (
        SELECT 1 FROM plays p
        WHERE p.episode_key = json_extract(e.data, '$.episode.feedUrl') || char(31) ||
                coalesce(json_extract(e.data, '$.episode.guid'),
                         json_extract(e.data, '$.episode.enclosureUrl'))
          AND p.time >= e.time AND p.time <= strftime('%Y-%m-%dT%H:%M:%fZ', e.time, '+1 day')));

-- Episodes each feed has published, as the app found them.
CREATE VIEW supply AS
SELECT
  json_extract(e.data, '$.show.url') AS feed_url,
  count(DISTINCT coalesce(json_extract(ep.value, '$.guid'), json_extract(ep.value, '$.enclosureUrl'))) AS episodes_found,
  max(e.time) AS last_found
FROM events e, json_each(e.data, '$.episodes') ep
WHERE e.type = 'show.episodesFound'
GROUP BY feed_url;
