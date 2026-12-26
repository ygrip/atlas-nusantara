/** Live incident reports use one explicit national reporting day, midnight WIB (UTC+7). */
const WIB_OFFSET_MS = 7 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
export interface HazardEventWindow {
  start: string;
  end: string;
  timeZone: 'Asia/Jakarta';
}

export function hazardDayWindow(now: number): HazardEventWindow {
  const start = Math.floor((now + WIB_OFFSET_MS) / DAY_MS) * DAY_MS - WIB_OFFSET_MS;
  return { start: new Date(start).toISOString(), end: new Date(start + DAY_MS).toISOString(), timeZone: 'Asia/Jakarta' };
}

export function isHazardEventWindow(value: unknown): value is HazardEventWindow {
  if (!value || typeof value !== 'object') return false;
  const window = value as HazardEventWindow;
  const start = Date.parse(window.start);
  if (window.timeZone !== 'Asia/Jakarta' || !Number.isFinite(start)) return false;
  const expected = hazardDayWindow(start);
  return window.start === expected.start && window.end === expected.end;
}

/** Dated release snapshots have no window and remain available as a historical fallback. */
export function visibleHazardEvents<T extends { occurredAt: string }>(items: T[], window: HazardEventWindow | undefined, now: number): T[] {
  if (!window) return items;
  const start = Date.parse(window.start);
  const end = Date.parse(window.end);
  if (now < start || now >= end) return [];
  return items.filter(item => {
    const time = Date.parse(item.occurredAt);
    return time >= start && time < end && time <= now;
  });
}
