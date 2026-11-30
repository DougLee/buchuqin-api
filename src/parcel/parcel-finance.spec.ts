import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { PaymentsService, WechatTrade } from '../payments/payments.service';
import { ParcelFinanceService } from './parcel-finance.service';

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
      await db.parcelEvent.deleteMany({ where: orderFilter });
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
    await tx((t) =>
      f.aftersale(t, o, {
        amount: 300,
        payer: 'platform',
        reason: '先核定总额',
      }),
    );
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
    await tx((t) =>
      f.aftersale(t, o, {
        amount: 300,
        payer: 'platform',
        reason: '已核对分笔',
        allocations: { base: 250, tip: 50 },
      }),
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
    );
    await f.recordPayment(campusId, bill.id, 'finance', '银行流水一', 'paid');
    await f.recordPayment(campusId, bill.id, 'finance', '银行流水一', 'paid');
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
