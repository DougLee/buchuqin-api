import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ParcelOrder, Prisma } from '@prisma/client';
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
  ) {
    const state = await this.state(tx, order);
    const trades = await tx.parcelTrade.findMany({
      where: { orderId: order.id, status: 'paid' },
    });
    const total = trades.reduce((sum, trade) => sum + trade.amount, 0);
    if (amount > total || amount < state.requestedRefund)
      throw new BadRequestException('累计现金退款须介于已核定退款与实付之间');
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
      await this.hold(
        tx,
        order,
        '部分退款涉及两笔交易，待核原服务费及加价退款分配：' + amount + '分',
        true,
      );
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
      data: { requestedRefund: amount },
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
    if (order.status !== 'completed') {
      if (order.status !== 'closed' || !state.review?.includes('两笔交易'))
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
    if (!(await this.refunds(tx, order, amount, reason, input.allocations)))
      return { review: true };
    if (order.status === 'closed') {
      await tx.parcelFinanceState.update({
        where: { orderId: order.id },
        data: { review: null },
      });
      await this.restoreVoucher(tx, order);
      return { amount };
    }
    const full = input.full === true && input.goodwill !== true;
    const prior = fields(state.targets);
    const net = zero();
    let campus = 0,
      platform = 0;
    if (!full) {
      const payer = input.goodwill === true ? 'platform' : input.payer;
      if (!roles.some((k) => k === payer))
        throw new BadRequestException('部分退款须明确承担方');
      for (const role of roles) net[role] = Number(prior[role] || 0);
      net[payer as keyof Net] -= amount - state.requestedRefund;
      campus = state.campusCost;
      platform = state.platformCost;
    }
    await this.target(tx, order, net, { campus, platform }, reason);
    await tx.parcelFinanceState.update({
      where: { orderId: order.id },
      data: { review: null, ...(full ? { returnVoucher: true } : {}) },
    });
    await this.restoreVoucher(tx, order);
    return { amount, full };
  }

  async earnings(userId: string, page = 1) {
    page = Math.max(1, Math.trunc(Number(page)) || 1);
    const union = Prisma.sql`
      SELECT p.id, p."campusId", p."orderId", p.amount, p.reason, p."createdAt", p."billId",
        COALESCE(b.status, CASE WHEN p."eligibleAt" IS NULL THEN 'frozen' ELSE 'eligible' END) AS status,
        b."paidAt"
      FROM "ParcelPosting" p LEFT JOIN "ParcelBill" b ON b.id=p."billId"
      WHERE p.role='runner' AND p.payee=${userId}
      UNION ALL
      SELECT o.id,o."campusId",o.id AS "orderId",(o.reward+o.tip) AS amount,'预计代拿报酬',
        COALESCE(o."acceptedAt",o."createdAt") AS "createdAt",NULL,'estimated',NULL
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
    return {
      list: list.map((bill) => {
        if (bill.role !== 'campus') return bill;
        const oldAdvance = Math.max(0, -bill.carryIn),
          outstandingAdvance = Math.max(0, -bill.carryOut);
        return {
          ...bill,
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
  ) {
    if (
      typeof reference !== 'string' ||
      !reference.trim() ||
      !actor ||
      !['paid', 'processing', 'failed'].includes(result)
    )
      throw new BadRequestException('请填写实际付款凭证或查询依据、核实结果');
    return this.db.$transaction(async (tx) => {
      if (!(await tx.parcelBill.count({ where: { id, campusId } })))
        throw new NotFoundException('账单不存在');
      const rows = await tx.parcelPosting.findMany({
        where: { billId: id },
        select: { orderId: true },
      });
      for (const orderId of [...new Set(rows.map((row) => row.orderId))].sort())
        await this.lockOrder(tx, orderId);
      await tx.$queryRaw`SELECT id FROM "ParcelBill" WHERE id = ${id} FOR UPDATE`;
      const bill = await tx.parcelBill.findFirstOrThrow({
        where: { id, campusId },
      });
      if (bill.status === result && bill.reference === reference.trim())
        return bill;
      if (
        !['payable', 'processing'].includes(bill.status) ||
        bill.payable <= 0 ||
        bill.role === 'platform'
      )
        throw new BadRequestException('此账单不能登记付款');
      if (bill.status === 'processing' && result === 'processing')
        throw new BadRequestException('人工付款结果待核，请勿重复打款');
      if (result === 'failed' && bill.status !== 'processing')
        throw new BadRequestException('仅可登记已发起付款的核对结果');
      if (bill.status !== 'processing') {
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
            throw new BadRequestException('关联订单有未核对的金额，请刷新账单');
      }
      const status = result === 'failed' ? 'payable' : result;
      const updated = await tx.parcelBill.update({
        where: { id },
        data: {
          status,
          paidAt: result === 'paid' ? new Date() : null,
          actor,
          reference: reference.trim(),
        },
      });
      if (result === 'paid') {
        if (bill.role === 'runner')
          await tx.notification.create({
            data: {
              businessType: 'parcel',
              userId: bill.payee,
              type: 'settlement',
              title: '代拿报酬已打款',
              content:
                bill.period +
                ' 周账已核实付款 ¥' +
                (bill.payable / 100).toFixed(2) +
                '。',
            },
          });
        return updated;
      }
      if (result !== 'failed') return updated;
      // A verified failed transfer never left the account. Apply any reductions
      // received while the bank's result was still unknown to this unpaid bill.
      const orderIds = [...new Set(rows.map((row) => row.orderId))];
      for (const orderId of orderIds) {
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
    });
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
      WHERE p."eligibleAt" IS NULL AND p."billId" IS NULL AND s."frozenUntil" <= NOW() AND s.review IS NULL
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
      FROM "ParcelPosting" WHERE "billId" IS NULL AND "eligibleAt" < ${start}
      ORDER BY period, "campusId",role,payee LIMIT 100`;
    for (const group of groups)
      await this.db.$transaction(async (tx) => {
        const { period, ...account } = group;
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${JSON.stringify(account)}))::text`;
        const from = new Date(period + 'T00:00:00+08:00');
        const until = new Date(+from + 7 * day);
        // A dispute or refund can be entered after a posting matures. Serialize
        // the last eligibility check with changes to the affected orders.
        await tx.$queryRaw`SELECT o.id FROM "ParcelOrder" o WHERE EXISTS (
          SELECT 1 FROM "ParcelPosting" p WHERE p."orderId"=o.id AND p."campusId"=${account.campusId}
          AND p.role=${account.role} AND p.payee=${account.payee} AND p."billId" IS NULL
          AND p."eligibleAt">=${from} AND p."eligibleAt"<${until}
        ) ORDER BY o.id FOR UPDATE`;
        const items = await tx.parcelPosting.findMany({
          where: {
            ...account,
            billId: null,
            eligibleAt: { gte: from, lt: new Date(+from + 7 * day) },
          },
        });
        if (!items.length) return;
        const subtotal = items.reduce((sum, line) => sum + line.amount, 0);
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
        await tx.parcelPosting.updateMany({
          where: { id: { in: items.map((i) => i.id) } },
          data: { billId: bill.id },
        });
      });
  }
}
