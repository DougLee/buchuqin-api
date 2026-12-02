import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ParcelFinanceState, ParcelOrder, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { ParcelCouponService, cents, fields } from './parcel-finance-coupons';

type Tx = Prisma.TransactionClient;
type Net = {
  runner: number;
  station: number;
  campus: number;
  platform: number;
};
const zero = (): Net => ({ runner: 0, station: 0, campus: 0, platform: 0 });
const roles = ['runner', 'station', 'campus', 'platform'] as const;
type RefundLiability = { payer: keyof Net; goodwill: boolean };
const day = 86400000;
export type CloseOptions = {
  cause?: 'unaccepted' | 'before_pickup' | 'consumer' | 'provider';
  runnerAmount?: number;
  reason?: string;
};

export function parcelWeek(date: Date) {
  const local = new Date(date.getTime() + 8 * 3600000);
  local.setUTCHours(0, 0, 0, 0);
  local.setUTCDate(local.getUTCDate() - ((local.getUTCDay() + 6) % 7));
  return {
    period: local.toISOString().slice(0, 10),
    starts: new Date(local.getTime() - 8 * 3600000),
  };
}

export abstract class ParcelLedger extends ParcelCouponService {
  protected async state(tx: Tx, order: ParcelOrder) {
    return tx.parcelFinanceState.upsert({
      where: { orderId: order.id },
      update: {},
      create: { orderId: order.id, campusId: order.campusId, targets: zero() },
    });
  }

  protected lockOrder(tx: Tx, orderId: string) {
    return tx.$queryRaw`SELECT id FROM "ParcelOrder" WHERE id = ${orderId} FOR UPDATE`;
  }

  /** Adjust an unpaid positive bill before anybody transfers money. A recorded
   * in-flight or successful payment stays intact and the difference carries forward. */
  private async reduceUnpaidBill(
    tx: Tx,
    order: ParcelOrder,
    role: keyof Net,
    payee: string,
    amount: number,
    reason: string,
  ) {
    if (amount <= 0) return 0;
    const existing = await tx.parcelPosting.groupBy({
      by: ['billId'],
      where: {
        orderId: order.id,
        role,
        payee,
        billId: { not: null },
      },
      _sum: { amount: true },
    });
    let shifted = 0;
    for (const group of existing) {
      if (
        !group.billId ||
        !group._sum.amount ||
        group._sum.amount <= 0 ||
        shifted === amount
      )
        continue;
      await tx.$queryRaw`SELECT id FROM "ParcelBill" WHERE id = ${group.billId} FOR UPDATE`;
      const bill = await tx.parcelBill.findUniqueOrThrow({
        where: { id: group.billId },
      });
      if (bill.status !== 'payable') continue;
      const reduction = Math.min(
        group._sum.amount,
        bill.payable,
        amount - shifted,
      );
      if (!reduction) continue;
      await tx.parcelPosting.create({
        data: {
          orderId: order.id,
          campusId: order.campusId,
          role,
          payee,
          amount: -reduction,
          reason,
          eligibleAt: new Date(),
          billId: bill.id,
        },
      });
      await tx.parcelBill.update({
        where: { id: bill.id },
        data: {
          amount: { decrement: reduction },
          issuedPayable: bill.issuedPayable ?? bill.payable,
          payable: { decrement: reduction },
          ...(bill.payable === reduction ? { status: 'no_payment' } : {}),
        },
      });
      shifted += reduction;
    }
    return shifted;
  }

  async hold(tx: Tx, order: ParcelOrder, reason: string, financial = false) {
    const state = await this.state(tx, order);
    const payees = this.payees(order);
    for (const role of roles) {
      const payee = payees[role];
      if (!payee || role === 'platform') continue;
      const deferred = await this.reduceUnpaidBill(
        tx,
        order,
        role,
        payee,
        Number.MAX_SAFE_INTEGER,
        '相关争议暂缓付款',
      );
      if (deferred)
        await tx.parcelPosting.create({
          data: {
            orderId: order.id,
            campusId: order.campusId,
            role,
            payee,
            amount: deferred,
            reason: '待争议解决后恢复',
          },
        });
    }
    await tx.parcelFinanceState.update({
      where: { orderId: order.id },
      data: {
        ...(!financial && state.pendingAllocation != null
          ? { pendingIndependentIssue: true }
          : {}),
        review: financial
          ? reason
          : state.review && !state.review.startsWith('履约异常：')
            ? state.review
            : '履约异常：' + reason,
      },
    });
    await tx.parcelPosting.updateMany({
      where: { orderId: order.id, billId: null },
      data: { eligibleAt: null },
    });
  }

  async releaseHold(tx: Tx, order: ParcelOrder) {
    await tx.parcelFinanceState.updateMany({
      where: { orderId: order.id, review: { startsWith: '履约异常：' } },
      data: { review: null },
    });
    await tx.parcelFinanceState.updateMany({
      where: {
        orderId: order.id,
        pendingAllocation: null,
        pendingIndependentIssue: true,
      },
      data: { pendingIndependentIssue: false },
    });
  }

  private payees(order: ParcelOrder): Record<keyof Net, string> {
    const station = fields(order.snapshot).stationPayee;
    return {
      runner: order.runnerId || '',
      station: typeof station === 'string' ? station : '',
      campus: order.campusId,
      platform: 'platform',
    };
  }

  private async target(
    tx: Tx,
    order: ParcelOrder,
    net: Net,
    costs: { campus: number; platform: number },
    reason: string,
    freeze?: Date,
  ) {
    const state = await this.state(tx, order);
    const prior = fields(state.targets);
    const payees = this.payees(order);
    for (const role of roles) {
      const delta = net[role] - Number(prior[role] || 0);
      if (!Number.isSafeInteger(delta))
        throw new BadRequestException('分账金额无效');
      if (!payees[role] && net[role] !== 0)
        throw new BadRequestException('缺少收益对象');
      const adjusted =
        delta < 0 && payees[role]
          ? await this.reduceUnpaidBill(
              tx,
              order,
              role,
              payees[role],
              -delta,
              reason,
            )
          : 0;
      if (payees[role] && (delta + adjusted !== 0 || !state.frozenUntil))
        await tx.parcelPosting.create({
          data: {
            orderId: order.id,
            campusId: order.campusId,
            role,
            payee: payees[role],
            amount: delta + adjusted,
            reason,
          },
        });
    }
    if (
      !state.frozenUntil ||
      roles.some((k) => Number(prior[k] || 0) !== net[k]) ||
      state.campusCost !== costs.campus ||
      state.platformCost !== costs.platform
    ) {
      await tx.parcelEvent.create({
        data: {
          orderId: order.id,
          actorId: 'system',
          kind: 'finance_adjustment',
          note: JSON.stringify({
            reason,
            before: prior,
            after: net,
            priorCampusCost: state.campusCost,
            priorPlatformCost: state.platformCost,
            campusCost: costs.campus,
            platformCost: costs.platform,
          }),
        },
      });
    }
    await tx.parcelFinanceState.update({
      where: { orderId: order.id },
      data: {
        targets: net,
        campusCost: costs.campus,
        platformCost: costs.platform,
        frozenUntil: state.frozenUntil ?? freeze ?? new Date(Date.now() + day),
      },
    });
  }

  async onCompleted(tx: Tx, order: ParcelOrder) {
    const snap = fields(order.snapshot),
      split = fields(snap.split);
    const campusCost = Math.floor(
      (order.discount * Number(snap.campusCouponBps || 0) + 5000) / 10000,
    );
    const platformCost = order.discount - campusCost;
    const net = {
      runner: order.reward + order.tip,
      station: cents(split.station, '驿站分成'),
      campus: cents(split.campus, '运营分成') - campusCost,
      platform: cents(split.platform, '平台分成') - platformCost,
    };
    if (
      Object.values(net).reduce((a, b) => a + b, 0) !==
      order.fee - order.discount + order.tip
    )
      throw new BadRequestException('四方收益与实际应收不一致');
    await this.target(
      tx,
      order,
      net,
      { campus: campusCost, platform: platformCost },
      '正常完成',
      new Date((order.completedAt || new Date()).getTime() + day),
    );
  }

  protected async requestLine(
    tx: Tx,
    orderId: string,
    tradeId: string,
    cumulative: number,
    reason: string,
  ) {
    const prev = await tx.parcelRefundLine.aggregate({
      where: { tradeId },
      _max: { cumulative: true },
    });
    const already = prev._max.cumulative || 0;
    if (cumulative < already)
      throw new BadRequestException('已申请原路退款金额不能减少');
    if (already === cumulative) return;
    await tx.parcelRefundLine.create({
      data: {
        id: 'PFR' + randomUUID().replaceAll('-', '').slice(0, 28),
        tradeId,
        orderId,
        amount: cumulative - already,
        cumulative,
        reason,
      },
    });
  }

  /** Each accepted amount is a cumulative target against a specific original payment. */
  private async refunds(
    tx: Tx,
    order: ParcelOrder,
    amount: number,
    reason: string,
    allocations?: unknown,
    liability?: RefundLiability,
  ) {
    const state = await this.state(tx, order);
    const trades = await tx.parcelTrade.findMany({
      where: { orderId: order.id, status: 'paid' },
    });
    const total = trades.reduce((sum, trade) => sum + trade.amount, 0);
    if (amount > total || amount < state.requestedRefund)
      throw new BadRequestException('累计现金退款须介于已核定退款与实付之间');
    if (state.pendingAllocation != null && amount < state.pendingAllocation)
      throw new BadRequestException('累计退款不符，不能低于待分配的核定金额');
    if (amount === 0) return true;
    const targets: Record<string, number> = {};
    if (amount === total) for (const t of trades) targets[t.kind] = t.amount;
    else if (trades.length === 1) targets[trades[0].kind] = amount;
    else if (allocations) {
      const parts = fields(allocations);
      const base = cents(parts.base, '原服务费累计退款');
      const tip = cents(parts.tip, '加价累计退款');
      if (base + tip !== amount)
        throw new BadRequestException('分笔退款合计不符');
      Object.assign(targets, { base, tip });
    } else if (amount === state.requestedRefund) {
      return true;
    } else {
      const review =
        '部分退款涉及两笔交易，待核原服务费及加价退款分配：' + amount + '分';
      await this.hold(tx, order, review, true);
      await tx.parcelFinanceState.update({
        where: { orderId: order.id },
        data: {
          pendingAllocation: amount,
          ...(liability && {
            pendingRefundPayer: liability.payer,
            pendingRefundGoodwill: liability.goodwill,
          }),
        },
      });
      await tx.parcelOrder.update({
        where: { id: order.id },
        data: {
          issueStatus: 'open',
          ...(!state.pendingIndependentIssue && { issueReason: review }),
          ...(order.issueStatus === 'open'
            ? {}
            : {
                issueAt: new Date(),
                issueRespondedAt: null,
                issuePlanAt: null,
                needsHandoffAt: null,
              }),
        },
      });
      return false;
    }
    for (const t of trades) {
      if (targets[t.kind] === undefined || targets[t.kind] > t.amount)
        throw new BadRequestException('退款分配超出原交易金额');
      await this.requestLine(tx, order.id, t.id, targets[t.kind], reason);
    }
    await tx.parcelPosting.updateMany({
      where: { orderId: order.id, billId: null, eligibleAt: { not: null } },
      data: { eligibleAt: null },
    });
    await tx.parcelFinanceState.update({
      where: { orderId: order.id },
      data: {
        requestedRefund: amount,
        pendingAllocation: null,
        pendingRefundPayer: null,
        pendingRefundGoodwill: null,
      },
    });
    return true;
  }

  protected async restoreVoucher(tx: Tx, order: ParcelOrder) {
    if (!order.couponId) return;
    const state = await tx.parcelFinanceState.findUnique({
      where: { orderId: order.id },
    });
    if (!state?.returnVoucher) return;
    const paid = await tx.parcelTrade.findMany({
      where: { orderId: order.id, status: 'paid' },
      select: { id: true },
    });
    const pending = await tx.parcelRefundLine.count({
      where: {
        tradeId: { in: paid.map((t) => t.id) },
        status: { not: 'succeeded' },
      },
    });
    if (!pending)
      await tx.parcelVoucher.updateMany({
        where: {
          id: order.couponId,
          orderId: order.id,
          status: { in: ['used', 'locked'] },
        },
        data: { status: 'available', orderId: null },
      });
  }

  async onClosed(tx: Tx, order: ParcelOrder, options: CloseOptions = {}) {
    const { cause = 'unaccepted', reason = '订单终止' } = options;
    const net = zero();
    const paid = await tx.parcelTrade.aggregate({
      where: { orderId: order.id, status: 'paid' },
      _sum: { amount: true },
    });
    const total = paid._sum.amount || 0;
    if (cause === 'consumer' || cause === 'provider')
      net.runner = cents(options.runnerAmount ?? 0, '核定代拿报酬');
    if (net.runner > order.reward + order.tip)
      throw new BadRequestException('核定报酬超过原代拿报酬');
    const prior = await this.state(tx, order);
    // Previously authorized downgrade/refund money is already owed to the buyer.
    // Only the remaining cash, including any effective gratuity, can fund this termination.
    const retainedCash = total - prior.requestedRefund;
    const amount =
      cause === 'consumer'
        ? prior.requestedRefund + Math.max(0, retainedCash - net.runner)
        : total;
    if (cause === 'consumer')
      net.platform = -Math.max(0, net.runner - retainedCash);
    await this.releaseHold(tx, order);
    const review = cause === 'provider' && net.runner > 0;
    await tx.parcelFinanceState.update({
      where: { orderId: order.id },
      data: { returnVoucher: cause !== 'consumer' || net.runner === 0 },
    });
    if (review)
      await this.hold(
        tx,
        order,
        '履约方终止，正额代拿报酬承担方待核：' + net.runner + '分',
        true,
      );
    await this.target(tx, order, net, { campus: 0, platform: 0 }, reason);
    await this.refunds(tx, order, amount, reason);
    await this.restoreVoucher(tx, order);
  }

  async onDowngrade(tx: Tx, old: ParcelOrder, order: ParcelOrder) {
    const previous = await this.state(tx, order);
    const diff = old.fee - old.discount - (order.fee - order.discount);
    if (diff < 0) {
      await this.hold(tx, order, '楼下报价倒挂，差额承担待核', true);
      return;
    }
    // The gratuity is preserved in full on a downgrade.
    const amount = previous.requestedRefund + diff;
    await this.refunds(tx, order, amount, '楼下交付差额', {
      base: amount,
      tip: 0,
    });
  }

  private refundLiability(
    input: Record<string, unknown>,
    state: ParcelFinanceState,
  ): RefundLiability {
    let declared = input.payer;
    let goodwill = input.goodwill === true;
    if (state.pendingAllocation != null) {
      if (
        state.pendingRefundPayer != null &&
        state.pendingRefundGoodwill != null
      ) {
        if (
          (declared !== undefined && declared !== state.pendingRefundPayer) ||
          (input.goodwill !== undefined &&
            input.goodwill !== state.pendingRefundGoodwill)
        )
          throw new BadRequestException('请按原核定的承担方及关怀口径办理分配');
        declared = state.pendingRefundPayer;
        goodwill = state.pendingRefundGoodwill;
      } else if (
        typeof input.goodwill !== 'boolean' ||
        input.confirmLiability !== true
      ) {
        throw new BadRequestException(
          '历史待分配退款须明确本次承担方和关怀口径',
        );
      }
    }
    const payer = roles.find(
      (role) => role === (goodwill ? 'platform' : declared),
    );
    if (!payer) throw new BadRequestException('部分退款须明确承担方');
    return { payer, goodwill };
  }

  private async checkRecordedAllocation(
    tx: Tx,
    orderId: string,
    input: unknown,
  ) {
    const parts = fields(input);
    const base = cents(parts.base, '原服务费累计退款');
    const tip = cents(parts.tip, '加价累计退款');
    const recorded = await tx.$queryRaw<
      { kind: string; amount: number }[]
    >`SELECT t.kind,
      COALESCE(MAX(r.cumulative),0)::integer AS amount FROM "ParcelTrade" t
      LEFT JOIN "ParcelRefundLine" r ON r."tradeId" = t.id
      WHERE t."orderId" = ${orderId} AND t.status = 'paid' GROUP BY t.kind`;
    if (
      recorded.find((t) => t.kind === 'base')?.amount !== base ||
      recorded.find((t) => t.kind === 'tip')?.amount !== tip
    )
      throw new BadRequestException('已核定的原交易退款分配不能重写');
  }

  async aftersale(tx: Tx, order: ParcelOrder, raw: unknown) {
    const input = fields(raw),
      reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason) throw new BadRequestException('须填写核定原因');
    const paid = await tx.parcelTrade.aggregate({
      where: { orderId: order.id, status: 'paid' },
      _sum: { amount: true },
    });
    const total = paid._sum.amount || 0,
      amount = cents(input.amount ?? total, '累计退款');
    if (input.full === true && amount !== total)
      throw new BadRequestException('全退金额与实付不符');
    const state = await this.state(tx, order);
    const full = input.full === true && input.goodwill !== true;
    if (state.pendingAllocation == null && amount === state.requestedRefund) {
      const unchanged =
        order.status === 'completed'
          ? !full || state.returnVoucher
          : order.status === 'closed' && input.allocations != null;
      if (unchanged) {
        if (input.allocations != null && !full)
          await this.checkRecordedAllocation(tx, order.id, input.allocations);
        return { unchanged: true };
      }
    }
    if (order.status !== 'completed') {
      if (order.status !== 'closed' || state.pendingAllocation == null)
        throw new BadRequestException(
          '仅已完成或分笔退款待核的已关闭订单可办理',
        );
      // Allocation can select the original transactions, but cannot reopen the
      // termination award or change the previously determined total liability.
      const net = fields(state.targets);
      const retainedCash = roles.reduce(
        (sum, key) => sum + Number(net[key] || 0),
        0,
      );
      if (amount !== total - retainedCash)
        throw new BadRequestException('分笔退款合计与终止时核定的累计退款不符');
    }
    if (state.pendingAllocation != null && amount < state.pendingAllocation)
      throw new BadRequestException('累计退款不符，不能低于待分配的核定金额');
    const liability =
      order.status === 'completed' && !full
        ? this.refundLiability(input, state)
        : undefined;
    if (
      amount === state.pendingAllocation &&
      !input.allocations &&
      !full &&
      (order.status === 'closed' ||
        (liability &&
          state.pendingRefundPayer === liability.payer &&
          state.pendingRefundGoodwill === liability.goodwill))
    )
      return { unchanged: true };
    if (
      !(await this.refunds(
        tx,
        order,
        amount,
        reason,
        input.allocations,
        liability,
      ))
    )
      return { review: true };
    const keepIssue =
      state.pendingIndependentIssue && order.issueStatus === 'open';
    const remainingReview = keepIssue
      ? '履约异常：' + (order.issueReason || '待核实的履约反馈')
      : null;
    if (order.status === 'closed') {
      await tx.parcelFinanceState.update({
        where: { orderId: order.id },
        data: { review: remainingReview },
      });
      await this.restoreVoucher(tx, order);
      return { amount, keepIssue };
    }
    const prior = fields(state.targets);
    const net = zero();
    let campus = 0,
      platform = 0;
    if (liability) {
      for (const role of roles) net[role] = Number(prior[role] || 0);
      net[liability.payer] -= amount - state.requestedRefund;
      campus = state.campusCost;
      platform = state.platformCost;
    }
    await this.target(tx, order, net, { campus, platform }, reason);
    await tx.parcelFinanceState.update({
      where: { orderId: order.id },
      data: {
        review: remainingReview,
        ...(full ? { returnVoucher: true } : {}),
      },
    });
    await this.restoreVoucher(tx, order);
    return { amount, full, keepIssue };
  }

  async earnings(userId: string, page = 1, view = 'orders') {
    page = Number.isSafeInteger(page) && page > 0 ? page : 1;
    if (view === 'bills') {
      const [list, total] = await Promise.all([
        this.db.$queryRaw<Record<string, unknown>[]>`
          SELECT b.id, b."campusId", c.name AS "campusName", b.period, b.status,
                 b.payable, b."transferAmount", b."paidAt", b."transferRecordedAt", b."carryIn", b."carryOut",
                 next.period AS "differencePeriod",
                 COALESCE((
                   SELECT json_agg(json_build_object('period', source.period,
                     'amount', source.payable - source."transferAmount") ORDER BY source.period)
                   FROM "ParcelBill" source WHERE source."differenceBillId" = b.id
                     AND source.status='paid' AND source."transferAmount" IS NOT NULL
                     AND source."campusId" = b."campusId" AND source.role = b.role AND source.payee = b.payee
                 ), '[]'::json) AS "differenceSources"
          FROM "ParcelBill" b LEFT JOIN "Campus" c ON c.id = b."campusId"
          LEFT JOIN "ParcelBill" next ON b."differenceBillId" = next.id
            AND next."campusId" = b."campusId" AND next.role = b.role AND next.payee = b.payee
          WHERE b.role = 'runner' AND b.payee = ${userId}
          ORDER BY b.period DESC, b.id DESC LIMIT 30 OFFSET ${(page - 1) * 30}`,
        this.db.parcelBill.count({ where: { role: 'runner', payee: userId } }),
      ]);
      return { list, total, page, pageSize: 30 };
    }
    // A bank difference belongs to the weekly statement; a single posting has no known cash allocation.
    const union = Prisma.sql`
      SELECT p.id, p."campusId", p."orderId", p.amount, p.reason, p."createdAt", p."billId",
        CASE WHEN b.status='paid' AND b."transferAmount" IS DISTINCT FROM b.payable THEN 'unknown'
             ELSE COALESCE(b.status, CASE WHEN p."eligibleAt" IS NULL THEN 'frozen' ELSE 'eligible' END) END AS status,
        b."paidAt", b.period AS "billPeriod"
      FROM "ParcelPosting" p LEFT JOIN "ParcelBill" b ON b.id=p."billId"
        AND b."campusId"=p."campusId" AND b.role=p.role AND b.payee=p.payee
      WHERE p.role='runner' AND p.payee=${userId}
      UNION ALL
      SELECT o.id,o."campusId",o.id AS "orderId",(o.reward+o.tip) AS amount,'预计代拿报酬',
        COALESCE(o."acceptedAt",o."createdAt") AS "createdAt",NULL,'estimated',NULL,NULL
      FROM "ParcelOrder" o WHERE o."runnerId"=${userId} AND o.status IN ('accepted','delivering','delivered')
    `;
    const [list, count] = await Promise.all([
      this.db.$queryRaw<Record<string, unknown>[]>(
        Prisma.sql`SELECT * FROM (${union}) x ORDER BY "createdAt" DESC, id DESC LIMIT 30 OFFSET ${(page - 1) * 30}`,
      ),
      this.db.$queryRaw<{ n: bigint }[]>(
        Prisma.sql`SELECT COUNT(*) AS n FROM (${union}) x`,
      ),
    ]);
    return { list, total: Number(count[0].n), page, pageSize: 30 };
  }

  private lockPayee(
    tx: Tx,
    account: { campusId: string; role: string; payee: string },
  ) {
    const { campusId, role, payee } = account;
    return tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${JSON.stringify({ campusId, role, payee })}))::text`;
  }

  async bills(campusId: string, page = 1) {
    page = Math.max(1, Number(page) || 1);
    const where = { campusId };
    const [list, total] = await Promise.all([
      this.db.parcelBill.findMany({
        where,
        skip: (page - 1) * 30,
        take: 30,
        orderBy: { createdAt: 'desc' },
      }),
      this.db.parcelBill.count({ where }),
    ]);
    const sources = await this.db.parcelBill.findMany({
      where: { differenceBillId: { in: list.map((bill) => bill.id) } },
      select: {
        id: true,
        differenceBillId: true,
        period: true,
        payable: true,
        transferAmount: true,
      },
    });
    return {
      list: list.map((bill) => {
        const differenceSources = sources
          .filter((s) => s.differenceBillId === bill.id)
          .map((s) => ({
            id: s.id,
            period: s.period,
            amount: s.payable - s.transferAmount!,
          }));
        if (bill.role !== 'campus') return { ...bill, differenceSources };
        const oldAdvance = Math.max(0, -bill.carryIn),
          outstandingAdvance = Math.max(0, -bill.carryOut);
        return {
          ...bill,
          differenceSources,
          advanceAdded: Math.max(0, outstandingAdvance - oldAdvance),
          advanceRecovered: Math.max(0, oldAdvance - outstandingAdvance),
          outstandingAdvance,
        };
      }),
      total,
      page,
      pageSize: 30,
    };
  }

  async recordPayment(
    campusId: string,
    id: string,
    actor: string,
    reference: string,
    result: string = 'paid',
    payment: {
      actualAmount?: unknown;
      attemptId?: unknown;
      expectedPayable?: unknown;
      reconciled?: unknown;
    } = {},
  ) {
    if (
      typeof reference !== 'string' ||
      !reference.trim() ||
      !actor ||
      !['paid', 'processing', 'failed'].includes(result)
    )
      throw new BadRequestException('请填写实际付款凭证或查询依据、核实结果');
    const transferAmount =
      result === 'failed' ? 0 : cents(payment.actualAmount, '银行流水金额', 1);
    if (
      result === 'failed' &&
      payment.actualAmount != null &&
      payment.actualAmount !== 0
    )
      throw new BadRequestException('核实未到账的实付金额须为零');
    const expected =
      payment.expectedPayable == null
        ? undefined
        : cents(payment.expectedPayable, '页面应付款');
    const attemptId = payment.attemptId;
    if (
      attemptId != null &&
      (typeof attemptId !== 'string' ||
        !attemptId.trim() ||
        attemptId.length > 100)
    )
      throw new BadRequestException('付款尝试编号无效');
    reference = reference.trim();
    return this.db.$transaction(
      async (tx) => {
        const account = await tx.parcelBill.findFirst({
          where: { id, campusId },
          select: { campusId: true, role: true, payee: true },
        });
        if (!account) throw new NotFoundException('账单不存在');
        // Weekly billing locks the same payee before orders. A transfer committed
        // across a week boundary must land in exactly one later bill.
        await this.lockPayee(tx, account);
        const rows = await tx.$queryRaw<{ orderId: string }[]>`
        SELECT o.id AS "orderId" FROM "ParcelOrder" o WHERE EXISTS (
          SELECT 1 FROM "ParcelPosting" p WHERE p."billId"=${id} AND p."orderId"=o.id
        ) ORDER BY o.id FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM "ParcelBill" WHERE id = ${id} FOR UPDATE`;
        const bill = await tx.parcelBill.findFirstOrThrow({
          where: { id, campusId },
        });
        const sameAttempt =
          attemptId != null && attemptId === bill.transferAttemptId;
        const sameEvidence =
          bill.reference === reference &&
          bill.transferAmount === transferAmount;
        if (
          sameEvidence &&
          ((result === 'paid' && bill.status === 'paid') ||
            (sameAttempt &&
              (bill.status === result ||
                (result === 'failed' &&
                  ['payable', 'no_payment'].includes(bill.status)))))
        )
          return bill;
        if (bill.status === 'processing' && !sameAttempt)
          throw new BadRequestException(
            '当前付款尝试已变化，请刷新后核对对应银行流水',
          );
        if (result === 'processing' && !attemptId)
          throw new BadRequestException(
            '请重新打开付款登记，获取本次付款尝试编号',
          );
        // An old browser can replay a request even after a different attempt failed.
        // An attempt that has ended cannot be revived by a delayed status update.
        if (
          bill.status !== 'processing' &&
          bill.transferAttemptId &&
          attemptId &&
          (sameAttempt ||
            (await tx.auditLog.findFirst({
              where: {
                entityType: 'parcelBill',
                entityId: id,
                action: 'parcel.bill.processing',
                after: { path: ['attemptId'], equals: attemptId },
              },
              select: { id: true },
            })))
        )
          throw new BadRequestException('该付款尝试已结束，请重新核对当前账单');
        const auditAction = 'parcel.bill.' + result;
        const previouslyPayable = (bill.issuedPayable ?? bill.payable) > 0;
        const historicReceipt =
          bill.status === 'paid' &&
          bill.transferAmount == null &&
          bill.issuedPayable != null &&
          bill.issuedPayable > bill.payable;
        const canRecord = historicReceipt
          ? result === 'paid'
          : ['payable', 'processing', 'no_payment'].includes(bill.status);
        if (!canRecord || !previouslyPayable || bill.role === 'platform')
          throw new BadRequestException('此账单不能登记付款');
        if (bill.status === 'processing' && result === 'processing')
          throw new BadRequestException('人工付款结果待核，请勿重复打款');
        if (result === 'failed' && bill.status !== 'processing')
          throw new BadRequestException('仅可登记已发起付款的核对结果');
        if (result !== 'failed' && payment.reconciled !== true) {
          const pendingAmount =
            bill.status === 'processing' ? bill.transferAmount : null;
          if (
            (expected != null && expected !== bill.payable) ||
            transferAmount !== (pendingAmount ?? bill.payable)
          ) {
            throw new ConflictException(
              '当前账单应付 ¥' +
                (bill.payable / 100).toFixed(2) +
                '，银行流水金额 ¥' +
                (transferAmount / 100).toFixed(2) +
                '。请复核流水，差额将计入同一收款方后续周账。',
            );
          }
        }
        if (bill.status !== 'processing' && payment.reconciled !== true) {
          const grouped = await tx.parcelPosting.groupBy({
            by: ['orderId'],
            where: { billId: id },
            _sum: { amount: true },
          });
          for (const row of grouped)
            if (
              Number(row._sum.amount) > 0 &&
              (await this.blocked(tx, row.orderId))
            )
              throw new ConflictException(
                '关联订单有待核款项，请先核对银行流水。已实际发起或到账的转账可据实登记。',
              );
        }
        const status =
          result === 'failed'
            ? bill.payable > 0
              ? 'payable'
              : 'no_payment'
            : result;
        const recordedAt = new Date();
        const updated = await tx.parcelBill.update({
          where: { id },
          data: {
            status,
            paidAt: historicReceipt
              ? bill.paidAt
              : result === 'paid'
                ? recordedAt
                : null,
            transferRecordedAt: result === 'paid' ? recordedAt : null,
            actor: historicReceipt ? bill.actor : actor,
            reference,
            transferAmount,
            transferAttemptId: attemptId ?? randomUUID(),
          },
        });
        await tx.auditLog.create({
          data: {
            campusId,
            operator: actor,
            entityType: 'parcelBill',
            entityId: id,
            action: auditAction,
            before: {
              status: bill.status,
              payable: bill.payable,
              transferAmount: bill.transferAmount,
              reference: bill.reference,
            },
            after: {
              status,
              transferAmount,
              reference,
              attemptId: updated.transferAttemptId,
              expectedPayable: expected ?? null,
              reconciled: payment.reconciled === true,
            },
          },
        });
        if (result === 'paid') {
          if (bill.role === 'runner' && !historicReceipt)
            await tx.notification.create({
              data: {
                businessType: 'parcel',
                userId: bill.payee,
                type: 'settlement',
                title: '代拿报酬已打款',
                content:
                  bill.period +
                  ' 周账已核实付款 ¥' +
                  (transferAmount / 100).toFixed(2) +
                  '。',
              },
            });
          return updated;
        }
        if (result !== 'failed') return updated;
        // A verified failed transfer never left the account. Apply any reductions
        // received while the bank's result was still unknown to this unpaid bill.
        for (const { orderId } of rows) {
          const order = await tx.parcelOrder.findUniqueOrThrow({
            where: { id: orderId },
          });
          const changes = await tx.parcelPosting.findMany({
            where: {
              orderId,
              role: bill.role,
              payee: bill.payee,
              billId: null,
              amount: { lt: 0 },
            },
          });
          for (const change of changes) {
            const applied = await this.reduceUnpaidBill(
              tx,
              order,
              bill.role as keyof Net,
              bill.payee,
              -change.amount,
              change.reason,
            );
            if (applied)
              await tx.parcelPosting.update({
                where: { id: change.id },
                data: { amount: { increment: applied } },
              });
          }
          const state = await tx.parcelFinanceState.findUnique({
            where: { orderId },
          });
          if (state?.review) await this.hold(tx, order, state.review, true);
        }
        return tx.parcelBill.findUniqueOrThrow({ where: { id } });
      },
      { timeout: 30000 },
    );
  }

  private async unsettledTransfer(tx: Tx, orderId: string) {
    const pending = await tx.$queryRaw<
      { id: string }[]
    >`SELECT b.id FROM "ParcelBill" b
      JOIN "ParcelPosting" p ON p."billId"=b.id WHERE p."orderId"=${orderId} AND b.status='processing' LIMIT 1`;
    return pending.length > 0;
  }

  protected async blocked(tx: Tx, orderId: string, checkTransfers = false) {
    const state = await tx.parcelFinanceState.findUnique({
      where: { orderId },
    });
    return (
      !state?.frozenUntil ||
      state.frozenUntil > new Date() ||
      !!state.review ||
      state.pendingAllocation != null ||
      (await tx.parcelOrder.count({
        where: { id: orderId, issueStatus: 'open' },
      })) > 0 ||
      (checkTransfers && (await this.unsettledTransfer(tx, orderId))) ||
      (await tx.parcelRefundLine.count({
        where: { orderId, status: { not: 'succeeded' } },
      })) > 0
    );
  }

  protected async matureAndBill() {
    // Selection excludes blocked rows before LIMIT so a long dispute cannot starve later orders.
    const eligible = await this.db.$queryRaw<{ orderId: string }[]>`
      SELECT DISTINCT p."orderId" FROM "ParcelPosting" p JOIN "ParcelFinanceState" s ON s."orderId"=p."orderId"
      JOIN "ParcelOrder" o ON o.id=p."orderId"
      WHERE p."eligibleAt" IS NULL AND p."billId" IS NULL AND s."frozenUntil" <= NOW() AND s.review IS NULL
      AND s."pendingAllocation" IS NULL AND o."issueStatus" IS DISTINCT FROM 'open'
      AND NOT EXISTS (SELECT 1 FROM "ParcelRefundLine" r WHERE r."orderId"=p."orderId" AND r.status <> 'succeeded')
      AND NOT EXISTS (SELECT 1 FROM "ParcelPosting" x JOIN "ParcelBill" b ON b.id=x."billId" WHERE x."orderId"=p."orderId" AND b.status='processing')
      ORDER BY p."orderId" LIMIT 100`;
    for (const { orderId } of eligible)
      await this.db.$transaction(async (tx) => {
        await this.lockOrder(tx, orderId);
        if (!(await this.blocked(tx, orderId, true)))
          await tx.parcelPosting.updateMany({
            where: { orderId, eligibleAt: null, billId: null },
            data: { eligibleAt: new Date() },
          });
      });
    const start = parcelWeek(new Date()).starts;
    const groups = await this.db.$queryRaw<
      { campusId: string; role: string; payee: string; period: string }[]
    >`
      SELECT DISTINCT "campusId", role, payee, to_char(date_trunc('week', "eligibleAt" + interval '8 hours'), 'YYYY-MM-DD') AS period
      FROM "ParcelPosting" p WHERE "billId" IS NULL AND "eligibleAt" < ${start}
        AND NOT EXISTS (SELECT 1 FROM "ParcelOrder" o WHERE o.id=p."orderId" AND o."issueStatus"='open')
      UNION
      SELECT "campusId", role, payee, to_char(date_trunc('week', "transferRecordedAt" + interval '8 hours'), 'YYYY-MM-DD') AS period
      FROM "ParcelBill" WHERE status='paid' AND "differenceBillId" IS NULL AND "transferRecordedAt" < ${start}
        AND "transferAmount" <> payable
      ORDER BY period, "campusId",role,payee LIMIT 100`;
    for (const group of groups)
      await this.db.$transaction(async (tx) => {
        const { period, ...account } = group;
        await this.lockPayee(tx, account);
        const from = new Date(period + 'T00:00:00+08:00');
        const until = new Date(+from + 7 * day);
        // A dispute or refund can be entered after a posting matures. Serialize
        // the last eligibility check with changes to the affected orders.
        await tx.$queryRaw`SELECT o.id FROM "ParcelOrder" o WHERE EXISTS (
          SELECT 1 FROM "ParcelPosting" p WHERE p."orderId"=o.id AND p."campusId"=${account.campusId}
          AND p.role=${account.role} AND p.payee=${account.payee} AND p."billId" IS NULL
          AND p."eligibleAt">=${from} AND p."eligibleAt"<${until}
        ) ORDER BY o.id FOR UPDATE`;
        const items = await tx.$queryRaw<{ id: string; amount: number }[]>`
          SELECT p.id, p.amount FROM "ParcelPosting" p JOIN "ParcelOrder" o ON o.id=p."orderId"
          WHERE p."campusId"=${account.campusId} AND p.role=${account.role} AND p.payee=${account.payee}
            AND p."billId" IS NULL AND p."eligibleAt" >= ${from} AND p."eligibleAt" < ${until}
            AND o."issueStatus" IS DISTINCT FROM 'open'`;
        const differences = await tx.$queryRaw<
          { id: string; amount: number }[]
        >`
          SELECT id, payable - "transferAmount" AS amount FROM "ParcelBill"
          WHERE "campusId"=${account.campusId} AND role=${account.role} AND payee=${account.payee}
            AND status='paid' AND "differenceBillId" IS NULL AND "transferAmount" <> payable
            AND "transferRecordedAt">=${from} AND "transferRecordedAt"<${until} FOR UPDATE`;
        if (!items.length && !differences.length) return;
        const subtotal = [...items, ...differences].reduce(
          (sum, line) => sum + line.amount,
          0,
        );
        const key = { campusId_role_payee: account };
        const balance = await tx.parcelPayeeBalance.upsert({
          where: key,
          update: {},
          create: account,
        });
        const net = subtotal + balance.balance,
          carryOut = account.role === 'platform' ? 0 : Math.min(net, 0);
        const payable = account.role === 'platform' ? 0 : Math.max(0, net);
        const bill = await tx.parcelBill.create({
          data: {
            ...account,
            period,
            amount: subtotal,
            carryIn: balance.balance,
            carryOut,
            payable,
            issuedPayable: payable,
            status:
              account.role === 'platform'
                ? 'reconciled'
                : payable
                  ? 'payable'
                  : 'no_payment',
          },
        });
        await tx.parcelPayeeBalance.update({
          where: key,
          data: { balance: account.role === 'platform' ? 0 : carryOut },
        });
        if (differences.length)
          await tx.parcelBill.updateMany({
            where: { id: { in: differences.map((item) => item.id) } },
            data: { differenceBillId: bill.id },
          });
        await tx.parcelPosting.updateMany({
          where: { id: { in: items.map((i) => i.id) } },
          data: { billId: bill.id },
        });
      });
  }
}
