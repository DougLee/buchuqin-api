import { PrismaService } from '../database/prisma.service';
import {
  UserOrdersService,
  userOrderPage,
  userOrderRow,
} from './user-orders.service';
import { BusinessService } from './business.service';
import { NightOrderService } from '../night/night-order.service';
const raw = (
  id: string,
  status = 'pending-accept',
  createdAt = '2026-11-15T00:00:00.000Z',
) => ({
  id,
  status,
  statusText: status,
  createdAt,
  orderNo: id,
  payableAmount: 500,
  timeoutAt: '2026-11-16T10:00:00.000Z',
  store: { id: 'store', buildingName: '甲楼' },
  items: [{ nightProductId: 'n', name: '夜宵', image: '/n.png', quantity: 1 }],
});
describe('IKVQC3 用户订单汇总', () => {
  it('没有夜宵历史只读白天，不依赖夜宵订单来源，也不显示渠道选项', async () => {
    const day = { orders: jest.fn().mockResolvedValue([raw('day', 'paid')]) };
    const night = { myOrders: jest.fn().mockRejectedValue(Error('不应该访问夜宵来源')) };
    const service = new UserOrdersService(day as unknown as BusinessService, night as unknown as NightOrderService,
      { nightOrder: { count: jest.fn().mockResolvedValue(0) } } as unknown as PrismaService);
    expect(await service.list('buyer')).toMatchObject({ total: 1, nightVisible: false, errors: [] });
    expect(night.myOrders).not.toHaveBeenCalled();
  });
  it('未完成夜单跨日可见且排在已完成前，同ID两渠道各保留一行', () => {
    const rows = [
      userOrderRow(raw('same'), 'night'),
      userOrderRow(raw('same', 'completed', '2026-11-16T00:00:00.000Z'), 'day'),
    ];
    const page = userOrderPage(rows);
    expect(page.items.map((r) => r.key)).toEqual(['night:same', 'day:same']);
    expect(page.total).toBe(2);
  });
  it('先跨渠道全局排序再分页，混合47单不重不漏', () => {
    const rows = Array.from({ length: 47 }, (_, i) =>
      userOrderRow(raw(String(i).padStart(2, '0')), i % 2 ? 'day' : 'night'),
    );
    const pages = [1, 2, 3].flatMap(
      (page) => userOrderPage(rows, 'all', 'all', String(page), '20').items,
    );
    expect(pages).toHaveLength(47);
    expect(new Set(pages.map((r) => r.key)).size).toBe(47);
    expect(userOrderPage(rows, 'night').total).toBe(24);
  });
  it('配送中统一包含白天履约、夜宵待接单及已送达待确认', () => {
    const rows = [
      'last-mile',
      'pending-accept',
      'delivering',
      'delivered',
      'completed',
      'pending-payment',
    ].map((s) => userOrderRow(raw(s, s), 'night'));
    expect(
      userOrderPage(rows, 'all', 'delivering')
        .items.map((r) => r.status)
        .sort(),
    ).toEqual(['delivered', 'delivering', 'last-mile', 'pending-accept']);
  });
  it('归一化保持商品、金额和夜店ID，白天支付超时口径沿用原服务常量', () => {
    const day = userOrderRow(
      {
        ...raw('d'),
        items: [
          {
            product: { id: 'p', name: '白天商品', image: '/d.png' },
            quantity: 2,
          },
        ],
      },
      'day',
    );
    expect(day.items).toEqual([
      { id: 'p', name: '白天商品', image: '/d.png', quantity: 2 },
    ]);
    expect(day.timeoutAt).toBe('2026-11-15T00:15:00.000Z');
    const night = userOrderRow(raw('n'), 'night');
    expect(night.storeId).toBe('store');
    expect(night.payableAmount).toBe(500);
  });
  it('未付款取消保留未支付事实，不能伪装实付', () => {
    expect(
      userOrderRow({ ...raw('n', 'cancelled'), paidAt: null }, 'night').paidAt,
    ).toBeNull();
    expect(
      userOrderRow({ ...raw('n'), paidAt: '2026-11-16T00:00:00.000Z' }, 'night')
        .paidAt,
    ).toBe('2026-11-16T00:00:00.000Z');
  });
  it('拒绝非法筛选', () => {
    expect(() => userOrderPage([], 'other')).toThrow();
    expect(() => userOrderPage([], 'all', 'other')).toThrow();
  });
  it('所有来源始终绑定同一当前用户，不接收客户端指定userId或按营业时段隐藏', async () => {
    const day = { orders: jest.fn().mockResolvedValue([raw('d', 'paid')]) },
      night = { myOrders: jest.fn().mockResolvedValue([raw('n')]) };
    const service = new UserOrdersService(
      day as unknown as BusinessService,
      night as unknown as NightOrderService,
      { nightOrder: { count: jest.fn().mockResolvedValue(1) } } as unknown as PrismaService,
    );
    expect((await service.list('buyer-a')).total).toBe(2);
    expect(day.orders).toHaveBeenCalledWith('buyer-a');
    expect(night.myOrders).toHaveBeenCalledWith('buyer-a');
  });
  it('单来源失败保留另一来源并标记不完整，单渠道筛选不依赖另一来源', async () => {
    const day = { orders: jest.fn().mockRejectedValue(Error('offline')) },
      night = { myOrders: jest.fn().mockResolvedValue([raw('n')]) };
    const service = new UserOrdersService(
      day as unknown as BusinessService,
      night as unknown as NightOrderService,
      { nightOrder: { count: jest.fn().mockResolvedValue(1) } } as unknown as PrismaService,
    );
    const result = await service.list('buyer');
    expect(result.errors).toEqual(['day']);
    expect(result.items).toHaveLength(1);
    day.orders.mockClear();
    expect((await service.list('buyer', 'night')).errors).toEqual([]);
    expect(day.orders).not.toHaveBeenCalled();
  });
  it('合并买家代拿订单并暴露 parcelVisible，支持按 parcel 渠道筛选与状态映射', async () => {
    const day = { orders: jest.fn().mockResolvedValue([raw('d', 'completed')]) };
    const night = { myOrders: jest.fn().mockResolvedValue([]) };
    const parcelOrders = [
      {
        id: 'p-1',
        status: 'delivered',
        issueStatus: null,
        size: 'medium',
        mode: 'room',
        stationName: '菜鸟南门驿站',
        buildingName: '西区 5 栋',
        fee: 400,
        discount: 100,
        createdAt: new Date('2026-12-08T05:00:00.000Z'),
        effectiveAt: new Date('2026-12-08T05:00:00.000Z'),
        payBy: new Date('2026-12-08T05:15:00.000Z'),
      },
    ];
    const service = new UserOrdersService(
      day as unknown as BusinessService,
      night as unknown as NightOrderService,
      {
        nightOrder: { count: jest.fn().mockResolvedValue(0) },
        parcelOrder: {
          count: jest.fn().mockResolvedValue(1),
          findMany: jest.fn().mockResolvedValue(parcelOrders),
        },
      } as unknown as PrismaService,
    );
    // 旧版小程序未传 includeParcel 时不下发 parcel 行，也不查询 parcelOrder
    const legacy = await service.list('buyer');
    expect(legacy.parcelVisible).toBe(false);
    expect(legacy.total).toBe(1);
    expect(legacy.items.every((r) => r.businessType !== 'parcel')).toBe(true);

    // 新版小程序传 includeParcel=true 时合并代拿订单
    const all = await service.list('buyer', 'all', 'all', undefined, undefined, true);
    expect(all.parcelVisible).toBe(true);
    expect(all.total).toBe(2);
    expect(all.items[0]).toMatchObject({
      key: 'parcel:p-1',
      businessType: 'parcel',
      status: 'delivering',
      statusText: '待确认收货',
      payableAmount: 300,
      deliveryText: '菜鸟南门驿站 → 西区 5 栋',
    });
    const onlyParcel = await service.list('buyer', 'parcel', 'delivering');
    expect(onlyParcel.total).toBe(1);
    expect(onlyParcel.items[0].key).toBe('parcel:p-1');
  });
});
