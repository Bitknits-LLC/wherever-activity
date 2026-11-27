import { describe, expect, it } from 'vitest';
import { spreadByLocalHour } from '../src/activity';

const PACIFIC = 'America/Vancouver';

describe('spreadByLocalHour', () => {
  it('keeps a segment inside one hour whole', () => {
    expect(spreadByLocalHour('2026-10-27T14:37:12Z', '2026-10-27T14:51:18Z', 786, PACIFIC)).toEqual([
      { hour: 7, weekday: 'Tue', day: '2026-10-27', seconds: 786 },
    ]);
  });

  it('splits a long segment across local hours by wall-clock share', () => {
    // 4:30–7:00 AM Pacific, 9000 s heard: half an hour, then two full hours.
    const slices = spreadByLocalHour('2026-10-27T11:30:00Z', '2026-10-27T14:00:00Z', 9000, PACIFIC);
    expect(slices.map((s) => [s.hour, s.seconds])).toEqual([
      [4, 1800],
      [5, 3600],
      [6, 3600],
    ]);
  });

  it('carries a segment across local midnight into the next weekday', () => {
    // 11:30 PM Monday to 12:30 AM Tuesday, Pacific.
    const slices = spreadByLocalHour('2026-10-27T06:30:00Z', '2026-10-27T07:30:00Z', 3600, PACIFIC);
    expect(slices).toEqual([
      { hour: 23, weekday: 'Mon', day: '2026-10-26', seconds: 1800 },
      { hour: 0, weekday: 'Tue', day: '2026-10-27', seconds: 1800 },
    ]);
  });

  it('follows half-hour offsets', () => {
    const slices = spreadByLocalHour('2026-10-27T03:00:00Z', '2026-10-27T04:00:00Z', 3600, 'Asia/Kolkata');
    expect(slices.map((s) => [s.hour, s.seconds])).toEqual([
      [8, 1800],
      [9, 1800],
    ]);
  });

  it('attributes a zero-length segment to its start', () => {
    expect(spreadByLocalHour('2026-10-27T14:37:12Z', '2026-10-27T14:37:12Z', 5, PACIFIC)).toEqual([
      { hour: 7, weekday: 'Tue', day: '2026-10-27', seconds: 5 },
    ]);
  });
});
