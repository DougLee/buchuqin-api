import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ParcelOrder, ParcelTrade } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { ParcelLedger } from './parcel-finance-ledger';
import {
  acceptWindowMs,
  type OrderSnapshot,
  pickupWindowMs,
  platformOf,
  settingsOf,
} from './parcel-rules';

type WechatTrade = {
  out_trade_no?: string;
  transaction_id?: string;
  appid?: string;
  mchid?: string;
  amount?: { total?: number };
};

const minute = 60000;

@Injectable()
export class ParcelFinanceService extends ParcelLedger {
  private readonly log = new Logger(ParcelFinanceService.name);

  constructor(
    db: PrismaService,
    private readonly payments: PaymentsService,
  ) {
    super(db);
    payments.registerParcelHandler({
      paid: (trade) => this.onPaid(trade),
      refund: (refundNo) => this.onRefundNotice(refundNo),
    });
  }

  private async validBase(order: ParcelOrder, now: Date) {
    if (order.status !== 'pending_payment' || order.payBy <= now) return false;
    const [config, dbBuilding] = await Promise.all([
      this.db.parcelConfig.findUnique({ where: { campusId: order.campusId } }),
      this.db.building.findUnique({
        where: { id: order.buildingId },
        select: { campusId: true, status: true },
      }),
    ]);
    const s = settingsOf(config);
    const p = platformOf(config);
    if (!p.enabled || s.open === false) return false;
    if (!(s.stations ?? []).some((x) => x.id === order.stationId && x.enabled))
      return false;
    if (
      dbBuilding &&
      (dbBuilding.campusId !== order.campusId || dbBuilding.status !== 'active')
    )
      return false;
    return true;
  }

  async pay(buyerId: string, id: string) {
    const now = new Date();
    const order = await this.db.parcelOrder.findUnique({ where: { id } });
    if (!order || order.buyerId !== buyerId)
      throw new NotFoundException('订单不存在');
    const amount = Math.max(0, order.fee - order.discount) + (order.tip ?? 0);
    if (amount <= 0) return { paid: true };
    if (!(await this.validBase(order, now)))
      throw new BadRequestException('订单已不可支付');
    const user = await this.db.user.findUnique({
      where: { id: buyerId },
      select: { openid: true },
    });
    if (!user?.openid) throw new BadRequestException('请重新登录微信后再支付');
    const merchant = await this.payments.parcelMerchant(order.campusId);

    const trade = await this.db.$transaction(async (tx) => {
      await this.lockOrder(tx, id);
      const current = await tx.parcelOrder.findUniqueOrThrow({ where: { id } });
      if (current.status !== 'pending_payment' || current.payBy <= now)
        throw new BadRequestException('订单已不可支付');
      const existing = await tx.parcelTrade.findFirst({
        where: { orderId: id, kind: 'base', status: 'pending' },
      });
      if (existing && existing.expiresAt > now) return existing;
      return tx.parcelTrade.create({
        data: {
          id: 'PFT' + randomUUID().replace(/-/g, '').slice(0, 29),
          orderId: id,
          campusId: current.campusId,
          kind: 'base',
          amount,
          merchantId: merchant.merchantId,
          appId: merchant.appId,
          expiresAt: current.payBy,
          nextCheckAt: new Date(now.getTime() + minute),
        },
      });
    });

    const payment = await this.payments.parcelPrepay(
      order.campusId,
      trade,
      user.openid,
    );
    return { payment };
  }

  /** 消费者同意并支付跑腿员发起的规格补差价（复用 ParcelTrade，kind='surcharge:<id>'）。 */
  async paySurcharge(buyerId: string, id: string) {
    const now = new Date();
    const order = await this.db.parcelOrder.findUnique({ where: { id } });
    if (!order || order.buyerId !== buyerId)
      throw new NotFoundException('订单不存在');
    const snap = (order.snapshot || {}) as unknown as OrderSnapshot;
    const sc = snap.surcharge;
    if (
      order.status !== 'accepted' ||
      order.pickedAt ||
      !sc ||
      sc.status !== 'pending' ||
      sc.amount <= 0
    ) {
      throw new BadRequestException('当前没有待支付的规格补差价申请');
    }
    const user = await this.db.user.findUnique({
      where: { id: buyerId },
      select: { openid: true },
    });
    if (!user?.openid) throw new BadRequestException('请重新登录微信后再支付');
    const merchant = await this.payments.parcelMerchant(order.campusId);
    const tradeKind = 'surcharge:' + sc.id;
    const expiresAt = new Date(now.getTime() + 15 * minute);

    const trade = await this.db.$transaction(async (tx) => {
      await this.lockOrder(tx, id);
      const current = await tx.parcelOrder.findUniqueOrThrow({ where: { id } });
      const curSnap = (current.snapshot || {}) as unknown as OrderSnapshot;
      const curSc = curSnap.surcharge;
      if (
        current.status !== 'accepted' ||
        current.pickedAt ||
        !curSc ||
        curSc.status !== 'pending' ||
        curSc.id !== sc.id
      ) {
        throw new BadRequestException('加价申请状态已变化，请刷新页面');
      }
      const existing = await tx.parcelTrade.findFirst({
        where: { orderId: id, kind: tradeKind, status: 'pending' },
      });
      if (existing && existing.expiresAt > now) return existing;
      return tx.parcelTrade.create({
        data: {
          id: 'PFT' + randomUUID().replace(/-/g, '').slice(0, 29),
          orderId: id,
          campusId: current.campusId,
          kind: tradeKind,
          amount: curSc.amount,
          merchantId: merchant.merchantId,
          appId: merchant.appId,
          expiresAt,
          nextCheckAt: new Date(now.getTime() + 15000),
        },
      });
    });

    const payment = await this.payments.parcelPrepay(
      order.campusId,
      trade,
      user.openid,
    );
    return { payment };
  }

  async onPaid(event: WechatTrade) {
    if (!event.out_trade_no) return;
    await this.db.$transaction(async (tx) => {
      const trade = await tx.parcelTrade.findUnique({
        where: { id: event.out_trade_no },
      });
      if (!trade || trade.status === 'paid' || trade.status === 'late') return;
      if (event.amount?.total != null && event.amount.total !== trade.amount)
        return;
      if (event.mchid && event.mchid !== trade.merchantId) return;
      if (event.appid && event.appid !== trade.appId) return;
      await this.lockOrder(tx, trade.orderId);
      const order = await tx.parcelOrder.findUniqueOrThrow({
        where: { id: trade.orderId },
      });
      const now = new Date();
      if (trade.kind.startsWith('surcharge:')) {
        const scId = trade.kind.slice('surcharge:'.length);
        const snap = (order.snapshot || {}) as unknown as OrderSnapshot;
        const sc = snap.surcharge;
        const effective =
          order.status === 'accepted' &&
          !order.pickedAt &&
          !!sc &&
          sc.id === scId &&
          sc.status === 'pending' &&
          sc.amount === trade.amount;
        await tx.parcelTrade.update({
          where: { id: trade.id },
          data: {
            status: effective ? 'paid' : 'late',
            transactionId: event.transaction_id ?? trade.transactionId,
            nextCheckAt: null,
          },
        });
        if (effective && sc) {
          const nextSnap: OrderSnapshot = {
            ...snap,
            split: sc.newSplit,
            packages: sc.newPackages,
            surcharge: {
              ...sc,
              status: 'paid',
              tradeId: trade.id,
              paidAt: now.toISOString(),
            },
          };
          await tx.parcelOrder.update({
            where: { id: order.id },
            data: {
              size: sc.newSize,
              fee: sc.newFee,
              reward: sc.newSplit.runner + (order.tip ?? 0),
              pickupBy: new Date(now.getTime() + pickupWindowMs(snap)),
              snapshot: nextSnap as unknown as Record<string, never>,
            },
          });
          await tx.parcelEvent.create({
            data: {
              orderId: order.id,
              actorId: order.buyerId,
              kind: 'surcharge-paid',
              note: `消费者已同意并支付规格差价 ¥${(trade.amount / 100).toFixed(2)}`,
            },
          });
        } else {
          await this.requestRefundLine(
            tx,
            order,
            trade.id,
            trade.amount,
            '加价失效后晚到支付自动退回',
          );
          await tx.parcelEvent.create({
            data: {
              orderId: order.id,
              actorId: 'system',
              kind: 'late_payment',
              note: '加价单失效后到账已自动退款',
            },
          });
        }
        return;
      }
      const effective = order.status === 'pending_payment';
      await tx.parcelTrade.update({
        where: { id: trade.id },
        data: {
          status: effective ? 'paid' : 'late',
          transactionId: event.transaction_id ?? trade.transactionId,
          nextCheckAt: null,
        },
      });
      if (effective) {
        await tx.parcelOrder.update({
          where: { id: order.id },
          data: {
            status: 'waiting',
            effectiveAt: now,
            acceptBy: new Date(
              now.getTime() +
                acceptWindowMs(order.snapshot as unknown as OrderSnapshot),
            ),
          },
        });
        await this.activateCoupon(tx, order);
        await tx.parcelEvent.create({
          data: {
            orderId: order.id,
            actorId: order.buyerId,
            kind: 'paid',
            note: '服务费支付成功',
          },
        });
      } else {
        await this.requestRefundLine(
          tx,
          order,
          trade.id,
          trade.amount,
          '关单后晚到支付自动退回',
        );
        await tx.parcelEvent.create({
          data: {
            orderId: order.id,
            actorId: 'system',
            kind: 'late_payment',
            note: '关单后到账已自动退款',
          },
        });
      }
    });
  }

  private async checkTrade(trade: ParcelTrade) {
    const state = await this.payments.parcelTradeState(trade.campusId, trade);
    if (state.trade_state === 'SUCCESS') {
      await this.onPaid({
        out_trade_no: trade.id,
        transaction_id: state.transaction_id,
        amount: { total: trade.amount },
      });
    } else if (
      state.trade_state &&
      ['CLOSED', 'NOTPAY', 'NOTFOUND', 'REVOKED', 'PAYERROR'].includes(
        state.trade_state,
      ) &&
      trade.expiresAt <= new Date()
    ) {
      await this.db.parcelTrade.updateMany({
        where: { id: trade.id, status: 'pending' },
        data: { status: 'expired', nextCheckAt: null },
      });
    }
  }

  async checkExpiredBase(orderId: string) {
    const trade = await this.db.parcelTrade.findFirst({
      where: { orderId, kind: 'base', status: 'pending' },
    });
    if (!trade) return;
    try {
      await this.checkTrade(trade);
    } catch {
      await this.db.parcelTrade.update({
        where: { id: trade.id },
        data: { nextCheckAt: new Date(Date.now() + 2 * minute) },
      });
    }
  }

  /** 主动向微信查单同步待支付加价交易（支付返回页面即刻刷新状态，无需干等异步回调或 cron）。 */
  async syncPendingSurcharge(orderId: string): Promise<boolean> {
    const trades = await this.db.parcelTrade.findMany({
      where: {
        orderId,
        kind: { startsWith: 'surcharge:' },
        status: 'pending',
      },
      orderBy: { createdAt: 'desc' },
      take: 3,
    });
    let changed = false;
    for (const trade of trades) {
      try {
        await this.checkTrade(trade);
        const fresh = await this.db.parcelTrade.findUnique({
          where: { id: trade.id },
          select: { status: true },
        });
        if (fresh && fresh.status !== 'pending') changed = true;
      } catch {
        /* 查单异常不阻塞页面读取，由异步回调/定时对账兜底 */
      }
    }
    return changed;
  }

  private async onRefundNotice(refundNo: string) {
    const line = await this.db.parcelRefundLine.findFirst({
      where: { OR: [{ id: refundNo }, { merchantRefundNo: refundNo }] },
      select: { id: true },
    });
    if (line) await this.reconcileRefund(line.id, true);
  }

  private async reconcileRefund(id: string, notify = false) {
    const now = new Date();
    const line = await this.db.parcelRefundLine.findUnique({ where: { id } });
    if (!line || line.status === 'succeeded') return;
    if (!notify && line.nextCheckAt > now) return;
    const refundNo = line.merchantRefundNo ?? line.id;
    const won = await this.db.parcelRefundLine.updateMany({
      where: { id, status: line.status, attempts: line.attempts },
      data: {
        status: 'processing',
        nextCheckAt: new Date(+now + minute),
        attempts: { increment: 1 },
      },
    });
    if (!won.count) return;
    const trade = await this.db.parcelTrade.findUniqueOrThrow({
      where: { id: line.tradeId },
    });
    let result: { status: string; refundId?: string };
    try {
      result =
        line.status === 'requested' && !notify
          ? await this.payments.applyWechatRefund(
              trade.id,
              trade.amount,
              line.amount,
              refundNo,
              line.reason,
              trade.campusId,
              trade.merchantId,
            )
          : await this.payments.queryWechatRefund(refundNo, trade.campusId, {
              preserveUnknown: true,
              expectedMerchantId: trade.merchantId,
            });
    } catch {
      await this.db.parcelRefundLine.update({
        where: { id },
        data: {
          status: 'unknown',
          nextCheckAt: new Date(
            Date.now() + Math.min(30, line.attempts + 1) * minute,
          ),
        },
      });
      return;
    }
    const succeeded = result.status === 'SUCCESS';
    const failed = ['CLOSED', 'ABNORMAL'].includes(result.status);
    await this.db.parcelRefundLine.update({
      where: { id },
      data: {
        status: succeeded ? 'succeeded' : failed ? 'failed' : 'processing',
        gatewayId: result.refundId ?? line.gatewayId,
        gatewayStatus: result.status,
        nextCheckAt:
          succeeded || failed
            ? new Date(Date.now() + 365 * 86400000)
            : new Date(Date.now() + 2 * minute),
      },
    });
  }

  async triggerRefunds(orderId: string) {
    const lines = await this.db.parcelRefundLine.findMany({
      where: { orderId, status: 'requested' },
      select: { id: true },
    });
    for (const line of lines) {
      await this.reconcileRefund(line.id).catch((e) =>
        this.log.warn(
          '即时发起退款失败 ' + line.id + ': ' + (e as Error).message,
        ),
      );
    }
  }

  @Cron('*/30 * * * * *')
  async reconcile() {
    const now = new Date();
    const dueTrades = await this.db.parcelTrade.findMany({
      where: { status: 'pending', nextCheckAt: { lte: now } },
      take: 30,
    });
    for (const t of dueTrades) {
      await this.checkTrade(t).catch((e) =>
        this.log.warn('对账交易失败 ' + t.id + ': ' + (e as Error).message),
      );
    }
    const dueRefunds = await this.db.parcelRefundLine.findMany({
      where: {
        status: { in: ['requested', 'processing', 'unknown'] },
        nextCheckAt: { lte: now },
      },
      take: 30,
    });
    for (const r of dueRefunds) {
      await this.reconcileRefund(r.id).catch((e) =>
        this.log.warn('对账退款失败 ' + r.id + ': ' + (e as Error).message),
      );
    }
    await this.matureAndBill().catch((e) =>
      this.log.warn('周账单生成失败: ' + (e as Error).message),
    );
  }
}
