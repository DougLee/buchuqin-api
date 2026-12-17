import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ParcelOrder, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { parseBeijingDateEnd, parseBeijingDateStart } from '../common/time';

export type FinanceInput = Record<string, unknown>;
export const fields = (v: unknown): FinanceInput =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as FinanceInput) : {};

export function cents(v: unknown, name: string, min = 0): number {
  if (
    typeof v !== 'number' ||
    !Number.isSafeInteger(v) ||
    v < min ||
    v > 2147483647
  )
    throw new BadRequestException(name + '必须是有效整数');
  return v;
}

const validDate = (v: unknown) => {
  if (typeof v !== 'string' || !Number.isFinite(Date.parse(v)))
    throw new BadRequestException('请填写优惠券有效时间');
  return new Date(v);
};

const stringList = (v: unknown): string[] =>
  Array.isArray(v)
    ? [
        ...new Set(
          v
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim())
            .filter(Boolean),
        ),
      ]
    : [];

const optionalPositiveInt = (v: unknown, name: string): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (
    typeof v !== 'number' ||
    !Number.isSafeInteger(v) ||
    v < 1 ||
    v > 2147483647
  )
    throw new BadRequestException(name + '必须是正整数');
  return v;
};

export interface IssueParcelCouponInput {
  userId?: string;
  userIds?: string[];
  phones?: string[];
  buildingId?: string;
  floor?: number;
  roomNos?: string[];
  count?: number;
}

export class ParcelCouponService {
  constructor(protected readonly db: PrismaService) {}

  private async subsidy(tx: Prisma.TransactionClient, campusId: string) {
    const config = await tx.parcelConfig.findUnique({ where: { campusId } });
    const platform = fields(config?.platform);
    const campusCouponBps = cents(
      platform.campusCouponBps ?? 7000,
      '校区优惠承担比例',
    );
    const platformCouponBps = cents(
      platform.platformCouponBps ?? 3000,
      '平台优惠承担比例',
    );
    if (campusCouponBps + platformCouponBps !== 10000)
      throw new BadRequestException('两方优惠承担比例合计应为100%');
    return { campusCouponBps, platformCouponBps };
  }

  async publicCoupons(userId: string, campusId: string) {
    const now = new Date();
    const [available, owned] = await Promise.all([
      this.db.parcelCouponTemplate.findMany({
        where: {
          campusId,
          public: true,
          active: true,
          startsAt: { lte: now },
          endsAt: { gt: now },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.db.parcelVoucher.findMany({
        where: { userId, campusId },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    return { available: available.filter((c) => c.issued < c.stock), owned };
  }

  async adminCoupons(campusId: string) {
    const [templates, usedGroups] = await Promise.all([
      this.db.parcelCouponTemplate.findMany({
        where: { campusId },
        orderBy: { createdAt: 'desc' },
      }),
      this.db.parcelVoucher.groupBy({
        by: ['templateId'],
        where: { campusId, status: 'used' },
        _count: { _all: true },
      }),
    ]);
    const usedMap = new Map(
      usedGroups.map((g) => [g.templateId, g._count._all]),
    );
    return templates.map((t) => ({ ...t, used: usedMap.get(t.id) ?? 0 }));
  }

  async couponRecords(
    campusId: string,
    query: {
      couponId?: string;
      status?: string;
      keyword?: string;
      start?: string;
      end?: string;
      page?: string | number;
      pageSize?: string | number;
    },
  ) {
    const page = Math.max(1, Math.trunc(Number(query.page) || 1));
    const pageSize = Math.min(
      100,
      Math.max(1, Math.trunc(Number(query.pageSize) || 20)),
    );
    const now = new Date();
    const where: Prisma.ParcelVoucherWhereInput = { campusId };
    if (query.couponId?.trim()) where.templateId = query.couponId.trim();
    if (query.status === 'used') {
      where.status = 'used';
    } else if (query.status === 'locked') {
      where.status = 'locked';
    } else if (query.status === 'claimed' || query.status === 'available') {
      where.status = 'available';
      where.endsAt = { gt: now };
    } else if (query.status === 'expired') {
      where.status = 'available';
      where.endsAt = { lte: now };
    }
    const createdAt: Prisma.DateTimeFilter = {};
    if (query.start && /^\d{4}-\d{2}-\d{2}$/.test(query.start)) {
      createdAt.gte = parseBeijingDateStart(query.start);
    }
    if (query.end && /^\d{4}-\d{2}-\d{2}$/.test(query.end)) {
      createdAt.lte = parseBeijingDateEnd(query.end);
    }
    if (createdAt.gte || createdAt.lte) where.createdAt = createdAt;

    const kw = query.keyword?.trim();
    if (kw) {
      const matchedUsers = await this.db.user.findMany({
        where: {
          campusId,
          OR: [
            { nickname: { contains: kw, mode: 'insensitive' } },
            { phone: { contains: kw } },
            { verifiedPhone: { contains: kw } },
          ],
        },
        select: { id: true },
        take: 500,
      });
      const userIds = matchedUsers.map((u) => u.id);
      where.OR = [
        { orderId: { contains: kw, mode: 'insensitive' } },
        ...(userIds.length ? [{ userId: { in: userIds } }] : []),
      ];
    }

    const [rows, total] = await Promise.all([
      this.db.parcelVoucher.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.db.parcelVoucher.count({ where }),
    ]);

    const userIds = [...new Set(rows.map((r) => r.userId))];
    const orderIds = [
      ...new Set(rows.map((r) => r.orderId).filter((x): x is string => !!x)),
    ];
    const [users, orders] = await Promise.all([
      userIds.length
        ? this.db.user.findMany({
            where: { id: { in: userIds } },
            select: {
              id: true,
              nickname: true,
              phone: true,
              verifiedPhone: true,
            },
          })
        : Promise.resolve([]),
      orderIds.length
        ? this.db.parcelOrder.findMany({
            where: { id: { in: orderIds } },
            select: {
              id: true,
              effectiveAt: true,
              completedAt: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
    ]);
    const userMap = new Map(users.map((u) => [u.id, u]));
    const orderMap = new Map(orders.map((o) => [o.id, o]));

    return {
      items: rows.map((r) => {
        const u = userMap.get(r.userId);
        const o = r.orderId ? orderMap.get(r.orderId) : undefined;
        const effectiveStatus =
          r.status === 'available' && r.endsAt <= now
            ? 'expired'
            : r.status === 'available'
              ? 'claimed'
              : r.status;
        return {
          id: r.id,
          couponId: r.templateId,
          couponName: r.name,
          amount: r.amount,
          minSpend: r.minSpend,
          userId: r.userId,
          userNickname: u?.nickname || r.userId,
          userPhone: u?.verifiedPhone || u?.phone || '',
          status: effectiveStatus,
          claimedAt: r.createdAt,
          orderNo: r.orderId || null,
          usedAt:
            r.status === 'used'
              ? o?.effectiveAt || o?.completedAt || o?.createdAt || null
              : null,
        };
      }),
      total,
      page,
      pageSize,
    };
  }

  async createCoupon(campusId: string, raw: unknown, operator?: string) {
    const body = fields(raw);
    const startsAt = validDate(body.startsAt);
    const endsAt = validDate(body.endsAt);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (
      !name ||
      name.length > 100 ||
      endsAt <= startsAt ||
      endsAt <= new Date() ||
      typeof body.public !== 'boolean'
    )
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
          data: {
            campusId,
            operator,
            entityType: 'parcelCoupon',
            entityId: coupon.id,
            action: 'parcel.coupon.create',
            after: data,
          },
        });
      }
      return coupon;
    });
  }

  async changeStock(
    campusId: string,
    id: string,
    newStock: unknown,
    operator: string,
  ) {
    const stock = cents(newStock, '发放总量', 1);
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ParcelCouponTemplate" WHERE id = ${id} FOR UPDATE`;
      const t = await tx.parcelCouponTemplate.findFirst({
        where: { id, campusId },
      });
      if (!t) throw new NotFoundException('券模板不存在');
      if (!t.active || t.endsAt <= new Date() || stock < t.stock)
        throw new BadRequestException('仅支持给有效的券增加总量');
      if (stock === t.stock) return t;
      const updated = await tx.parcelCouponTemplate.update({
        where: { id },
        data: { stock },
      });
      await tx.auditLog.create({
        data: {
          campusId,
          operator,
          entityType: 'parcelCoupon',
          entityId: id,
          action: 'parcel.coupon.stock',
          before: { stock: t.stock },
          after: { stock },
        },
      });
      return updated;
    });
  }

  async stopCoupon(campusId: string, id: string, operator?: string) {
    return this.db.$transaction(async (tx) => {
      const t = await tx.parcelCouponTemplate.findFirst({
        where: { id, campusId },
      });
      if (!t) throw new NotFoundException('券模板不存在');
      const updated = await tx.parcelCouponTemplate.update({
        where: { id },
        data: { active: false },
      });
      if (operator) {
        await tx.auditLog.create({
          data: {
            campusId,
            operator,
            entityType: 'parcelCoupon',
            entityId: id,
            action: 'parcel.coupon.stop',
            before: { active: t.active },
            after: { active: false },
          },
        });
      }
      return updated;
    });
  }

  claim(userId: string, campusId: string, templateId: string) {
    return this.grant(userId, campusId, templateId, true);
  }

  async issueCoupon(
    campusId: string,
    templateId: string,
    target: unknown,
    operator?: string,
  ) {
    const body =
      typeof target === 'string' ? { userId: target } : fields(target);
    const singleUserId =
      typeof body.userId === 'string' ? body.userId.trim() : '';
    const explicit = [
      ...new Set([
        ...(singleUserId ? [singleUserId] : []),
        ...stringList(body.userIds),
      ]),
    ];
    const phones = stringList(body.phones);
    const buildingId =
      typeof body.buildingId === 'string' ? body.buildingId.trim() : '';
    const floor = optionalPositiveInt(body.floor, '楼层');
    const roomNos = stringList(body.roomNos);
    const requestedCount = optionalPositiveInt(body.count, '发放张数') ?? 1;

    if (buildingId) {
      const building = await this.db.building.findFirst({
        where: { id: buildingId, campusId },
        select: { id: true },
      });
      if (!building)
        throw new BadRequestException('所选楼栋不存在或不属于当前校区');
    }

    if (explicit.length) {
      const found = await this.db.user.findMany({
        where: { id: { in: explicit }, campusId },
        select: { id: true },
      });
      if (found.length !== explicit.length)
        throw new BadRequestException('部分用户不存在或不在当前校园');
    }

    const targeted: string[] = [];
    if (phones.length) {
      const users = await this.db.user.findMany({
        where: {
          campusId,
          OR: [{ phone: { in: phones } }, { verifiedPhone: { in: phones } }],
        },
        select: { id: true },
      });
      targeted.push(...users.map((u) => u.id));
    }
    if (buildingId) {
      const users = await this.db.user.findMany({
        where: {
          campusId,
          addresses: {
            some: {
              buildingId,
              ...(floor ? { floor } : {}),
              ...(roomNos.length ? { room: { in: roomNos } } : {}),
            },
          },
        },
        select: { id: true },
      });
      targeted.push(...users.map((u) => u.id));
    }

    const userIds = [...new Set([...explicit, ...targeted])];
    if (!userIds.length) {
      throw new BadRequestException(
        phones.length || buildingId
          ? '定向条件未匹配到任何用户，请检查手机号/寝室范围'
          : '请选择发放对象',
      );
    }

    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ParcelCouponTemplate" WHERE id = ${templateId} FOR UPDATE`;
      const t = await tx.parcelCouponTemplate.findUnique({
        where: { id: templateId },
      });
      const now = new Date();
      if (!t || t.campusId !== campusId)
        throw new NotFoundException('券模板不存在');
      if (!t.active) throw new BadRequestException('已停发的优惠券不能发放');
      if (t.endsAt <= now)
        throw new BadRequestException('已过期的优惠券不能发放');

      const holdings = await tx.parcelVoucher.findMany({
        where: { templateId, userId: { in: userIds } },
        select: { userId: true },
      });
      const heldCount = new Map<string, number>();
      for (const h of holdings)
        heldCount.set(h.userId, (heldCount.get(h.userId) ?? 0) + 1);

      const wantCount = Math.min(requestedCount, t.perUser);
      const grants = userIds
        .map((uid) => ({
          userId: uid,
          count: Math.min(
            wantCount,
            Math.max(0, t.perUser - (heldCount.get(uid) ?? 0)),
          ),
        }))
        .filter((g) => g.count > 0);

      if (!grants.length) {
        throw new BadRequestException(
          phones.length || buildingId
            ? '定向条件未匹配到可发放的用户（命中用户均已达到每人限领张数）'
            : '所选用户均已达到每人限领张数',
        );
      }

      const totalGrant = grants.reduce((sum, g) => sum + g.count, 0);
      const remain = t.stock - t.issued;
      if (totalGrant > remain) {
        throw new BadRequestException(
          `发放数量（${totalGrant} 张）超过优惠券剩余额度（剩余 ${remain} 张）`,
        );
      }

      const subsidy = await this.subsidy(tx, campusId);
      await tx.parcelVoucher.createMany({
        data: grants.flatMap((g) =>
          Array.from({ length: g.count }, () => ({
            templateId,
            userId: g.userId,
            campusId,
            ...subsidy,
            name: t.name,
            amount: t.amount,
            minSpend: t.minSpend,
            startsAt: t.startsAt,
            endsAt: t.endsAt,
          })),
        ),
      });
      await tx.parcelCouponTemplate.update({
        where: { id: templateId },
        data: { issued: { increment: totalGrant } },
      });
      const skipped = userIds.filter(
        (uid) => !grants.some((g) => g.userId === uid),
      );
      if (operator) {
        await tx.auditLog.create({
          data: {
            campusId,
            operator,
            entityType: 'parcelCoupon',
            entityId: t.id,
            action: 'parcel.coupon.issue',
            after: {
              issued: totalGrant,
              grants,
              skipped,
              ...(phones.length ? { phones } : {}),
              ...(buildingId
                ? {
                    buildingId,
                    ...(floor ? { floor } : {}),
                    ...(roomNos.length ? { roomNos } : {}),
                  }
                : {}),
            },
          },
        });
      }
      return {
        issued: totalGrant,
        targets: grants.map((g) => g.userId),
        skipped: skipped.length,
        templateId,
      };
    });
  }

  private grant(
    userId: string,
    campusId: string,
    templateId: string,
    publicOnly: boolean,
    operator?: string,
  ) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ParcelCouponTemplate" WHERE id = ${templateId} FOR UPDATE`;
      const t = await tx.parcelCouponTemplate.findUnique({
        where: { id: templateId },
      });
      const now = new Date();
      if (
        !t ||
        t.campusId !== campusId ||
        !t.active ||
        (publicOnly && !t.public) ||
        t.startsAt > now ||
        t.endsAt <= now ||
        t.issued >= t.stock
      )
        throw new BadRequestException('该优惠券当前不可领取');
      if (
        !(await tx.user.findUnique({
          where: { id: userId },
          select: { id: true },
        }))
      )
        throw new NotFoundException('用户不存在');
      if (
        (await tx.parcelVoucher.count({ where: { templateId, userId } })) >=
        t.perUser
      )
        throw new BadRequestException('已达累计领取上限');
      const subsidy = await this.subsidy(tx, campusId);
      const voucher = await tx.parcelVoucher.create({
        data: {
          templateId,
          userId,
          campusId,
          ...subsidy,
          name: t.name,
          amount: t.amount,
          minSpend: t.minSpend,
          startsAt: t.startsAt,
          endsAt: t.endsAt,
        },
      });
      await tx.parcelCouponTemplate.update({
        where: { id: templateId },
        data: { issued: { increment: 1 } },
      });
      if (operator) {
        await tx.auditLog.create({
          data: {
            campusId,
            operator,
            entityType: 'parcelCoupon',
            entityId: t.id,
            action: 'parcel.coupon.issue',
            after: { userId, voucherId: voucher.id },
          },
        });
      }
      return voucher;
    });
  }

  async couponQuote(
    tx: Prisma.TransactionClient,
    campusId: string,
    buyerId: string,
    id: string | undefined | null,
    fee: number,
  ) {
    if (!id) return { discount: 0, campusCouponBps: 0, platformCouponBps: 0 };
    const v = await tx.parcelVoucher.findUnique({ where: { id } });
    const now = new Date();
    if (
      !v ||
      v.campusId !== campusId ||
      v.userId !== buyerId ||
      v.status !== 'available' ||
      v.startsAt > now ||
      v.endsAt <= now ||
      fee < v.minSpend
    )
      throw new BadRequestException('所选优惠券当前不可用');
    return {
      discount: Math.min(fee, v.amount),
      campusCouponBps: v.campusCouponBps,
      platformCouponBps: v.platformCouponBps,
    };
  }

  async lockCoupon(tx: Prisma.TransactionClient, order: ParcelOrder) {
    if (!order.couponId) return;
    const now = new Date();
    const res = await tx.parcelVoucher.updateMany({
      where: {
        id: order.couponId,
        userId: order.buyerId,
        campusId: order.campusId,
        status: 'available',
        startsAt: { lte: now },
        endsAt: { gt: now },
        minSpend: { lte: order.fee },
      },
      data: { status: 'locked', orderId: order.id },
    });
    if (res.count !== 1)
      throw new BadRequestException('优惠券已失效或已被其他订单使用');
  }

  async activateCoupon(tx: Prisma.TransactionClient, order: ParcelOrder) {
    if (!order.couponId) return;
    const updated = await tx.parcelVoucher.updateMany({
      where: { id: order.couponId, orderId: order.id, status: 'locked' },
      data: { status: 'used' },
    });
    if (
      !updated.count &&
      !(await tx.parcelVoucher.count({
        where: { id: order.couponId, orderId: order.id, status: 'used' },
      }))
    )
      throw new BadRequestException('优惠券与原订单锁定信息不符');
  }
}
