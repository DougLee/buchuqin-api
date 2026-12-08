import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { PaymentsService, WechatTrade } from '../payments/payments.service';
import { ParcelFinanceService } from './parcel-finance.service';
import { ParcelConfigService } from './parcel-config.service';
import { ParcelOrdersService } from './parcel-orders.service';
import { ParcelTimeoutService } from './parcel-timeout.service';
import { ParcelAdminService } from './parcel-admin.service';

describe('代拿资金、两笔微信交易和四方结算', () => {
  jest.setTimeout(90000);
  const db = new PrismaService();
  const campusId = 'spec-parcel-fin-' + randomUUID();
  const buyerId = campusId + '-buyer',
    runnerId = campusId + '-runner';
  const gateway = {
    registerParcelHandler: jest.fn(),
    parcelMerchant: jest.fn().mockResolvedValue({
      appId: 'app',
      merchantId: 'merchant',
    }),
    parcelPrepay: jest.fn().mockResolvedValue({ package: 'prepay_id=test' }),
    parcelTradeState: jest.fn(),
    closeWechatOrder: jest.fn(),
    queryWechatRefund: jest.fn(),
    applyWechatRefund: jest.fn(),
  };
  const f = new ParcelFinanceService(db, gateway as unknown as PaymentsService);
  const config = new ParcelConfigService(db);
  const orders = new ParcelOrdersService(db, config, f);
  const admin = new ParcelAdminService(db, orders, config, f);
  const platform = {
    enabled: true,
    campusCouponBps: 7000,
    platformCouponBps: 3000,
  };
  const split = { runner: 600, station: 100, campus: 200, platform: 100 };
  const seed = (extra: Partial<Prisma.ParcelOrderCreateInput> = {}) =>
    db.parcelOrder.create({
      data: {
        buyerId,
        requestId: randomUUID(),
        campusId,
        stationId: 'station',
        buildingId: 'building',
        stationName: '驿站',
        buildingName: '楼栋',
        size: 'small',
        mode: 'downstairs',
        point: '楼下',
        requirement: '',
        fee: 1000,
        discount: 0,
        reward: 600,
        snapshot: {
          split,
          stationPayee: campusId + '-station',
          campusCouponBps: 7000,
          platformCouponBps: 3000,
        },
        pickupCode: 'code',
        pickupName: '',
        pickupPhone: '',
        contactName: '测试',
        contactPhone: '',
        floor: '',
        room: '',
        receiptCode: '123456',
        status: 'pending_payment',
        payBy: new Date(Date.now() + 900000),
        ...extra,
      },
    });
  const paid = (id: string, amount: number): WechatTrade => ({
    out_trade_no: id,
    transaction_id: 'tx-' + id,
    success_time: new Date().toISOString(),
    trade_state: 'SUCCESS',
    appid: 'app',
    mchid: 'merchant',
    amount: { currency: 'CNY', total: amount },
  });
  const tx = <T>(cb: (client: Prisma.TransactionClient) => Promise<T>) =>
    db.$transaction(cb, { timeout: 30000 });
  beforeAll(async () => {
    await db.campus.create({
      data: {
        id: campusId,
        name: campusId,
        shortName: '测试',
        warehouseName: '测',
      },
    });
    await db.user.create({
      data: {
        id: buyerId,
        campusId,
        nickname: '测试',
        phone: '',
        openid: buyerId,
      },
    });
    await db.user.create({
      data: { id: runnerId, campusId, nickname: '代拿测试', phone: '' },
    });
    await db.parcelConfig.create({
      data: {
        campusId,
        platform,
        settings: {
          openAt: '00:00',
          closeAt: '00:00',
          tips: [100, 200],
          stations: [
            {
              id: 'station',
              enabled: true,
              openAt: '00:00',
              closeAt: '00:00',
              cutoffAt: '23:59',
            },
          ],
          buildings: [{ id: 'building', downstairs: true, room: true }],
        },
      },
    });
  });

  afterAll(async () => {
    try {
      const orders = await db.parcelOrder.findMany({
        where: { campusId },
        select: { id: true },
      });
      const orderFilter = { orderId: { in: orders.map((o) => o.id) } };
      await db.auditLog.deleteMany({ where: { campusId } });
      await db.parcelEvent.deleteMany({ where: orderFilter });
      await db.auditLog.deleteMany({ where: { campusId } });
      await db.parcelPosting.deleteMany({ where: { campusId } });
      await db.parcelBill.deleteMany({ where: { campusId } });
      await db.parcelPayeeBalance.deleteMany({ where: { campusId } });
      await db.parcelRefundLine.deleteMany({ where: orderFilter });
      await db.parcelTrade.deleteMany({ where: { campusId } });
      await db.parcelVoucher.deleteMany({ where: { campusId } });
      await db.parcelCouponTemplate.deleteMany({ where: { campusId } });
      await db.parcelFinanceState.deleteMany({ where: { campusId } });
      await db.parcelOrder.deleteMany({ where: { campusId } });
      await db.parcelConfig.deleteMany({ where: { campusId } });
      await db.notification.deleteMany({
        where: { userId: { in: [runnerId, buyerId] } },
      });
      await db.user.deleteMany({ where: { id: { in: [buyerId, runnerId] } } });
      await db.campus.deleteMany({ where: { id: campusId } });
    } finally {
      await db.$disconnect();
    }
  });

  it('公开与定向发放共用限额；领券快照不变，零元单全退退券仅一次', async () => {
    const template = await f.createCoupon(campusId, {
      name: '测试券',
      amount: 1000,
      minSpend: 0,
      stock: 4,
      perUser: 1,
      public: true,
      startsAt: new Date(Date.now() - 60000).toISOString(),
      endsAt: new Date(Date.now() + 86400000).toISOString(),
    });
    const results = await Promise.allSettled([
      f.claim(buyerId, campusId, template.id),
      f.issueCoupon(campusId, template.id, buyerId),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const voucher = await db.parcelVoucher.findFirstOrThrow({
      where: { templateId: template.id },
    });
    await f.stopCoupon(campusId, template.id);
    const q = await f.couponQuote(db, campusId, buyerId, voucher.id, 1000);
    expect(q).toEqual({
      discount: 1000,
      campusCouponBps: 7000,
      platformCouponBps: 3000,
    });
    const o = await seed({
      discount: 1000,
      couponId: voucher.id,
      status: 'completed',
      runnerId,
      completedAt: new Date(),
    });
    await tx(async (t) => {
      await f.lockCoupon(t, o);
      await f.activateCoupon(t, o);
      await f.onCompleted(t, o);
    });
    let state = await db.parcelFinanceState.findUniqueOrThrow({
      where: { orderId: o.id },
    });
    expect(state.targets).toEqual({
      runner: 600,
      station: 100,
      campus: -500,
      platform: -200,
    });
    await tx((t) =>
      f.aftersale(t, o, { amount: 0, full: true, reason: '核实服务问题' }),
    );
    state = await db.parcelFinanceState.findUniqueOrThrow({
      where: { orderId: o.id },
    });
    expect(state.targets).toEqual({
      runner: 0,
      station: 0,
      campus: 0,
      platform: 0,
    });
    expect(await db.parcelRefundLine.count({ where: { orderId: o.id } })).toBe(
      0,
    );
    expect(
      (await db.parcelVoucher.findUniqueOrThrow({ where: { id: voucher.id } }))
        .status,
    ).toBe('available');
  });

  const financeTrade = (
    orderId: string,
    status: 'paid' | 'pending',
    expiresAt = new Date(),
  ) =>
    db.parcelTrade.create({
      data: {
        id: 'PFT' + randomUUID(),
        orderId,
        campusId,
        kind: 'base',
        status,
        amount: 1000,
        merchantId: 'merchant',
        appId: 'app',
        expiresAt,
        nextCheckAt: new Date(0),
      },
    });

  it('超时关单先查原商户，支付中的券继续锁定，查实截止前到账沿用微信生效时间', async () => {
    const timeout = new ParcelTimeoutService(
      db,
      new ParcelOrdersService(db, new ParcelConfigService(db), f),
    );
    const deadline = new Date(Date.now() - 120000);
    const template = await f.createCoupon(campusId, {
      name: '核对支付保留券',
      amount: 100,
      minSpend: 0,
      stock: 1,
      perUser: 1,
      public: true,
      startsAt: new Date(Date.now() - 86400000).toISOString(),
      endsAt: new Date(Date.now() + 86400000).toISOString(),
    });
    const voucher = await f.claim(buyerId, campusId, template.id);
    const o = await seed({
      payBy: deadline,
      fee: 1100,
      discount: 100,
      couponId: voucher.id,
    });
    await f.lockCoupon(db, o);
    const t = await financeTrade(o.id, 'pending', deadline);
    gateway.parcelTradeState.mockResolvedValueOnce({
      trade_state: 'USERPAYING',
    });
    await timeout.sweep(campusId);
    expect(
      (await db.parcelOrder.findUniqueOrThrow({ where: { id: o.id } })).status,
    ).toBe('pending_payment');
    expect(
      (await db.parcelVoucher.findUniqueOrThrow({ where: { id: voucher.id } }))
        .status,
    ).toBe('locked');
    await db.parcelTrade.update({
      where: { id: t.id },
      data: { nextCheckAt: new Date(0) },
    });
    const successAt = new Date(+deadline - 1000);
    const receipt = {
      ...paid(t.id, 1000),
      success_time: successAt.toISOString(),
    };
    gateway.parcelTradeState
      .mockResolvedValueOnce({ trade_state: 'NOTPAY' })
      .mockResolvedValueOnce(receipt);
    await timeout.sweep(campusId);
    expect(gateway.closeWechatOrder).toHaveBeenCalledWith({
      orderNo: t.id,
      campusId,
      expectedMerchantId: 'merchant',
    });
    await f.onPaid(receipt);
    expect(
      await db.parcelOrder.findUniqueOrThrow({ where: { id: o.id } }),
    ).toMatchObject({
      status: 'waiting',
      effectiveAt: successAt,
      acceptBy: new Date(+successAt + 3600000),
    });
    expect(
      (await db.parcelVoucher.findUniqueOrThrow({ where: { id: voucher.id } }))
        .status,
    ).toBe('used');
    expect(
      await db.parcelEvent.count({ where: { orderId: o.id, kind: 'paid' } }),
    ).toBe(1);
    expect(await db.parcelRefundLine.count({ where: { orderId: o.id } })).toBe(
      0,
    );
  });

  it('真实支付在截止后则退回，网关超时先保留订单，明确未付才关闭', async () => {
    const timeout = new ParcelTimeoutService(
      db,
      new ParcelOrdersService(db, new ParcelConfigService(db), f),
    );
    const deadline = new Date(Date.now() - 120000);
    const o = await seed({ payBy: deadline });
    const t = await financeTrade(o.id, 'pending', deadline);
    await expect(
      f.onPaid({ ...paid(t.id, 1000), success_time: undefined }),
    ).rejects.toThrow('成功时间');
    await f.onPaid({
      ...paid(t.id, 1000),
      success_time: new Date(+deadline + 1000).toISOString(),
    });
    expect(
      (await db.parcelOrder.findUniqueOrThrow({ where: { id: o.id } })).status,
    ).toBe('closed');
    expect(
      (await db.parcelRefundLine.findFirstOrThrow({ where: { orderId: o.id } }))
        .amount,
    ).toBe(1000);
    const pending = await seed({ payBy: deadline });
    const original = await financeTrade(pending.id, 'pending', deadline);
    gateway.parcelTradeState.mockRejectedValueOnce(
      new Error('offline timeout'),
    );
    await timeout.sweep(campusId);
    expect(
      (await db.parcelOrder.findUniqueOrThrow({ where: { id: pending.id } }))
        .status,
    ).toBe('pending_payment');
    await db.parcelTrade.update({
      where: { id: original.id },
      data: { nextCheckAt: new Date(0) },
    });
    gateway.parcelTradeState.mockResolvedValueOnce({ trade_state: 'CLOSED' });
    await timeout.sweep(campusId);
    expect(
      (await db.parcelOrder.findUniqueOrThrow({ where: { id: pending.id } }))
        .status,
    ).toBe('closed');
  });

  it('仅允许原商户已核实 CLOSED 的退款重办；并发重办、旧通知和新号成功均幂等', async () => {
    const order = await seed({
      status: 'completed',
      runnerId,
      completedAt: new Date(),
    });
    await financeTrade(order.id, 'paid');
    await tx((client) => f.onCompleted(client, order));
    await tx((client) =>
      f.aftersale(client, order, {
        amount: 200,
        payer: 'platform',
        reason: '核定退二元',
      }),
    );
    const line = await db.parcelRefundLine.findFirstOrThrow({
      where: { orderId: order.id },
    });
    const oldId = 'gw-old-' + line.id;
    gateway.applyWechatRefund.mockResolvedValueOnce({
      status: 'ABNORMAL',
      refundId: oldId,
    });
    await f['reconcileRefund'](line.id);
    const retry = () =>
      f.retryClosedRefund(
        campusId,
        order.id,
        line.id,
        'finance',
        line.id,
        '核对原商户',
      );
    gateway.queryWechatRefund.mockResolvedValueOnce({
      status: 'ABNORMAL',
      refundId: oldId,
    });
    await expect(retry()).rejects.toThrow('尚未确认');
    gateway.queryWechatRefund.mockResolvedValueOnce({ status: 'NOTFOUND' });
    await expect(retry()).rejects.toThrow('尚未确认');
    gateway.queryWechatRefund.mockResolvedValue({
      status: 'CLOSED',
      refundId: oldId,
    });
    const approvals = await Promise.allSettled([retry(), retry()]);
    expect(
      approvals.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const renewed = await db.parcelRefundLine.findUniqueOrThrow({
      where: { id: line.id },
    });
    expect(renewed.amount).toBe(200);
    expect(renewed.merchantRefundNo).toMatch(/^PFR/);
    expect(renewed.merchantRefundNo).not.toBe(line.id);
    const calls = gateway.queryWechatRefund.mock.calls.length;
    await f['onRefundNotice'](line.id);
    expect(gateway.queryWechatRefund.mock.calls.length).toBe(calls);
    const newId = 'gw-new-' + line.id;
    gateway.applyWechatRefund.mockResolvedValueOnce({
      status: 'PROCESSING',
      refundId: newId,
    });
    await f['reconcileRefund'](line.id);
    expect(gateway.applyWechatRefund).toHaveBeenLastCalledWith(
      renewed.tradeId,
      1000,
      200,
      renewed.merchantRefundNo,
      '核定退二元',
      campusId,
      'merchant',
    );
    gateway.queryWechatRefund.mockResolvedValue({
      status: 'SUCCESS',
      refundId: newId,
    });
    await Promise.all([
      f['onRefundNotice'](renewed.merchantRefundNo!),
      f['onRefundNotice'](renewed.merchantRefundNo!),
    ]);
    expect(
      (await db.parcelRefundLine.findUniqueOrThrow({ where: { id: line.id } }))
        .status,
    ).toBe('succeeded');
    expect(
      await db.notification.count({
        where: { orderId: order.id, type: 'refund' },
      }),
    ).toBe(1);
    expect(
      (
        await db.parcelFinanceState.findUniqueOrThrow({
          where: { orderId: order.id },
        })
      ).review,
    ).toBeNull();
    expect(
      await db.parcelEvent.count({
        where: { orderId: order.id, kind: 'retry-refund', actorId: 'finance' },
      }),
    ).toBe(1);
    expect(
      await db.auditLog.count({
        where: { entityId: line.id, action: 'parcel.refund.retry' },
      }),
    ).toBe(1);
    expect(
      await db.parcelRefundLine.count({ where: { orderId: order.id } }),
    ).toBe(1);
    gateway.queryWechatRefund.mockReset();
  });

  it('退款状态核对保留同一订单已有的履约待核原因', async () => {
    const order = await seed({
      status: 'completed',
      runnerId,
      completedAt: new Date(),
    });
    await financeTrade(order.id, 'paid');
    await tx((client) => f.onCompleted(client, order));
    await tx((client) =>
      f.aftersale(client, order, {
        amount: 200,
        payer: 'platform',
        reason: '核定退款',
      }),
    );
    await tx((client) => f.hold(client, order, '收件人反馈破损'));
    const line = await db.parcelRefundLine.findFirstOrThrow({
      where: { orderId: order.id },
    });
    const refundId = 'gw-' + line.id;
    gateway.applyWechatRefund.mockResolvedValueOnce({
      status: 'ABNORMAL',
      refundId,
    });
    await f['reconcileRefund'](line.id);
    gateway.queryWechatRefund.mockResolvedValueOnce({
      status: 'SUCCESS',
      refundId,
    });
    await f['onRefundNotice'](line.id);
    expect(
      (await db.parcelRefundLine.findUniqueOrThrow({ where: { id: line.id } }))
        .status,
    ).toBe('succeeded');
    expect(
      (
        await db.parcelFinanceState.findUniqueOrThrow({
          where: { orderId: order.id },
        })
      ).review,
    ).toBe('履约异常：收件人反馈破损');
  });

  it('有50条阻塞差额时独立退款仍可被首批调度，前序成功才放行下一条', async () => {
    const firstOrder = await seed(),
      otherOrder = await seed();
    const prior = await financeTrade(firstOrder.id, 'paid'),
      other = await financeTrade(otherOrder.id, 'paid');
    const threshold = new Date('2002-01-02T00:00:00Z');
    const blocked = Array.from({ length: 51 }, (_, i) => ({
      id: randomUUID(),
      orderId: firstOrder.id,
      tradeId: prior.id,
      amount: 1,
      cumulative: i + 1,
      reason: '隔离调度',
      status: i === 0 ? 'failed' : 'requested',
      nextCheckAt: new Date(i === 0 ? +threshold + 60000 : +threshold - 60000),
    }));
    const ready = {
      id: randomUUID(),
      orderId: otherOrder.id,
      tradeId: other.id,
      amount: 1,
      cumulative: 1,
      reason: '独立退款',
      nextCheckAt: threshold,
    };
    await db.parcelRefundLine.createMany({ data: [...blocked, ready] });
    const selected = await f['dueRefunds'](threshold);
    expect(selected.map((row) => row.id)).toContain(ready.id);
    expect(selected.some((row) => blocked.some((b) => b.id === row.id))).toBe(
      false,
    );
    gateway.applyWechatRefund.mockResolvedValueOnce({
      status: 'SUCCESS',
      refundId: 'gw-independent',
    });
    await f['reconcileRefund'](ready.id);
    expect(
      (await db.parcelRefundLine.findUniqueOrThrow({ where: { id: ready.id } }))
        .status,
    ).toBe('succeeded');
    await db.parcelRefundLine.update({
      where: { id: blocked[0].id },
      data: { status: 'succeeded' },
    });
    const next = await f['dueRefunds'](threshold);
    expect(next.filter((row) => blocked.some((b) => b.id === row.id))).toEqual([
      { id: blocked[1].id },
    ]);
  });

  it('以原交易核对生效，抢单在先时加价迟到退回，重复通知幂等', async () => {
    const o = await seed();
    await f.pay(buyerId, o.id);
    const base = await db.parcelTrade.findFirstOrThrow({
      where: { orderId: o.id, kind: 'base' },
    });
    await expect(f.onPaid(paid(base.id, 999))).rejects.toThrow('金额或商户');
    await Promise.all([
      f.onPaid(paid(base.id, 1000)),
      f.onPaid(paid(base.id, 1000)),
    ]);
    expect(
      (await db.parcelOrder.findUniqueOrThrow({ where: { id: o.id } })).status,
    ).toBe('waiting');
    const cutoff = new Date(Date.now() + 180000);
    await db.parcelOrder.update({
      where: { id: o.id },
      data: { effectiveAt: new Date(Date.now() - 660000), acceptBy: cutoff },
    });
    await f.pay(buyerId, o.id, 200);
    const tip = await db.parcelTrade.findFirstOrThrow({
      where: { orderId: o.id, kind: 'tip' },
    });
    await db.parcelOrder.update({
      where: { id: o.id },
      data: { status: 'accepted', runnerId },
    });
    await Promise.all([
      f.onPaid(paid(tip.id, 200)),
      f.onPaid(paid(tip.id, 200)),
    ]);
    const after = await db.parcelOrder.findUniqueOrThrow({
      where: { id: o.id },
    });
    expect(after.tip).toBe(0);
    expect(after.acceptBy?.getTime()).toBe(cutoff.getTime());
    const refund = await db.parcelRefundLine.findFirstOrThrow({
      where: { tradeId: tip.id },
    });
    expect(refund.amount).toBe(200);
    gateway.applyWechatRefund.mockRejectedValueOnce(new Error('未知'));
    await f['reconcileRefund'](refund.id);
    expect(
      (
        await db.parcelRefundLine.findUniqueOrThrow({
          where: { id: refund.id },
        })
      ).status,
    ).toBe('unknown');
    gateway.queryWechatRefund.mockResolvedValueOnce({
      status: 'SUCCESS',
      refundId: 'gw-' + refund.id,
    });
    await f['reconcileRefund'](refund.id, true);
    expect(
      (
        await db.parcelRefundLine.findUniqueOrThrow({
          where: { id: refund.id },
        })
      ).status,
    ).toBe('succeeded');
    expect(await db.parcelRefundLine.count({ where: { orderId: o.id } })).toBe(
      1,
    );
  });

  async function downgraded(tip = 0) {
    const old = await seed({
      mode: 'room',
      discount: 500,
      tip,
      runnerId,
      status: 'delivering',
    });
    const baseId = randomUUID(),
      tipId = randomUUID();
    for (const [kind, amount, id] of [
      ['base', 500, baseId],
      ['tip', tip, tipId],
    ] as const) {
      if (amount)
        await db.parcelTrade.create({
          data: {
            id,
            orderId: old.id,
            campusId,
            kind,
            amount,
            status: 'paid',
            merchantId: 'm',
            appId: 'a',
            expiresAt: new Date(),
          },
        });
    }
    const next = await db.parcelOrder.update({
      where: { id: old.id },
      data: {
        mode: 'downstairs',
        fee: 600,
        reward: 400,
        snapshot: {
          split: { runner: 400, station: 50, campus: 100, platform: 50 },
          stationPayee: campusId + '-station',
          campusCouponBps: 7000,
          platformCouponBps: 3000,
        },
      },
    });
    await tx((t) => f.onDowngrade(t, old, next));
    const first = await db.parcelRefundLine.findFirstOrThrow({
      where: { tradeId: baseId },
    });
    expect(first.amount).toBe(400);
    gateway.applyWechatRefund.mockResolvedValueOnce({
      status: 'SUCCESS',
      refundId: 'gw-' + first.id,
    });
    await f['reconcileRefund'](first.id);
    return { order: next, baseId, tipId };
  }

  it('降级已退4元后消费者原因终止，按剩余1元核给代拿3元、平台补2元', async () => {
    const { order } = await downgraded();
    const closed = await db.parcelOrder.update({
      where: { id: order.id },
      data: { status: 'closed', closedAt: new Date() },
    });
    for (let i = 0; i < 2; i++)
      await tx((t) =>
        f.onClosed(t, closed, {
          cause: 'consumer',
          runnerAmount: 300,
          reason: '已取件且无法继续交付',
        }),
      );
    const state = await db.parcelFinanceState.findUniqueOrThrow({
      where: { orderId: order.id },
    });
    expect(state.targets).toEqual({
      runner: 300,
      station: 0,
      campus: 0,
      platform: -200,
    });
    expect(state.requestedRefund).toBe(400);
    expect(state.returnVoucher).toBe(false);
    expect([state.campusCost, state.platformCost]).toEqual([0, 0]);
    expect(
      await db.parcelRefundLine.count({ where: { orderId: order.id } }),
    ).toBe(1);
  });

  it('降级后另有有效加价，终止分笔核定只能分配既定累计退款', async () => {
    const { order, baseId, tipId } = await downgraded(200);
    const closed = await db.parcelOrder.update({
      where: { id: order.id },
      data: { status: 'closed', closedAt: new Date() },
    });
    await tx((t) =>
      f.onClosed(t, closed, {
        cause: 'consumer',
        runnerAmount: 200,
        reason: '消费者原因终止',
      }),
    );
    let state = await db.parcelFinanceState.findUniqueOrThrow({
      where: { orderId: order.id },
    });
    expect(state.review).toContain('两笔交易');
    await expect(
      tx((t) =>
        f.aftersale(t, closed, {
          amount: 400,
          reason: '分笔核对',
          allocations: { base: 400, tip: 0 },
        }),
      ),
    ).rejects.toThrow('累计退款不符');
    await tx((t) =>
      f.aftersale(t, closed, {
        amount: 500,
        reason: '分笔核对',
        allocations: { base: 400, tip: 100 },
      }),
    );
    state = await db.parcelFinanceState.findUniqueOrThrow({
      where: { orderId: order.id },
    });
    expect(state.targets).toEqual({
      runner: 200,
      station: 0,
      campus: 0,
      platform: 0,
    });
    expect(state.review).toBe(null);
    expect(state.requestedRefund).toBe(500);
    await expect(
      tx((t) =>
        f.aftersale(t, closed, {
          amount: 500,
          reason: '原分配重试',
          allocations: { base: 400, tip: 100 },
        }),
      ),
    ).resolves.toMatchObject({ unchanged: true });
    await expect(
      tx((t) =>
        f.aftersale(t, closed, {
          amount: 500,
          reason: '试图重写原分配',
          allocations: { base: 350, tip: 150 },
        }),
      ),
    ).rejects.toThrow('不能重写');
    expect(
      await db.parcelRefundLine.count({ where: { tradeId: baseId } }),
    ).toBe(1);
    expect(
      (
        await db.parcelRefundLine.findFirstOrThrow({
          where: { tradeId: tipId },
        })
      ).amount,
    ).toBe(100);
  });

  it('降级保留有效加价，完成后按两笔交易的累计额部分退、再全退只补差额', async () => {
    const { order, baseId, tipId } = await downgraded(200);
    const complete = await db.parcelOrder.update({
      where: { id: order.id },
      data: { status: 'completed', completedAt: new Date() },
    });
    await tx((t) => f.onCompleted(t, complete));
    let state = await db.parcelFinanceState.findUniqueOrThrow({
      where: { orderId: order.id },
    });
    expect(state.targets).toEqual({
      runner: 600,
      station: 50,
      campus: -250,
      platform: -100,
    });
    await tx((t) =>
      f.aftersale(t, complete, {
        amount: 550,
        payer: 'platform',
        reason: '已核定分笔部分退款',
        allocations: { base: 450, tip: 100 },
      }),
    );
    state = await db.parcelFinanceState.findUniqueOrThrow({
      where: { orderId: order.id },
    });
    expect(state.targets).toEqual({
      runner: 600,
      station: 50,
      campus: -250,
      platform: -250,
    });
    expect(state.requestedRefund).toBe(550);
    await tx((t) =>
      f.aftersale(t, complete, { amount: 700, full: true, reason: '最终全退' }),
    );
    for (const [id, expected] of [
      [baseId, [400, 50, 50]],
      [tipId, [100, 100]],
    ] as const) {
      const lines = await db.parcelRefundLine.findMany({
        where: { tradeId: id },
        orderBy: { cumulative: 'asc' },
      });
      expect(lines.map((r) => r.amount)).toEqual(expected);
    }
    state = await db.parcelFinanceState.findUniqueOrThrow({
      where: { orderId: order.id },
    });
    expect(state.requestedRefund).toBe(700);
    expect(state.targets).toEqual({
      runner: 0,
      station: 0,
      campus: 0,
      platform: 0,
    });
  });

  it('已付两笔时冻结待核部分退；明确分笔后只追加全退差额', async () => {
    const o = await seed({
      fee: 1000,
      tip: 200,
      runnerId,
      status: 'completed',
      completedAt: new Date(),
    });
    for (const [kind, amount] of [
      ['base', 1000],
      ['tip', 200],
    ] as const) {
      await db.parcelTrade.create({
        data: {
          id: randomUUID(),
          orderId: o.id,
          campusId,
          kind,
          amount,
          status: 'paid',
          merchantId: 'm',
          appId: 'a',
          expiresAt: new Date(),
        },
      });
    }
    await tx((t) => f.onCompleted(t, o));
    const pending = await admin.action(campusId, o.id, 'ops', {
      action: 'refund',
      amount: 300,
      payer: 'platform',
      reason: '先核定总额',
    });
    expect(pending.issueStatus).toBe('open');
    expect(pending.finance?.pendingAllocation).toBe(300);
    expect(pending.events.map((e) => e.kind)).toContain(
      'refund-allocation-pending',
    );
    expect((await admin.list(campusId, { issue: 'open', q: o.id })).total).toBe(
      1,
    );
    await expect(
      admin.action(campusId, o.id, 'ops', {
        action: 'resolve',
        reason: '分配未核',
      }),
    ).rejects.toThrow('先核定');
    await expect(
      admin.action(campusId, o.id, 'ops', {
        action: 'refund',
        amount: 0,
        payer: 'platform',
        reason: '重复提交',
      }),
    ).rejects.toThrow('不能低于');
    expect(
      (
        await db.parcelFinanceState.findUniqueOrThrow({
          where: { orderId: o.id },
        })
      ).review,
    ).toContain('两笔');
    expect(await db.parcelRefundLine.count({ where: { orderId: o.id } })).toBe(
      0,
    );
    const allocated = await admin.action(campusId, o.id, 'ops', {
      action: 'refund',
      amount: 300,
      payer: 'platform',
      reason: '已核对分笔',
      allocations: { base: 250, tip: 50 },
    });
    expect(allocated.issueStatus).toBe('resolved');
    expect(allocated.finance?.pendingAllocation).toBeNull();
    expect(allocated.refunds).toHaveLength(2);
    expect((await admin.list(campusId, { issue: 'open', q: o.id })).total).toBe(
      0,
    );
    await tx((t) =>
      f.aftersale(t, o, { amount: 1200, full: true, reason: '追加全退' }),
    );
    const all = await db.parcelRefundLine.findMany({
      where: { orderId: o.id },
    });
    expect(all.map((r) => r.amount).sort((a, b) => a - b)).toEqual([
      50, 150, 250, 750,
    ]);
    expect(all.reduce((sum, r) => sum + r.amount, 0)).toBe(1200);
  });
  async function twoPaymentOrder() {
    const order = await seed({
      tip: 200,
      status: 'completed',
      runnerId,
      completedAt: new Date(),
    });
    await financeTrade(order.id, 'paid');
    await db.parcelTrade.create({
      data: {
        id: randomUUID(),
        orderId: order.id,
        campusId,
        kind: 'tip',
        status: 'paid',
        amount: 200,
        merchantId: 'merchant',
        appId: 'app',
        expiresAt: new Date(),
      },
    });
    await tx((client) => f.onCompleted(client, order));
    return order;
  }

  it('重放旧退款或首次请求零元部分退均不会关掉后来独立反馈；部分转服务全退仍调账', async () => {
    const order = await seed({
      status: 'completed',
      runnerId,
      completedAt: new Date(),
    });
    await financeTrade(order.id, 'paid');
    await tx((client) => f.onCompleted(client, order));
    const refund = (amount: number, extras: Record<string, unknown> = {}) =>
      admin.action(campusId, order.id, 'ops', {
        action: 'refund',
        amount,
        payer: 'platform',
        reason: '核实退款',
        ...extras,
      });
    await orders.mutate(campusId, buyerId, order.id, 'report', {
      reason: '实物问题一',
    });
    expect((await refund(0)).issueStatus).toBe('open');
    expect(
      await db.parcelEvent.count({
        where: { orderId: order.id, kind: 'refund' },
      }),
    ).toBe(0);
    const partial = await refund(1000, { goodwill: true });
    expect(partial.finance?.targets).toMatchObject({
      runner: 600,
      platform: -900,
    });
    const line = partial.refunds[0];
    gateway.applyWechatRefund.mockResolvedValueOnce({
      status: 'SUCCESS',
      refundId: 'gw-' + line.id,
    });
    await f['reconcileRefund'](line.id);
    await orders.mutate(campusId, buyerId, order.id, 'report', {
      reason: '新反馈：外包装破损',
    });
    const repost = await refund(1000, { goodwill: true });
    expect(repost.issueStatus).toBe('open');
    expect(repost.finance?.review).toContain('外包装破损');
    expect(
      repost.events.filter((event) => event.kind === 'refund'),
    ).toHaveLength(1);
    expect(repost.refunds).toHaveLength(1);
    const full = await refund(1000, { full: true });
    expect(full.finance?.targets).toEqual({
      runner: 0,
      station: 0,
      campus: 0,
      platform: 0,
    });
    expect(full.finance?.returnVoucher).toBe(true);
    expect(full.refunds).toHaveLength(1);
    await orders.mutate(campusId, buyerId, order.id, 'report', {
      reason: '全退之后的新反馈',
    });
    expect((await refund(1000, { full: true })).issueStatus).toBe('open');
  });

  it('待分配保留首次核定承担方；后来履约反馈在补分配及微信退款后继续冻结', async () => {
    const order = await twoPaymentOrder();
    const action = (body: Record<string, unknown>) =>
      admin.action(campusId, order.id, 'ops', {
        action: 'refund',
        amount: 300,
        reason: '按核定补分配',
        ...body,
      });
    const initial = await action({ payer: 'runner' });
    expect(initial.finance).toMatchObject({
      pendingRefundPayer: 'runner',
      pendingRefundGoodwill: false,
      pendingIndependentIssue: false,
    });
    await orders.mutate(campusId, buyerId, order.id, 'report', {
      reason: '新反馈：包裹损坏',
    });
    const args = { allocations: { base: 200, tip: 100 } };
    await expect(action({ ...args, payer: 'platform' })).rejects.toThrow(
      '原核定',
    );
    await expect(action({ ...args, goodwill: true })).rejects.toThrow('原核定');
    const repeat = await action({ payer: 'runner' });
    expect(repeat.issueReason).toBe('新反馈：包裹损坏');
    expect(
      repeat.events.filter((e) => e.kind === 'refund-allocation-pending'),
    ).toHaveLength(1);
    const allocated = await action(args);
    expect(allocated.issueStatus).toBe('open');
    expect(allocated.finance).toMatchObject({
      pendingAllocation: null,
      pendingIndependentIssue: true,
      pendingRefundPayer: null,
      pendingRefundGoodwill: null,
      targets: { runner: 500, station: 100, campus: 200, platform: 100 },
    });
    expect(allocated.finance?.review).toContain('包裹损坏');
    for (const line of allocated.refunds) {
      gateway.applyWechatRefund.mockResolvedValueOnce({
        status: 'SUCCESS',
        refundId: 'gw-' + line.id,
      });
      await f['reconcileRefund'](line.id);
    }
    await db.parcelFinanceState.update({
      where: { orderId: order.id },
      data: { frozenUntil: new Date(0) },
    });
    expect(await f['blocked'](db, order.id)).toBe(true);
    const completed = await admin.action(campusId, order.id, 'ops', {
      action: 'resolve',
      reason: '已核实实物反馈',
    });
    expect(completed.finance?.pendingIndependentIssue).toBe(false);
    expect(await f['blocked'](db, order.id)).toBe(false);
  });

  it('旧待分配单需主动核定关怀和责任，已核定的平台关怀可不重传口径', async () => {
    const order = await twoPaymentOrder();
    const action = (body: Record<string, unknown>) =>
      admin.action(campusId, order.id, 'ops', {
        action: 'refund',
        amount: 300,
        reason: '核定来源',
        ...body,
      });
    await action({ payer: 'station' });
    await db.parcelFinanceState.update({
      where: { orderId: order.id },
      data: { pendingRefundPayer: null, pendingRefundGoodwill: null },
    });
    const args = { allocations: { base: 250, tip: 50 } };
    await expect(
      action({ ...args, payer: 'platform', goodwill: false }),
    ).rejects.toThrow('历史');
    await expect(
      action({ ...args, confirmLiability: true, goodwill: false }),
    ).rejects.toThrow('承担方');
    const repaired = await action({ confirmLiability: true, goodwill: true });
    expect(repaired.finance).toMatchObject({
      pendingRefundPayer: 'platform',
      pendingRefundGoodwill: true,
    });
    await expect(
      action({ ...args, payer: 'platform', goodwill: false }),
    ).rejects.toThrow('原核定');
    const complete = await action(args);
    expect(complete.issueStatus).toBe('resolved');
    expect(complete.finance?.targets).toEqual({
      runner: 800,
      station: 100,
      campus: 200,
      platform: -200,
    });
  });

  it('自动异常在确认收货后继续阻断到期与出账，运营结案后解冻', async () => {
    const past = new Date(Date.now() - 8 * 86400000);
    const order = await seed({
      status: 'accepted',
      runnerId,
      acceptedAt: past,
      pickupBy: past,
    });
    await new ParcelTimeoutService(db, orders).sweep(campusId);
    expect((await admin.detail(campusId, order.id)).issueStatus).toBe('open');
    await db.parcelOrder.update({
      where: { id: order.id },
      data: {
        status: 'delivered',
        custodianId: runnerId,
        pickedAt: past,
        deliveredAt: past,
        deliveryPhoto: '交付凭证',
      },
    });
    await orders.mutate(campusId, buyerId, order.id, 'confirm', {});
    await db.parcelFinanceState.update({
      where: { orderId: order.id },
      data: { frozenUntil: past, review: null },
    }); // 历史自动异常曾经没有财务冻结标记。
    await f['matureAndBill']();
    const where = { orderId: order.id };
    const frozen = await db.parcelPosting.findMany({ where });
    expect(frozen.length).toBeGreaterThan(0);
    expect(
      frozen.every((p) => p.eligibleAt === null && p.billId === null),
    ).toBe(true);
    // 已经计入上周待结算、尚未出账的历史记录同样受阻。
    await db.parcelPosting.updateMany({ where, data: { eligibleAt: past } });
    await f['matureAndBill']();
    expect(
      await db.parcelPosting.count({
        where: { ...where, billId: { not: null } },
      }),
    ).toBe(0);
    await db.parcelPosting.updateMany({ where, data: { eligibleAt: null } });
    await admin.action(campusId, order.id, 'ops', {
      action: 'resolve',
      reason: '已核实实际签收',
    });
    await f['matureAndBill']();
    expect(
      await db.parcelPosting.count({ where: { ...where, eligibleAt: null } }),
    ).toBe(0);
  });
  it('校区关停后未付单迟到到账只退款，原待接单仍可完成已有有效加价', async () => {
    const unpaid = await seed();
    await f.pay(buyerId, unpaid.id);
    const unaccepted = await seed({
      status: 'waiting',
      effectiveAt: new Date(Date.now() - 660000),
      acceptBy: new Date(Date.now() + 240000),
    });
    await f.pay(buyerId, unaccepted.id, 100);
    await db.parcelConfig.update({
      where: { campusId },
      data: { platform: { ...platform, enabled: false } },
    });
    try {
      const base = await db.parcelTrade.findFirstOrThrow({
        where: { orderId: unpaid.id },
      });
      const tip = await db.parcelTrade.findFirstOrThrow({
        where: { orderId: unaccepted.id },
      });
      await f.onPaid(paid(base.id, 1000));
      await f.onPaid(paid(tip.id, 100));
      expect(
        (await db.parcelOrder.findUniqueOrThrow({ where: { id: unpaid.id } }))
          .status,
      ).toBe('closed');
      expect(
        (
          await db.parcelRefundLine.findFirstOrThrow({
            where: { tradeId: base.id },
          })
        ).amount,
      ).toBe(1000);
      const waiting = await db.parcelOrder.findUniqueOrThrow({
        where: { id: unaccepted.id },
      });
      expect(waiting.status).toBe('waiting');
      expect(waiting.tip).toBe(100);
      expect(waiting.acceptBy).toEqual(unaccepted.acceptBy);
    } finally {
      await db.parcelConfig.update({ where: { campusId }, data: { platform } });
    }
  });

  it('并发选择不同加价金额只产生一笔待支付，未知结果先查原交易', async () => {
    const order = await seed({
      status: 'waiting',
      effectiveAt: new Date(Date.now() - 660000),
      acceptBy: new Date(Date.now() + 240000),
    });
    gateway.parcelTradeState.mockResolvedValue({ trade_state: 'USERPAYING' });
    const outcomes = await Promise.allSettled([
      f.pay(buyerId, order.id, 200),
      f.pay(buyerId, order.id, 100),
    ]);
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const trades = await db.parcelTrade.findMany({
      where: { orderId: order.id, kind: 'tip' },
    });
    expect(trades).toHaveLength(1);
    const other = trades[0].amount === 200 ? 100 : 200;
    await expect(f.pay(buyerId, order.id, other)).rejects.toThrow('核对');
    expect(await db.parcelTrade.count({ where: { orderId: order.id } })).toBe(
      1,
    );
    await f.onPaid(paid(trades[0].id, trades[0].amount));
    const charged = await db.parcelOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(charged.tip).toBe(trades[0].amount);
    expect(charged.acceptBy).toEqual(order.acceptBy);
  });
  it('冻结未满不出账，已付后的全退扣回下期；同单未付款的驿站直接调整原账', async () => {
    const now = new Date();
    const past = (days: number) => new Date(now.getTime() - days * 86400000);
    const o = await seed({ status: 'completed', runnerId, completedAt: now });
    await db.parcelTrade.create({
      data: {
        id: randomUUID(),
        campusId,
        orderId: o.id,
        kind: 'base',
        amount: 1000,
        status: 'paid',
        merchantId: 'm',
        appId: 'a',
        expiresAt: now,
      },
    });
    await tx((t) => f.onCompleted(t, o));
    await f['matureAndBill']();
    const ps = await db.parcelPosting.findMany({ where: { orderId: o.id } });
    expect(ps.every((p) => p.eligibleAt === null && p.billId === null)).toBe(
      true,
    );
    await db.parcelFinanceState.update({
      where: { orderId: o.id },
      data: { frozenUntil: past(21) },
    });
    await db.parcelPosting.updateMany({
      where: { orderId: o.id },
      data: { eligibleAt: past(21) },
    });
    await f['matureAndBill']();
    const bill = await db.parcelBill.findFirstOrThrow({
      where: { campusId, role: 'runner', payable: 600 },
    });
    const station = await db.parcelBill.findFirstOrThrow({
      where: { campusId, role: 'station', payable: 100 },
    });
    await f.recordPayment(
      campusId,
      bill.id,
      'finance',
      '银行流水一',
      'processing',
      { actualAmount: 600, attemptId: 'spec-bank-transfer' },
    );
    await f.recordPayment(campusId, bill.id, 'finance', '银行流水一', 'paid', {
      actualAmount: 600,
      attemptId: 'spec-bank-transfer',
    });
    await f.recordPayment(campusId, bill.id, 'finance', '银行流水一', 'paid', {
      actualAmount: 600,
      attemptId: 'spec-bank-transfer',
    });
    await tx((t) =>
      f.aftersale(t, o, { amount: 1000, full: true, reason: '完成后全额退款' }),
    );
    expect(
      (await db.parcelBill.findUniqueOrThrow({ where: { id: station.id } }))
        .payable,
    ).toBe(0);
    expect(
      (await db.parcelBill.findUniqueOrThrow({ where: { id: bill.id } }))
        .payable,
    ).toBe(600);
    const refund = await db.parcelRefundLine.findFirstOrThrow({
      where: { orderId: o.id },
    });
    gateway.applyWechatRefund.mockResolvedValueOnce({
      status: 'SUCCESS',
      refundId: 'gw-' + refund.id,
    });
    await f['reconcileRefund'](refund.id);
    await f['matureAndBill']();
    await db.parcelPosting.updateMany({
      where: { orderId: o.id, billId: null },
      data: { eligibleAt: past(8) },
    });
    await f['matureAndBill']();
    const negative = await db.parcelBill.findFirstOrThrow({
      where: { campusId, role: 'runner', carryOut: -600 },
    });
    expect(negative.payable).toBe(0);
    expect((await f.earnings(runnerId, 1)).list.length).toBeGreaterThan(0);
  });
});
