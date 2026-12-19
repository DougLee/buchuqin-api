import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ParcelOrder, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { jsonStr } from '../common/order-types';
import { formatYuan } from '../common/money';
import { BEIJING_OFFSET_MS } from '../common/time';
import { ParcelCouponService, fields } from './parcel-finance-coupons';
import { maskContactName } from './parcel-rules';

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

export function parcelWeek(date: Date) {
  const local = new Date(date.getTime() + BEIJING_OFFSET_MS);
  local.setUTCHours(0, 0, 0, 0);
  local.setUTCDate(local.getUTCDate() - ((local.getUTCDay() + 6) % 7));
  return {
    period: local.toISOString().slice(0, 10),
    starts: new Date(local.getTime() - BEIJING_OFFSET_MS),
  };
}

export abstract class ParcelLedger extends ParcelCouponService {
  protected state(tx: Tx, order: ParcelOrder) {
    return tx.parcelFinanceState.upsert({
      where: { orderId: order.id },
      update: {},
      create: { orderId: order.id, campusId: order.campusId, targets: zero() },
    });
  }

  protected lockOrder(tx: Tx, orderId: string) {
    return tx.$queryRaw`SELECT id FROM "ParcelOrder" WHERE id = ${orderId} FOR UPDATE`;
  }

  async hold(tx: Tx, order: ParcelOrder, reason: string) {
    await this.state(tx, order);
    await tx.parcelFinanceState.update({
      where: { orderId: order.id },
      data: { review: '履约异常：' + reason },
    });
    await tx.parcelPosting.updateMany({
      where: { orderId: order.id, billId: null },
      data: { eligibleAt: null },
    });
  }

  async releaseHold(tx: Tx, order: ParcelOrder) {
    await this.state(tx, order);
    await tx.parcelFinanceState.update({
      where: { orderId: order.id },
      data: { review: null },
    });
    await tx.parcelPosting.updateMany({
      where: { orderId: order.id, billId: null, eligibleAt: null },
      data: { eligibleAt: new Date(Date.now() + day) },
    });
  }

  private payees(order: ParcelOrder): Record<keyof Net, string> {
    const snap = fields(order.snapshot);
    return {
      runner: order.runnerId ?? '',
      station: jsonStr(snap.stationPayee, order.stationName),
      campus: order.campusId,
      platform: 'platform',
    };
  }

  async onCompleted(tx: Tx, order: ParcelOrder) {
    const st = await this.state(tx, order);
    if (st.review || order.issueStatus === 'open') return;
    const snap = fields(order.snapshot);
    const split = fields(snap.split);
    const targets: Net = {
      runner: order.runnerId
        ? Number(split.runner ?? Math.max(0, order.reward - (order.tip ?? 0))) +
          (order.tip ?? 0)
        : 0,
      station: Number(split.station ?? 0),
      campus: Number(split.campus ?? 0),
      platform: Number(split.platform ?? 0),
    };
    const campusCost = Math.round(
      (order.discount * Number(snap.campusCouponBps ?? 7000)) / 10000,
    );
    const platformCost = order.discount - campusCost;
    await tx.parcelFinanceState.update({
      where: { orderId: order.id },
      data: { targets, campusCost, platformCost },
    });
    const existing = await tx.parcelPosting.count({
      where: { orderId: order.id },
    });
    if (existing) return;
    const payees = this.payees(order);
    const eligibleAt = new Date(
      (order.completedAt ?? new Date()).getTime() + day,
    );
    for (const role of roles) {
      if (!payees[role] || targets[role] === 0) continue;
      await tx.parcelPosting.create({
        data: {
          orderId: order.id,
          campusId: order.campusId,
          role,
          payee: payees[role],
          amount: targets[role],
          reason: '订单完成结算',
          eligibleAt,
        },
      });
    }
  }

  protected async requestRefundLine(
    tx: Tx,
    order: ParcelOrder,
    tradeId: string,
    amount: number,
    reason: string,
  ) {
    if (amount <= 0) return;
    const prev = await tx.parcelRefundLine.aggregate({
      where: { tradeId },
      _sum: { amount: true },
    });
    const cumulative = (prev._sum.amount ?? 0) + amount;
    await tx.parcelRefundLine.create({
      data: {
        id: 'PFR' + randomUUID().replace(/-/g, '').slice(0, 29),
        orderId: order.id,
        tradeId,
        amount,
        cumulative,
        reason: reason.slice(0, 80),
        nextCheckAt: new Date(),
      },
    });
  }

  async refundOrder(
    tx: Tx,
    order: ParcelOrder,
    amount: number,
    reason: string,
    voidUnbilled = false,
  ) {
    await this.state(tx, order);
    const trades = await tx.parcelTrade.findMany({
      where: { orderId: order.id, status: { in: ['paid', 'late'] } },
      orderBy: { createdAt: 'asc' },
    });
    if (!trades.length)
      throw new BadRequestException('该订单没有已支付交易可退款');
    const balances: Array<{ tradeId: string; remaining: number }> = [];
    let totalRemaining = 0;
    for (const t of trades) {
      const prev = await tx.parcelRefundLine.aggregate({
        where: { tradeId: t.id },
        _sum: { amount: true },
      });
      const rem = Math.max(0, t.amount - (prev._sum.amount ?? 0));
      if (rem > 0) {
        balances.push({ tradeId: t.id, remaining: rem });
        totalRemaining += rem;
      }
    }
    if (amount <= 0 || amount > totalRemaining)
      throw new BadRequestException(
        `可退余额为 ¥${formatYuan(totalRemaining)}`,
      );
    let left = amount;
    for (const b of balances) {
      if (left <= 0) break;
      const take = Math.min(left, b.remaining);
      await this.requestRefundLine(tx, order, b.tradeId, take, reason);
      left -= take;
    }
    const shouldVoid = voidUnbilled || amount === totalRemaining;
    if (shouldVoid) {
      await tx.parcelPosting.deleteMany({
        where: { orderId: order.id, billId: null },
      });
    }
    await tx.parcelFinanceState.update({
      where: { orderId: order.id },
      data: {
        requestedRefund: { increment: amount },
        ...(shouldVoid ? { targets: zero() } : {}),
      },
    });
  }

  protected async restoreVoucher(tx: Tx, order: ParcelOrder) {
    if (!order.couponId) return;
    const v = await tx.parcelVoucher.findUnique({
      where: { id: order.couponId },
    });
    if (!v || v.orderId !== order.id || v.status === 'available') return;
    if (v.endsAt > new Date()) {
      await tx.parcelVoucher.update({
        where: { id: v.id },
        data: { status: 'available', orderId: null },
      });
    }
  }

  async onClosed(tx: Tx, order: ParcelOrder, reason = '订单关闭退款') {
    await this.state(tx, order);
    await this.restoreVoucher(tx, order);
    const paidTrades = await tx.parcelTrade.findMany({
      where: { orderId: order.id, status: { in: ['paid', 'late'] } },
    });
    let totalRefund = 0;
    for (const t of paidTrades) {
      const prev = await tx.parcelRefundLine.aggregate({
        where: { tradeId: t.id },
        _sum: { amount: true },
      });
      const remain = t.amount - (prev._sum.amount ?? 0);
      if (remain > 0) {
        await this.requestRefundLine(tx, order, t.id, remain, reason);
        totalRefund += remain;
      }
    }
    if (totalRefund > 0) {
      await tx.parcelFinanceState.update({
        where: { orderId: order.id },
        data: { requestedRefund: { increment: totalRefund }, targets: zero() },
      });
    }
    await tx.parcelPosting.deleteMany({
      where: { orderId: order.id, billId: null },
    });
  }

  async earnings(userId: string, page = 1, view = 'orders') {
    const p = Math.max(1, Math.trunc(Number(page) || 1));
    const pageSize = 20;
    const [
      settledAgg,
      unpaidBillAgg,
      unbilledAgg,
      estimatedAgg,
      completedCount,
      activeCount,
    ] = await Promise.all([
      this.db.parcelBill.aggregate({
        where: { role: 'runner', payee: userId, status: 'paid' },
        _sum: { payable: true },
      }),
      this.db.parcelBill.aggregate({
        where: {
          role: 'runner',
          payee: userId,
          status: { notIn: ['paid', 'no_payment'] },
        },
        _sum: { payable: true },
      }),
      this.db.parcelPosting.aggregate({
        where: { role: 'runner', payee: userId, billId: null },
        _sum: { amount: true },
      }),
      this.db.parcelOrder.aggregate({
        where: {
          runnerId: userId,
          status: { in: ['accepted', 'delivering', 'delivered'] },
        },
        _sum: { reward: true },
      }),
      this.db.parcelOrder.count({
        where: { runnerId: userId, status: 'completed' },
      }),
      this.db.parcelOrder.count({
        where: {
          runnerId: userId,
          status: { in: ['accepted', 'delivering', 'delivered'] },
        },
      }),
    ]);
    const summary = {
      settled: settledAgg._sum.payable ?? 0,
      pending:
        (unbilledAgg._sum.amount ?? 0) + (unpaidBillAgg._sum.payable ?? 0),
      estimated: estimatedAgg._sum.reward ?? 0,
      totalOrders: completedCount + activeCount,
      completedOrders: completedCount,
      activeOrders: activeCount,
    };
    if (view === 'bills') {
      const [bills, total] = await Promise.all([
        this.db.parcelBill.findMany({
          where: { role: 'runner', payee: userId },
          orderBy: { period: 'desc' },
          skip: (p - 1) * pageSize,
          take: pageSize,
        }),
        this.db.parcelBill.count({ where: { role: 'runner', payee: userId } }),
      ]);
      const campuses = new Map(
        (
          await this.db.campus.findMany({
            where: { id: { in: [...new Set(bills.map((b) => b.campusId))] } },
            select: { id: true, name: true },
          })
        ).map((c) => [c.id, c.name]),
      );
      return {
        summary,
        list: bills.map((b) => ({
          id: b.id,
          campusName: campuses.get(b.campusId) ?? null,
          period: b.period,
          status: b.status,
          payable: b.payable,
          transferAmount: b.transferAmount,
          paidAt: b.paidAt,
          transferRecordedAt: b.transferRecordedAt,
          carryIn: b.carryIn,
          carryOut: b.carryOut,
          differencePeriod: null,
          differenceSources: [],
        })),
        total,
        page: p,
        pageSize,
      };
    }
    const [postings, activeOrders] = await Promise.all([
      this.db.parcelPosting.findMany({
        where: { role: 'runner', payee: userId },
        orderBy: { createdAt: 'desc' },
      }),
      this.db.parcelOrder.findMany({
        where: {
          runnerId: userId,
          status: { in: ['accepted', 'delivering', 'delivered'] },
        },
        orderBy: { acceptedAt: 'desc' },
      }),
    ]);
    const billIds = [
      ...new Set(postings.map((r) => r.billId).filter((x): x is string => !!x)),
    ];
    const billMap = billIds.length
      ? new Map(
          (
            await this.db.parcelBill.findMany({
              where: { id: { in: billIds } },
              select: { id: true, period: true, status: true },
            })
          ).map((b) => [b.id, b]),
        )
      : new Map<string, { id: string; period: string; status: string }>();
    const all = [
      ...activeOrders.map((o) => {
        const snap = (
          o.snapshot && typeof o.snapshot === 'object' ? o.snapshot : {}
        ) as { packages?: unknown[] };
        return {
          id: 'est:' + o.id,
          orderId: o.id,
          shortNo: o.id.slice(-6).toUpperCase(),
          amount: o.reward,
          status: 'estimated',
          billPeriod: null,
          createdAt: o.acceptedAt ?? o.createdAt,
          stationName: o.stationName,
          buildingName: o.buildingName,
          mode: o.mode,
          size: o.size,
          packageCount:
            Array.isArray(snap.packages) && snap.packages.length
              ? snap.packages.length
              : 1,
          contactMask: maskContactName(o.contactName),
        };
      }),
      ...postings.map((row) => {
        const bill = row.billId ? billMap.get(row.billId) : undefined;
        return {
          id: row.id,
          orderId: row.orderId,
          shortNo: row.orderId.slice(-6).toUpperCase(),
          amount: row.amount,
          status:
            bill?.status === 'paid'
              ? 'paid'
              : row.billId
                ? 'billed'
                : 'pending',
          billPeriod: bill?.period ?? null,
          createdAt: row.createdAt,
          stationName: '',
          buildingName: '',
          mode: '',
          size: '',
          packageCount: 1,
          contactMask: '',
        };
      }),
    ];
    const slice = all.slice((p - 1) * pageSize, p * pageSize);
    const missingOrderIds = [
      ...new Set(
        slice.filter((item) => !item.stationName).map((item) => item.orderId),
      ),
    ];
    if (missingOrderIds.length) {
      const orderRows = await this.db.parcelOrder.findMany({
        where: { id: { in: missingOrderIds } },
        select: {
          id: true,
          stationName: true,
          buildingName: true,
          mode: true,
          size: true,
          contactName: true,
          snapshot: true,
        },
      });
      const orderMap = new Map(orderRows.map((o) => [o.id, o]));
      for (const item of slice) {
        if (item.stationName) continue;
        const o = orderMap.get(item.orderId);
        if (!o) continue;
        const snap = (
          o.snapshot && typeof o.snapshot === 'object' ? o.snapshot : {}
        ) as { packages?: unknown[] };
        item.stationName = o.stationName;
        item.buildingName = o.buildingName;
        item.mode = o.mode;
        item.size = o.size;
        item.packageCount =
          Array.isArray(snap.packages) && snap.packages.length
            ? snap.packages.length
            : 1;
        item.contactMask = maskContactName(o.contactName);
      }
    }
    return {
      summary,
      list: slice,
      total: all.length,
      page: p,
      pageSize,
    };
  }

  async bills(campusId: string, page = 1) {
    const p = Math.max(1, Math.trunc(Number(page) || 1));
    const pageSize = 20;
    const [rows, total] = await Promise.all([
      this.db.parcelBill.findMany({
        where: { campusId },
        orderBy: [{ period: 'desc' }, { createdAt: 'desc' }],
        skip: (p - 1) * pageSize,
        take: pageSize,
      }),
      this.db.parcelBill.count({ where: { campusId } }),
    ]);
    const runnerIds = [
      ...new Set(rows.filter((r) => r.role === 'runner').map((r) => r.payee)),
    ];
    const users = runnerIds.length
      ? new Map(
          (
            await this.db.user.findMany({
              where: { id: { in: runnerIds } },
              select: { id: true, nickname: true, phone: true },
            })
          ).map((u) => [
            u.id,
            u.nickname && u.phone
              ? `${u.nickname}（${u.phone}）`
              : u.nickname || u.phone || u.id,
          ]),
        )
      : new Map<string, string>();
    return {
      list: rows.map((r) => ({
        ...r,
        payeeName:
          r.role === 'runner'
            ? users.get(r.payee) || r.payee
            : r.role === 'campus'
              ? '校区运营'
              : r.payee,
      })),
      total,
      page: p,
      pageSize,
    };
  }

  async recordPayment(
    campusId: string,
    billId: string,
    actor: string,
    reference: string,
  ) {
    if (!reference.trim()) throw new BadRequestException('请填写付款凭证');
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ParcelBill" WHERE id = ${billId} FOR UPDATE`;
      const bill = await tx.parcelBill.findFirst({
        where: { id: billId, campusId },
      });
      if (!bill) throw new NotFoundException('账单不存在');
      if (bill.status === 'paid') return bill;
      if (bill.payable <= 0) throw new BadRequestException('该账单无需打款');
      const now = new Date();
      const updated = await tx.parcelBill.update({
        where: { id: billId },
        data: {
          status: 'paid',
          reference: reference.trim().slice(0, 200),
          paidAt: now,
          transferAmount: bill.payable,
          transferRecordedAt: now,
        },
      });
      await tx.auditLog.create({
        data: {
          campusId,
          operator: actor,
          entityType: 'parcelBill',
          entityId: billId,
          action: 'parcel.bill.pay',
          after: { reference: updated.reference, payable: updated.payable },
        },
      });
      return updated;
    });
  }

  protected async matureAndBill() {
    const now = new Date();
    const { period } = parcelWeek(now);
    const due = await this.db.parcelPosting.findMany({
      where: {
        billId: null,
        eligibleAt: { lte: now },
        role: { not: 'platform' },
      },
      take: 200,
    });
    const groups = new Map<string, typeof due>();
    for (const row of due) {
      const key = `${row.campusId}|${row.role}|${row.payee}`;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(row);
    }
    for (const rows of groups.values()) {
      const sample = rows[0];
      const amount = rows.reduce((s, r) => s + r.amount, 0);
      if (amount <= 0) continue;
      await this.db.$transaction(async (tx) => {
        const bill = await tx.parcelBill.upsert({
          where: {
            campusId_role_payee_period: {
              campusId: sample.campusId,
              role: sample.role,
              payee: sample.payee,
              period,
            },
          },
          create: {
            campusId: sample.campusId,
            role: sample.role,
            payee: sample.payee,
            period,
            amount,
            carryIn: 0,
            carryOut: 0,
            payable: amount,
            status: 'payable',
          },
          update: {
            amount: { increment: amount },
            payable: { increment: amount },
          },
        });
        await tx.parcelPosting.updateMany({
          where: { id: { in: rows.map((r) => r.id) }, billId: null },
          data: { billId: bill.id },
        });
      });
    }
  }
}
