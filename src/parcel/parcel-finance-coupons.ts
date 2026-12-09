import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ParcelOrder, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

export type FinanceInput = Record<string, unknown>;
export const fields = (v: unknown): FinanceInput =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as FinanceInput) : {};

export function cents(v: unknown, name: string, min = 0): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > 2147483647)
    throw new BadRequestException(name + '必须是有效整数');
  return v;
}

const validDate = (v: unknown) => {
  if (typeof v !== 'string' || !Number.isFinite(Date.parse(v)))
    throw new BadRequestException('请填写优惠券有效时间');
  return new Date(v);
};

export class ParcelCouponService {
  constructor(protected readonly db: PrismaService) {}

  private async subsidy(tx: Prisma.TransactionClient, campusId: string) {
    const config = await tx.parcelConfig.findUnique({ where: { campusId } });
    const platform = fields(config?.platform);
    const campusCouponBps = cents(platform.campusCouponBps ?? 7000, '校区优惠承担比例');
    const platformCouponBps = cents(platform.platformCouponBps ?? 3000, '平台优惠承担比例');
    if (campusCouponBps + platformCouponBps !== 10000)
      throw new BadRequestException('两方优惠承担比例合计应为100%');
    return { campusCouponBps, platformCouponBps };
  }

  async publicCoupons(userId: string, campusId: string) {
    const now = new Date();
    const [available, owned] = await Promise.all([
      this.db.parcelCouponTemplate.findMany({
        where: { campusId, public: true, active: true, startsAt: { lte: now }, endsAt: { gt: now } },
        orderBy: { createdAt: 'desc' },
      }),
      this.db.parcelVoucher.findMany({ where: { userId, campusId }, orderBy: { createdAt: 'desc' } }),
    ]);
    return { available: available.filter((c) => c.issued < c.stock), owned };
  }

  adminCoupons(campusId: string) {
    return this.db.parcelCouponTemplate.findMany({ where: { campusId }, orderBy: { createdAt: 'desc' } });
  }

  async createCoupon(campusId: string, raw: unknown, operator?: string) {
    const body = fields(raw);
    const startsAt = validDate(body.startsAt);
    const endsAt = validDate(body.endsAt);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 100 || endsAt <= startsAt || endsAt <= new Date() || typeof body.public !== 'boolean')
      throw new BadRequestException('请核对券名称、有效期和发放方式');
    const data = {
      campusId,
      name,
      amount: cents(body.amount, '面额', 1),
      minSpend: cents(body.minSpend, '门槛'),
      stock: cents(body.stock, '发放总量', 1),
      perUser: cents(body.perUser, '每人限领', 1),
      startsAt,
      endsAt,
      public: body.public,
    };
    return this.db.$transaction(async (tx) => {
      await this.subsidy(tx, campusId);
      const coupon = await tx.parcelCouponTemplate.create({ data });
      if (operator) {
        await tx.auditLog.create({
          data: { campusId, operator, entityType: 'parcelCoupon', entityId: coupon.id, action: 'parcel.coupon.create', after: data },
        });
      }
      return coupon;
    });
  }

  async changeStock(campusId: string, id: string, newStock: unknown, operator: string) {
    const stock = cents(newStock, '发放总量', 1);
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ParcelCouponTemplate" WHERE id = ${id} FOR UPDATE`;
      const t = await tx.parcelCouponTemplate.findFirst({ where: { id, campusId } });
      if (!t) throw new NotFoundException('券模板不存在');
      if (!t.active || t.endsAt <= new Date() || stock < t.stock)
        throw new BadRequestException('仅支持给有效的券增加总量');
      if (stock === t.stock) return t;
      const updated = await tx.parcelCouponTemplate.update({ where: { id }, data: { stock } });
      await tx.auditLog.create({
        data: { campusId, operator, entityType: 'parcelCoupon', entityId: id, action: 'parcel.coupon.stock', before: { stock: t.stock }, after: { stock } },
      });
      return updated;
    });
  }

  async stopCoupon(campusId: string, id: string, operator?: string) {
    return this.db.$transaction(async (tx) => {
      const t = await tx.parcelCouponTemplate.findFirst({ where: { id, campusId } });
      if (!t) throw new NotFoundException('券模板不存在');
      const updated = await tx.parcelCouponTemplate.update({ where: { id }, data: { active: false } });
      if (operator) {
        await tx.auditLog.create({
          data: { campusId, operator, entityType: 'parcelCoupon', entityId: id, action: 'parcel.coupon.stop', before: { active: t.active }, after: { active: false } },
        });
      }
      return updated;
    });
  }

  claim(userId: string, campusId: string, templateId: string) {
    return this.grant(userId, campusId, templateId, true);
  }

  issueCoupon(campusId: string, templateId: string, userId: string, operator?: string) {
    return this.grant(userId, campusId, templateId, false, operator);
  }

  private grant(userId: string, campusId: string, templateId: string, publicOnly: boolean, operator?: string) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ParcelCouponTemplate" WHERE id = ${templateId} FOR UPDATE`;
      const t = await tx.parcelCouponTemplate.findUnique({ where: { id: templateId } });
      const now = new Date();
      if (!t || t.campusId !== campusId || !t.active || (publicOnly && !t.public) || t.startsAt > now || t.endsAt <= now || t.issued >= t.stock)
        throw new BadRequestException('该优惠券当前不可领取');
      if (!(await tx.user.findUnique({ where: { id: userId }, select: { id: true } })))
        throw new NotFoundException('用户不存在');
      if ((await tx.parcelVoucher.count({ where: { templateId, userId } })) >= t.perUser)
        throw new BadRequestException('已达累计领取上限');
      const subsidy = await this.subsidy(tx, campusId);
      const voucher = await tx.parcelVoucher.create({
        data: { templateId, userId, campusId, ...subsidy, name: t.name, amount: t.amount, minSpend: t.minSpend, startsAt: t.startsAt, endsAt: t.endsAt },
      });
      await tx.parcelCouponTemplate.update({ where: { id: templateId }, data: { issued: { increment: 1 } } });
      if (operator) {
        await tx.auditLog.create({
          data: { campusId, operator, entityType: 'parcelCoupon', entityId: t.id, action: 'parcel.coupon.issue', after: { userId, voucherId: voucher.id } },
        });
      }
      return voucher;
    });
  }

  async couponQuote(tx: Prisma.TransactionClient, campusId: string, buyerId: string, id: string | undefined | null, fee: number) {
    if (!id) return { discount: 0, campusCouponBps: 0, platformCouponBps: 0 };
    const v = await tx.parcelVoucher.findUnique({ where: { id } });
    const now = new Date();
    if (!v || v.campusId !== campusId || v.userId !== buyerId || v.status !== 'available' || v.startsAt > now || v.endsAt <= now || fee < v.minSpend)
      throw new BadRequestException('所选优惠券当前不可用');
    return { discount: Math.min(fee, v.amount), campusCouponBps: v.campusCouponBps, platformCouponBps: v.platformCouponBps };
  }

  async lockCoupon(tx: Prisma.TransactionClient, order: ParcelOrder) {
    if (!order.couponId) return;
    const now = new Date();
    const res = await tx.parcelVoucher.updateMany({
      where: { id: order.couponId, userId: order.buyerId, campusId: order.campusId, status: 'available', startsAt: { lte: now }, endsAt: { gt: now }, minSpend: { lte: order.fee } },
      data: { status: 'locked', orderId: order.id },
    });
    if (res.count !== 1) throw new BadRequestException('优惠券已失效或已被其他订单使用');
  }

  async activateCoupon(tx: Prisma.TransactionClient, order: ParcelOrder) {
    if (!order.couponId) return;
    const updated = await tx.parcelVoucher.updateMany({
      where: { id: order.couponId, orderId: order.id, status: 'locked' },
      data: { status: 'used' },
    });
    if (!updated.count && !(await tx.parcelVoucher.count({ where: { id: order.couponId, orderId: order.id, status: 'used' } })))
      throw new BadRequestException('优惠券与原订单锁定信息不符');
  }
}
