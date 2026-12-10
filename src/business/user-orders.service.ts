import { BadRequestException, Injectable } from '@nestjs/common';
import { BusinessService } from './business.service';
import { NightOrderService } from '../night/night-order.service';
import { DELIVERING_STATUSES } from '../common/order-state';
import { parsePagination } from '../common/pagination';
import { PrismaService } from '../database/prisma.service';

export interface UserOrderRow {
  key: string;
  businessType: 'day' | 'night' | 'parcel';
  id: string;
  orderNo: string;
  status: string;
  statusText: string;
  createdAt: string;
  timeoutAt: string | null;
  paidAt: string | null;
  storeId?: string;
  payableAmount: number;
  deliveryText: string;
  items: Array<{ id: string; name: string; image: string; quantity: number }>;
  afterSaleStatus?: string;
}

const PARCEL_SIZE_TEXT: Record<string, string> = {
  small: '小件',
  medium: '中件',
  large: '大件',
};
const PARCEL_MODE_TEXT: Record<string, string> = {
  downstairs: '送到楼下',
  room: '送到寝室',
};
const PARCEL_STATUS_TEXT: Record<string, string> = {
  pending_payment: '待支付',
  waiting: '待接单',
  accepted: '待取件',
  delivering: '配送中',
  delivered: '待确认收货',
  completed: '已完成',
  closed: '已关闭',
};

export function parcelOrderRow(value: unknown): UserOrderRow {
  const row = record(value);
  const rawStatus = String(row.status || '');
  const issueOpen = row.issueStatus === 'open';
  const status = issueOpen
    ? 'exception'
    : rawStatus === 'pending_payment'
      ? 'pending-payment'
      : ['waiting', 'accepted', 'delivering', 'delivered'].includes(rawStatus)
        ? 'delivering'
        : rawStatus === 'completed'
          ? 'completed'
          : 'cancelled';
  const sizeText = PARCEL_SIZE_TEXT[String(row.size || '')] || '快递';
  const modeText = PARCEL_MODE_TEXT[String(row.mode || '')] || '跑腿';
  const createdAt =
    row.createdAt instanceof Date
      ? row.createdAt.toISOString()
      : String(row.createdAt || '');
  const payBy =
    row.payBy instanceof Date
      ? row.payBy.toISOString()
      : row.payBy
        ? String(row.payBy)
        : null;
  const effectiveAt =
    row.effectiveAt instanceof Date
      ? row.effectiveAt.toISOString()
      : row.effectiveAt
        ? String(row.effectiveAt)
        : null;
  const fee = Number(row.fee || 0);
  const discount = Number(row.discount || 0);
  return {
    key: `parcel:${String(row.id)}`,
    businessType: 'parcel',
    id: String(row.id),
    orderNo: String(row.id),
    status,
    statusText: issueOpen
      ? '订单异常'
      : PARCEL_STATUS_TEXT[rawStatus] || rawStatus,
    createdAt,
    timeoutAt: rawStatus === 'pending_payment' ? payBy : null,
    paidAt: effectiveAt,
    payableAmount: Math.max(0, fee - discount),
    deliveryText: `${String(row.stationName || '驿站')} → ${String(row.buildingName || '宿舍')}`,
    items: [
      {
        id: String(row.id),
        name: `${sizeText} · ${modeText}`,
        image: '',
        quantity: 1,
      },
    ],
  };
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function userOrderRow(
  value: unknown,
  type: UserOrderRow['businessType'],
): UserOrderRow {
  const row = record(value),
    store = record(row.store);
  const createdAt = String(row.createdAt || '');
  return {
    key: `${type}:${row.id}`,
    businessType: type,
    id: String(row.id),
    orderNo: String(row.orderNo),
    status: String(row.status),
    statusText: String(row.statusText),
    createdAt,
    timeoutAt:
      type === 'night'
        ? row.timeoutAt
          ? String(row.timeoutAt)
          : null
        : new Date(
            new Date(createdAt).getTime() + BusinessService.PAYMENT_TIMEOUT_MS,
          ).toISOString(),
    ...(store.id ? { storeId: String(store.id) } : {}),
    paidAt: row.paidAt ? String(row.paidAt) : null,
    payableAmount: Number(row.payableAmount),
    deliveryText:
      type === 'night'
        ? `${store.buildingName || '本楼'} · 夜宵配送`
        : String(row.estimatedArrival || ''),
    afterSaleStatus: row.afterSaleStatus
      ? String(row.afterSaleStatus)
      : undefined,
    items: (Array.isArray(row.items) ? row.items : []).map((value) => {
      const line = record(value),
        product = type === 'day' ? record(line.product) : line;
      return {
        id: String(type === 'day' ? product.id : line.nightProductId),
        name: String(product.name || ''),
        image: String(product.image || ''),
        quantity: Number(line.quantity),
      };
    }),
  };
}
export function userOrderPage(
  rows: UserOrderRow[],
  channel = 'all',
  status = 'all',
  page?: string,
  pageSize?: string,
) {
  if (
    !['all', 'day', 'night', 'parcel'].includes(channel) ||
    ![
      'all',
      'pending-payment',
      'delivering',
      'completed',
      'cancelled',
      'refunded',
      'exception',
    ].includes(status)
  )
    throw new BadRequestException('订单筛选条件不正确');
  const progress = new Set([
    ...DELIVERING_STATUSES,
    'pending-accept',
    'delivering',
  ]);
  const terminal = (row: UserOrderRow) =>
    ['completed', 'cancelled', 'refunded'].includes(row.status);
  const filtered = rows
    .filter(
      (row) =>
        (channel === 'all' || row.businessType === channel) &&
        (status === 'all' ||
          (status === 'delivering'
            ? progress.has(row.status)
            : status === 'refunded'
              ? ['refunded', 'cancelling'].includes(row.status) ||
                row.afterSaleStatus === 'refund-processing'
              : row.status === status)),
    )
    .sort(
      (a, b) =>
        Number(terminal(a)) - Number(terminal(b)) ||
        b.createdAt.localeCompare(a.createdAt) ||
        a.key.localeCompare(b.key),
    );
  const paging = parsePagination(page, pageSize);
  return {
    items: filtered.slice(
      (paging.page - 1) * paging.pageSize,
      paging.page * paging.pageSize,
    ),
    total: filtered.length,
    ...paging,
  };
}
@Injectable()
export class UserOrdersService {
  constructor(
    private readonly day: BusinessService,
    private readonly night: NightOrderService,
    private readonly db: PrismaService,
  ) {}
  async list(
    userId: string,
    channel = 'all',
    status = 'all',
    page?: string,
    pageSize?: string,
    includeParcel = false,
  ) {
    userOrderPage([], channel, status, page, pageSize);
    const allowParcel = includeParcel || channel === 'parcel';
    const [nightCount, parcelCount] = await Promise.all([
      this.db.nightOrder.count({ where: { userId } }),
      allowParcel && this.db.parcelOrder
        ? this.db.parcelOrder.count({ where: { buyerId: userId } })
        : Promise.resolve(0),
    ]);
    const nightVisible = nightCount > 0;
    const parcelVisible = allowParcel && parcelCount > 0;
    const sources = (['day', 'night', 'parcel'] as const).filter(
      (type) =>
        (type !== 'night' || nightVisible) &&
        (type !== 'parcel' || parcelVisible) &&
        (channel === 'all' || type === channel),
    );
    const results = await Promise.allSettled(
      sources.map(async (type) => {
        if (type === 'parcel') {
          const rows = await this.db.parcelOrder.findMany({
            where: { buyerId: userId },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          });
          return rows.map((row) => parcelOrderRow(row));
        }
        const rows =
          type === 'day'
            ? await this.day.orders(userId)
            : await this.night.myOrders(userId);
        return rows.map((row) => userOrderRow(row, type));
      }),
    );
    const errors: string[] = [];
    const rows = results.flatMap((result, i) => {
      if (result.status === 'fulfilled') return result.value;
      errors.push(sources[i]);
      return [];
    });
    return {
      ...userOrderPage(rows, channel, status, page, pageSize),
      errors,
      nightVisible,
      parcelVisible,
    };
  }
}
