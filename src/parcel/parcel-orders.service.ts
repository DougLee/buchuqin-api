import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ParcelOrder, Prisma } from '@prisma/client';
import { randomInt, randomUUID } from 'node:crypto';
import { parsePagination } from '../common/pagination';
import { BEIJING_OFFSET_MS } from '../common/time';
import { PrismaService } from '../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ParcelConfigService, Tx, lockKey } from './parcel-config.service';
import { ParcelFinanceService } from './parcel-finance.service';
import {
  BUYER_ACCEPTED_CANCEL_MS,
  OrderSnapshot,
  type ParcelPackageItem,
  type ParcelSurcharge,
  type PickupPhotoItem,
  RUNNER_DAILY_RELEASE_LIMIT,
  type Size,
  acceptWindowMs,
  activeStatuses,
  buyerInterventionMs,
  computeSplit,
  integer,
  maskContactName,
  maskSurnameStar,
  normalizeStationFields,
  pickupWindowMs,
  platformOf,
  requireThat,
  resolveSplitRules,
  settingsOf,
  sizes,
  stringValue,
} from './parcel-rules';

export type Input = Record<string, unknown>;

export function snapshot(order: ParcelOrder) {
  return order.snapshot as unknown as OrderSnapshot;
}

export function hasCurrentDelivery(o: ParcelOrder) {
  return (
    o.status === 'delivered' &&
    !!o.runnerId &&
    !!o.deliveredAt &&
    !!o.deliveryPhoto
  );
}

export async function event(
  tx: Tx,
  o: ParcelOrder,
  actorId: string,
  kind: string,
  note = '',
) {
  const result = await tx.parcelEvent.create({
    data: { orderId: o.id, actorId, kind, note },
  });
  const titles: Record<string, string> = {
    accept: '有人接了你的跑腿单',
    deliver: '快递已送达，请确认收货',
    correct: '取件信息已更新',
    closed: '跑腿订单已关闭',
    confirm: '消费者已确认收货',
    verify: '收货码核验成功',
    'admin-confirm': '校区已核实收货',
    resolve: '异常反馈已处理',
    release: '跑腿员已退回大厅，等待重新接单',
    'pickup-timeout-release': '原接单人超时未取件，已重新开放抢单',
    'buyer-timeout-release': '接单人超时未取件，下单人已强制退回大厅',
    'auto-assign': '大厅等待超时，已由校区专职跑腿员接单',
  };
  if (titles[kind]) {
    const recipients = [
      ...new Set([o.buyerId, o.runnerId].filter((x): x is string => !!x)),
    ];
    await tx.notification.createMany({
      data: recipients.map((userId) => ({
        userId,
        orderId: o.id,
        businessType: 'parcel',
        type: 'parcel',
        title: titles[kind],
        content: titles[kind],
      })),
    });
  }
  return result;
}

export async function lockedOrder(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM "ParcelOrder" WHERE id=${id} FOR UPDATE`;
  const order = await tx.parcelOrder.findUnique({ where: { id } });
  if (!order) throw new NotFoundException('订单不存在');
  return order;
}

export const phone = (value: unknown, label: string, optional = false) => {
  const s = stringValue(value, label, 25, optional);
  requireThat(!s || /^\+?[\d -]{6,20}$/.test(s), label + '格式不正确');
  return s;
};

const publicSelect = {
  id: true,
  campusId: true,
  stationId: true,
  stationName: true,
  buildingId: true,
  buildingName: true,
  mode: true,
  size: true,
  fee: true,
  discount: true,
  tip: true,
  reward: true,
  status: true,
  requirement: true,
  effectiveAt: true,
  pickupBy: true,
  acceptBy: true,
  createdAt: true,
} satisfies Prisma.ParcelOrderSelect;

@Injectable()
export class ParcelOrdersService {
  constructor(
    readonly db: PrismaService,
    readonly config: ParcelConfigService,
    readonly finance: ParcelFinanceService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  async quote(campusId: string, buyerId: string, body: Input) {
    const q = await this.config.quote(this.db, campusId, body);
    const c = await this.finance.couponQuote(
      this.db,
      campusId,
      buyerId,
      body.couponId as string | undefined,
      q.fee,
    );
    return {
      fee: q.fee,
      urgent: q.urgent,
      urgentFee: q.urgentFee,
      discount: c.discount,
      payable: Math.max(0, q.fee - c.discount) + q.urgentFee,
      packageCount: q.packages.length,
      packages: q.packages.map(({ size, fee }) => ({ size, fee })),
    };
  }

  async create(campusId: string, buyerId: string, body: Input) {
    const requestId = stringValue(body.requestId, '提交标识', 100);
    const id = await this.db.$transaction(async (tx) => {
      await lockKey(tx, 'create:' + buyerId + ':' + requestId);
      const prior = await tx.parcelOrder.findUnique({
        where: { buyerId_requestId: { buyerId, requestId } },
      });
      if (prior) return prior.id;
      await lockKey(tx, 'campus:' + campusId);
      const q = await this.config.quote(tx, campusId, body);
      requireThat(body.authorized === true, '请确认授权跑腿员取件');
      requireThat(q.fee === body.quotedFee, '价格已调整，请重新确认');
      if (body.quotedUrgentFee !== undefined) {
        requireThat(
          q.urgentFee === body.quotedUrgentFee,
          '加急费用已调整，请重新确认',
        );
      }
      const couponId = body.couponId
        ? stringValue(body.couponId, '优惠券')
        : undefined;
      const c = await this.finance.couponQuote(
        tx,
        campusId,
        buyerId,
        couponId,
        q.fee,
      );
      const now = new Date();
      const payable = Math.max(0, q.fee - c.discount) + q.urgentFee;
      const free = payable === 0;
      const defs = normalizeStationFields(q.st);
      const pickupCodeDef = defs.find((f) => f.key === 'pickupCode');
      const hasMultiItems = Array.isArray(body.items) && body.items.length > 0;
      const packages: ParcelPackageItem[] = q.packages.map((p, idx) => {
        const label =
          q.packages.length > 1
            ? `第 ${idx + 1} 个${pickupCodeDef?.label || '取件码'}`
            : pickupCodeDef?.label || '取件码';
        const code = hasMultiItems
          ? stringValue(
              p.code,
              label,
              80,
              !(pickupCodeDef?.required || q.packages.length > 1),
            )
          : p.code;
        return { ...p, code };
      });
      const joinedCodes = packages
        .map((p) => p.code)
        .filter(Boolean)
        .join('、')
        .slice(0, 180);
      const rawFields =
        body.pickupFields &&
        typeof body.pickupFields === 'object' &&
        !Array.isArray(body.pickupFields)
          ? (body.pickupFields as Record<string, unknown>)
          : undefined;
      const pickupFields = defs.map((f) => {
        const raw =
          f.key === 'pickupCode' && joinedCodes
            ? joinedCodes
            : rawFields
              ? rawFields[f.key]
              : f.key === 'pickupCode'
                ? body.pickupCode
                : undefined;
        const val = stringValue(raw, f.label, 180, !f.required);
        return { key: f.key, label: f.label, value: val };
      });
      const primaryCode =
        joinedCodes ||
        pickupFields.find((f) => f.key === 'pickupCode' && f.value)?.value ||
        pickupFields.find((f) => f.value)?.value ||
        stringValue(body.pickupCode, '取件码', 180, true);
      if (packages.length === 1 && !packages[0].code && primaryCode) {
        packages[0].code = primaryCode;
      }
      const rawShots = Array.isArray(body.pickupScreenshots)
        ? body.pickupScreenshots
            .map((v) => stringValue(v, '取件截图', 120, true))
            .filter(Boolean)
        : [];
      const singleShot = body.pickupScreenshot
        ? stringValue(body.pickupScreenshot, '取件截图')
        : '';
      const pkgShots = packages
        .map((p) =>
          p.screenshotId
            ? stringValue(p.screenshotId, '取件截图', 120, true)
            : '',
        )
        .filter(Boolean);
      const screenshotIds = [
        ...new Set([
          ...pkgShots,
          ...(rawShots.length ? rawShots : singleShot ? [singleShot] : []),
        ]),
      ];
      requireThat(screenshotIds.length <= 10, '最多上传 10 张取件截图');
      const remark = stringValue(body.remark, '备注', 200, true);
      const order = await tx.parcelOrder.create({
        data: {
          requestId,
          campusId,
          buyerId,
          couponId,
          stationId: q.st.id,
          buildingId: q.b.id,
          stationName: q.st.name,
          buildingName: q.name,
          mode: q.mode,
          size: q.size,
          point: q.b.point,
          requirement: q.b.requirement,
          pickupCode: primaryCode,
          pickupName: stringValue(body.pickupName, '取件人姓名', 80, true),
          pickupPhone: phone(body.pickupPhone, '取件手机号', true),
          pickupScreenshot: screenshotIds[0] || null,
          contactName: stringValue(body.contactName, '收货联系人', 80),
          contactPhone: phone(body.contactPhone, '收货电话'),
          floor:
            q.mode === 'room'
              ? stringValue(
                  typeof body.floor === 'number'
                    ? String(body.floor)
                    : body.floor,
                  '楼层',
                  20,
                )
              : '',
          room: q.mode === 'room' ? stringValue(body.room, '寝室号', 40) : '',
          fee: q.fee,
          tip: q.urgentFee,
          discount: c.discount,
          reward: q.snapshot.split.runner + q.urgentFee,
          snapshot: {
            ...q.snapshot,
            packages,
            urgent: q.urgent,
            urgentFee: q.urgentFee,
            ...(screenshotIds.length
              ? { pickupScreenshots: screenshotIds }
              : {}),
            originalDiscount: c.discount,
            pickupFields,
            ...(remark ? { remark } : {}),
            ...(couponId
              ? {
                  campusCouponBps: c.campusCouponBps,
                  platformCouponBps: c.platformCouponBps,
                }
              : {}),
          },
          receiptCode: String(randomInt(0, 1000000)).padStart(6, '0'),
          status: free ? 'waiting' : 'pending_payment',
          payBy: new Date(now.getTime() + 900000),
          effectiveAt: free ? now : null,
          acceptBy: free
            ? new Date(now.getTime() + acceptWindowMs(q.snapshot))
            : null,
        },
      });
      if (screenshotIds.length) {
        const claimed = await tx.parcelPhoto.updateMany({
          where: {
            id: { in: screenshotIds },
            actorId: buyerId,
            stage: 'screenshot',
            orderId: null,
          },
          data: { orderId: order.id },
        });
        requireThat(claimed.count === screenshotIds.length, '取件截图不可用');
      }
      await this.finance.lockCoupon(tx, order);
      if (free) await this.finance.activateCoupon(tx, order);
      await event(tx, order, buyerId, 'created');
      return order.id;
    });
    return this.detail(campusId, buyerId, id);
  }

  async permission(tx: Tx, userId: string, campusId: string) {
    const [config, binding, defaultAddress] = await Promise.all([
      tx.parcelConfig.findUnique({ where: { campusId } }),
      tx.parcelBinding.findUnique({
        where: { campusId_userId: { campusId, userId } },
      }),
      tx.address.findFirst({
        where: { userId, campusId },
        orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
        select: { buildingId: true, buildingName: true },
      }),
    ]);
    const s = settingsOf(config);
    const userBuildingId =
      defaultAddress?.buildingId || binding?.buildingId || null;
    return {
      settings: s,
      userBuildingId,
      userBuildingName: defaultAddress?.buildingName || '',
      allowed: new Set([
        ...(s.buildings ?? [])
          .filter((b) => b.freeAccess === true)
          .map((b) => b.id),
        ...(userBuildingId ? [userBuildingId] : []),
      ]),
    };
  }

  async eligible(tx: Tx, userId: string, o: ParcelOrder) {
    const [user, agreement, config, count] = await Promise.all([
      tx.user.findUnique({ where: { id: userId } }),
      tx.parcelRunner.findUnique({ where: { userId } }),
      tx.parcelConfig.findUnique({ where: { campusId: o.campusId } }),
      tx.parcelOrder.count({
        where: { runnerId: userId, status: { in: activeStatuses } },
      }),
    ]);
    requireThat(
      user?.role === 'user' &&
        user.campusId === o.campusId &&
        user.id !== o.buyerId,
      '接单身份或校区不符合',
    );
    requireThat(
      user.phoneVerifiedAt &&
        user.phoneVerificationSource === 'wechat' &&
        user.verifiedPhone === user.phone,
      '请先微信授权验证手机号',
    );
    requireThat(agreement?.agreedAt, '请先同意跑腿规则');
    requireThat(count < (settingsOf(config).limit ?? 5), '已达到同时接单上限');
  }

  async hall(campusId: string, userId: string, query: Record<string, string>) {
    const perm = await this.permission(this.db, userId, campusId);
    const now = new Date();
    // 兼容线上老版小程序：未传 tab 时默认仅返回待接单（waiting），新版显式传 tab=all|waiting|accepted
    const tab =
      query.tab === 'all' || query.tab === 'accepted' ? query.tab : 'waiting';
    const filters: Prisma.ParcelOrderWhereInput = {
      campusId,
      ...(query.stationId ? { stationId: query.stationId } : {}),
      ...(query.buildingId ? { buildingId: query.buildingId } : {}),
      ...(query.mode ? { mode: query.mode } : {}),
    };
    const waitingWhere: Prisma.ParcelOrderWhereInput = {
      ...filters,
      buyerId: { not: userId },
      status: 'waiting',
      acceptBy: { gt: now },
    };
    const acceptedWhere: Prisma.ParcelOrderWhereInput = {
      ...filters,
      status: { in: ['accepted', 'delivering', 'delivered', 'completed'] },
      createdAt: { gte: new Date(now.getTime() - 24 * 3600000) },
    };
    const { page, pageSize } = parsePagination(query.page, query.pageSize);
    const [waitingRaw, acceptedRaw] = await Promise.all([
      tab === 'accepted'
        ? Promise.resolve([])
        : this.db.parcelOrder.findMany({
            where: waitingWhere,
            select: { ...publicSelect, acceptedAt: true, snapshot: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          }),
      tab === 'waiting'
        ? Promise.resolve([])
        : this.db.parcelOrder.findMany({
            where: acceptedWhere,
            select: { ...publicSelect, acceptedAt: true, snapshot: true },
            orderBy: [{ acceptedAt: 'desc' }, { createdAt: 'desc' }],
            take: 50,
          }),
    ]);
    const [waitingCount, acceptedCount, runnerActiveCount, latestActive] =
      await Promise.all([
        tab === 'accepted'
          ? this.db.parcelOrder.count({ where: waitingWhere })
          : Promise.resolve(waitingRaw.length),
        tab === 'waiting'
          ? this.db.parcelOrder.count({ where: acceptedWhere })
          : Promise.resolve(acceptedRaw.length),
        this.db.parcelOrder.count({
          where: { runnerId: userId, status: { in: activeStatuses } },
        }),
        this.db.parcelOrder.findFirst({
          where: { runnerId: userId, status: { in: activeStatuses } },
          select: {
            id: true,
            stationName: true,
            buildingName: true,
            status: true,
            pickupBy: true,
            acceptedAt: true,
          },
          orderBy: [{ acceptedAt: 'desc' }, { createdAt: 'desc' }],
        }),
      ]);
    const mapRow = (row: (typeof waitingRaw)[number], taken: boolean) => {
      const { snapshot: stored, acceptedAt, ...o } = row;
      const snap = stored as unknown as OrderSnapshot;
      const pkgs =
        Array.isArray(snap.packages) && snap.packages.length
          ? snap.packages
          : [{ code: '', size: o.size as Size, fee: o.fee }];
      const canAccept =
        !taken && (o.mode === 'downstairs' || perm.allowed.has(o.buildingId));
      const urgent = o.tip > 0 || !!snap.urgent;
      return {
        ...o,
        acceptedAt: taken ? acceptedAt : null,
        urgent,
        urgentFee: o.tip,
        taken,
        packageCount: pkgs.length,
        packageSizes: pkgs.map((p) => p.size),
        canAccept,
        pickupBy: taken
          ? o.pickupBy
          : new Date(now.getTime() + pickupWindowMs(snap)),
        actions: canAccept ? ['accept'] : [],
      };
    };
    const waitingRanked = waitingRaw
      .map((r) => mapRow(r, false))
      .sort(
        (a, b) =>
          Number(b.canAccept) - Number(a.canAccept) ||
          Number(b.urgent) - Number(a.urgent) ||
          +a.createdAt - +b.createdAt ||
          a.id.localeCompare(b.id),
      );
    const acceptedRanked = acceptedRaw
      .map((r) => mapRow(r, true))
      .sort(
        (a, b) =>
          +(b.acceptedAt ?? b.createdAt) - +(a.acceptedAt ?? a.createdAt) ||
          b.id.localeCompare(a.id),
      );
    const combined =
      tab === 'waiting'
        ? waitingRanked
        : tab === 'accepted'
          ? acceptedRanked
          : [...waitingRanked, ...acceptedRanked];
    const offset = (page - 1) * pageSize;
    return {
      list: combined.slice(offset, offset + pageSize),
      total: combined.length,
      waitingCount,
      acceptedCount,
      runnerActiveCount,
      runnerMaxLimit: perm.settings.limit ?? 5,
      latestActiveOrder: latestActive,
      page,
      pageSize,
      userBuildingId: perm.userBuildingId,
      userBuildingName: perm.userBuildingName,
    };
  }

  async list(userId: string, campusId: string, query: Record<string, string>) {
    const runner = query.role === 'runner';
    const live = query.active === 'true';
    const where: Prisma.ParcelOrderWhereInput = runner
      ? { runnerId: userId }
      : { buyerId: userId };
    const statusFilter = (query.status || '').trim();
    if (statusFilter === 'in_progress') {
      where.status = { in: activeStatuses };
    } else if (
      statusFilter &&
      [
        'pending_payment',
        'waiting',
        'accepted',
        'delivering',
        'delivered',
        'completed',
        'closed',
      ].includes(statusFilter)
    ) {
      where.status = statusFilter;
    } else if (live) {
      where.status = { notIn: ['closed', 'completed'] };
    }
    if (query.urgent === 'true') {
      where.tip = { gt: 0 };
    } else if (query.urgent === 'false') {
      where.tip = 0;
    }
    if (query.mode === 'downstairs' || query.mode === 'room') {
      where.mode = query.mode;
    }
    const { page, pageSize } = parsePagination(query.page, query.pageSize);
    const [rows, total] = await Promise.all([
      this.db.parcelOrder.findMany({
        where,
        select: { id: true },
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      this.db.parcelOrder.count({ where }),
    ]);
    const list = await Promise.all(
      rows.map((x) => this.detail(campusId, userId, x.id)),
    );
    return { list, total, page, pageSize };
  }

  async detail(campusId: string, userId: string, id: string) {
    let o = await this.db.parcelOrder.findUnique({
      where: { id },
      include: { events: { orderBy: { createdAt: 'asc' } } },
    });
    if (!o) throw new NotFoundException('订单不存在');
    const preSnap = snapshot(o);
    if (
      o.status === 'accepted' &&
      !o.pickedAt &&
      preSnap.surcharge?.status === 'pending' &&
      (o.buyerId === userId || o.runnerId === userId)
    ) {
      const synced = await this.finance.syncPendingSurcharge(id);
      if (synced) {
        const refreshed = await this.db.parcelOrder.findUnique({
          where: { id },
          include: { events: { orderBy: { createdAt: 'asc' } } },
        });
        if (refreshed) o = refreshed;
      }
    }
    const buyer = o.buyerId === userId;
    const runner = o.runnerId === userId;
    const live = activeStatuses.includes(o.status);
    let roomAllowed = true;
    if (!buyer && !runner && o.mode === 'room') {
      roomAllowed = (
        await this.permission(this.db, userId, campusId)
      ).allowed.has(o.buildingId);
    }
    const hallVisible =
      o.status === 'waiting' &&
      o.campusId === campusId &&
      !!o.acceptBy &&
      o.acceptBy > new Date();
    if (!buyer && !runner && !hallVisible)
      throw new NotFoundException('订单不在可见范围');

    const snap = snapshot(o);
    const nowMs = Date.now();
    const cancelBy =
      o.status === 'accepted' && !o.pickedAt && o.acceptedAt
        ? new Date(o.acceptedAt.getTime() + BUYER_ACCEPTED_CANCEL_MS)
        : null;
    const interventionMs = buyerInterventionMs(snap);
    const interventionAt =
      o.status === 'accepted' && !o.pickedAt && o.acceptedAt
        ? new Date(o.acceptedAt.getTime() + interventionMs)
        : null;
    const overdueForBuyer =
      o.status === 'accepted' &&
      !o.pickedAt &&
      !!interventionAt &&
      nowMs >= interventionAt.getTime();
    const canBuyerCancel =
      ['pending_payment', 'waiting'].includes(o.status) ||
      (o.status === 'accepted' &&
        !o.pickedAt &&
        !!cancelBy &&
        cancelBy.getTime() > nowMs) ||
      overdueForBuyer;
    const pendingSurcharge = snap.surcharge?.status === 'pending';
    const actions: string[] = [];
    if (buyer) {
      if (o.status === 'pending_payment' && o.payBy > new Date())
        actions.push('pay');
      if (o.status === 'waiting' && o.mode === 'room') {
        actions.push('downgrade-downstairs');
        if (snap.roomDowngradeSuggested) actions.push('keep-room');
      }
      if (overdueForBuyer) actions.push('requeue');
      if (canBuyerCancel) actions.push('cancel');
      if (['pending_payment', 'waiting', 'accepted'].includes(o.status))
        actions.push('correct');
      if (o.status === 'accepted' && !o.pickedAt && pendingSurcharge) {
        actions.push('pay-surcharge', 'reject-surcharge');
      }
      if (hasCurrentDelivery(o)) actions.push('confirm');
    } else if (hallVisible && roomAllowed) {
      actions.push('accept');
    }
    if (runner && o.status === 'accepted') {
      if (!pendingSurcharge) actions.push('pickup');
      if (!o.pickedAt) {
        actions.push('release');
        if (pendingSurcharge) actions.push('cancel-surcharge');
        else if (snap.surcharge?.status !== 'paid')
          actions.push('request-surcharge');
      }
    }
    if (runner && o.status === 'delivering') actions.push('deliver');
    if (runner && hasCurrentDelivery(o)) actions.push('verify');
    if (
      (buyer || runner) &&
      (live ||
        o.status === 'waiting' ||
        (o.completedAt && Date.now() - o.completedAt.getTime() <= 86400000))
    ) {
      actions.push('report');
    }

    const financeVisible = buyer || runner;
    const canReadAddress = buyer || (runner && live);
    const [
      refunds,
      cfg,
      campus,
      buyerGzh,
      runnerUser,
      runnerAddress,
      runnerPosting,
    ] = await Promise.all([
      buyer
        ? this.db.parcelRefundLine.findMany({
            where: { orderId: o.id },
            select: { amount: true, status: true },
            orderBy: { createdAt: 'asc' },
          })
        : Promise.resolve(undefined),
      financeVisible
        ? this.db.parcelConfig.findUnique({ where: { campusId: o.campusId } })
        : Promise.resolve(null),
      financeVisible
        ? this.db.campus.findUnique({
            where: { id: o.campusId },
            select: {
              servicePhone: true,
              serviceQrcode: true,
              serviceKfUrl: true,
              serviceKfCorpId: true,
            },
          })
        : Promise.resolve(null),
      buyer && this.notifications
        ? this.notifications
            .resolveUserGzhInfo(userId, o.campusId)
            .catch(() => undefined)
        : Promise.resolve(undefined),
      buyer && o.runnerId
        ? this.db.user.findUnique({
            where: { id: o.runnerId },
            select: { nickname: true, phone: true, verifiedPhone: true },
          })
        : Promise.resolve(null),
      buyer && o.runnerId
        ? this.db.address.findFirst({
            where: { userId: o.runnerId, campusId: o.campusId },
            orderBy: [{ isDefault: 'desc' }, { id: 'desc' }],
            select: { contactName: true },
          })
        : Promise.resolve(null),
      runner && o.status === 'completed'
        ? this.db.parcelPosting
            .findFirst({
              where: { orderId: o.id, role: 'runner', payee: userId },
              select: { billId: true },
            })
            .then(async (p) => {
              if (!p || !p.billId)
                return { status: 'pending' as const, billPeriod: null };
              const bill = await this.db.parcelBill.findUnique({
                where: { id: p.billId },
                select: { period: true, status: true },
              });
              return {
                status:
                  bill?.status === 'paid'
                    ? ('paid' as const)
                    : ('billed' as const),
                billPeriod: bill?.period ?? null,
              };
            })
            .catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const storedFields =
      Array.isArray(snap.pickupFields) && snap.pickupFields.length
        ? snap.pickupFields
        : o.pickupCode
          ? [{ key: 'pickupCode', label: '取件码', value: o.pickupCode }]
          : [];
    const storedPackages: ParcelPackageItem[] =
      Array.isArray(snap.packages) && snap.packages.length
        ? snap.packages
        : [{ code: o.pickupCode, size: o.size as Size, fee: o.fee }];
    const storedPickupPhotos: PickupPhotoItem[] =
      Array.isArray(snap.pickupPhotos) && snap.pickupPhotos.length
        ? snap.pickupPhotos
        : o.pickupPhoto
          ? [{ kind: 'overview', photoId: o.pickupPhoto, label: '取件照' }]
          : [];
    const storedScreenshots: string[] =
      Array.isArray(snap.pickupScreenshots) && snap.pickupScreenshots.length
        ? snap.pickupScreenshots
        : o.pickupScreenshot
          ? [o.pickupScreenshot]
          : [];
    const opsEvent = [...o.events]
      .reverse()
      .find(
        (e) =>
          ['closed', 'refund', 'resolve', 'admin-confirm'].includes(e.kind) &&
          e.note?.trim(),
      );
    const publicRow = Object.fromEntries(
      Object.keys(publicSelect).map((k) => [k, o[k as keyof ParcelOrder]]),
    );
    return {
      ...publicRow,
      urgent: o.tip > 0 || !!snap.urgent,
      urgentFee: o.tip,
      packageCount: storedPackages.length,
      packageSizes: storedPackages.map((p) => p.size),
      actions,
      canAccept: !buyer && hallVisible ? roomAllowed : undefined,
      servicePhone: financeVisible
        ? settingsOf(cfg).primaryContact || campus?.servicePhone || ''
        : undefined,
      serviceQrcode: financeVisible ? campus?.serviceQrcode || '' : undefined,
      serviceKfUrl: financeVisible ? campus?.serviceKfUrl || '' : undefined,
      serviceKfCorpId: financeVisible
        ? campus?.serviceKfCorpId || ''
        : undefined,
      runnerInfo:
        buyer && runnerUser
          ? (() => {
              const realName = (runnerAddress?.contactName || '').trim();
              const nick = (runnerUser.nickname || '').trim();
              const displayName =
                realName && realName !== '微信用户'
                  ? maskSurnameStar(realName)
                  : nick && nick !== '微信用户'
                    ? /^[\u4e00-\u9fa5]{2,4}$/.test(nick)
                      ? maskSurnameStar(nick)
                      : nick
                    : '跑腿同学';
              return {
                name: displayName,
                phone: live
                  ? runnerUser.verifiedPhone || runnerUser.phone || ''
                  : '',
              };
            })()
          : undefined,
      point: o.point,
      pickupBy:
        o.pickupBy ??
        (o.status === 'waiting'
          ? new Date(Date.now() + pickupWindowMs(snap))
          : null),
      ...(financeVisible
        ? {
            buyerId: buyer ? userId : undefined,
            runnerId: runner ? userId : undefined,
            contactMask: maskContactName(o.contactName),
            packageSpecs: storedPackages.map(({ size, fee }) => ({
              size,
              fee,
            })),
            settlement: runnerPosting,
            issueStatus: o.issueStatus,
            issueReason: o.issueReason,
            adminReply: opsEvent
              ? {
                  kind: opsEvent.kind,
                  note: opsEvent.note,
                  createdAt: opsEvent.createdAt,
                }
              : undefined,
            pickedAt: o.pickedAt,
            completedAt: o.completedAt,
            deliveredAt: o.deliveredAt,
            closedAt: o.closedAt,
            remark: typeof snap.remark === 'string' ? snap.remark : '',
            roomDowngradeSuggested:
              !!snap.roomDowngradeSuggested &&
              o.mode === 'room' &&
              o.status === 'waiting',
            downgradedFromRoom: !!snap.downgradedFromRoom,
            downgradeRefundPreview: (() => {
              if (!buyer || o.mode !== 'room' || o.status !== 'waiting')
                return null;
              const prices = settingsOf(cfg).prices;
              if (!prices) return null;
              let newFee = 0;
              for (const p of storedPackages) {
                const unit = prices[p.size]?.downstairs;
                if (typeof unit !== 'number') return null;
                newFee += unit;
              }
              const oldPayable = Math.max(0, o.fee - o.discount) + (o.tip ?? 0);
              const newDiscount = Math.min(o.discount, newFee);
              const newPayable =
                Math.max(0, newFee - newDiscount) + (o.tip ?? 0);
              return Math.max(0, oldPayable - newPayable);
            })(),
            surcharge: snap.surcharge ?? null,
            modePrices:
              runner && o.status === 'accepted' && !o.pickedAt
                ? (() => {
                    const pr = settingsOf(cfg).prices;
                    const m = o.mode as 'downstairs' | 'room';
                    if (!pr) return undefined;
                    return {
                      small: pr.small?.[m] ?? 0,
                      medium: pr.medium?.[m] ?? 0,
                      large: pr.large?.[m] ?? 0,
                    };
                  })()
                : undefined,
            acceptedAt: o.acceptedAt,
            refunds,
            events: o.events.map((e) => ({
              kind: e.kind,
              note: e.note || '',
              createdAt: e.createdAt,
            })),
          }
        : {}),
      ...(canReadAddress
        ? {
            floor: o.floor,
            room: o.room,
            contactName: buyer ? o.contactName : maskContactName(o.contactName),
            contactPhone: o.contactPhone,
            pickupCode: o.pickupCode,
            pickupFields: storedFields,
            packages: storedPackages,
            pickupName: o.pickupName,
            pickupPhone: o.pickupPhone,
            pickupScreenshot: o.pickupScreenshot,
            pickupScreenshots: storedScreenshots,
            pickupPhoto: o.pickupPhoto,
            pickupPhotos: storedPickupPhotos,
            deliveryPhoto: o.deliveryPhoto,
          }
        : {}),
      ...(buyer
        ? {
            receiptCode: o.receiptCode,
            payBy: o.payBy,
            cancelBy,
            interventionAt,
            buyerInterventionMinutes: Math.round(interventionMs / 60000),
            couponId: o.couponId,
            ...(buyerGzh ?? {}),
          }
        : {}),
    };
  }

  async mutate(
    campusId: string,
    userId: string,
    id: string,
    action: string,
    body: Input,
  ) {
    const outcome = await this.db.$transaction(async (tx) => {
      const o = await lockedOrder(tx, id);
      const now = new Date();
      const buyer = o.buyerId === userId;
      const runner = o.runnerId === userId;

      if (action === 'accept') {
        if (runner && activeStatuses.includes(o.status)) return;
        requireThat(campusId === o.campusId, '请切换至订单校区接单');
        await lockKey(tx, 'runner:' + userId);
        await this.eligible(tx, userId, o);
        requireThat(
          o.status === 'waiting' && !!o.acceptBy && o.acceptBy > now,
          '订单已被接走或已失效',
        );
        if (o.mode === 'room') {
          const perm = await this.permission(tx, userId, o.campusId);
          requireThat(
            perm.allowed.has(o.buildingId),
            '送到寝室订单仅限同楼栋同学接单，请先完善本楼寝室地址',
          );
          requireThat(body.canEnter === true, '请确认符合上楼条件');
        }
        const pickupBy = new Date(now.getTime() + pickupWindowMs(snapshot(o)));
        await tx.parcelOrder.update({
          where: { id },
          data: {
            runnerId: userId,
            acceptedAt: now,
            pickupBy,
            status: 'accepted',
            codeFailures: 0,
            codeBlockedUntil: null,
          },
        });
      } else if (action === 'cancel') {
        requireThat(buyer, '仅下单人可取消');
        if (o.status === 'closed') return;
        const snap = snapshot(o);
        const withinGrace =
          o.status === 'accepted' &&
          !o.pickedAt &&
          !!o.acceptedAt &&
          now.getTime() - o.acceptedAt.getTime() <= BUYER_ACCEPTED_CANCEL_MS;
        const overdueForBuyer =
          o.status === 'accepted' &&
          !o.pickedAt &&
          !!o.acceptedAt &&
          now.getTime() >= o.acceptedAt.getTime() + buyerInterventionMs(snap);
        if (
          o.status === 'accepted' &&
          !o.pickedAt &&
          !withinGrace &&
          !overdueForBuyer
        ) {
          const mins = Math.round(buyerInterventionMs(snap) / 60000);
          requireThat(
            false,
            `接单已超过3分钟，若超过${mins}分钟仍未取件可直接取消或退回大厅`,
          );
        }
        requireThat(
          ['waiting', 'pending_payment'].includes(o.status) ||
            withinGrace ||
            overdueForBuyer,
          '订单已取件，请反馈问题',
        );
        const wasPaid = o.status !== 'pending_payment';
        const reason = overdueForBuyer
          ? '接单人超时未取件，消费者取消'
          : withinGrace
            ? '接单3分钟内消费者取消'
            : '消费者取消';
        await this.close(tx, o, userId, reason);
        return {
          kind: 'refund' as const,
          orderId: o.id,
          notifyStage: wasPaid ? ('closed' as const) : undefined,
          order: o,
        };
      } else if (action === 'requeue') {
        requireThat(buyer, '仅下单人可强制退回大厅');
        requireThat(
          o.status === 'accepted' && !o.pickedAt,
          '订单已取件，无法退回大厅',
        );
        const snap = snapshot(o);
        const waitMs = buyerInterventionMs(snap);
        requireThat(
          !!o.acceptedAt && now.getTime() >= o.acceptedAt.getTime() + waitMs,
          `接单未满${Math.round(waitMs / 60000)}分钟，暂不可强制退回大厅`,
        );
        const prevRunnerId = o.runnerId;
        const nextAcceptBy = new Date(
          Math.max(
            o.acceptBy?.getTime() ?? 0,
            now.getTime() + acceptWindowMs(snap),
          ),
        );
        const nextExcluded = [
          ...new Set([
            ...(snap.excludedRunnerIds ?? []),
            ...(prevRunnerId ? [prevRunnerId] : []),
          ]),
        ];
        const nextSnap: OrderSnapshot = {
          ...snap,
          excludedRunnerIds: nextExcluded,
          ...(o.mode === 'room' ? { roomDowngradeSuggested: true } : {}),
          ...(snap.surcharge?.status === 'pending'
            ? {
                surcharge: {
                  ...snap.surcharge,
                  status: 'cancelled',
                  resolvedAt: now.toISOString(),
                },
              }
            : {}),
        };
        await tx.parcelOrder.update({
          where: { id },
          data: {
            status: 'waiting',
            runnerId: null,
            acceptedAt: null,
            pickupBy: null,
            acceptBy: nextAcceptBy,
            codeFailures: 0,
            codeBlockedUntil: null,
            snapshot: nextSnap,
          },
        });
        await event(
          tx,
          { ...o, runnerId: prevRunnerId },
          userId,
          'buyer-timeout-release',
          `接单超过${Math.round(waitMs / 60000)}分钟未取件，下单人已强制退回抢单大厅`,
        );
        return {
          kind: 'progress' as const,
          stage: 'released' as const,
          order: o,
        };
      } else if (action === 'release') {
        requireThat(runner, '仅当前接单人可退回大厅');
        requireThat(
          o.status === 'accepted' && !o.pickedAt,
          '已取件订单不可退回大厅',
        );
        await lockKey(tx, 'runner:' + userId);
        const cnToday = new Date(now.getTime() + BEIJING_OFFSET_MS);
        cnToday.setUTCHours(0, 0, 0, 0);
        const dayStart = new Date(cnToday.getTime() - BEIJING_OFFSET_MS);
        const releasedToday = await tx.parcelEvent.count({
          where: {
            actorId: userId,
            kind: 'release',
            createdAt: { gte: dayStart },
          },
        });
        requireThat(
          releasedToday < RUNNER_DAILY_RELEASE_LIMIT,
          `今日主动退单已达上限（${RUNNER_DAILY_RELEASE_LIMIT}次），如有异常请反馈问题`,
        );
        const reason =
          stringValue(body.reason, '退单原因', 200, true) ||
          '跑腿员主动退回大厅';
        const snap = snapshot(o);
        const nextAcceptBy = new Date(
          Math.max(
            o.acceptBy?.getTime() ?? 0,
            now.getTime() + acceptWindowMs(snap),
          ),
        );
        const nextExcluded = [
          ...new Set([...(snap.excludedRunnerIds ?? []), userId]),
        ];
        const nextSnap: OrderSnapshot = {
          ...snap,
          excludedRunnerIds: nextExcluded,
          ...(o.mode === 'room' ? { roomDowngradeSuggested: true } : {}),
          ...(snap.surcharge?.status === 'pending'
            ? {
                surcharge: {
                  ...snap.surcharge,
                  status: 'cancelled',
                  resolvedAt: now.toISOString(),
                },
              }
            : {}),
        };
        await tx.parcelOrder.update({
          where: { id },
          data: {
            status: 'waiting',
            runnerId: null,
            acceptedAt: null,
            pickupBy: null,
            acceptBy: nextAcceptBy,
            codeFailures: 0,
            codeBlockedUntil: null,
            snapshot: nextSnap,
          },
        });
        await event(tx, o, userId, 'release', reason);
        return {
          kind: 'progress' as const,
          stage: 'released' as const,
          order: o,
        };
      } else if (action === 'downgrade-downstairs') {
        requireThat(buyer, '仅下单人可切换配送方式');
        requireThat(o.status === 'waiting', '仅待接单订单可切换配送方式');
        requireThat(o.mode === 'room', '当前订单已是送到楼下');
        const cfg = await tx.parcelConfig.findUnique({
          where: { campusId: o.campusId },
        });
        const s = settingsOf(cfg);
        const p = platformOf(cfg);
        const snap = snapshot(o);
        const oldPkgs: ParcelPackageItem[] =
          Array.isArray(snap.packages) && snap.packages.length
            ? snap.packages
            : [{ code: o.pickupCode, size: o.size as Size, fee: o.fee }];
        const newPkgs: ParcelPackageItem[] = oldPkgs.map((item) => {
          const unit = s.prices?.[item.size]?.downstairs;
          requireThat(
            typeof unit === 'number' && Number.isSafeInteger(unit),
            '当前校区未配置楼下配送价格',
          );
          return { ...item, fee: unit };
        });
        const newFee = newPkgs.reduce((sum, item) => sum + item.fee, 0);
        const newDiscount = Math.min(o.discount, newFee);
        const newSplit = computeSplit(newFee, resolveSplitRules(p));
        const oldPayable = Math.max(0, o.fee - o.discount) + (o.tip ?? 0);
        const newPayable = Math.max(0, newFee - newDiscount) + (o.tip ?? 0);
        const diff = Math.max(0, oldPayable - newPayable);
        if (diff > 0) {
          await this.finance.refundOrder(
            tx,
            o,
            diff,
            '送到寝室切换送到楼下退差额',
            false,
          );
        }
        const savedB = (s.buildings ?? []).find((b) => b.id === o.buildingId);
        const nextSnap: OrderSnapshot = {
          ...snap,
          split: newSplit,
          packages: newPkgs,
          originalMode: 'downstairs',
          originalPoint: savedB?.point || o.point || '楼下门口',
          roomDowngradeSuggested: false,
          roomDowngradeDismissed: false,
          downgradedFromRoom: true,
        };
        const updated = await tx.parcelOrder.update({
          where: { id },
          data: {
            mode: 'downstairs',
            point: savedB?.point || o.point || '楼下门口',
            floor: '',
            room: '',
            fee: newFee,
            discount: newDiscount,
            reward: newSplit.runner + (o.tip ?? 0),
            acceptBy: new Date(now.getTime() + acceptWindowMs(snap)),
            snapshot: nextSnap,
          },
        });
        await event(
          tx,
          updated,
          userId,
          'downgrade-downstairs',
          diff > 0
            ? `已切换为送到楼下，系统自动原路退还差额 ¥${(diff / 100).toFixed(2)}`
            : '已切换为送到楼下',
        );
        return diff > 0
          ? { kind: 'refund' as const, orderId: o.id, order: updated }
          : undefined;
      } else if (action === 'keep-room') {
        requireThat(buyer, '仅下单人可操作');
        requireThat(
          o.status === 'waiting' && o.mode === 'room',
          '当前订单状态不可操作',
        );
        const snap = snapshot(o);
        const nextSnap: OrderSnapshot = {
          ...snap,
          roomDowngradeSuggested: false,
          roomDowngradeDismissed: true,
        };
        await tx.parcelOrder.update({
          where: { id },
          data: { snapshot: nextSnap },
        });
        return;
      } else if (action === 'request-surcharge') {
        requireThat(runner, '仅当前接单人可发起加价');
        requireThat(
          o.status === 'accepted' && !o.pickedAt,
          '仅在待取件阶段可发起规格补差价',
        );
        const snap = snapshot(o);
        requireThat(
          snap.surcharge?.status !== 'pending',
          '已有待消费者确认的加价申请',
        );
        requireThat(
          snap.surcharge?.status !== 'paid',
          '本单已完成规格补差价，无需重复发起',
        );
        const cfg = await tx.parcelConfig.findUnique({
          where: { campusId: o.campusId },
        });
        const s = settingsOf(cfg);
        const p = platformOf(cfg);
        const mode = o.mode as 'downstairs' | 'room';
        const oldPkgs: ParcelPackageItem[] =
          Array.isArray(snap.packages) && snap.packages.length
            ? snap.packages
            : [{ code: o.pickupCode, size: o.size as Size, fee: o.fee }];
        const rawTargetSizes = Array.isArray(body.targetSizes)
          ? (body.targetSizes as unknown[])
          : body.targetSize
            ? [body.targetSize]
            : null;
        const sizeOrder: Record<Size, number> = {
          small: 0,
          medium: 1,
          large: 2,
        };
        const newPkgs: ParcelPackageItem[] = oldPkgs.map((item, idx) => {
          const picked = rawTargetSizes
            ? (rawTargetSizes[idx] as Size | undefined)
            : item.size;
          const nextSize = picked ?? item.size;
          requireThat(sizes.includes(nextSize), '目标包裹规格不正确');
          requireThat(
            sizeOrder[nextSize] >= sizeOrder[item.size],
            '加价规格不能低于原选规格',
          );
          const unit = s.prices?.[nextSize]?.[mode];
          requireThat(
            typeof unit === 'number' && Number.isSafeInteger(unit),
            '当前校区未配置该规格价格',
          );
          return { ...item, size: nextSize, fee: unit };
        });
        const extraAmount =
          body.extraAmount != null && Number(body.extraAmount) > 0
            ? integer(Number(body.extraAmount), 50, 5000, '超重加价金额')
            : 0;
        const reason = stringValue(body.reason, '加价原因', 200, true);
        if (extraAmount > 0) {
          requireThat(!!reason, '自定义加价请填写具体原因（如超重/超大件）');
          newPkgs[newPkgs.length - 1] = {
            ...newPkgs[newPkgs.length - 1],
            fee: newPkgs[newPkgs.length - 1].fee + extraAmount,
          };
        }
        const newFee = newPkgs.reduce((sum, item) => sum + item.fee, 0);
        const diff = newFee - o.fee;
        requireThat(diff > 0, '请选择更高的规格或填写合理的加价差额');
        const newSize: Size = newPkgs.some((x) => x.size === 'large')
          ? 'large'
          : newPkgs.some((x) => x.size === 'medium')
            ? 'medium'
            : 'small';
        const newSplit = computeSplit(newFee, resolveSplitRules(p));
        const rawSurchargePhotos = Array.isArray(body.photos)
          ? (body.photos as unknown[]).filter(Boolean)
          : [];
        requireThat(
          rawSurchargePhotos.length <= 3,
          '加价证明照片最多上传 3 张',
        );
        const surchargePhotos: string[] = [];
        for (const pid of rawSurchargePhotos) {
          const verified = await this.photo(tx, o, userId, 'surcharge', pid);
          if (!surchargePhotos.includes(verified)) {
            surchargePhotos.push(verified);
          }
        }
        const surcharge: ParcelSurcharge = {
          id: 'sc_' + randomUUID().replace(/-/g, '').slice(0, 12),
          status: 'pending',
          requestedBy: userId,
          requestedAt: now.toISOString(),
          oldSize: o.size as Size,
          newSize,
          oldPackages: oldPkgs,
          newPackages: newPkgs,
          oldFee: o.fee,
          newFee,
          amount: diff,
          newSplit,
          ...(reason ? { reason } : {}),
          ...(surchargePhotos.length ? { photos: surchargePhotos } : {}),
        };
        const nextSnap: OrderSnapshot = { ...snap, surcharge };
        const extendedPickupBy = new Date(
          Math.max(o.pickupBy?.getTime() ?? 0, now.getTime() + 30 * 60000),
        );
        const updated = await tx.parcelOrder.update({
          where: { id },
          data: {
            pickupBy: extendedPickupBy,
            snapshot: nextSnap,
          },
        });
        await event(
          tx,
          updated,
          userId,
          'surcharge-request',
          `跑腿员反馈货物规格不符，申请补差价 ¥${(diff / 100).toFixed(2)}${reason ? `（${reason}）` : ''}`,
        );
        return;
      } else if (action === 'reject-surcharge') {
        requireThat(buyer, '仅下单人可拒绝加价');
        requireThat(
          o.status === 'accepted' && !o.pickedAt,
          '当前状态不可操作加价申请',
        );
        const snap = snapshot(o);
        requireThat(
          snap.surcharge?.status === 'pending',
          '当前没有待处理的加价申请',
        );
        const nextSnap: OrderSnapshot = {
          ...snap,
          surcharge: {
            ...snap.surcharge,
            status: 'rejected',
            resolvedAt: now.toISOString(),
          },
        };
        await tx.parcelOrder.update({
          where: { id },
          data: {
            pickupBy: new Date(now.getTime() + pickupWindowMs(snap)),
            snapshot: nextSnap,
          },
        });
        await event(
          tx,
          o,
          userId,
          'surcharge-reject',
          '消费者拒绝本次加价申请',
        );
        return;
      } else if (action === 'cancel-surcharge') {
        requireThat(runner, '仅当前接单人可撤回加价');
        requireThat(
          o.status === 'accepted' && !o.pickedAt,
          '当前状态不可撤回加价申请',
        );
        const snap = snapshot(o);
        requireThat(
          snap.surcharge?.status === 'pending',
          '当前没有待处理的加价申请',
        );
        const nextSnap: OrderSnapshot = {
          ...snap,
          surcharge: {
            ...snap.surcharge,
            status: 'cancelled',
            resolvedAt: now.toISOString(),
          },
        };
        await tx.parcelOrder.update({
          where: { id },
          data: { snapshot: nextSnap },
        });
        await event(tx, o, userId, 'surcharge-cancel', '跑腿员已撤回加价申请');
        return;
      } else if (action === 'correct') {
        requireThat(
          buyer &&
            ['pending_payment', 'waiting', 'accepted'].includes(o.status),
          '只能在取件前补正',
        );
        const edits: Prisma.ParcelOrderUpdateInput = {};
        const snap = snapshot(o);
        const prevPackages: ParcelPackageItem[] =
          Array.isArray(snap.packages) && snap.packages.length
            ? snap.packages
            : [{ code: o.pickupCode, size: o.size as Size, fee: o.fee }];
        const prevFields =
          Array.isArray(snap.pickupFields) && snap.pickupFields.length
            ? snap.pickupFields
            : [{ key: 'pickupCode', label: '取件码', value: o.pickupCode }];
        let nextSnap: OrderSnapshot | null = null;
        if (Array.isArray(body.packageCodes) && body.packageCodes.length) {
          requireThat(
            body.packageCodes.length === prevPackages.length,
            '包裹数量与原订单不一致',
          );
          const nextPackages = prevPackages.map((pkg, idx) => ({
            ...pkg,
            code: stringValue(
              (body.packageCodes as unknown[])[idx],
              `包裹 #${idx + 1} 取件码`,
              80,
            ),
          }));
          const joined = nextPackages
            .map((p) => p.code)
            .filter(Boolean)
            .join('、')
            .slice(0, 180);
          const nextFields = prevFields.map((f) =>
            f.key === 'pickupCode' ? { ...f, value: joined } : f,
          );
          edits.pickupCode = joined;
          nextSnap = {
            ...snap,
            packages: nextPackages,
            pickupFields: nextFields,
          };
        } else if (
          body.pickupFields &&
          typeof body.pickupFields === 'object' &&
          !Array.isArray(body.pickupFields)
        ) {
          const rawMap = body.pickupFields as Record<string, unknown>;
          const nextFields = prevFields.map((f) => ({
            ...f,
            value:
              rawMap[f.key] != null
                ? stringValue(rawMap[f.key], f.label, 180, true)
                : f.value,
          }));
          const primary =
            nextFields.find((f) => f.key === 'pickupCode' && f.value)?.value ||
            nextFields.find((f) => f.value)?.value;
          if (primary != null) edits.pickupCode = primary;
          const nextPackages =
            prevPackages.length === 1 && primary != null
              ? [{ ...prevPackages[0], code: primary.slice(0, 80) }]
              : prevPackages;
          nextSnap = {
            ...snap,
            packages: nextPackages,
            pickupFields: nextFields,
          };
        } else if (body.pickupCode != null) {
          const nextCode = stringValue(body.pickupCode, '取件码');
          edits.pickupCode = nextCode;
          const nextFields = prevFields.map((f) =>
            f.key === 'pickupCode' ? { ...f, value: nextCode } : f,
          );
          const nextPackages =
            prevPackages.length === 1
              ? [{ ...prevPackages[0], code: nextCode.slice(0, 80) }]
              : prevPackages;
          nextSnap = {
            ...snap,
            packages: nextPackages,
            pickupFields: nextFields,
          };
        }
        if (body.pickupName != null)
          edits.pickupName = stringValue(body.pickupName, '取件人姓名', 80);
        if (body.pickupPhone != null)
          edits.pickupPhone = phone(body.pickupPhone, '取件电话');
        if (body.contactName != null)
          edits.contactName = stringValue(body.contactName, '收货联系人', 80);
        if (body.contactPhone != null)
          edits.contactPhone = phone(body.contactPhone, '收货电话');
        if (body.pickupScreenshot) {
          const newShot = await this.photo(
            tx,
            o,
            userId,
            'screenshot',
            body.pickupScreenshot,
          );
          edits.pickupScreenshot = newShot;
          const prevShots =
            Array.isArray(snap.pickupScreenshots) &&
            snap.pickupScreenshots.length
              ? snap.pickupScreenshots
              : o.pickupScreenshot
                ? [o.pickupScreenshot]
                : [];
          const nextShots = [...new Set([...prevShots, newShot])].slice(-10);
          nextSnap = { ...(nextSnap ?? snap), pickupScreenshots: nextShots };
        }
        if (nextSnap) edits.snapshot = nextSnap;
        requireThat(Object.keys(edits).length, '请填写补正信息');
        await tx.parcelOrder.update({ where: { id }, data: edits });
      } else if (action === 'pickup' || action === 'deliver') {
        requireThat(runner, '仅当前接单人可操作');
        const picking = action === 'pickup';
        if (picking ? !!o.pickedAt : o.deliveredAt && o.status !== 'delivering')
          return;
        requireThat(
          o.status === (picking ? 'accepted' : 'delivering'),
          '订单状态已变化',
        );
        if (picking) {
          const curSnap = snapshot(o);
          requireThat(
            curSnap.surcharge?.status !== 'pending',
            '规格加价申请待消费者同意并支付差额后，方可拍照取件进入配送',
          );
        }
        if (picking && Array.isArray(body.photos)) {
          const snap = snapshot(o);
          const pkgs =
            Array.isArray(snap.packages) && snap.packages.length
              ? snap.packages
              : [{ code: o.pickupCode, size: o.size as Size, fee: o.fee }];
          const rawPhotos = body.photos as Array<Record<string, unknown>>;
          const perPackageOverviewMode = rawPhotos.some(
            (item) =>
              item?.kind === 'overview' &&
              typeof item?.packageIndex === 'number',
          );
          if (perPackageOverviewMode) {
            requireThat(
              rawPhotos.length >= pkgs.length * 2,
              `每件包裹均需拍摄面单照和全景照（共 ${pkgs.length * 2} 张）`,
            );
          } else {
            requireThat(
              rawPhotos.length >= pkgs.length + 1,
              `请拍摄 1 张包裹全景图及全部 ${pkgs.length} 件快递面单照`,
            );
          }
          const verified: PickupPhotoItem[] = [];
          const seenWaybill = new Set<number>();
          const seenOverview = new Set<number>();
          let overviewId = '';
          for (const item of rawPhotos) {
            const kind =
              item?.kind === 'waybill'
                ? 'waybill'
                : item?.kind === 'overview'
                  ? 'overview'
                  : '';
            requireThat(
              kind === 'waybill' || kind === 'overview',
              '照片类型不正确',
            );
            const photoId = await this.photo(
              tx,
              o,
              userId,
              'pickup',
              item?.photoId,
            );
            if (kind === 'overview') {
              if (!overviewId) overviewId = photoId;
              if (
                typeof item?.packageIndex === 'number' &&
                Number.isInteger(item.packageIndex)
              ) {
                const idx = item.packageIndex;
                requireThat(
                  idx >= 0 && idx < pkgs.length,
                  '全景图对应包裹编号不正确',
                );
                seenOverview.add(idx);
                verified.push({
                  kind: 'overview',
                  photoId,
                  packageIndex: idx,
                  label:
                    pkgs.length > 1 ? `包裹 ${idx + 1} 全景图` : '包裹全景图',
                });
              } else {
                verified.push({
                  kind: 'overview',
                  photoId,
                  label: '包裹全景图',
                });
              }
            } else {
              const idx =
                typeof item?.packageIndex === 'number' &&
                Number.isInteger(item.packageIndex)
                  ? item.packageIndex
                  : -1;
              requireThat(
                idx >= 0 && idx < pkgs.length,
                '面单对应包裹编号不正确',
              );
              seenWaybill.add(idx);
              const code = pkgs[idx]?.code;
              verified.push({
                kind: 'waybill',
                photoId,
                packageIndex: idx,
                label: code
                  ? `包裹 ${idx + 1} 面单（${code}）`
                  : `包裹 ${idx + 1} 面单`,
              });
            }
          }
          requireThat(!!overviewId, '请拍摄包裹全景图');
          requireThat(
            seenWaybill.size === pkgs.length,
            `每件包裹的面单均须拍照（还缺 ${pkgs.length - seenWaybill.size} 件）`,
          );
          if (perPackageOverviewMode) {
            requireThat(
              seenOverview.size === pkgs.length,
              `每件包裹的全景图均须拍照（还缺 ${pkgs.length - seenOverview.size} 件）`,
            );
          }
          await tx.parcelOrder.update({
            where: { id },
            data: {
              status: 'delivering',
              pickedAt: now,
              pickupPhoto: overviewId,
              custodianId: userId,
              snapshot: { ...snap, pickupPhotos: verified },
            },
          });
        } else {
          const photo = await this.photo(
            tx,
            o,
            userId,
            picking ? 'pickup' : 'delivery',
            body.photo,
          );
          await tx.parcelOrder.update({
            where: { id },
            data: picking
              ? {
                  status: 'delivering',
                  pickedAt: now,
                  pickupPhoto: photo,
                  custodianId: userId,
                }
              : { status: 'delivered', deliveredAt: now, deliveryPhoto: photo },
          });
        }
      } else if (action === 'confirm' || action === 'verify') {
        requireThat(action === 'confirm' ? buyer : runner, '无权确认此订单');
        if (o.status === 'completed') return;
        requireThat(hasCurrentDelivery(o), '请先实际交付并记录凭证');
        if (action === 'verify') {
          requireThat(
            !o.codeBlockedUntil || o.codeBlockedUntil <= now,
            '尝试过多，请稍后再试',
          );
          if (o.receiptCode !== body.code) {
            await tx.parcelOrder.update({
              where: { id },
              data: {
                codeFailures: { increment: 1 },
                codeBlockedUntil:
                  (o.codeFailures + 1) % 5 === 0
                    ? new Date(Date.now() + 600000)
                    : null,
              },
            });
            return '收货码不正确';
          }
        }
        await this.complete(tx, o, userId, action);
        return {
          kind: 'progress' as const,
          stage: 'completed' as const,
          order: o,
        };
      } else if (action === 'report') {
        requireThat(buyer || runner, '无权反馈此单');
        const reason = stringValue(body.reason, '异常原因', 1000);
        if (body.photo)
          await this.photo(tx, o, userId, 'exception', body.photo);
        await tx.parcelOrder.update({
          where: { id },
          data: {
            issueStatus: 'open',
            issueAt: o.issueAt ?? now,
            issueReason: reason,
          },
        });
        await this.finance.hold(tx, o, reason);
        await event(tx, o, userId, 'report', reason);
        return;
      } else {
        throw new ForbiddenException('不支持的订单操作');
      }

      await event(tx, o, userId, action);
      if (action === 'accept')
        return {
          kind: 'progress' as const,
          stage: 'accepted' as const,
          order: o,
        };
      if (action === 'pickup')
        return {
          kind: 'progress' as const,
          stage: 'picked_up' as const,
          order: o,
        };
      if (action === 'deliver')
        return {
          kind: 'progress' as const,
          stage: 'delivered' as const,
          order: o,
        };
      return;
    });

    if (typeof outcome === 'string') requireThat(false, outcome);
    if (outcome?.kind === 'refund') {
      void this.finance.triggerRefunds(outcome.orderId);
      if (outcome.notifyStage)
        this.notifyProgress(outcome.order, outcome.notifyStage);
    } else if (outcome?.kind === 'progress') {
      this.notifyProgress(outcome.order, outcome.stage);
    }
    return this.detail(campusId, userId, id);
  }

  notifyProgress(
    o: Pick<
      ParcelOrder,
      | 'id'
      | 'campusId'
      | 'buyerId'
      | 'stationName'
      | 'buildingName'
      | 'fee'
      | 'discount'
    > & { tip?: number },
    stage:
      | 'accepted'
      | 'picked_up'
      | 'delivered'
      | 'completed'
      | 'released'
      | 'closed'
      | 'refunded'
      | 'resolved',
  ) {
    if (!this.notifications) return;
    void this.notifications
      .notifyParcelOrderProgress(
        {
          id: o.id,
          campusId: o.campusId,
          buyerId: o.buyerId,
          stationName: o.stationName,
          buildingName: o.buildingName,
          fee: o.fee,
          discount: o.discount,
          tip: o.tip,
        },
        stage,
      )
      .catch(() => undefined);
  }

  notifyRunnerAssigned(
    o: Pick<
      ParcelOrder,
      'id' | 'campusId' | 'stationName' | 'buildingName' | 'reward'
    >,
    runnerId: string,
  ) {
    if (!this.notifications) return;
    void this.notifications
      .notifyParcelRunnerAssigned(
        {
          id: o.id,
          campusId: o.campusId,
          stationName: o.stationName,
          buildingName: o.buildingName,
          reward: o.reward,
        },
        runnerId,
      )
      .catch(() => undefined);
  }

  async photo(
    tx: Tx,
    o: ParcelOrder,
    actorId: string,
    stage: string,
    value: unknown,
  ) {
    const id = stringValue(value, '照片标识');
    const found = await tx.parcelPhoto.findFirst({
      where: { id, orderId: o.id, actorId, stage },
    });
    requireThat(found, '请先成功上传本单现场照片');
    return id;
  }

  async complete(
    tx: Tx,
    o: ParcelOrder,
    actorId: string,
    kind: string,
    note = '',
  ) {
    const updated = await tx.parcelOrder.update({
      where: { id: o.id },
      data: { status: 'completed', completedAt: new Date(), custodianId: null },
    });
    await this.finance.onCompleted(tx, updated);
    await event(tx, updated, actorId, kind, note);
  }

  async close(tx: Tx, o: ParcelOrder, actorId: string, reason: string) {
    if (o.status === 'closed') return;
    await tx.parcelOrder.update({
      where: { id: o.id },
      data: { status: 'closed', closedAt: new Date(), custodianId: null },
    });
    await this.finance.onClosed(tx, o, reason);
    await event(tx, o, actorId, 'closed', reason);
  }
}
