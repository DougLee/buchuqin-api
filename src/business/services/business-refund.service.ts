import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { jsonRecord, jsonStr } from '../../common/order-types';
import { restoreOrderFromRefund } from '../../common/order-state';
import { formatYuan } from '../../common/money';
import type { ApplyPreDeliveryRefundDto, CreateAfterSalesDto } from '../dto';

/** Refund 状态中文文案（IKHZKA；cancelled=用户撤销、failed=微信退款失败可重试）。 */
export const REFUND_STATUS_TEXT: Record<string, string> = {
  pending: '待审核',
  approved: '已批准，退款中',
  refunding: '退款处理中',
  refunded: '已退款',
  rejected: '已拒绝',
  failed: '退款失败，可重试',
  cancelled: '已撤销',
};

interface TimelineStepLike {
  time?: string;
}

const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

export class BusinessRefundService {
  constructor(private readonly db: PrismaService) {}

  /** 退款金额（IKHZKA）：实付 − 配送费（配送费不退），券抵扣全部算商品侧；负数钳 0。 */
  private refundAmountFor(order: {
    payableAmount: number;
    deliveryFee: number;
  }) {
    const payable = Number(order.payableAmount),
      fee = Number(order.deliveryFee);
    return Math.max(0, Math.min(payable - fee, payable));
  }

  /** 退款记录 C 端视图：金额 number 化、日期 ISO、图片还原数组、商品行。 */
  private refundView(record: {
    id: string;
    orderId: string;
    source: string;
    type: string | null;
    description: string;
    images: unknown;
    amount: number;
    reason: string;
    status: string;
    auditRemark: string;
    wxRefundId: string | null;
    refundedAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
    items?: Array<{
      id: string;
      productId: string;
      productName: string;
      unitPrice: number;
      quantity: number;
      amount: number;
    }>;
  }) {
    return {
      id: record.id,
      orderId: record.orderId,
      source: record.source,
      type: record.type,
      description: record.description,
      images: (record.images as string[] | null) ?? [],
      amount: Number(record.amount),
      reason: record.reason,
      status: record.status,
      statusText: REFUND_STATUS_TEXT[record.status] ?? record.status,
      auditRemark: record.auditRemark,
      wxRefundId: record.wxRefundId,
      refundedAt: record.refundedAt?.toISOString() ?? null,
      /** v2 部分退款：商品行（整单退为空数组） */
      items: (record.items ?? []).map((i) => ({
        id: i.id,
        productId: i.productId,
        productName: i.productName,
        unitPrice: Number(i.unitPrice),
        quantity: i.quantity,
        amount: Number(i.amount),
      })),
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  /** 售后申请（IKHZKA v2：productIds 勾选=部分退款，缺省=整单退）。 */
  async createAfterSales(
    userId: string,
    orderId: string,
    dto: CreateAfterSalesDto,
  ) {
    const order = await this.db.order.findFirst({
      where: { id: orderId, userId },
    });
    if (!order) throw new NotFoundException('订单不存在');
    // delivered（已送达待确认）即可申请售后，不必等用户确认收货。
    if (!['delivered', 'completed'].includes(order.status))
      throw new BadRequestException('订单送达后才能申请售后');
    // 送达时间回退链（2026-10-24 道哥实锤补录单 bug）：送达凭证时间 →
    // timeline 末节点时间 → paidAt。补录送达（改状态弹窗）的单可能两个
    // 来源都没有——无楼长链 timeline 无 last-mile 节点，markTimelineStep
    // 找不到节点不写时间——此前误入「超 24h」拒绝分支，补录单永远申请不了
    // 售后。回退 paidAt：补录单窗口从支付时刻起算 24h（Order 表无 updatedAt）。
    const pkg = jsonRecord(order.package);
    const proof = jsonRecord(pkg.proof);
    const timeline = order.timeline as unknown as TimelineStepLike[];
    const deliveredTimeStr = jsonStr(proof.time ?? timeline.at(-1)?.time);
    const deliveredAt = deliveredTimeStr
      ? new Date(deliveredTimeStr)
      : order.paidAt;
    if (
      !deliveredAt ||
      Date.now() - deliveredAt.getTime() > 24 * 60 * 60 * 1000
    )
      throw new BadRequestException('已超过送达后 24 小时售后期限');
    // v2 部分退款：按商品行快照解析勾选行（金额=行原价小计，Q3 定稿 B——审核可改）
    const items = this.parseRefundItems(order, dto.productIds ?? []);
    return this.createRefund(order, {
      source: 'after-sale',
      type: dto.type,
      description: dto.description,
      images: json(dto.images),
      reason: '',
      statusText: '售后审核中',
      items,
    });
  }

  /**
   * 解析勾选商品行（IKHZKA v2）：productId 匹配订单 items 快照，
   * 金额=行原价小计（price×quantity）。空勾选=整单退（items 空）。
   */
  /** 行解析（供客服通道复用）：productId 匹配订单快照行，金额=行原价小计。 */
  parseRefundItems(
    order: { items: unknown },
    productIds: string[],
  ): Array<{
    productId: string;
    productName: string;
    unitPrice: number;
    quantity: number;
    amount: number;
  }> {
    if (!productIds.length) return [];
    const lines =
      (order.items as Array<{
        product?: { id?: string; name?: string; price?: number };
        quantity: number;
      }>) ?? [];
    const picked: Array<{
      productId: string;
      productName: string;
      unitPrice: number;
      quantity: number;
      amount: number;
    }> = [];
    for (const pid of productIds) {
      const line = lines.find((l) => l.product?.id === pid);
      if (!line?.product) throw new BadRequestException('退款商品与订单不符');
      if (picked.some((p) => p.productId === pid))
        throw new BadRequestException('退款商品重复');
      picked.push({
        productId: pid,
        productName: line.product.name ?? '商品',
        unitPrice: Number(line.product.price ?? 0),
        quantity: line.quantity,
        amount: Math.round(Number(line.product.price ?? 0) * line.quantity),
      });
    }
    return picked;
  }

  /**
   * 创建退款申请（v2 重构）：一单可多条（orderId 唯一约束已解除）——
   * 存在 pending 申请时拦截；拒绝/撤销的旧申请保留历史，重新申请新建一条。
   */
  private async createRefund(
    order: {
      id: string;
      userId: string;
      status: string;
      payableAmount: number;
      deliveryFee: number;
    },
    input: {
      source: 'after-sale' | 'pre-delivery';
      type: string | null;
      description: string;
      images: Prisma.InputJsonValue;
      reason: string;
      statusText: string;
      items: Array<{
        productId: string;
        productName: string;
        unitPrice: number;
        quantity: number;
        amount: number;
      }>;
    },
  ) {
    const amount = input.items.length
      ? input.items.reduce((s, i) => s + i.amount, 0)
      : this.refundAmountFor(order);
    if (amount < 1)
      throw new BadRequestException('可退金额不足 0.01 元，无法提交退款');
    const record = await this.db.$transaction(async (tx) => {
      // 先条件锁定订单：同一订单并发申请只有一笔能从原状态
      // 进入 after-sales；退款创建失败则整个事务回滚。
      const locked = await tx.order.updateMany({
        where: { id: order.id, status: order.status },
        data: { status: 'after-sales', statusText: input.statusText },
      });
      if (!locked.count)
        throw new BadRequestException('该订单已有退款申请或状态已变化');
      const reserved = await tx.refund.aggregate({
        where: {
          orderId: order.id,
          status: { in: ['pending', 'approved', 'refunding', 'refunded'] },
        },
        _sum: { amount: true },
      });
      const available =
        this.refundAmountFor(order) - Number(reserved._sum.amount ?? 0);
      if (amount > available)
        throw new BadRequestException(
          `超出可退上限：本单最多还可退 ¥${formatYuan(Math.max(0, available))}`,
        );
      const created = await tx.refund.create({
        data: {
          userId: order.userId,
          orderId: order.id,
          source: input.source,
          type: input.type,
          description: input.description,
          images: input.images,
          reason: input.reason,
          amount,
          beforeStatus: order.status,
          status: 'pending',
          ...(input.items.length
            ? {
                items: {
                  create: input.items.map((i) => ({
                    productId: i.productId,
                    productName: i.productName,
                    unitPrice: i.unitPrice,
                    quantity: i.quantity,
                    amount: i.amount,
                  })),
                },
              }
            : {}),
        },
        include: { items: true },
      });
      return created;
    });
    return this.refundView(record);
  }

  /**
   * 未发货退款（IKHZKA）：已支付未出库（paid）可申请，人工审核通过后原路退回。
   * 出库即不可申请（货已离仓），引导联系客服。
   */
  async applyPreDeliveryRefund(
    userId: string,
    orderId: string,
    dto: ApplyPreDeliveryRefundDto,
  ) {
    const order = await this.db.order.findFirst({
      where: { id: orderId, userId },
    });
    if (!order) throw new NotFoundException('订单不存在');
    if (order.status === 'after-sales')
      throw new BadRequestException('该订单已有退款申请在审核中');
    if (order.status !== 'paid')
      throw new BadRequestException('订单已出库，无法申请退款，请联系客服处理');
    const reason = (dto.reason ?? '').trim();
    if (!reason)
      // DTO MinLength 拦不住纯空白；服务端兜底（道哥 2026-09-23：原因必填）
      throw new BadRequestException('请填写退款原因');
    return this.createRefund(order, {
      source: 'pre-delivery',
      type: null,
      description: '',
      images: json([]),
      reason: reason.slice(0, 120),
      statusText: '退款审核中',
      items: [], // 悔单维持整单退（IKHZKA v2 定稿）
    });
  }

  async afterSales(userId: string) {
    const items = await this.db.afterSale.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    return items.map((i) => ({
      ...i,
      images: i.images as string[],
      createdAt: i.createdAt.toISOString(),
    }));
  }

  async afterSale(userId: string, id: string) {
    const item = await this.db.afterSale.findFirst({ where: { id, userId } });
    if (!item) throw new NotFoundException('售后单不存在');
    return {
      ...item,
      images: item.images as string[],
      createdAt: item.createdAt.toISOString(),
    };
  }

  async cancelAfterSale(userId: string, id: string) {
    // IKHZKA：新申请走 Refund 表——撤销同时把订单回滚到申请前状态
    const refund = await this.db.refund.findFirst({ where: { id, userId } });
    if (refund) {
      if (refund.status !== 'pending')
        throw new BadRequestException('当前退款申请状态不可撤销');
      return this.db.$transaction(async (tx) => {
        const changed = await tx.refund.updateMany({
          where: { id, userId, status: 'pending' },
          data: { status: 'cancelled' },
        });
        if (!changed.count)
          throw new BadRequestException('退款状态已变化，请刷新');
        const record = await tx.refund.findUniqueOrThrow({ where: { id } });
        await restoreOrderFromRefund(tx, record.orderId, record.beforeStatus);
        return this.refundView(record);
      });
    }
    // 遗留 AfterSale 只读兼容历史查询；新状态变更必须只写 Refund。
    const item = await this.db.afterSale.findFirst({ where: { id, userId } });
    if (!item) throw new NotFoundException('售后单不存在');
    throw new BadRequestException('历史售后记录仅供查看，无法修改');
  }

  async refunds(userId: string) {
    const items = await this.db.refund.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { items: true },
    });
    return items.map((i) => this.refundView(i));
  }

  async refund(userId: string, id: string) {
    const item = await this.db.refund.findFirst({
      where: { id, userId },
      include: { items: true },
    });
    if (!item) throw new NotFoundException('退款记录不存在');
    return this.refundView(item);
  }
}
