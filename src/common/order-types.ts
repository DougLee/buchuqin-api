/**
 * Prisma JsonValue 安全收窄与订单 JSON 快照类型定义。
 * 消除 `String(unknown)` 触发 `[object Object]` 与 `any` 透传问题。
 */

/** 安全转字符串：支持 string/number/boolean/Date，其余（null/undefined/object/array）回退 fallback。 */
export function jsonStr(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return fallback;
}

/** 安全转非空字符串：仅非空 string 或 number/boolean 有效，否则回退 fallback。 */
export function jsonNonEmptyStr(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value || fallback;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return fallback;
}

/** 将未知 JSON 值收窄为纯对象字典（数组/原始值/null 返回空对象）。 */
export function jsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export interface OrderAddressSnapshot {
  id?: string;
  campusId?: string;
  buildingId?: string | null;
  buildingName?: string | null;
  floor?: number | string | null;
  room?: string | null;
  contactName?: string | null;
  contactPhone?: string | null;
  phone?: string | null;
  [key: string]: unknown;
}

export interface OrderItemProductSnapshot {
  id?: string;
  name?: string;
  image?: string;
  price?: number;
  originalPrice?: number;
  weight?: number;
  unit?: string;
  location?: string;
  locationCode?: string;
  costPrice?: number | null;
  wholesalePrice?: number | null;
  localPurchasePrice?: number | null;
  procurementMode?: string | null;
  [key: string]: unknown;
}

export interface OrderItemSnapshot {
  product?: OrderItemProductSnapshot;
  quantity: number;
  weight?: number;
  asSeckill?: boolean;
  promotionId?: string;
  promotionType?: string;
  [key: string]: unknown;
}

export interface OrderPackageSnapshot {
  id?: string;
  status?: string;
  lastMileMode?: string;
  arrivedAt?: string;
  pickedAt?: string;
  deliveredAt?: string;
  [key: string]: unknown;
}

export interface OrderTimelineStep {
  key?: string;
  title?: string;
  done?: boolean;
  time?: string | null;
  [key: string]: unknown;
}
