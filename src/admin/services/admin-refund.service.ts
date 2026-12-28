import {
  BadRequestException,
  HttpException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { NotificationsService } from '../../notifications/notifications.service';
import { BusinessService } from '../../business/business.service';
import { CommissionService } from '../../commission/commission.service';
import { REFUND_STATUS_TEXT } from '../../business/business.service';
import {
  PaymentsService,
  WechatRefundOutcomeUnknownError,
} from '../../payments/payments.service';
import {
  ORDER_STATUS_TEXT,
  restoreOrderFromRefund,
  type OrderStatus,
} from '../../common/order-state';
import { advisoryLock } from '../../common/db-lock';
import { recordInventoryTxn } from '../../common/inventory-ledger';
import { formatYuan } from '../../common/money';
import {
  approvedRefundAmount,
  orderArrived,
  PRE_DELIVERY_REFUNDABLE_STATUSES,
  refundCeiling,
  refundRestoreTarget,
  unshippedRefundAmount,
} from '../refund-amount';
import { AdminSharedContext, LATE_PAYMENT_SOURCE } from './admin-shared';

export class AdminRefundService {
  private readonly logger = new Logger(AdminRefundService.name);

  constructor(
    private readonly shared: AdminSharedContext,
    private readonly business: BusinessService,
    private readonly commissions: CommissionService,
    private readonly push?: NotificationsService,
    private readonly payments?: PaymentsService,
  ) {}

  private get db() {
    return this.shared.db;
  }

  private num(x: unknown) {
    return this.shared.num(x);
  }

  private audit(
    operator: string,
    action: string,
    entityType: string,
    entityId: string,
    before: unknown,
    after: unknown,
    campusId: string,
    required = false,
  ) {
    return this.shared.audit(
      operator,
      action,
      entityType,
      entityId,
      before,
      after,
      campusId,
      required,
    );
  }

  /** IKB5PA：status 过滤（pending/cancelled），不传 = 全部。 */
  async afterSales(campusId: string, status?: string) {
    return this.db.afterSale.findMany({
      where: { order: { campusId }, ...(status ? { status } : {}) },
      include: { order: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  /* ---------- IKHZKA 退款功能 v1：审核 + 微信原路退回 + 联动 ---------- */

  /** 售后/退款申请列表：校区范围 + 状态/来源筛选（新申请走 Refund 统一主表）。 */
  async refunds(campusId: string, status?: string, source?: string) {
    const items = await this.db.refund.findMany({
      where: {
        ...(campusId ? { order: { campusId } } : {}),
        ...(status ? { status } : {}),
        ...(source ? { source } : {}),
      },
      include: {
        items: true,
        order: {
          select: {
            orderNo: true,
            campusId: true,
            status: true,
            statusText: true,
            payableAmount: true,
            deliveryFee: true,
            items: true,
            address: true,
            createdAt: true,
            campus: { select: { name: true, shortName: true } },
          },
        },
        user: { select: { nickname: true, phone: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return items.map((r) => ({
      id: r.id,
      orderId: r.orderId,
      orderNo: r.order.orderNo,
      campusId: r.order.campusId,
      // IKJ9XQ 对账配套：校区筛选的列表展示列
      campusName: r.order.campus?.name,
      campusShortName: r.order.campus?.shortName,
      orderStatus: r.order.status,
      userName: r.user.nickname,
      userPhone: r.user.phone,
      source: r.source,
      type: r.type,
      description: r.description,
      images: (r.images as string[] | null) ?? [],
      reason: r.reason,
      amount: this.num(r.amount),
      // IKRSIY #110/#91：审核口径留痕——本笔上限是否含配送费（前端展示用）
      refundDeliveryFee: r.refundDeliveryFee,
      payableAmount: this.num(r.order.payableAmount),
      deliveryFee: this.num(r.order.deliveryFee),
      status: r.status,
      statusText: REFUND_STATUS_TEXT[r.status] ?? r.status,
      beforeStatus: r.beforeStatus,
      auditBy: r.auditBy,
      auditAt: r.auditAt?.toISOString() ?? null,
      auditRemark: r.auditRemark,
      refundError: r.refundError,
      rejectCount: r.rejectCount,
      wxRefundId: r.wxRefundId,
      createdAt: r.createdAt.toISOString(),
      orderCreatedAt: r.order.createdAt.toISOString(),
      items: (r.items ?? []).map((i) => ({
        id: i.id,
        productId: i.productId,
        productName: i.productName,
        unitPrice: this.num(i.unitPrice),
        quantity: i.quantity,
        amount: this.num(i.amount),
      })),
    }));
  }

  /**
   * 审核退款申请（IKHZKA）：
   * - approve：抢占 → 微信原路退回（out_refund_no=Refund.id，重试幂等）→
   *   即时终态直接落账；受理中（PROCESSING）转 refunding 由 syncRefund 补齐；
   *   受理失败标 failed + 原因，可再次批准重试。
   * - reject：拒绝并回滚订单到申请前状态（beforeStatus 快照），用户可重新申请。
   * 金额口径：Refund.amount（申请时锁定 = 实付 − 配送费）。
   * 配送费口径（IKRSIY #110/#91）：订单已到店（arrived 及之后）配送费可退，
   * 到店前看校区 refundDeliveryFeeBeforeArrive 开关；审核弹窗「退配送费」
   * 开关（refundDeliveryFee）显式传值时以开关为准——true 放宽上限到实付
   * 全额，false 收紧回「实付−配送费」；未传按上述规则取默认。落库
   * Refund.refundDeliveryFee 留痕。
   * scope：校区级授权传本校区（强校验），平台级传 null（跨校区可审）。
   */
  async auditRefund(
    id: string,
    action: 'approve' | 'reject',
    operator: string,
    scope: string | null,
    remark = '',
    /** v2 部分退款：审核核定的各行金额（客服可改），按 RefundItem.id 对齐 */
    amounts?: Array<{ itemId: string; amount: number }>,
    /** IKRSIY #110/#91：审核弹窗「退配送费」开关；未传=按到店分界/校区开关取默认 */
    refundDeliveryFee?: boolean,
    /** IKUISI：整单退款（无商品行）的核定金额（分）——存量锁超额死锁单
     * （券后锁定商品额 > 实付上限）在审核处下调救活；上限内可改 */
    totalAmount?: number,
  ) {
    const refund = await this.db.refund.findUnique({
      where: { id },
      include: { order: true },
    });
    if (!refund || (scope !== null && refund.order.campusId !== scope))
      throw new NotFoundException('退款申请不存在');
    const campusId = refund.order.campusId;
    // IKRSIY #110/#91：本次退款「可含配送费」的默认口径——订单已到店（含
    // after-sales 售后锁定态，只从 delivered/completed 进入）一律可退；到店前
    // 由校区开关 refundDeliveryFeeBeforeArrive 决定（默认不退，维持现状）。
    // 审核开关显式传值时覆盖默认（true 放宽 / false 收紧）。
    const campusRow = await this.db.campus.findUnique({
      where: { id: campusId },
      select: { refundDeliveryFeeBeforeArrive: true },
    });
    // IKY6QE：晚到支付自动退款恒为全额（含配送费）原路退回，不受到店分界/审核开关影响
    const includeDeliveryFee =
      refund.source === LATE_PAYMENT_SOURCE
        ? true
        : (refundDeliveryFee ??
          (orderArrived(refund.order.status) ||
            !!campusRow?.refundDeliveryFeeBeforeArrive));
    // 可退上限（含历史批次）：含配送费=实付全额；不含=实付−配送费（现状）
    const refundableTotal = refundCeiling(
      Number(refund.order.payableAmount),
      Number(refund.order.deliveryFee),
      includeDeliveryFee,
    );
    if (action === 'reject') {
      // failed 也可拒绝：微信受理失败且确认不退的单要有终态出口，不能永远挂着
      if (!['pending', 'failed'].includes(refund.status))
        throw new BadRequestException('当前状态不可拒绝');
      const record = await this.db.$transaction(async (tx) => {
        const changed = await tx.refund.updateMany({
          where: { id, status: refund.status },
          data: {
            status: 'rejected',
            auditBy: operator,
            auditAt: new Date(),
            auditRemark: remark,
            rejectCount: { increment: 1 },
          },
        });
        if (!changed.count)
          throw new BadRequestException('申请状态已变化，请刷新');
        const after = await tx.refund.findUniqueOrThrow({ where: { id } });
        await restoreOrderFromRefund(tx, refund.orderId, refund.beforeStatus);
        return after;
      });
      await this.audit(
        operator,
        'refund.reject',
        'refund',
        id,
        { status: refund.status },
        { status: 'rejected', remark },
        campusId,
      );
      try {
        await this.push?.refundResultPush(
          refund.userId,
          refund.order.orderNo,
          refund.amount,
          false,
        );
      } catch {
        // 推送失败不阻塞审核结果
      }
      return record;
    }
    // approve：pending 或 failed（failed = 微信受理失败后的重试）
    if (!['pending', 'failed'].includes(refund.status))
      throw new BadRequestException('当前状态不可批准');
    // IKRSIY #110 追加（道哥 2026-10-31）：pre-delivery 整单申请的批准
    // 白名单与创建通道同口径（已支付未履约完成都放行）——此前只认
    // after-sales/delivered/completed，已出库未送达的单批准被误拦。
    const preDeliveryOpen =
      refund.source === 'pre-delivery' &&
      (PRE_DELIVERY_REFUNDABLE_STATUSES as readonly string[]).includes(
        refund.order.status,
      );
    // IKY6QE：晚到支付自动退款被微信拒绝后（failed），客服可在售后列表重新批准重试
    const latePaymentRetry =
      refund.source === LATE_PAYMENT_SOURCE &&
      refund.order.status === 'cancelled';
    if (
      !preDeliveryOpen &&
      !latePaymentRetry &&
      !['after-sales', 'delivered', 'completed'].includes(refund.order.status)
    )
      throw new BadRequestException('订单状态已变化，无法退款，请刷新');
    if (!this.payments)
      // 先验支付通道再抢占：否则抢占成 approved 后失败会卡死申请
      throw new ServiceUnavailableException('支付服务未就绪，无法发起退款');
    // v2 部分退款：审核可改金额（Q3 定稿）——按提交的 amounts 核定各行金额
    if (amounts?.length) {
      const owned = await this.db.refundItem.findMany({
        where: { refundId: id },
      });
      const byId = new Map(owned.map((i) => [i.id, i]));
      for (const a of amounts) {
        const item = byId.get(a.itemId);
        if (!item) throw new BadRequestException('退款商品行不存在');
        if (a.amount < 0 || a.amount > item.unitPrice * item.quantity)
          throw new BadRequestException(`${item.productName} 金额超出该行上限`);
      }
    }
    // 抢占审核权、核定商品行、写最终金额必须在同一事务：并发双批只有获胜方
    // 能改金额，避免失败方覆盖数据库金额而微信按另一金额退款。
    const finalRefund = await this.db.$transaction(async (tx) => {
      const claimed = await tx.refund.updateMany({
        where: { id, status: refund.status },
        data: {
          status: 'approved',
          auditBy: operator,
          auditAt: new Date(),
          auditRemark: remark,
        },
      });
      if (!claimed.count)
        throw new BadRequestException('申请状态已变化，请刷新');
      // IKY6QE：晚到支付退款的订单保持「已关闭」，不锁进售后态
      if (
        refund.order.status !== 'after-sales' &&
        refund.source !== LATE_PAYMENT_SOURCE
      ) {
        const locked = await tx.order.updateMany({
          where: { id: refund.orderId, status: refund.order.status },
          data: { status: 'after-sales', statusText: '退款处理中' },
        });
        if (!locked.count)
          throw new BadRequestException('订单状态已变化，请刷新');
      }
      if (amounts?.length)
        await Promise.all(
          amounts.map((a) =>
            tx.refundItem.update({
              where: { id: a.itemId },
              data: { amount: Math.round(a.amount) },
            }),
          ),
        );
      // 金额核定后重算合计，并做全局硬上限校验：累计已退 + 本次 ≤ 实付 − 配送费
      const finalItems = await tx.refundItem.findMany({
        where: { refundId: id },
      });
      // IKUISI：整单退款（无行）支持核定金额——存量券后锁超额死锁单
      //（锁定商品额 > 实付上限）在此下调救活；有行退款不受影响
      const finalAmount = !finalItems.length
        ? Math.round(totalAmount ?? refund.amount)
        : approvedRefundAmount(refund.source, refund.amount, finalItems);
      const refundedBefore = await tx.refund.aggregate({
        where: {
          orderId: refund.orderId,
          status: { in: ['pending', 'approved', 'refunding', 'refunded'] },
          id: { not: id },
        },
        _sum: { amount: true },
      });
      // IKRSIY #110/#91：全局硬上限按放宽/收紧后的口径（refundableTotal）
      if (finalAmount < 1)
        throw new BadRequestException('退款金额必须至少为 0.01 元');
      if (
        finalAmount + Number(refundedBefore._sum.amount ?? 0) >
        refundableTotal
      )
        throw new BadRequestException(
          `超出可退上限：本单最多还可退 ¥${formatYuan(refundableTotal - Number(refundedBefore._sum.amount ?? 0))}`,
        );
      return tx.refund.update({
        where: { id },
        data: {
          amount: finalAmount,
          // 审核口径留痕：本次上限是否含配送费（finishRefund/报表整单判定消费）
          refundDeliveryFee: includeDeliveryFee,
        },
      });
    });
    try {
      const applied = await this.payments.applyWechatRefund(
        refund.order.orderNo,
        Number(refund.order.payableAmount),
        finalRefund.amount,
        refund.id,
        remark || refund.description || refund.reason || '订单退款',
      );
      if (applied.status === 'SUCCESS')
        return await this.finishRefund(
          finalRefund,
          applied.refundId,
          operator,
          campusId,
        );
      const record = await this.db.refund.update({
        where: { id },
        data: { status: 'refunding', wxRefundId: applied.refundId },
      });
      await this.audit(
        operator,
        'refund.approve',
        'refund',
        id,
        { status: refund.status },
        { status: 'refunding', wxRefundId: applied.refundId },
        campusId,
      );
      return record;
    } catch (error: unknown) {
      if (
        error instanceof WechatRefundOutcomeUnknownError ||
        !(error instanceof HttpException)
      ) {
        const record = await this.db.refund.update({
          where: { id },
          data: {
            status: 'refunding',
            refundError: '微信退款受理结果待确认，系统将自动查单',
          },
        });
        await this.audit(
          operator,
          'refund.approve.unknown',
          'refund',
          id,
          { status: refund.status },
          {
            status: 'refunding',
            reason: error instanceof Error ? error.message : String(error),
          },
          campusId,
        );
        return record;
      }
      const message =
        error instanceof HttpException ? error.message : '退款请求失败';
      await this.db.refund.update({
        where: { id },
        data: { status: 'failed', refundError: message },
      });
      // 微信未受理：订单解锁回原状态（客服单可能未转售后态，尽力回滚）
      // pre-delivery 存量申请无快照时兜底 paid（回「仓库正在接单」仍属
      // 未履约区间，比错滚「已送达寝室」安全）
      await restoreOrderFromRefund(
        this.db,
        refund.orderId,
        refund.source === 'pre-delivery' && !refund.beforeStatus
          ? 'paid'
          : refund.beforeStatus,
      );
      await this.audit(
        operator,
        'refund.approve.fail',
        'refund',
        id,
        null,
        { error: message },
        campusId,
      );
      throw new BadRequestException(
        `退款发起失败：${message}（申请已标记失败，处理后可再次批准重试）`,
      );
    }
  }

  /**
   * LatePaymentHandler（IKY6QE，道哥 2026-11-26）：订单已关闭（超时/用户取消）后
   * 微信才通知收款成功 → 记录支付事实并**自动全额原路退回**，不再转人工。
   * 幂等（回调、关单前查单、定时对账可能重复触发）：
   * 1) 事务内锁订单行：首次记录 paidAt + 微信交易单号，且只建一条
   *    Refund(source=late-payment, 已审核)；
   * 2) 向微信发起全额退款（out_refund_no = Refund.id，同号重试微信去重）：
   *    即时到账直接走 finishRefund；受理中/结果未知交给退款同步任务（每 5 分钟）
   *    收敛；明确被拒 → failed（售后列表可人工重试），订单保持已关闭并写明原因。
   * 不动库存（货未出，锁已在关单时释放）、不冲佣金（从未履约）。订单终态 refunded。
   */
  async handleLatePayment(
    order: {
      id: string;
      userId: string;
      orderNo: string;
      campusId: string;
      payableAmount: number;
      statusText: string;
    },
    transactionId: string | null,
  ): Promise<void> {
    const campusId = order.campusId;
    const amount = Math.round(Number(order.payableAmount));
    const refund = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
      const current = await tx.order.findUniqueOrThrow({
        where: { id: order.id },
      });
      const existing = await tx.refund.findFirst({
        where: { orderId: order.id, source: LATE_PAYMENT_SOURCE },
        orderBy: { createdAt: 'desc' },
      });
      if (current.paidAt && existing) return null; // 已处理过（重复触发）
      if (!current.paidAt)
        await tx.order.update({
          where: { id: order.id },
          data: {
            paidAt: new Date(),
            wxTransactionId: transactionId || current.wxTransactionId || null,
            statusText: '订单已关闭，付款将原路退回',
          },
        });
      await tx.notification.create({
        data: {
          userId: order.userId,
          type: 'order',
          orderId: order.id,
          businessType: 'day',
          title: '订单已关闭，付款将原路退回',
          content: `订单 ${order.orderNo} 已关闭，关闭后的付款将由系统原路退回，请留意微信到账通知。`,
        },
      });
      return (
        existing ??
        (await tx.refund.create({
          data: {
            orderId: order.id,
            userId: order.userId,
            source: LATE_PAYMENT_SOURCE,
            amount,
            // 全额原路退回（含配送费）
            refundDeliveryFee: true,
            beforeStatus: current.status,
            reason: '订单已关闭后收到支付，系统自动全额原路退回',
            status: 'approved',
            auditBy: 'system-late-payment',
            auditAt: new Date(),
            auditRemark: '晚到支付自动退款',
          },
        }))
      );
    });
    // 已发起过退款（受理中/已到账）→ 不重复提交
    if (!refund || ['refunding', 'refunded'].includes(refund.status)) return;
    if (!this.payments)
      throw new ServiceUnavailableException('支付服务未就绪，无法发起退款');
    await this.audit(
      'system-late-payment',
      'refund.late-payment.auto',
      'refund',
      refund.id,
      null,
      { orderId: order.id, amount, wxTradeId: transactionId },
      campusId,
    );
    try {
      const applied = await this.payments.applyWechatRefund(
        order.orderNo,
        amount,
        refund.amount,
        refund.id,
        '订单已关闭，自动退款',
      );
      if (applied.status === 'SUCCESS') {
        await this.finishRefund(
          refund,
          applied.refundId,
          'system-late-payment',
          campusId,
        );
        return;
      }
      await this.db.refund.update({
        where: { id: refund.id },
        data: { status: 'refunding', wxRefundId: applied.refundId },
      });
      await this.db.order.updateMany({
        where: { id: order.id, status: 'cancelled' },
        data: { statusText: '订单已关闭，退款处理中' },
      });
    } catch (error) {
      if (
        error instanceof WechatRefundOutcomeUnknownError ||
        !(error instanceof HttpException)
      ) {
        // 结果未知：保持 refunding，由退款同步任务查单收敛
        await this.db.refund.update({
          where: { id: refund.id },
          data: {
            status: 'refunding',
            refundError: '微信退款受理结果待确认，系统将自动查单',
          },
        });
        return;
      }
      const message =
        error instanceof HttpException ? error.message : '退款请求失败';
      await this.db.refund.update({
        where: { id: refund.id },
        data: { status: 'failed', refundError: message },
      });
      await this.db.order.updateMany({
        where: { id: order.id, status: 'cancelled' },
        data: { statusText: '订单已关闭，自动退款未完成，客服处理中' },
      });
      this.logger.error(
        `晚到支付自动退款被拒，待人工处理：order=${order.id} orderNo=${order.orderNo} refund=${refund.id} reason=${message}`,
      );
    }
  }

  /**
   * 退款终态落账（微信确认退款后，IKHZKA v2）：
   * - 累计已退 ≥ 整单上限 → 订单 refunded（整单终态：券返还+秒杀限购派生释放）；
   *   上限口径按 IKRSIY #110/#91：任一批次含配送费=实付全额，否则=实付−配送费
   * - 部分退 → 订单回滚 beforeStatus（状态不变+金额标记，Q4 定稿 A）
   * - 未发货退款（pre-delivery，整单）回补库存与销量（stockRestored 防双补）
   * - 售后（after-sale）佣金按「累计退款 ÷ 商品实付」比例负向冲回（目标差值法防超冲；
   *   分母恒为商品实付——提成只挂商品金额，比例超 1 由 refundAdjust 内部 clamp）
   */
  private async finishRefund(
    refund: {
      id: string;
      orderId: string;
      userId: string;
      amount: number;
      source: string;
      status: string;
      beforeStatus: string;
    },
    wxRefundId: string,
    operator: string,
    campusId: string,
  ) {
    const order = await this.db.order.findUniqueOrThrow({
      where: { id: refund.orderId },
    });
    const goodsPaid = Number(order.payableAmount) - Number(order.deliveryFee);
    // 幂等早退：本条已落过账（syncRefund 重复调用）直接返回
    if (refund.status === 'refunded')
      return this.db.refund.findUniqueOrThrow({ where: { id: refund.id } });
    let totalRefunded = 0;
    let isFull = false;
    let didFinish = false;
    const record = await this.db.$transaction(async (tx) => {
      // 同一订单的退款终态串行落账：避免回调与 Cron 并发导致重复回库、
      // 重复返券，或两笔部分退款合计全退却仍把订单恢复为已送达。
      await advisoryLock(tx, order.id);
      const currentRefund = await tx.refund.findUniqueOrThrow({
        where: { id: refund.id },
      });
      // IKRSIY #110/#91：任一活动批次（含本条）带 refundDeliveryFee → 整单
      // 判定上限放宽为实付全额；否则维持「实付−配送费」。活动集与累计金额
      // 聚合同口径（pending/approved/refunding/refunded，failed 不占额度）。
      const feeRefunds = await tx.refund.count({
        where: {
          orderId: order.id,
          refundDeliveryFee: true,
          status: { in: ['pending', 'approved', 'refunding', 'refunded'] },
        },
      });
      const fullRefundCeiling = feeRefunds
        ? Number(order.payableAmount)
        : goodsPaid;
      const refundedAgg = await tx.refund.aggregate({
        where: { orderId: order.id, status: 'refunded' },
        _sum: { amount: true },
      });
      if (currentRefund.status === 'refunded') {
        totalRefunded = Number(refundedAgg._sum.amount ?? 0);
        isFull = totalRefunded >= fullRefundCeiling;
        return currentRefund;
      }
      totalRefunded =
        Number(refundedAgg._sum.amount ?? 0) + currentRefund.amount;
      // pre-delivery 悔单语义=未履约整单退款（IKRSIY #110 追加）：审核
      // 开关含配送费时 ceiling=实付全额>商品额，纯金额判定会误判成部分
      // 退（订单错滚原状态、库存/券不回补）——按 source 短路判整单。
      isFull =
        currentRefund.source === 'pre-delivery' ||
        totalRefunded >= fullRefundCeiling;
      const currentOrder = await tx.order.findUniqueOrThrow({
        where: { id: order.id },
      });
      // 部分退：订单回原状态（快照在 Refund.beforeStatus）；整单退：refunded。
      // 客服单批准时订单在 delivered/completed（未转售后态）也在合法范围。
      // pre-delivery 开关开时上限=实付全额>商品额，整单申请也会走部分退，
      // 快照必须是未履约状态原样回滚（同 restoreOrderFromRefund 口径）。
      const patchData = isFull
        ? { status: 'refunded', statusText: '已退款' }
        : (() => {
            const target = refundRestoreTarget(refund.beforeStatus);
            return {
              status: target,
              statusText:
                ORDER_STATUS_TEXT[target as OrderStatus] ?? '已送达寝室',
            };
          })();
      const won = await tx.order.updateMany({
        where: {
          id: order.id,
          status: { in: ['after-sales', currentOrder.status] },
        },
        data: patchData,
      });
      if (!won.count) throw new BadRequestException('订单状态已变化，请刷新');
      const after = await tx.refund.update({
        where: { id: refund.id },
        data: {
          status: 'refunded',
          wxRefundId,
          refundedAt: new Date(),
          refundError: '',
        },
      });
      didFinish = true;
      if (refund.source === 'pre-delivery' && isFull) {
        // 货未出仓：回补库存与销量（商品可能已被清理，存在才回补）
        if (!currentOrder.stockRestored) {
          const lines =
            (order.items as Array<{
              product?: { id?: string; costSource?: 'HQ' | 'LOCAL' | 'LEGACY' };
              quantity: number;
            }>) ?? [];
          const productIds = [
            ...new Set(
              lines
                .map((l) => l.product?.id)
                .filter((pid): pid is string => Boolean(pid)),
            ),
          ];
          const existing = productIds.length
            ? await tx.product.findMany({
                where: { id: { in: productIds } },
                select: { id: true, procurementMode: true },
              })
            : [];
          const currentMode = new Map(
            existing.map((p) => [p.id, p.procurementMode]),
          );
          // 仅对历史上已记录过 out 扣减流水的订单补写反向回补流水（所有新单在支付时
          // 必记 out；发版前未出库即悔单的旧单从未记 out，跳过以避免流水净和偏移）
          const hasOutTxn = Boolean(
            await tx.inventoryTxn.findFirst({
              where: {
                type: 'out',
                reason: { contains: order.orderNo },
              },
              select: { id: true },
            }),
          );
          // IKY6QE：多商品按 id 排序回补，与下单锁定/支付兑现/取消释放同序，
          // 避免并发事务互相等待
          for (const line of [...lines].sort((a, b) =>
            (a.product?.id ?? '').localeCompare(b.product?.id ?? ''),
          )) {
            const productId = line.product?.id;
            const soldAs = line.product?.costSource;
            // 商品清零后可能已切换采购来源；旧来源退款不能自动混回新库存。
            // LEGACY/无来源快照保持历史兼容，已明确来源则必须与当前一致。
            if (
              productId &&
              currentMode.has(productId) &&
              (!soldAs ||
                soldAs === 'LEGACY' ||
                soldAs === currentMode.get(productId))
            ) {
              const restored = await tx.product.update({
                where: { id: productId },
                data: {
                  stock: { increment: line.quantity },
                  sales: { decrement: line.quantity },
                },
                select: {
                  stock: true,
                  lockedStock: true,
                  nightReservedStock: true,
                },
              });
              if (hasOutTxn) {
                await recordInventoryTxn(tx, {
                  productId,
                  type: 'refund-restore',
                  delta: line.quantity,
                  reason: `退款回补库存 ${order.orderNo}`,
                  operator: currentRefund.auditBy || 'system:refund',
                  snapshot: restored,
                });
              }
            }
          }
          await tx.order.update({
            where: { id: order.id },
            data: { stockRestored: true },
          });
        }
        // 整单终态：优惠券返还（locked/used → released，可再次使用）
        if (order.couponId)
          await tx.userCoupon.updateMany({
            where: { id: order.couponId, status: { in: ['locked', 'used'] } },
            data: { status: 'released' },
          });
      }
      return after;
    });
    if (!didFinish) return record;
    if (refund.source !== 'pre-delivery') {
      // 整单/多次部分退都写同一条累计调整：保留原佣金快照，
      // 按累计已退占商品实付比例 upsert，避免首次多冲、二次不冲。
      await this.db.$transaction(async (tx) => {
        await this.commissions.refundAdjust(
          tx,
          order.id,
          `售后退款冲回 ${order.orderNo}`,
          goodsPaid > 0 ? totalRefunded / goodsPaid : 1,
        );
      });
    }
    await this.audit(
      operator,
      'refund.finish',
      'refund',
      refund.id,
      null,
      {
        status: 'refunded',
        wxRefundId,
        source: refund.source,
        amount: refund.amount,
        partial: !isFull,
        totalRefunded,
      },
      campusId,
    );
    try {
      await this.push?.refundResultPush(
        refund.userId,
        order.orderNo,
        refund.amount,
        true,
      );
    } catch {
      // 推送失败不阻塞落账
    }
    return record;
  }

  /**
   * 退款状态同步（IKHZKA）：refunding/approved/failed 的单向微信查终态并落账；
   * CLOSED=微信侧关闭（可重新批准重试）、ABNORMAL=微信异常（需商户平台人工处理）。
   * scope：校区级授权传本校区（强校验），平台级传 null（跨校区可查）。
   */
  async syncRefund(id: string, operator: string, scope: string | null) {
    const refund = await this.db.refund.findUnique({
      where: { id },
      include: { order: true },
    });
    if (!refund || (scope !== null && refund.order.campusId !== scope))
      throw new NotFoundException('退款申请不存在');
    if (!['refunding', 'approved', 'failed'].includes(refund.status))
      throw new BadRequestException('当前状态无需同步');
    if (!this.payments) throw new ServiceUnavailableException('支付服务未就绪');
    // 微信按 out_refund_no（= Refund.id）查询
    const result = await this.payments.queryWechatRefund(refund.id);
    return this.reconcileWechatRefundStatus(
      id,
      result.status,
      result.refundId,
      operator,
      scope,
    );
  }

  /** 微信查单与退款回调共用的单一状态落账入口。 */
  async reconcileWechatRefundStatus(
    id: string,
    wxStatus: string,
    wxRefundId: string | undefined,
    operator: string,
    scope: string | null = null,
  ) {
    const refund = await this.db.refund.findUnique({
      where: { id },
      include: { order: true },
    });
    if (!refund || (scope !== null && refund.order.campusId !== scope))
      throw new NotFoundException('退款申请不存在');
    const campusId = refund.order.campusId;
    await this.audit(
      operator,
      'refund.sync',
      'refund',
      id,
      { status: refund.status },
      { wxStatus },
      campusId,
    );
    if (refund.status === 'refunded') return refund;
    if (wxStatus === 'SUCCESS')
      return this.finishRefund(
        refund,
        wxRefundId ?? refund.wxRefundId ?? '',
        operator,
        campusId,
      );
    if (wxStatus === 'PROCESSING')
      return this.db.$transaction(async (tx) => {
        // IKY6QE：晚到支付退款处理中——订单保持「已关闭」（货未出，无履约可锁定），
        // 不进售后态（售后态会把这笔已关闭的单计回有效销售）
        const latePayment = refund.source === LATE_PAYMENT_SOURCE;
        await tx.order.updateMany({
          where: {
            id: refund.orderId,
            status: latePayment
              ? 'cancelled'
              : { in: [refund.order.status, 'after-sales'] },
          },
          data: latePayment
            ? { statusText: '订单已关闭，退款处理中' }
            : { status: 'after-sales', statusText: '退款处理中' },
        });
        return tx.refund.update({
          where: { id },
          data: {
            status: 'refunding',
            wxRefundId: wxRefundId ?? refund.wxRefundId,
            refundError: '',
          },
        });
      });
    if (['CLOSED', 'ABNORMAL'].includes(wxStatus))
      return this.db.$transaction(async (tx) => {
        const failed = await tx.refund.update({
          where: { id },
          data: {
            status: 'failed',
            wxRefundId: wxRefundId ?? refund.wxRefundId,
            refundError:
              wxStatus === 'CLOSED'
                ? '微信侧退款已关闭，可重新批准发起'
                : '退款未被微信受理，可重新批准发起',
          },
        });
        await restoreOrderFromRefund(tx, refund.orderId, refund.beforeStatus);
        // IKY6QE：晚到支付退款被微信关闭/异常——订单保持已关闭，写明待客服处理
        if (refund.source === LATE_PAYMENT_SOURCE)
          await tx.order.updateMany({
            where: { id: refund.orderId, status: 'cancelled' },
            data: { statusText: '订单已关闭，自动退款未完成，客服处理中' },
          });
        return failed;
      });
    return refund;
  }

  /** 退款补偿任务入口：受理中、抢占后未完成及失败单都可重复查单，天然幂等。 */
  async syncOutstandingRefunds() {
    const rows = await this.db.refund.findMany({
      where: { status: { in: ['approved', 'refunding', 'failed'] } },
      orderBy: { updatedAt: 'asc' },
      take: 100,
      select: { id: true },
    });
    for (const row of rows) {
      try {
        await this.syncRefund(row.id, 'system-refund-sync', null);
      } catch (error) {
        this.logger.warn(
          `退款自动查单失败 refund=${row.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return rows.length;
  }

  /**
   * 已出库未送达单的后台整单退款申请（道哥 2026-10-31 方案 A）：
   * 不即时批准——落 Refund(pending, source=pre-delivery) 进售后审核队列，
   * 批准链复用 auditRefund（pre-delivery 分支：到店前默认不退配送费、
   * Campus.refundDeliveryFeeBeforeArrive 可放宽、审核开关 refundDeliveryFee）。
   * 库存不自动回补（货已出库，追回走人工盘点）。
   */
  private async createUnshippedFullRefund(
    order: {
      id: string;
      userId: string;
      campusId: string;
      status: string;
      statusText: string;
      productAmount: number;
      payableAmount: number;
      deliveryFee: number;
    },
    input: {
      productIds?: string[];
      amounts?: Array<{ productId: string; amount: number }>;
      remark?: string;
      amount?: number;
    },
    operator: string,
  ) {
    if (!input.remark?.trim()) throw new BadRequestException('请填写退款原因');
    const going = await this.db.refund.findFirst({
      where: {
        orderId: order.id,
        status: { in: ['pending', 'approved', 'refunding'] },
      },
      select: { id: true },
    });
    if (going) throw new BadRequestException('该订单已有进行中的退款申请');
    // IKUISI：锁定金额=弹窗显式值（按状态口径上限校验）或缺省「券后商品
    // 净实收」（实付−配送费）。此前写死 productAmount（未扣券）——券后单
    // 锁定额必超批准上限 refundCeiling（实付口径），结构性死锁无法批准。
    const { amount, ceiling } = unshippedRefundAmount(
      Number(order.payableAmount),
      Number(order.deliveryFee),
      input.amount,
      orderArrived(order.status),
    );
    if (amount < 1) throw new BadRequestException('退款金额必须至少为 0.01 元');
    if (amount > ceiling)
      throw new BadRequestException(
        `超出可退上限：本单最多可退 ¥${formatYuan(ceiling)}`,
      );
    const created = await this.db.refund.create({
      data: {
        orderId: order.id,
        userId: order.userId,
        source: 'pre-delivery',
        amount,
        // 撤销/拒绝回滚订单要用的状态快照（未记录会错滚成 delivered）
        beforeStatus: order.status,
        reason: `${input.remark.trim()}（后台整单申请，原状态：${order.statusText}）`,
        status: 'pending',
      },
    });
    await this.audit(
      operator,
      'refund.create-unshipped',
      'order',
      order.id,
      null,
      { refundId: created.id, amount, status: order.status },
      order.campusId,
    );
    return created;
  }

  /**
   * 客服按商品发起部分退款并即时批准（IKHZKA v2）：客服操作即审核，一次提交。
   * 金额=行原价小计（可传 amounts 核定），硬上限：累计已退 + 本次 ≤ 实付 − 配送费。
   */
  async createAndApproveRefund(
    orderId: string,
    input: {
      productIds?: string[];
      amounts?: Array<{ productId: string; amount: number }>;
      remark?: string;
      /** IKUISI：整单退款金额（分），透传 createUnshippedFullRefund 校验锁定 */
      amount?: number;
    },
    operator: string,
    scope: string | null,
  ) {
    const order = await this.db.order.findUnique({ where: { id: orderId } });
    if (!order || (scope !== null && order.campusId !== scope))
      throw new NotFoundException('订单不存在');
    // 道哥 2026-10-31 方案 A + 追加定稿：已支付未履约完成的单（未出库
    // paid/picking、已出库未送达）都支持后台发起整单退款申请——进审核
    // 队列（批准才原路退），金额=弹窗核定/券后净实收（IKUISI），配送费按
    // 审核开关定。用户端悔单通道在出库即关闭，此入口是这类单唯一的系统内
    // 退款通道。
    if (
      (PRE_DELIVERY_REFUNDABLE_STATUSES as readonly string[]).includes(
        order.status,
      )
    )
      return this.createUnshippedFullRefund(order, input, operator);
    if (!['delivered', 'completed', 'after-sales'].includes(order.status))
      throw new BadRequestException('仅送达后的订单支持按商品退款');
    if (!input.productIds?.length)
      throw new BadRequestException('请勾选退款商品');
    const items = this.business.parseRefundItems(order, input.productIds);
    const amtMap = new Map(
      (input.amounts ?? []).map((a) => [a.productId, a.amount]),
    );
    for (const item of items) {
      const cap = item.unitPrice * item.quantity;
      const amt = amtMap.get(item.productId);
      if (amt != null) {
        if (amt < 0 || amt > cap)
          throw new BadRequestException(
            `${item.productName} 金额超出该行上限 ¥${formatYuan(cap)}`,
          );
        item.amount = Math.round(amt);
      }
    }
    const total = items.reduce((s, i) => s + i.amount, 0);
    if (total < 1) throw new BadRequestException('退款金额必须至少为 0.01 元');
    // 快速预检用于在支付通道未就绪前也返回准确金额错误；事务内仍会再次
    // 加锁校验，不能把本次预检当成并发安全依据。
    const preReserved = await this.db.refund.aggregate({
      where: {
        orderId,
        status: { in: ['pending', 'approved', 'refunding', 'refunded'] },
      },
      _sum: { amount: true },
    });
    // IKRSIY #110/#91：本流程入口已限 delivered/completed/after-sales（均属
    // 「已到店」分界后），配送费可退——上限放宽为实付全额（refundCeiling）。
    // 行金额仍按商品行核定，开关只放宽额度，不改变按行取数。
    const preGoodsPaid = refundCeiling(
      Number(order.payableAmount),
      Number(order.deliveryFee),
      true,
    );
    const preAlready = Number(preReserved._sum.amount ?? 0);
    if (total + preAlready > preGoodsPaid)
      throw new BadRequestException(
        `超出可退上限：本单最多还可退 ¥${formatYuan(preGoodsPaid - preAlready)}`,
      );
    if (!this.payments)
      // 校验全过再验支付通道（便于测试上限逻辑）
      throw new ServiceUnavailableException('支付服务未就绪，无法发起退款');
    const refund = await this.db.$transaction(async (tx) => {
      const locked = await tx.order.updateMany({
        where: { id: orderId, status: order.status },
        data: { status: 'after-sales', statusText: '部分退款中' },
      });
      if (!locked.count)
        throw new BadRequestException('订单状态已变化，请刷新');
      const reserved = await tx.refund.aggregate({
        where: {
          orderId,
          status: { in: ['pending', 'approved', 'refunding', 'refunded'] },
        },
        _sum: { amount: true },
      });
      // IKRSIY #110/#91：已到店（同上入口闸门）→ 上限=实付全额
      const goodsPaid = refundCeiling(
        Number(order.payableAmount),
        Number(order.deliveryFee),
        true,
      );
      const already = Number(reserved._sum.amount ?? 0);
      if (total + already > goodsPaid)
        throw new BadRequestException(
          `超出可退上限：本单最多还可退 ¥${formatYuan(goodsPaid - already)}`,
        );
      return tx.refund.create({
        data: {
          userId: order.userId,
          orderId,
          source: 'after-sale',
          type: null,
          description: '',
          images: [],
          reason: input.remark?.slice(0, 120) ?? '',
          amount: total,
          // 上限口径留痕：已到店批次一律含配送费额度（与 auditRefund 默认一致；
          // 实际金额仍由商品行核定，随后 auditRefund 批准时会再按开关覆写）
          refundDeliveryFee: true,
          beforeStatus: order.status === 'after-sales' ? '' : order.status,
          status: 'pending',
          auditBy: operator,
          auditAt: new Date(),
          auditRemark: input.remark?.slice(0, 200) ?? '',
          items: { create: items },
        },
      });
    });
    // 创建即批准：复用 auditRefund 的微信退款+落账链路
    return this.auditRefund(
      refund.id,
      'approve',
      operator,
      scope,
      input.remark?.slice(0, 200) ?? '',
    );
  }
}
