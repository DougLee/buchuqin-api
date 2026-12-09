import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ParcelOrder, ParcelTrade, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentsService, WechatTrade } from '../payments/payments.service';
import { ParcelLedger } from './parcel-finance-ledger';
import {
  ACCEPT_WINDOW_MS,
  platformOf,
  settingsOf,
  stationHours,
} from './parcel-rules';

const minute = 60_000;
const refundHold = '微信原路退款未完成，须核对原交易';
const refundReviews = [refundHold, '履约异常：' + refundHold];
const makeTradeNo = () => 'PFT' + randomUUID().replaceAll('-', '').slice(0, 28);

@Injectable()
export class ParcelFinanceService extends ParcelLedger {
  private readonly log = new Logger(ParcelFinanceService.name);
  constructor(
    db: PrismaService,
    private readonly payments: PaymentsService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {
    super(db);
    payments.registerParcelHandler({
      paid: (event) => this.onPaid(event),
      // A notification wakes the original merchant's query. Only its verified result applies.
      refund: (no) => this.onRefundNotice(no),
    });
  }

  async stopCoupon(campusId: string, id: string, operator?: string) {
    return this.db.$transaction(async (tx) => {
      const updated = await tx.parcelCouponTemplate.updateMany({
        where: { id, campusId, active: true },
        data: { active: false },
      });
      if (
        !updated.count &&
        !(await tx.parcelCouponTemplate.count({ where: { id, campusId } }))
      )
        throw new NotFoundException('券模板不存在');
      if (updated.count && operator)
        await tx.auditLog.create({
          data: {
            campusId,
            operator,
            entityType: 'parcelCoupon',
            entityId: id,
            action: 'parcel.coupon.stop',
            after: { active: false },
          },
        });
      return { id, active: false };
    });
  }

  private lockPaymentConfig(tx: Prisma.TransactionClient, campusId: string) {
    // Configuration changes take the exclusive campus lock before closing unpaid orders.
    return tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${'parcel:campus:' + campusId},0))`;
  }

  private async validBase(
    tx: Prisma.TransactionClient,
    order: ParcelOrder,
    now: Date,
  ) {
    if (order.status !== 'pending_payment' || order.payBy <= now) return false;
    const [row, dbBuilding] = await Promise.all([
      tx.parcelConfig.findUnique({
        where: { campusId: order.campusId },
      }),
      tx.building.findUnique({
        where: { id: order.buildingId },
        select: { status: true, campusId: true },
      }),
    ]);
    if (!platformOf(row).enabled) return false;
    const settings = settingsOf(row);
    if (settings.open === false) return false;
    const station = settings.stations?.find(
      (s) => s.id === order.stationId && s.enabled,
    );
    if (!station) return false;
    if (
      dbBuilding &&
      (dbBuilding.campusId !== order.campusId || dbBuilding.status !== 'active')
    )
      return false;
    return stationHours(settings, station, now).open;
  }

  private validTip(order: ParcelOrder, now: Date) {
    return (
      order.status === 'waiting' &&
      !order.runnerId &&
      order.tip === 0 &&
      !!order.effectiveAt &&
      now.getTime() >= order.effectiveAt.getTime() + 10 * minute &&
      !!order.acceptBy &&
      now < order.acceptBy
    );
  }

  private async replaceUnpaidTip(orderId: string, amount: number) {
    const previous = await this.db.parcelTrade.findFirst({
      where: {
        orderId,
        kind: 'tip',
        status: 'pending',
        amount: { not: amount },
      },
    });
    if (!previous) return;
    let event = await this.payments.parcelTradeState(
      previous.campusId,
      previous,
    );
    if (event.trade_state === 'NOTPAY') {
      await this.payments.closeWechatOrder({
        orderNo: previous.id,
        campusId: previous.campusId,
        expectedMerchantId: previous.merchantId,
      });
      event = await this.payments.parcelTradeState(previous.campusId, previous);
    }
    if (event.trade_state === 'SUCCESS') {
      await this.onPaid(event);
      throw new BadRequestException('上一笔加价已到账，请刷新订单');
    }
    const notCreated =
      event.trade_state === 'NOTFOUND' &&
      Date.now() - previous.createdAt.getTime() >= minute;
    if (
      !notCreated &&
      !['CLOSED', 'REVOKED', 'PAYERROR'].includes(event.trade_state || '')
    )
      throw new BadRequestException('上一笔加价仍在核对，请先查看原交易');
    // Retain the gateway identifier for a delayed callback while freeing this
    // amount for a new, separately identifiable attempt.
    await this.db.parcelTrade.updateMany({
      where: { id: previous.id, status: 'pending' },
      data: {
        kind: 'retired_tip_' + previous.id,
        status: 'expired',
        nextCheckAt: null,
      },
    });
  }

  async pay(buyerId: string, id: string, tip?: number) {
    const initial = await this.db.parcelOrder.findFirst({
      where: { id, buyerId },
    });
    if (!initial) throw new NotFoundException('订单不存在');
    const user = await this.db.user.findUnique({
      where: { id: buyerId },
      select: { openid: true },
    });
    const kind = tip === undefined ? 'base' : 'tip';
    if (tip !== undefined) {
      if (initial.tip === tip && initial.tip > 0)
        return { payment: null, paid: true };
      const config = await this.db.parcelConfig.findUnique({
        where: { campusId: initial.campusId },
      });
      if (
        !this.validTip(initial, new Date()) ||
        !settingsOf(config).tips?.includes(tip)
      )
        throw new BadRequestException('当前不能按该金额加价');
      await this.replaceUnpaidTip(id, tip);
    } else if (initial.effectiveAt) return { payment: null, paid: true };
    const merchant = await this.payments.parcelMerchant(initial.campusId);
    const result = await this.db.$transaction(async (tx) => {
      if (kind === 'base') await this.lockPaymentConfig(tx, initial.campusId);
      await this.lockOrder(tx, id);
      const order = await tx.parcelOrder.findUniqueOrThrow({ where: { id } });
      const now = new Date();
      if (kind === 'base' && order.effectiveAt) return { trade: null };
      if (kind === 'tip' && order.tip && order.tip === tip)
        return { trade: null };
      if (kind === 'base' && !(await this.validBase(tx, order, now)))
        throw new BadRequestException('订单已不可支付');
      if (kind === 'tip') {
        if (
          await tx.parcelTrade.count({
            where: {
              orderId: id,
              kind: 'tip',
              status: 'pending',
              amount: { not: tip! },
            },
          })
        )
          throw new BadRequestException('已有另一笔加价请求，须先核对原交易');
        const config = await tx.parcelConfig.findUnique({
          where: { campusId: order.campusId },
        });
        if (
          !this.validTip(order, now) ||
          !settingsOf(config).tips?.includes(tip!)
        )
          throw new BadRequestException('当前不能按该金额加价');
      }
      const amount = kind === 'base' ? order.fee - order.discount : tip!;
      if (amount <= 0)
        throw new BadRequestException('零元订单请在提交时直接确认');
      if (!user?.openid)
        throw new BadRequestException('请使用本校区微信小程序登录后付款');
      const expiresAt = (kind === 'base' ? order.payBy : order.acceptBy)!;
      const trade = await tx.parcelTrade.upsert({
        where: { orderId_kind_amount: { orderId: id, kind, amount } },
        update: {},
        create: {
          id: makeTradeNo(),
          orderId: id,
          campusId: order.campusId,
          ...merchant,
          kind,
          amount,
          expiresAt,
          nextCheckAt: new Date(+now + minute),
        },
      });
      if (trade.status === 'paid') return { trade: null };
      if (trade.status !== 'pending')
        throw new BadRequestException('原交易已结束，请核对订单');
      return { trade };
    });
    if (!result.trade) return { payment: null, paid: true };
    const payment = await this.payments.parcelPrepay(
      initial.campusId,
      result.trade,
      user!.openid!,
    );
    return { payment, paid: false };
  }

  async onPaid(event: WechatTrade) {
    const no = event.out_trade_no;
    if (!no || !event.transaction_id || event.trade_state !== 'SUCCESS')
      throw new BadRequestException('无效的支付结果');
    const original = await this.db.parcelTrade.findUnique({
      where: { id: no },
    });
    if (!original) throw new NotFoundException('未找到跑腿支付交易');
    if (
      event.amount?.currency !== 'CNY' ||
      event.amount.total !== original.amount ||
      event.appid !== original.appId ||
      event.mchid !== original.merchantId
    )
      throw new BadRequestException('跑腿支付交易金额或商户信息不符');
    const transactionId = event.transaction_id;
    const paidOrder = await this.db.$transaction(async (tx) => {
      if (original.kind === 'base')
        await this.lockPaymentConfig(tx, original.campusId);
      await this.lockOrder(tx, original.orderId);
      const trade = await tx.parcelTrade.findUniqueOrThrow({
        where: { id: no },
      });
      if (trade.status === 'paid' || trade.status === 'late') {
        if (trade.transactionId !== transactionId)
          throw new BadRequestException('交易回执与原记录不符');
        return;
      }
      const order = await tx.parcelOrder.findUniqueOrThrow({
        where: { id: trade.orderId },
      });
      const now = new Date();
      const paidAt = new Date(event.success_time || '');
      if (!Number.isFinite(+paidAt))
        throw new BadRequestException('微信支付成功时间待核对');
      const effective =
        trade.kind === 'base'
          ? await this.validBase(tx, order, paidAt)
          : trade.kind === 'tip' &&
            trade.status !== 'expired' &&
            this.validTip(order, paidAt);
      await tx.parcelTrade.update({
        where: { id: no },
        data: {
          transactionId,
          status: effective ? 'paid' : 'late',
          nextCheckAt: null,
        },
      });
      if (effective && trade.kind === 'base') {
        await this.activateCoupon(tx, order);
        await tx.parcelOrder.update({
          where: { id: order.id },
          data: {
            status: 'waiting',
            effectiveAt: paidAt,
            acceptBy: new Date(+paidAt + ACCEPT_WINDOW_MS),
          },
        });
      } else if (effective) {
        await tx.parcelOrder.update({
          where: { id: order.id },
          data: { tip: trade.amount },
        });
      } else {
        if (trade.kind === 'base' && order.status === 'pending_payment') {
          await tx.parcelOrder.update({
            where: { id: order.id },
            data: { status: 'closed', closedAt: now },
          });
          await this.onClosed(tx, order, {
            cause: 'unaccepted',
            reason: '付款到达时订单已停止受理',
          });
        }
        await this.requestLine(
          tx,
          order.id,
          trade.id,
          trade.amount,
          '迟到或失效支付自动退回',
        );
      }
      await tx.parcelEvent.create({
        data: {
          orderId: order.id,
          actorId: 'system',
          kind: effective
            ? trade.kind === 'base'
              ? 'paid'
              : 'tip_paid'
            : 'late_payment',
          note: effective ? '微信已确认到账' : '款项将按原交易退回',
        },
      });
      if (!effective || trade.kind !== 'base') return;
      await tx.notification.create({
        data: {
          businessType: 'parcel',
          orderId: order.id,
          userId: order.buyerId,
          type: 'order',
          title: '跑腿服务支付成功',
          content: '订单已开始等待接单。',
        },
      });
      return {
        businessType: 'parcel' as const,
        id: order.id,
        orderNo: order.id,
        userId: order.buyerId,
        status: 'paid',
        statusText: '支付成功',
        payableAmount: trade.amount,
      };
    });
    if (paidOrder)
      void this.notifications
        ?.orderStatusPush(paidOrder)
        .catch(() => this.log.warn('代拿支付订阅通知未送达'));
  }

  private async reconcileTrade(trade: ParcelTrade, lease: Date) {
    const age = Date.now() - trade.expiresAt.getTime();
    let event = await this.payments.parcelTradeState(trade.campusId, trade);
    if (trade.kind === 'base' && age >= 0 && event.trade_state === 'NOTPAY') {
      await this.payments.closeWechatOrder({
        orderNo: trade.id,
        campusId: trade.campusId,
        expectedMerchantId: trade.merchantId,
      });
      // The customer can finish paying between the first query and close.
      event = await this.payments.parcelTradeState(trade.campusId, trade);
    }
    if (event.trade_state === 'SUCCESS') return this.onPaid(event);
    const final =
      ['CLOSED', 'REVOKED', 'PAYERROR'].includes(event.trade_state || '') ||
      (event.trade_state === 'NOTFOUND' &&
        age >= (trade.kind === 'base' ? minute : 3 * 86400000));
    await this.db.parcelTrade.updateMany({
      where: { id: trade.id, status: 'pending', nextCheckAt: lease },
      data: final
        ? {
            status: 'expired',
            nextCheckAt: null,
            ...(trade.kind === 'tip'
              ? { kind: 'retired_tip_' + trade.id }
              : {}),
          }
        : {
            nextCheckAt: new Date(
              Date.now() + (age > 0 && trade.kind !== 'base' ? 30 : 1) * minute,
            ),
          },
    });
  }

  private async checkTrade(trade: ParcelTrade) {
    const lease = new Date(Date.now() + minute);
    const claim = await this.db.parcelTrade.updateMany({
      where: {
        id: trade.id,
        status: 'pending',
        nextCheckAt: trade.nextCheckAt,
      },
      data: { nextCheckAt: lease },
    });
    if (!claim.count) return;
    try {
      await this.reconcileTrade(trade, lease);
    } catch {
      await this.db.parcelTrade.updateMany({
        where: { id: trade.id, status: 'pending', nextCheckAt: lease },
        data: { nextCheckAt: new Date(Date.now() + 5 * minute) },
      });
    }
  }

  async checkExpiredBase(orderId: string) {
    const trade = await this.db.parcelTrade.findFirst({
      where: { orderId, kind: 'base', status: 'pending' },
    });
    if (trade && (!trade.nextCheckAt || trade.nextCheckAt <= new Date()))
      await this.checkTrade(trade);
  }

  async retryClosedRefund(
    campusId: string,
    orderId: string,
    lineId: string,
    actor: string,
    expectedRefundNo: string,
    reason: string,
  ) {
    if (
      typeof reason !== 'string' ||
      !reason.trim() ||
      reason.trim().length > 1000
    )
      throw new BadRequestException('请填写重办退款的核实依据');
    const original = await this.db.parcelRefundLine.findFirst({
      where: { id: lineId, orderId },
    });
    if (!original) throw new NotFoundException('未找到这笔退款');
    const trade = await this.db.parcelTrade.findFirst({
      where: { id: original.tradeId, campusId, orderId },
    });
    if (!trade) throw new NotFoundException('未找到本校区的退款交易');
    if (
      original.status !== 'failed' ||
      (original.merchantRefundNo ?? original.id) !== expectedRefundNo
    )
      throw new BadRequestException('退款状态已变化，请刷新后核对');
    const result = await this.payments.queryWechatRefund(
      expectedRefundNo,
      campusId,
      {
        preserveUnknown: true,
        expectedMerchantId: trade.merchantId,
      },
    );
    if (result.status === 'SUCCESS') {
      // Record the already-issued refund through the same idempotent path as its notification.
      await this.onRefundNotice(expectedRefundNo);
      throw new BadRequestException('原商户显示退款已成功，请刷新核对');
    }
    if (
      result.status !== 'CLOSED' ||
      !result.refundId ||
      (original.gatewayId && result.refundId !== original.gatewayId)
    )
      throw new BadRequestException('原商户尚未确认该笔退款已关闭，不能重办');
    return this.db.$transaction(async (tx) => {
      await this.lockOrder(tx, orderId);
      const refundNo = 'PFR' + randomUUID().replaceAll('-', '').slice(0, 28);
      const changed = await tx.parcelRefundLine.updateMany({
        where: {
          id: lineId,
          status: 'failed',
          attempts: original.attempts,
          updatedAt: original.updatedAt,
          merchantRefundNo: original.merchantRefundNo,
        },
        data: {
          status: 'requested',
          merchantRefundNo: refundNo,
          gatewayId: null,
          gatewayStatus: null,
          attempts: 0,
          nextCheckAt: new Date(),
        },
      });
      if (!changed.count)
        throw new BadRequestException('退款状态已变化，请刷新后核对');
      await tx.auditLog.create({
        data: {
          campusId,
          operator: actor,
          entityType: 'parcelRefund',
          entityId: lineId,
          action: 'parcel.refund.retry',
          before: {
            merchantRefundNo: expectedRefundNo,
            gatewayId: result.refundId,
            gatewayStatus: result.status,
          },
          after: {
            merchantRefundNo: refundNo,
            orderId,
            tradeId: trade.id,
            amount: original.amount,
            reason: reason.trim(),
          },
        },
      });
      await tx.parcelEvent.create({
        data: {
          orderId,
          actorId: actor,
          kind: 'retry-refund',
          note: reason.trim(),
        },
      });
      return { id: lineId, merchantRefundNo: refundNo, status: 'requested' };
    });
  }

  private async onRefundNotice(refundNo: string) {
    const line = await this.db.parcelRefundLine.findFirst({
      where: {
        OR: [
          { id: refundNo, merchantRefundNo: null },
          { merchantRefundNo: refundNo },
        ],
      },
      select: { id: true },
    });
    if (line) await this.reconcileRefund(line.id, true, refundNo);
  }

  private async reconcileRefund(
    id: string,
    notify = false,
    notifiedNo?: string,
  ) {
    const started = new Date();
    const line = await this.db.parcelRefundLine.findUnique({ where: { id } });
    if (!line || line.status === 'succeeded') return;
    const refundNo = line.merchantRefundNo ?? line.id;
    if (notifiedNo && notifiedNo !== refundNo) return;
    if (!notify && line.nextCheckAt > started) return;
    // A refunded delta follows earlier deltas against the same trade only after their result is known.
    if (
      await this.db.parcelRefundLine.count({
        where: {
          tradeId: line.tradeId,
          cumulative: { lt: line.cumulative },
          status: { not: 'succeeded' },
        },
      })
    )
      return;
    const won = await this.db.parcelRefundLine.updateMany({
      where: {
        id,
        status: line.status,
        attempts: line.attempts,
        merchantRefundNo: line.merchantRefundNo,
      },
      data: {
        status: 'processing',
        nextCheckAt: new Date(+started + minute),
        attempts: { increment: 1 },
      },
    });
    if (!won.count) return;
    const trade = await this.db.parcelTrade.findUniqueOrThrow({
      where: { id: line.tradeId },
    });
    let result: { status: string; refundId?: string };
    try {
      if (line.status === 'requested' && !notify) {
        result = await this.payments.applyWechatRefund(
          trade.id,
          trade.amount,
          line.amount,
          refundNo,
          line.reason,
          trade.campusId,
          trade.merchantId,
        );
      } else {
        result = await this.payments.queryWechatRefund(
          refundNo,
          trade.campusId,
          {
            preserveUnknown: true,
            expectedMerchantId: trade.merchantId,
          },
        );
        if (
          result.status === 'NOTFOUND' &&
          !line.gatewayId &&
          Date.now() - line.createdAt.getTime() >= minute
        ) {
          // Replay the original id only; a lost submission response never creates a new refund number.
          result = await this.payments.applyWechatRefund(
            trade.id,
            trade.amount,
            line.amount,
            refundNo,
            line.reason,
            trade.campusId,
            trade.merchantId,
          );
        }
      }
      if (
        line.gatewayId &&
        result.refundId &&
        line.gatewayId !== result.refundId
      )
        throw new Error('微信退款回执编号与原退款不一致');
    } catch {
      await this.db.parcelRefundLine.updateMany({
        where: {
          id,
          status: 'processing',
          attempts: line.attempts + 1,
          merchantRefundNo: line.merchantRefundNo,
        },
        data: {
          status: 'unknown',
          nextCheckAt: new Date(
            Date.now() + Math.min(30, line.attempts + 1) * minute,
          ),
        },
      });
      return;
    }
    await this.db.$transaction(async (tx) => {
      await this.lockOrder(tx, line.orderId);
      const current = await tx.parcelRefundLine.findUniqueOrThrow({
        where: { id },
      });
      if (
        current.status === 'succeeded' ||
        current.merchantRefundNo !== line.merchantRefundNo ||
        current.attempts !== line.attempts + 1
      )
        return;
      const status =
        result.status === 'SUCCESS' && result.refundId
          ? 'succeeded'
          : ['ABNORMAL', 'CLOSED'].includes(result.status)
            ? 'failed'
            : 'processing';
      await tx.parcelRefundLine.update({
        where: { id },
        data: {
          status,
          gatewayStatus: result.status,
          ...(result.refundId ? { gatewayId: result.refundId } : {}),
          nextCheckAt: new Date(
            Date.now() + (status === 'failed' ? 24 * 60 : 1) * minute,
          ),
        },
      });
      const order = await tx.parcelOrder.findUniqueOrThrow({
        where: { id: line.orderId },
      });
      if (status === 'succeeded') {
        const pending = await tx.parcelRefundLine.count({
          where: { orderId: order.id, status: { not: 'succeeded' } },
        });
        if (!pending)
          await tx.parcelFinanceState.updateMany({
            where: { orderId: order.id, review: { in: refundReviews } },
            data: { review: null },
          });
        await this.restoreVoucher(tx, order);
        await tx.notification.create({
          data: {
            businessType: 'parcel',
            orderId: order.id,
            userId: order.buyerId,
            type: 'refund',
            title: '跑腿服务退款成功',
            content:
              '原支付交易已退回 ¥' + (line.amount / 100).toFixed(2) + '。',
          },
        });
      }
      if (status === 'failed') {
        const state = await this.state(tx, order);
        if (!state.review || refundReviews.includes(state.review))
          await this.hold(tx, order, refundHold, true);
      }
    });
  }

  private dueRefunds(now: Date) {
    return this.db.$queryRaw<
      { id: string }[]
    >`SELECT r.id FROM "ParcelRefundLine" r
      WHERE r.status <> 'succeeded' AND r."nextCheckAt" <= ${now}
      AND NOT EXISTS (
        SELECT 1 FROM "ParcelRefundLine" prior WHERE prior."tradeId" = r."tradeId"
        AND prior.cumulative < r.cumulative AND prior.status <> 'succeeded'
      )
      ORDER BY r."nextCheckAt", r.id LIMIT 50`;
  }

  @Cron('*/30 * * * * *')
  async reconcile() {
    const now = new Date();
    const trades = await this.db.parcelTrade.findMany({
      where: { status: 'pending', nextCheckAt: { lte: now } },
      orderBy: { nextCheckAt: 'asc' },
      take: 40,
    });
    for (const trade of trades) await this.checkTrade(trade);
    const lines = await this.dueRefunds(now);
    for (const line of lines) {
      try {
        await this.reconcileRefund(line.id);
      } catch {
        this.log.warn('代拿退款待下一轮核对 ' + line.id);
      }
    }
    await this.matureAndBill();
  }
}
