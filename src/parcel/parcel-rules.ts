import { BadRequestException } from '@nestjs/common';
import type { ParcelConfig } from '@prisma/client';

export const sizes = ['small', 'medium', 'large'] as const;
export const modes = ['downstairs', 'room'] as const;
const parties = ['runner', 'station', 'campus', 'platform'] as const;
export type Size = (typeof sizes)[number];
export type Mode = (typeof modes)[number];
type Party = (typeof parties)[number];
export type Split = Record<Party, number>;
type Rule = { kind: 'bps' | 'fixed'; value: number };
export type Station = {
  id: string;
  name: string;
  enabled: boolean;
  payee: string;
  openAt?: string;
  cutoffAt?: string;
  closeAt?: string;
  needName?: boolean;
  needPhone?: boolean;
};
export type BuildingRule = {
  id: string;
  downstairs: boolean;
  room: boolean;
  point: string;
  freeAccess: boolean;
  requirement?: string;
};
export type Settings = {
  open?: boolean;
  openAt?: string;
  closeAt?: string;
  pickupMinutes: number;
  limit: number;
  tips: number[];
  responseMinutes: number;
  planMinutes: number;
  handoffMinutes: number;
  primaryContact: string;
  backupContact: string;
  stations: Station[];
  buildings: BuildingRule[];
  prices: Record<Size, Record<Mode, number>>;
};
export type Platform = {
  enabled: boolean;
  campusCouponBps: number;
  platformCouponBps: number;
  splits: Record<string, Record<Size, Record<Mode, Record<Party, Rule>>>>;
};
export type OrderSnapshot = {
  split: Split;
  downstairsSplit: Split;
  downstairsFee: number;
  stationPayee: string;
  campusCouponBps: number;
  platformCouponBps: number;
  pickupMinutes: number;
  stationCloseAt?: string | null;
  originalFee: number;
  originalMode: Mode;
  originalDiscount: number;
  originalSplit: Split;
  originalPoint: string;
  tips: number[];
};
export const activeStatuses = ['accepted', 'delivering', 'delivered'];
export function requireThat(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new BadRequestException(message);
}
export function stringValue(
  value: unknown,
  label: string,
  max = 180,
  optional = false,
) {
  if (optional && (value == null || value === '')) return '';
  requireThat(
    typeof value === 'string' && value.trim() && value.trim().length <= max,
    label + '不正确',
  );
  return value.trim();
}
export function integer(
  value: unknown,
  min: number,
  max: number,
  label: string,
): number {
  requireThat(
    typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max,
    label + '不正确',
  );
  return value;
}
export function settingsOf(row: ParcelConfig | null) {
  return (row?.settings || {}) as unknown as Settings;
}
export function platformOf(row: ParcelConfig | null) {
  return (row?.platform || {}) as unknown as Platform;
}
export function minutes(time: string) {
  requireThat(
    typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time),
    '营业时间格式应为 HH:mm',
  );
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}
// Service windows are anchored to their opening day in Asia/Shanghai, including overnight stations.
function bounds(start: string, end: string, now: Date) {
  const day = 86400000,
    offset = 8 * 3600000;
  const midnight = Math.floor((now.getTime() + offset) / day) * day - offset;
  let from = midnight + minutes(start) * 60000;
  let until = midnight + minutes(end) * 60000;
  if (until <= from) {
    until += day;
    if (now.getTime() < from) {
      from -= day;
      until -= day;
    }
  }
  return { from, until };
}
export function stationHours(s: Settings, station: Station, now = new Date()) {
  if (s.open === false || !station.enabled) {
    return {
      open: false,
      cutoff: null as Date | null,
      stationStop: null as Date | null,
    };
  }
  const hasCampus = Boolean(s.openAt && s.closeAt);
  const hasStation = Boolean(station.openAt && station.cutoffAt && station.closeAt);
  if (!hasCampus && !hasStation) {
    return {
      open: true,
      cutoff: null as Date | null,
      stationStop: null as Date | null,
    };
  }
  const campus = hasCampus ? bounds(s.openAt!, s.closeAt!, now) : null;
  const st = hasStation ? bounds(station.openAt!, station.closeAt!, now) : null;
  const from = Math.max(campus?.from ?? -Infinity, st?.from ?? -Infinity);
  const stEnd =
    st && hasStation
      ? st.from +
        ((minutes(station.cutoffAt!) - minutes(station.openAt!) + 1440) %
          1440) *
          60000
      : Infinity;
  const end = Math.min(campus?.until ?? Infinity, stEnd);
  return {
    open: now.getTime() >= from && now.getTime() < end,
    cutoff: Number.isFinite(end) ? new Date(end) : null,
    stationStop: st ? new Date(st.until) : null,
  };
}
export function computeSplit(
  fee: number,
  rules: Record<Party, Rule> | undefined,
): Split {
  requireThat(rules, '缺少站点四方分成');
  const result: Split = { runner: 0, station: 0, campus: 0, platform: 0 };
  let total = 0;
  for (const party of parties) {
    const rule = rules[party];
    requireThat(
      rule && ['bps', 'fixed'].includes(rule.kind),
      '四方分成必须逐项配置',
    );
    integer(rule.value, 0, rule.kind === 'bps' ? 10000 : 10000000, '分成值');
    const numerator =
      rule.kind === 'bps' ? fee * rule.value : rule.value * 10000;
    result[party] = Math.round(numerator / 10000);
    total += numerator;
  }
  requireThat(total === fee * 10000, '四方分成合计须等于服务费');
  result.runner = fee - result.station - result.campus - result.platform;
  requireThat(result.runner >= 0, '舍入后的代拿报酬不能为负');
  return result;
}
export function validateConfig(
  s: Settings,
  p: Platform,
  buildingIds: Set<string>,
) {
  requireThat(typeof p.enabled === 'boolean', '业务开关无效');
  if (p.campusCouponBps != null || p.platformCouponBps != null) {
    integer(p.campusCouponBps, 0, 10000, '校方优惠承担比例');
    integer(p.platformCouponBps, 0, 10000, '平台优惠承担比例');
    requireThat(
      p.campusCouponBps + p.platformCouponBps === 10000,
      '优惠承担比例合计须为100%',
    );
  }
  // A disabled campus may save an incomplete draft before platform staff configure splits.
  if (!p.enabled) return;
  requireThat(
    s.open === undefined || typeof s.open === 'boolean',
    '营业开关无效',
  );
  if (s.openAt || s.closeAt) {
    minutes(s.openAt ?? '');
    minutes(s.closeAt ?? '');
  }
  for (const n of [
    'pickupMinutes',
    'responseMinutes',
    'planMinutes',
    'handoffMinutes',
  ] as const)
    integer(s[n], 1, 10080, n);
  integer(s.limit ?? 3, 1, 999, '接单上限');
  stringValue(s.primaryContact, '异常联系人');
  stringValue(s.backupContact, '备用联系人');
  requireThat(
    Array.isArray(s.tips) &&
      s.tips.length > 0 &&
      s.tips.every((x) => Number.isSafeInteger(x) && x > 0 && x <= 1000000),
    '请配置有效的可选加价金额',
  );
  requireThat(
    Array.isArray(s.buildings) &&
      s.buildings.every((b) => b && typeof b === 'object') &&
      s.buildings.some((b) => b.room || b.downstairs),
    '请配置服务楼栋',
  );
  requireThat(
    Array.isArray(s.stations) &&
      s.stations.every((st) => st && typeof st.enabled === 'boolean') &&
      s.stations.some((x) => x.enabled),
    '请配置取件站点',
  );
  requireThat(
    new Set(s.stations.map((x) => x.id)).size === s.stations.length &&
      new Set(s.buildings.map((x) => x.id)).size === s.buildings.length,
    '站点或楼栋重复',
  );
  for (const b of s.buildings) {
    requireThat(buildingIds.has(b.id), '楼栋不属于本校区或已停用');
    if (b.room || b.downstairs) stringValue(b.point, '楼下交接点');
    requireThat(
      typeof b.freeAccess === 'boolean' &&
        typeof b.room === 'boolean' &&
        typeof b.downstairs === 'boolean',
      '楼栋开关无效',
    );
  }
  for (const st of s.stations.filter((x) => x.enabled)) {
    stringValue(st.id, '站点编号');
    stringValue(st.name, '站点名');
    stringValue(st.payee, '驿站收款主体');
    if (st.openAt || st.cutoffAt || st.closeAt) {
      const start = minutes(st.openAt ?? ''),
        stop = (minutes(st.closeAt ?? '') - start + 1440) % 1440 || 1440;
      const cutoff = (minutes(st.cutoffAt ?? '') - start + 1440) % 1440;
      requireThat(
        cutoff > 0 && cutoff + 15 + s.pickupMinutes <= stop,
        '停止接单后须留足接单与取件时间',
      );
    }
    for (const size of sizes)
      for (const mode of modes) {
        if (mode === 'room' && !s.buildings.some((b) => b.room)) continue;
        const fee = integer(s.prices?.[size]?.[mode], 0, 10000000, '服务费');
        computeSplit(fee, p.splits?.[st.id]?.[size]?.[mode]);
      }
  }
}
