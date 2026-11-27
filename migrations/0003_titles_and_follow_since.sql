-- Episode references carry the feed's title (`feedTitle`), so shows that were
-- only ever played (never followed, viewed, or snapshotted) get a title too.
DROP VIEW show_titles;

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
    SELECT json_extract(data, '$.episode.feedUrl'),
           json_extract(data, '$.episode.feedTitle'), time
    FROM events
    WHERE json_extract(data, '$.episode.feedUrl') IS NOT NULL
      AND json_extract(data, '$.episode.feedTitle') IS NOT NULL
    UNION ALL
    SELECT json_extract(s.value, '$.url'), json_extract(s.value, '$.title'), e.time
    FROM events e, json_each(e.data, '$.subscriptions') s
    WHERE e.type = 'library.snapshot'
      AND json_extract(s.value, '$.title') IS NOT NULL
  )
) WHERE rn = 1;

-- `since` was the time of the fact that decided current state, so every show
-- in the latest snapshot read as followed at that snapshot. It is now the
-- earliest observation of the current, unbroken follow: the first snapshot or
-- show.followed after the last show.unfollowed or snapshot that lacked it.
-- Snapshots carry no follow date, so a follow older than the first snapshot
-- reads as that snapshot's time.
DROP VIEW library;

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
),
current AS (
  SELECT source, url, podcast_guid FROM (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY source, url ORDER BY time DESC) AS rn
    FROM facts
  ) WHERE rn = 1 AND followed = 1
),
-- Every observation of a follow, and of its absence, per install.
present AS (
  SELECT e.source, json_extract(s.value, '$.url') AS url, e.time
  FROM events e, json_each(e.data, '$.subscriptions') s
  WHERE e.type = 'library.snapshot'
  UNION ALL
  SELECT source, json_extract(data, '$.show.url'), time
  FROM events WHERE type = 'show.followed'
),
absent AS (
  SELECT source, json_extract(data, '$.show.url') AS url, time
  FROM events WHERE type = 'show.unfollowed'
  UNION ALL
  SELECT sn.source, c.url, sn.time
  FROM events sn JOIN current c ON c.source = sn.source
  WHERE sn.type = 'library.snapshot'
    AND NOT EXISTS (
      SELECT 1 FROM json_each(sn.data, '$.subscriptions') s
      WHERE json_extract(s.value, '$.url') = c.url
    )
)
SELECT c.source, c.url, c.podcast_guid,
  (SELECT min(p.time) FROM present p
   WHERE p.source = c.source AND p.url = c.url
     AND p.time > coalesce(
       (SELECT max(a.time) FROM absent a WHERE a.source = c.source AND a.url = c.url), '')
  ) AS since
FROM current c;
