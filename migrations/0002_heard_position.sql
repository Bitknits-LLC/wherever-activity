-- Cap segment positions at what was plausibly heard. SQLite views bind by
-- name, so the views over segment_updates pick this up unchanged.
DROP VIEW segment_updates;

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
  -- A segment cannot have covered more of the episode than its listen time
  -- allows (at the playback rate, plus capture slack). Guards furthest and
  -- finished against a client that reports a jumped playhead as heard.
  min(json_extract(e.data, '$.segment.position'),
      json_extract(e.data, '$.segment.segmentStart') +
        coalesce(json_extract(e.data, '$.segment.listenTimePlayback'), 0) + 15) AS position,
  json_extract(e.data, '$.segment.position') AS reported_position,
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
