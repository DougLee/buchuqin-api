import { BadRequestException } from '@nestjs/common';
import type { ParcelConfig } from '@prisma/client';

export const sizes = ['small', 'medium', 'large'] as const;
export const modes = ['downstairs', 'room'] as const;
const parties = ['runner', 'station', 'campus', 'platform'] as const;
export type Size = (typeof sizes)[number];
export type Mode = (typeof modes)[number];
export type Party = (typeof parties)[number];
export type Split = Record<Party, number>;
export type Rule = { kind: 'bps' | 'fixed'; value: number };

export type PickupField = {
  key: string;
  label: string;
  required: boolean;
};

export const DEFAULT_PICKUP_FIELDS: PickupField[] = [
  { key: 'pickupCode', label: '取件码', required: true },
];

export type Station = {
  id: string;
  name: string;
  enabled: boolean;
  payee?: string;
  needName?: boolean;
  needPhone?: boolean;
  fields?: PickupField[];
};

export function normalizeStationFields(
  st?: Pick<Station, 'fields'> | null,
): PickupField[] {
  const raw = Array.isArray(st?.fields) ? st.fields : [];
  const list = raw
    .map((f, idx) => ({
      key:
        typeof f?.key === 'string' && f.key.trim()
          ? f.key.trim().slice(0, 40)
          : `f_${idx + 1}`,
      label: typeof f?.label === 'string' ? f.label.trim().slice(0, 32) : '',
      required: f?.required !== false,
    }))
    .filter((f) => !!f.label);
  return list.length ? list : DEFAULT_PICKUP_FIELDS;
}

export type DedicatedRunner = {
  userId?: string;
  phone?: string;
  name?: string;
  gender?: 'male' | 'female' | '';
  enabled?: boolean;
  buildingIds?: string[];
};

export type Settings = {
  open?: boolean;
  acceptMinutes?: number;
  pickupMinutes?: number;
  buyerInterventionMinutes?: number;
  autoAssignMinutes?: number;
  urgentFee?: number;
  dedicatedRunners?: DedicatedRunner[];
  limit?: number;
  primaryContact?: string;
  stations: Station[];
  buildings?: Array<{
    id: string;
    point?: string;
    freeAccess?: boolean;
    requirement?: string;
  }>;
  prices: Record<Size, Record<Mode, number>>;
};

export type Platform = {
  enabled: boolean;
  campusCouponBps: number;
  platformCouponBps: number;
  defaultSplit?: Record<Party, Rule>;
  splits?: Record<string, Record<Size, Record<Mode, Record<Party, Rule>>>>;
};

export type ParcelPackageItem = {
  code: string;
  size: Size;
  fee: number;
  screenshotId?: string;
};

export type PickupPhotoItem = {
  kind: 'waybill' | 'overview';
  photoId: string;
  packageIndex?: number;
  label?: string;
};

export const MAX_PACKAGES_PER_ORDER = 10;

export type ParcelSurcharge = {
  id: string;
  status: 'pending' | 'paid' | 'rejected' | 'cancelled';
  requestedBy: string;
  requestedAt: string;
  oldSize: Size;
  newSize: Size;
  oldPackages: ParcelPackageItem[];
  newPackages: ParcelPackageItem[];
  oldFee: number;
  newFee: number;
  amount: number;
  newSplit: Split;
  reason?: string;
  photos?: string[];
  tradeId?: string;
  paidAt?: string;
  resolvedAt?: string;
};

export type OrderSnapshot = {
  split: Split;
  stationPayee: string;
  campusCouponBps: number;
  platformCouponBps: number;
  acceptMinutes?: number;
  pickupMinutes: number;
  buyerInterventionMinutes?: number;
  originalFee: number;
  originalMode: Mode;
  originalDiscount: number;
  originalPoint: string;
  urgent?: boolean;
  urgentFee?: number;
  pickupFields?: Array<{ key: string; label: string; value: string }>;
  packages?: ParcelPackageItem[];
  pickupPhotos?: PickupPhotoItem[];
  pickupScreenshots?: string[];
  excludedRunnerIds?: string[];
  remark?: string;
  roomDowngradeSuggested?: boolean;
  roomDowngradeDismissed?: boolean;
  downgradedFromRoom?: boolean;
  surcharge?: ParcelSurcharge;
};

/** 收货人姓名脱敏：两个字最后一个打 *（张*），三个字中间打 *（张*明），四字及以上保留首尾中间打 *（欧**明）。 */
export function maskContactName(name?: string | null): string {
  const s = (name || '').trim();
  if (!s) return '';
  const chars = [...s];
  if (chars.length <= 1) return `${chars[0]}*`;
  if (chars.length === 2) return `${chars[0]}*`;
  return `${chars[0]}${'*'.repeat(chars.length - 2)}${chars[chars.length - 1]}`;
}

/** 真实姓名脱敏：仅保留姓氏，其余字符以 * 隐藏（如 张伟 → 张*，欧阳明 → 欧**）。 */
export function maskSurnameStar(name?: string | null): string {
  const s = (name || '').trim();
  if (!s) return '';
  const chars = [...s];
  if (chars.length <= 1) return `${chars[0]}*`;
  return `${chars[0]}${'*'.repeat(Math.min(3, chars.length - 1))}`;
}

export const ACCEPT_WINDOW_MS = 60 * 60 * 1000;
export function acceptWindowMs(snap?: { acceptMinutes?: number } | null) {
  const mins = snap?.acceptMinutes;
  return typeof mins === 'number' && Number.isFinite(mins) && mins >= 1
    ? mins * 60000
    : ACCEPT_WINDOW_MS;
}
export const BUYER_INTERVENTION_MINUTES_DEFAULT = 30;
export const PICKUP_WINDOW_MINUTES_DEFAULT = 45;
export function buyerInterventionMs(
  snap?: { buyerInterventionMinutes?: number } | null,
) {
  const mins = snap?.buyerInterventionMinutes;
  return (
    (typeof mins === 'number' && Number.isFinite(mins) && mins >= 1
      ? mins
      : BUYER_INTERVENTION_MINUTES_DEFAULT) * 60000
  );
}
export function pickupWindowMs(
  snap?: {
    pickupMinutes?: number;
    buyerInterventionMinutes?: number;
  } | null,
) {
  const rawPickup = snap?.pickupMinutes;
  const pickupMins =
    typeof rawPickup === 'number' &&
    Number.isFinite(rawPickup) &&
    rawPickup >= 1
      ? rawPickup
      : PICKUP_WINDOW_MINUTES_DEFAULT;
  const rawIntervene = snap?.buyerInterventionMinutes;
  const interveneMins =
    typeof rawIntervene === 'number' &&
    Number.isFinite(rawIntervene) &&
    rawIntervene >= 1
      ? rawIntervene
      : 0;
  return Math.max(pickupMins, interveneMins) * 60000;
}
export const AUTO_CONFIRM_MS = 24 * 60 * 60 * 1000;
export const BUYER_ACCEPTED_CANCEL_MS = 3 * 60 * 1000;
export const RUNNER_DAILY_RELEASE_LIMIT = 2;
export const MAX_TIMEOUT_RELEASES = 1;
export const activeStatuses = ['accepted', 'delivering', 'delivered'];
export const DEFAULT_SPLIT: Record<Party, Rule> = {
  runner: { kind: 'bps', value: 7000 },
  station: { kind: 'bps', value: 0 },
  campus: { kind: 'bps', value: 2000 },
  platform: { kind: 'bps', value: 1000 },
};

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

export function normalizeSettings(raw: Settings): Settings {
  return {
    ...raw,
    open: raw.open !== false,
    acceptMinutes: raw.acceptMinutes ?? 60,
    pickupMinutes:
      raw.pickupMinutes ??
      Math.max(
        PICKUP_WINDOW_MINUTES_DEFAULT,
        raw.buyerInterventionMinutes ?? 0,
      ),
    buyerInterventionMinutes:
      raw.buyerInterventionMinutes ?? BUYER_INTERVENTION_MINUTES_DEFAULT,
    autoAssignMinutes: raw.autoAssignMinutes ?? 0,
    urgentFee:
      typeof raw.urgentFee === 'number' && Number.isFinite(raw.urgentFee)
        ? Math.max(0, Math.round(raw.urgentFee))
        : 0,
    dedicatedRunners: Array.isArray(raw.dedicatedRunners)
      ? raw.dedicatedRunners
          .map((r) => ({
            userId: typeof r?.userId === 'string' ? r.userId.trim() : '',
            phone: typeof r?.phone === 'string' ? r.phone.trim() : '',
            name: typeof r?.name === 'string' ? r.name.trim() : '',
            gender:
              r?.gender === 'male' || r?.gender === 'female'
                ? r.gender
                : ('' as const),
            enabled: r?.enabled !== false,
            buildingIds: Array.isArray(r?.buildingIds)
              ? [
                  ...new Set(
                    r.buildingIds
                      .filter(
                        (x): x is string => typeof x === 'string' && !!x.trim(),
                      )
                      .map((x) => x.trim()),
                  ),
                ]
              : [],
          }))
          .filter((r) => !!r.userId || !!r.phone)
      : [],
    limit: raw.limit ?? 5,
    primaryContact:
      typeof raw.primaryContact === 'string' ? raw.primaryContact.trim() : '',
    stations: Array.isArray(raw.stations)
      ? raw.stations.map((st) => ({
          id: st.id,
          name: st.name,
          enabled: st.enabled !== false,
          payee: (st.payee || '').trim() || (st.name || '').trim(),
          needName: !!st.needName,
          needPhone: !!st.needPhone,
          fields: normalizeStationFields(st),
        }))
      : [],
    buildings: Array.isArray(raw.buildings) ? raw.buildings : [],
  };
}

export function resolveSplitRules(p: Platform): Record<Party, Rule> {
  const base = p.defaultSplit ?? DEFAULT_SPLIT;
  if ((base.station?.value ?? 0) !== 0) return DEFAULT_SPLIT;
  return { ...base, station: { kind: 'bps', value: 0 } };
}

export function computeSplit(fee: number, rules?: Record<Party, Rule>): Split {
  requireThat(rules, '缺少分成规则');
  requireThat((rules.station?.value ?? 0) === 0, '驿站不参与分成');
  let total = 0;
  const result = {} as Split;
  for (const party of parties) {
    const rule =
      party === 'station'
        ? { kind: 'bps' as const, value: 0 }
        : (rules[party] ?? { kind: 'bps' as const, value: 0 });
    requireThat(rule.kind === 'bps' || rule.kind === 'fixed', '分成类型无效');
    integer(rule.value, 0, rule.kind === 'bps' ? 10000 : 10000000, '分成值');
    const scaled = rule.kind === 'bps' ? fee * rule.value : rule.value * 10000;
    total += scaled;
    result[party] = Math.round(scaled / 10000);
  }
  requireThat(total === fee * 10000, '分成合计须等于服务费');
  result.station = 0;
  result.runner = fee - result.campus - result.platform;
  requireThat(result.runner >= 0, '跑腿报酬不能为负');
  return result;
}

export function validateConfig(s: Settings, p: Platform) {
  const ns = normalizeSettings(s);
  requireThat(typeof p.enabled === 'boolean', '业务开关无效');
  integer(p.campusCouponBps, 0, 10000, '校方优惠承担比例');
  integer(p.platformCouponBps, 0, 10000, '平台优惠承担比例');
  requireThat(
    p.campusCouponBps + p.platformCouponBps === 10000,
    '优惠承担比例合计须为 100%',
  );
  integer(ns.acceptMinutes ?? 60, 5, 1440, '接单时限');
  integer(ns.pickupMinutes ?? 45, 1, 10080, '取件时限');
  integer(
    ns.buyerInterventionMinutes ?? BUYER_INTERVENTION_MINUTES_DEFAULT,
    5,
    1440,
    '未取件用户可退单时限',
  );
  integer(ns.autoAssignMinutes ?? 0, 0, 1440, '专职自动接单时限');
  integer(ns.urgentFee ?? 0, 0, 10000, '加急配送费');
  if ((ns.autoAssignMinutes ?? 0) > 0) {
    requireThat(
      (ns.autoAssignMinutes ?? 0) < (ns.acceptMinutes ?? 60),
      '专职自动接单时限必须小于无人接单自动关闭时限',
    );
  }
  integer(ns.limit ?? 5, 1, 999, '接单上限');
  requireThat(ns.prices && typeof ns.prices === 'object', '请填写配送服务费');
  for (const size of sizes) {
    for (const mode of modes)
      integer(ns.prices[size]?.[mode], 0, 1000000, '服务费');
  }
  const seen = new Set<string>();
  for (const st of ns.stations) {
    const id = stringValue(st.id, '站点编号');
    stringValue(st.name, '站点名');
    requireThat(!seen.has(id), '站点编号重复');
    seen.add(id);
    if (!p.enabled || !st.enabled) continue;
    for (const size of sizes) {
      for (const mode of modes) {
        computeSplit(ns.prices[size][mode], resolveSplitRules(p));
      }
    }
  }
}
