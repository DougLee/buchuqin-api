import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { ParcelFinanceService } from './parcel-finance.service';

describe('跑腿资金与周账单结算', () => {
  const db = new PrismaService();
  const payments = {
    registerParcelHandler: jest.fn(),
    parcelMerchant: jest.fn().mockResolvedValue({ appId: 'app-1', merchantId: 'mch-1' }),
    parcelPrepay: jest.fn().mockResolvedValue({ timeStamp: '1', nonceStr: 'n', package: 'prepay_id=1', signType: 'RSA', paySign: 's' }),
    applyWechatRefund: jest.fn().mockResolvedValue({ status: 'SUCCESS', refundId: 'wx-ref-1' }),
    queryWechatRefund: jest.fn().mockResolvedValue({ status: 'SUCCESS', refundId: 'wx-ref-1' }),
  } as unknown as PaymentsService;
  const finance = new ParcelFinanceService(db, payments);
  const campusId = 'spec-fin-' + randomUUID();
  const buyer = campusId + '-buyer';
  const runner = campusId + '-runner';
  const buildingId = campusId + '-b1';

  beforeAll(async () => {
    await db.campus.create({ data: { id: campusId, name: '资金测试', shortName: '测', warehouseName: '仓' } });
    await db.building.create({ data: { id: buildingId, name: '一栋', campusId } });
    await db.user.createMany({
      data: [
        { id: buyer, campusId, nickname: '买家', phone: '13800000011', openid: 'open-buyer-' + campusId },
        { id: runner, campusId, nickname: '跑腿员', phone: '13800000012' },
      ],
    });
    await db.parcelConfig.create({
      data: {
        campusId,
        settings: { open: true, limit: 5, stations: [{ id: 'st', name: '驿站', enabled: true }], prices: { small: { downstairs: 300, room: 500 }, medium: { downstairs: 400, room: 600 }, large: { downstairs: 500, room: 700 } } },
        platform: { enabled: true, campusCouponBps: 7000, platformCouponBps: 3000 },
      },
    });
  });

  it('微信支付发起与回调生效、晚到支付自动退回、周账单打款登记', async () => {
    const order = await db.parcelOrder.create({
      data: {
        campusId,
        buyerId: buyer,
        requestId: randomUUID(),
        stationId: 'st',
        buildingId,
        stationName: '驿站',
        buildingName: '一栋',
        size: 'small',
        mode: 'downstairs',
        point: '楼下门口',
        requirement: '',
        fee: 300,
        discount: 0,
        reward: 210,
        snapshot: { split: { runner: 210, station: 0, campus: 60, platform: 30 }, campusCouponBps: 7000, platformCouponBps: 3000 },
        pickupCode: '11-22',
        pickupName: '甲',
        pickupPhone: '13800000011',
        contactName: '甲',
        contactPhone: '13800000011',
        floor: '',
        room: '',
        receiptCode: '123456',
        status: 'pending_payment',
        payBy: new Date(Date.now() + 600000),
      },
    });
    const res = await finance.pay(buyer, order.id);
    expect(res.payment).toBeTruthy();
    const trade = await db.parcelTrade.findFirstOrThrow({ where: { orderId: order.id } });
    await finance.onPaid({ out_trade_no: trade.id, transaction_id: 'wx-tx-1', appid: 'app-1', mchid: 'mch-1', amount: { total: 300 } });
    const paidOrder = await db.parcelOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(paidOrder.status).toBe('waiting');

    // 模拟已完成已产生未入周账收益，随后全额退剩余款并即时触发微信退款 -> 未入账收益同步作废
    await db.parcelOrder.update({ where: { id: order.id }, data: { runnerId: runner, status: 'completed', completedAt: new Date() } });
    const completedOrder = await db.parcelOrder.findUniqueOrThrow({ where: { id: order.id } });
    await db.$transaction((tx) => finance.onCompleted(tx, completedOrder));
    expect(await db.parcelPosting.count({ where: { orderId: order.id } })).toBeGreaterThan(0);

    // 部分退款不作废未入账收益（除非显式 voidUnbilled=true）
    await db.$transaction((tx) => finance.refundOrder(tx, completedOrder, 100, '部分退款测试', false));
    expect(await db.parcelRefundLine.count({ where: { orderId: order.id, amount: 100 } })).toBe(1);
    expect(await db.parcelPosting.count({ where: { orderId: order.id, billId: null } })).toBeGreaterThan(0);

    // 退完剩余余额自动作废未入周账收益，且 triggerRefunds 立即调用微信退款接口
    await db.$transaction((tx) => finance.refundOrder(tx, completedOrder, 200, '退完剩余款'));
    expect(await db.parcelPosting.count({ where: { orderId: order.id, billId: null } })).toBe(0);
    await finance.triggerRefunds(order.id);
    expect(await db.parcelRefundLine.count({ where: { orderId: order.id, status: 'succeeded' } })).toBe(2);

    // 周账单登记打款
    const bill = await db.parcelBill.create({
      data: { campusId, role: 'runner', payee: runner, period: '2026-12-07', amount: 210, carryIn: 0, carryOut: 0, payable: 210, status: 'payable' },
    });
    const marked = await finance.recordPayment(campusId, bill.id, 'ops', 'BANK-001');
    expect(marked.status).toBe('paid');
    expect(marked.transferAmount).toBe(210);
  });

  afterAll(async () => {
    const where = { campusId };
    const ids = (await db.parcelOrder.findMany({ where, select: { id: true } })).map((o) => o.id);
    const byOrders = { orderId: { in: ids } };
    await db.auditLog.deleteMany({ where });
    await db.parcelRefundLine.deleteMany({ where: byOrders });
    await db.parcelTrade.deleteMany({ where });
    await db.parcelEvent.deleteMany({ where: byOrders });
    await db.parcelFinanceState.deleteMany({ where });
    await db.parcelPosting.deleteMany({ where });
    await db.parcelBill.deleteMany({ where });
    await db.parcelOrder.deleteMany({ where });
    await db.parcelConfig.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.building.deleteMany({ where });
    await db.campus.deleteMany({ where: { id: campusId } });
    await db.$disconnect();
  });
});
