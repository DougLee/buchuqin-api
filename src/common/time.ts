import { BadRequestException } from '@nestjs/common';

export const BEIJING_OFFSET_MS = 8 * 3600_000;
export const DAY_MS = 86_400_000;

/** HH:mm → 当日分钟数；非法格式返回 null。 */
export function hhmmToMinutes(s?: string | null): number | null {
  if (!s) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (h > 23 || mm > 59) return null;
  return h * 60 + mm;
}

/** 北京时间当前时刻 → 当日分钟数（跨零点场次与打烊窗共用口径）。 */
export function beijingMinutes(now = new Date()): number {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

/** 北京时间 YYYY-MM-DD（可传相对当日天数偏移，如 -1 昨日 / +1 明日）。 */
export function beijingDate(now = new Date(), dayOffset = 0): string {
  const shifted = new Date(
    now.getTime() + BEIJING_OFFSET_MS + dayOffset * DAY_MS,
  );
  return shifted.toISOString().slice(0, 10);
}

/** 北京时间格式化：YYYY-MM-DD HH:mm（withSeconds=true 时 YYYY-MM-DD HH:mm:ss）。 */
export function formatBeijingDateTime(
  date: Date | string,
  withSeconds = false,
): string {
  const d = date instanceof Date ? date : new Date(date);
  const iso = new Date(d.getTime() + BEIJING_OFFSET_MS).toISOString();
  return withSeconds
    ? iso.slice(0, 19).replace('T', ' ')
    : iso.slice(0, 16).replace('T', ' ');
}

/** 北京时间 RFC3339：withMs=true 时 YYYY-MM-DDTHH:mm:ss.sss+08:00，否则秒级。 */
export function formatBeijingRfc3339(date: Date, withMs = true): string {
  const iso = new Date(date.getTime() + BEIJING_OFFSET_MS).toISOString();
  return withMs ? iso.replace('Z', '+08:00') : `${iso.slice(0, 19)}+08:00`;
}

/** 北京时间自然日起点（00:00:00.000+08:00）。 */
export function parseBeijingDateStart(dateStr: string): Date {
  return new Date(`${dateStr.trim()}T00:00:00+08:00`);
}

/** 北京时间自然日终点（23:59:59.999+08:00）。 */
export function parseBeijingDateEnd(dateStr: string): Date {
  return new Date(`${dateStr.trim()}T23:59:59.999+08:00`);
}

/** 解析可选的北京时间自然日区间 [startAt, endAt]（日期非法或起止倒置抛 400）。 */
export function parseBeijingDateRange(
  start?: string,
  end?: string,
  opts?: { defaultStart?: string; defaultEnd?: string },
): { startAt?: Date; endAt?: Date } {
  const s = start?.trim() || opts?.defaultStart;
  const e = end?.trim() || opts?.defaultEnd;
  const startAt = s ? parseBeijingDateStart(s) : undefined;
  const endAt = e ? parseBeijingDateEnd(e) : undefined;
  if (
    (startAt && Number.isNaN(startAt.getTime())) ||
    (endAt && Number.isNaN(endAt.getTime())) ||
    (startAt && endAt && startAt > endAt)
  ) {
    throw new BadRequestException('日期范围不合法');
  }
  return { startAt, endAt };
}

/** 解析必填的北京时间自然日区间 [startAt, endAt]（缺省回落 defaultStart/defaultEnd）。 */
export function requireBeijingDateRange(
  start: string | undefined,
  end: string | undefined,
  defaultStart: string,
  defaultEnd: string,
): { startAt: Date; endAt: Date; startDay: string; endDay: string } {
  const startDay = start?.trim() || defaultStart;
  const endDay = end?.trim() || defaultEnd;
  const startAt = parseBeijingDateStart(startDay);
  const endAt = parseBeijingDateEnd(endDay);
  if (
    Number.isNaN(startAt.getTime()) ||
    Number.isNaN(endAt.getTime()) ||
    startAt > endAt
  ) {
    throw new BadRequestException('日期范围不合法');
  }
  return { startAt, endAt, startDay, endDay };
}
