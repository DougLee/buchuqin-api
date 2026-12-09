import { NotificationsService } from '../notifications/notifications.service';
import {
  Injectable,
  Optional,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ParcelOrder, Prisma } from '@prisma/client';
import { randomInt } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { parsePagination } from '../common/pagination';
import { ParcelConfigService, Tx, lockKey } from './parcel-config.service';
import { ParcelFinanceService } from './parcel-finance.service';
import {
  ACCEPT_WINDOW_MS,
  activeStatuses,
  OrderSnapshot,
  settingsOf,
  requireThat,
  stringValue,
} from './parcel-rules';

export type Input = Record<string, unknown>;
function pickupDeadline(fromMs: number, snap: OrderSnapshot) {
  const byMinutes = fromMs + snap.pickupMinutes * 60000;
  if (!snap.stationCloseAt) return new Date(byMinutes);
  return new Date(Math.min(byMinutes, new Date(snap.stationCloseAt).getTime()));
}
export function snapshot(order: ParcelOrder) {
  return order.snapshot as unknown as OrderSnapshot;
}
export function hasCurrentDelivery(o: ParcelOrder) {
  return (
    o.status === 'delivered' &&
    !!o.runnerId &&
    o.custodianId === o.runnerId &&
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
    accept: '有人接了你的快递单',
    deliver: '快递已送达，请确认收货',
    correct: '取件信息已更新',
    closed: '跑腿订单已关闭',
    confirm: '消费者已确认收货',
    verify: '收货码核验成功',
    'handoff-accept': '跑腿订单已完成转派',
    'admin-confirm': '校区已核实收货',
    downgrade: '交付方式已更新',
    resolve: '异常反馈已处理',
  };
  if (titles[kind]) {
    const recipients = [
      ...new Set(
        [
          o.buyerId,
          o.runnerId,
          ...(kind === 'accept' || kind === 'handoff-accept' ? [actorId] : []),
        ].filter((x): x is string => !!x),
      ),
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
    return { fee: q.fee, discount: c.discount, payable: q.fee - c.discount };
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
      const now = new Date(),
        free = q.fee === c.discount;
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
          point: q.b.point || '楼下门口',
          requirement: q.b.requirement || '',
          pickupCode: stringValue(body.pickupCode, '取件码'),
          pickupName: stringValue(
            body.pickupName,
            '取件人姓名',
            80,
            !q.st.needName,
          ),
          pickupPhone: phone(body.pickupPhone, '取件手机号', !q.st.needPhone),
          pickupScreenshot: body.pickupScreenshot
            ? stringValue(body.pickupScreenshot, '取件截图')
            : null,
          contactName: stringValue(body.contactName, '收货联系人', 80),
          contactPhone: phone(body.contactPhone, '收货电话'),
          floor:
            q.mode === 'room'
              ? stringValue(
                  typeof body.floor === 'number' && Number.isInteger(body.floor)
                    ? body.floor.toString()
                    : body.floor,
                  '楼层',
                  20,
                )
              : '',
          room: q.mode === 'room' ? stringValue(body.room, '寝室号', 40) : '',
          fee: q.fee,
          discount: c.discount,
          reward: q.snapshot.split.runner,
          snapshot: {
            ...q.snapshot,
            originalDiscount: c.discount,
            ...(couponId
              ? {
                  campusCouponBps: c.campusCouponBps,
                  platformCouponBps: c.platformCouponBps,
                }
              : {}),
          },
          receiptCode: String(randomInt(0, 1000000)).padStart(6, '0'),
          status: free ? 'waiting' : 'pending_payment',
          payBy: new Date(
            q.hours.cutoff
              ? Math.min(now.getTime() + 900000, q.hours.cutoff.getTime())
              : now.getTime() + 900000,
          ),
          effectiveAt: free ? now : null,
          acceptBy: free ? new Date(now.getTime() + ACCEPT_WINDOW_MS) : null,
        },
      });
      if (order.pickupScreenshot) {
        const claimed = await tx.parcelPhoto.updateMany({
          where: {
            id: order.pickupScreenshot,
            actorId: buyerId,
            stage: 'screenshot',
            orderId: null,
          },
          data: { orderId: order.id },
        });
        requireThat(claimed.count, '取件截图不可用');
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
    const user = await tx.user.findUnique({ where: { id: userId } }),
      agreement = await tx.parcelRunner.findUnique({ where: { userId } });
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
    const config = await tx.parcelConfig.findUnique({
      where: { campusId: o.campusId },
    });
    const s = settingsOf(config);
    const count = await tx.parcelOrder.count({
      where: { runnerId: userId, status: { in: activeStatuses } },
    });
    requireThat(count < (s.limit ?? 5), '已达到同时接单上限');
  }
  async bind(campusId: string, userId: string, buildingId: string) {
    return this.db.$transaction(async (tx) => {
      await lockKey(tx, 'runner:' + userId);
      requireThat(
        await tx.building.findFirst({
          where: { id: buildingId, campusId, status: 'active' },
        }),
        '无效楼栋',
      );
      const current = await tx.parcelBinding.findUnique({
        where: { campusId_userId: { campusId, userId } },
      });
      if (current?.buildingId === buildingId) return current;
      requireThat(
        !(await tx.parcelOrder.count({
          where: {
            campusId,
            runnerId: userId,
            status: { in: activeStatuses },
            OR: [{ mode: 'room' }, { custodianId: userId }],
          },
        })),
        '尚有未完寝室单或保管责任，不能改绑',
      );
      return tx.parcelBinding.upsert({
        where: { campusId_userId: { campusId, userId } },
        create: { campusId, userId, buildingId },
        update: { buildingId },
      });
    });
  }
  async hall(campusId: string, userId: string, query: Record<string, string>) {
    const perm = await this.permission(this.db, userId, campusId);
    const accessible = [...perm.allowed];
    const roomVisibility: Prisma.ParcelOrderWhereInput =
      accessible.length > 0
        ? {
            OR: [
              { mode: 'downstairs' },
              { mode: 'room', buildingId: { in: accessible } },
            ],
          }
        : { mode: 'downstairs' };
    const where: Prisma.ParcelOrderWhereInput = {
      campusId,
      buyerId: { not: userId },
      status: 'waiting',
      acceptBy: { gt: new Date() },
      AND: [roomVisibility],
      ...(query.stationId ? { stationId: query.stationId } : {}),
      ...(query.buildingId ? { buildingId: query.buildingId } : {}),
      ...(query.mode ? { mode: query.mode } : {}),
    };
    const { page, pageSize } = parsePagination(query.page, query.pageSize);
    const [list, total] = await Promise.all([
      this.db.parcelOrder.findMany({
        where,
        select: { ...publicSelect, snapshot: true },
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      this.db.parcelOrder.count({ where }),
    ]);
    return {
      list: list.map(({ snapshot: stored, ...o }) => {
        const snap = stored as unknown as OrderSnapshot;
        return {
          ...o,
          pickupBy: pickupDeadline(Date.now(), snap),
          actions: ['accept'],
        };
      }),
      total,
      page,
      pageSize,
      userBuildingId: perm.userBuildingId,
      userBuildingName: perm.userBuildingName,
    };
  }
  async list(userId: string, campusId: string, query: Record<string, string>) {
    const runner = query.role === 'runner',
      live = query.active === 'true';
    const accessible = runner
      ? [...(await this.permission(this.db, userId, campusId)).allowed]
      : [];
    const where: Prisma.ParcelOrderWhereInput = runner
      ? {
          OR: [
            { runnerId: userId },
            {
              handoffTo: userId,
              campusId,
              OR: [{ mode: 'downstairs' }, { buildingId: { in: accessible } }],
            },
            ...(!live
              ? [
                  {
                    events: {
                      some: {
                        actorId: userId,
                        kind: { in: ['accept', 'handoff-accept'] },
                      },
                    },
                  },
                ]
              : []),
          ],
        }
      : { buyerId: userId };
    if (live) where.status = { notIn: ['closed', 'completed'] };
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
    const o = await this.db.parcelOrder.findUnique({
      where: { id },
      include: { events: { orderBy: { createdAt: 'asc' } } },
    });
    if (!o) throw new NotFoundException('订单不存在');
    const buyer = o.buyerId === userId,
      runner = o.runnerId === userId,
      invited = o.handoffTo === userId && campusId === o.campusId,
      wasRunner = o.events.some(
        (e) =>
          e.actorId === userId && ['accept', 'handoff-accept'].includes(e.kind),
      );
    const live = activeStatuses.includes(o.status),
      financeVisible = buyer || runner || wasRunner;
    let roomAllowed = true;
    if (!buyer && !runner && !wasRunner && o.mode === 'room') {
      const perm = await this.permission(this.db, userId, campusId);
      roomAllowed = perm.allowed.has(o.buildingId);
    }
    const allowed =
      (o.status === 'waiting' || invited) &&
      o.campusId === campusId &&
      roomAllowed;
    if (
      !buyer &&
      !runner &&
      !wasRunner &&
      !(invited && allowed) &&
      !(allowed && o.status === 'waiting' && o.acceptBy! > new Date())
    )
      throw new NotFoundException('订单不在可见范围');
    const publicRow = Object.fromEntries(
      Object.keys(publicSelect).map((k) => [k, o[k as keyof ParcelOrder]]),
    ) as Pick<ParcelOrder, keyof typeof publicSelect>;
    const actions: string[] = [];
    const beforePickup = ['pending_payment', 'waiting', 'accepted'].includes(
      o.status,
    );
    if (buyer) {
      if (o.status === 'pending_payment' && o.payBy > new Date())
        actions.push('pay');
      if (['pending_payment', 'waiting'].includes(o.status))
        actions.push('cancel');
      if (beforePickup) actions.push('correct');
      if (
        o.status === 'waiting' &&
        o.effectiveAt &&
        o.acceptBy! > new Date() &&
        Date.now() - o.effectiveAt.getTime() >= 600000 &&
        !o.tip
      )
        actions.push('tip');
      if (hasCurrentDelivery(o)) actions.push('confirm');
    } else if (allowed && o.status === 'waiting' && o.acceptBy! > new Date())
      actions.push('accept');
    if (invited && allowed) actions.push('handoff-accept');
    if (runner && o.handoffTo && o.custodianId === userId)
      actions.push('handoff-ready');
    if (runner && o.status === 'accepted') actions.push('pickup');
    if (runner && o.status === 'delivering') actions.push('deliver');
    if (runner && hasCurrentDelivery(o)) actions.push('verify');
    if (
      (buyer || runner || wasRunner) &&
      (live ||
        o.status === 'waiting' ||
        (o.completedAt && Date.now() - o.completedAt.getTime() <= 86400000))
    )
      actions.push('report');
    const canReadAddress = buyer || (runner && live);
    const monetary = financeVisible
      ? await this.db.parcelFinanceState.findUnique({
          where: { orderId: o.id },
          select: {
            requestedRefund: true,
            review: true,
            frozenUntil: true,
            returnVoucher: true,
          },
        })
      : null;
    const refunds = buyer
      ? await this.db.parcelRefundLine.findMany({
          where: { orderId: o.id },
          select: { amount: true, status: true },
          orderBy: { createdAt: 'asc' },
        })
      : undefined;
    const servicePhone = financeVisible
      ? settingsOf(
          await this.db.parcelConfig.findUnique({
            where: { campusId: o.campusId },
          }),
        ).primaryContact ||
        (
          await this.db.campus.findUnique({
            where: { id: o.campusId },
            select: { servicePhone: true },
          })
        )?.servicePhone ||
        ''
      : undefined;
    const buyerGzh =
      buyer && this.notifications
        ? await this.notifications
            .resolveUserGzhInfo(userId, o.campusId)
            .catch(() => undefined)
        : undefined;
    return {
      ...publicRow,
      actions,
      servicePhone,
      point: o.point,
      pickupBy:
        o.pickupBy ??
        (o.status === 'waiting'
          ? pickupDeadline(Date.now(), snapshot(o))
          : null),
      ...(financeVisible
        ? {
            buyerId: buyer ? userId : undefined,
            runnerId: runner ? userId : undefined,
            formerRunner: wasRunner && !runner,
            issueStatus: o.issueStatus,
            pickedAt: o.pickedAt,
            completedAt: o.completedAt,
            deliveredAt: o.deliveredAt,
            closedAt: o.closedAt,
            acceptedAt: o.acceptedAt,
            finance: monetary,
            refunds,
            events: o.events.map((e) => ({
              kind: e.kind,
              createdAt: e.createdAt,
            })),
            tips: snapshot(o).tips,
          }
        : {}),
      ...(canReadAddress
        ? {
            floor: o.floor,
            room: o.room,
            contactName: o.contactName,
            contactPhone: o.contactPhone,
            pickupCode: o.pickupCode,
            pickupName: o.pickupName,
            pickupPhone: o.pickupPhone,
            pickupScreenshot: o.pickupScreenshot,
            pickupPhoto: o.pickupPhoto,
            deliveryPhoto: o.deliveryPhoto,
          }
        : {}),
      ...(buyer
        ? {
            receiptCode: o.receiptCode,
            payBy: o.payBy,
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
      const o = await lockedOrder(tx, id),
        now = new Date();
      const buyer = o.buyerId === userId,
        runner = o.runnerId === userId;
      if (['accept', 'handoff-accept'].includes(action)) {
        if (runner && activeStatuses.includes(o.status)) return;
        requireThat(campusId === o.campusId, '请切换至订单校区接单');
        await lockKey(tx, 'runner:' + userId);
        await this.eligible(tx, userId, o);
        const invited = action === 'handoff-accept' && o.handoffTo === userId;
        requireThat(
          (o.status === 'waiting' &&
            o.acceptBy! > now &&
            (action === 'accept' || invited)) ||
            (invited && activeStatuses.includes(o.status)),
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
        if (!o.pickedAt && o.status !== 'waiting')
          requireThat(o.status === 'accepted', '当前状态不能转派');
        const proposal = o.pickedAt
          ? await tx.parcelEvent.findFirst({
              where: { orderId: o.id, kind: 'assign' },
              orderBy: { createdAt: 'desc' },
            })
          : null;
        if (o.pickedAt)
          requireThat(
            body.received === true &&
              o.handoffTo === userId &&
              (await tx.parcelEvent.findFirst({
                where: {
                  orderId: o.id,
                  kind: 'handoff-ready',
                  note: userId,
                  actorId: o.custodianId ?? '',
                  createdAt: { gte: proposal?.createdAt ?? now },
                },
              })),
            '须由原保管人和接手人确认实物交接',
          );
        const snap = snapshot(o),
          pickupBy = pickupDeadline(now.getTime(), snap);
        requireThat(!!o.pickedAt || pickupBy > now, '已过驿站取件时间');
        await tx.parcelOrder.update({
          where: { id },
          data: {
            runnerId: userId,
            handoffTo: null,
            acceptedAt: now,
            pickupBy,
            status: o.pickedAt ? 'delivering' : 'accepted',
            custodianId: o.pickedAt ? userId : null,
            deliveredAt: null,
            deliveryPhoto: null,
            receiptRemindedAt: null,
            codeFailures: 0,
            codeBlockedUntil: null,
          },
        });
      } else if (action === 'cancel') {
        requireThat(buyer, '仅下单人可取消');
        if (o.status === 'closed') return;
        requireThat(
          ['waiting', 'pending_payment'].includes(o.status),
          '订单已接单，请反馈问题',
        );
        await this.close(tx, o, userId, '消费者取消', { cause: 'unaccepted' });
        return;
      } else if (action === 'correct') {
        requireThat(
          buyer &&
            ['pending_payment', 'waiting', 'accepted'].includes(o.status),
          '只能在取件前补正',
        );
        const edits: Prisma.ParcelOrderUpdateInput = {};
        if (body.pickupCode != null)
          edits.pickupCode = stringValue(body.pickupCode, '取件码');
        if (body.pickupName != null)
          edits.pickupName = stringValue(body.pickupName, '取件人姓名', 80);
        if (body.pickupPhone != null)
          edits.pickupPhone = phone(body.pickupPhone, '取件电话');
        if (body.contactName != null)
          edits.contactName = stringValue(body.contactName, '收货联系人', 80);
        if (body.contactPhone != null)
          edits.contactPhone = phone(body.contactPhone, '收货电话');
        if (body.pickupScreenshot)
          edits.pickupScreenshot = await this.photo(
            tx,
            o,
            userId,
            'screenshot',
            body.pickupScreenshot,
          );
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
            : {
                status: 'delivered',
                deliveredAt: now,
                deliveryPhoto: photo,
                receiptRemindedAt: null,
              },
        });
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
        return;
      } else if (action === 'handoff-ready') {
        requireThat(
          runner && o.handoffTo && o.pickedAt && o.custodianId === userId,
          '无待交接任务',
        );
        await this.photo(tx, o, userId, 'handoff', body.photo);
        await event(tx, o, userId, 'handoff-ready', o.handoffTo);
        return;
      } else if (action === 'report') {
        const former = await tx.parcelEvent.findFirst({
          where: {
            actorId: userId,
            orderId: id,
            kind: { in: ['accept', 'handoff-accept'] },
          },
        });
        requireThat(buyer || runner || former, '无权反馈此单');
        requireThat(
          !['pending_payment', 'closed'].includes(o.status) &&
            (!o.completedAt ||
              Date.now() - o.completedAt.getTime() <= 86400000 ||
              o.issueStatus === 'open'),
          '请联系校区客服',
        );
        const reason = stringValue(body.reason, '问题说明', 1000);
        if (body.photo)
          await this.photo(tx, o, userId, 'exception', body.photo);
        await tx.parcelOrder.update({
          where: { id },
          data: {
            issueStatus: 'open',
            issueAt: o.issueStatus === 'open' ? o.issueAt : now,
            ...(o.issueStatus === 'open'
              ? {}
              : {
                  issueRespondedAt: null,
                  issuePlanAt: null,
                  needsHandoffAt: null,
                }),
            issueReason: reason,
          },
        });
        await this.finance.hold(tx, o, reason);
        await event(tx, o, userId, 'report', reason);
        return;
      } else throw new ForbiddenException('不支持的订单操作');
      await event(tx, o, userId, action);
      if (action === 'pickup')
        return {
          kind: 'pickup' as const,
          orderId: o.id,
          campusId: o.campusId,
          buyerId: o.buyerId,
          stationName: o.stationName,
          buildingName: o.buildingName,
          fee: o.fee,
          discount: o.discount,
        };
      if (action === 'deliver')
        return { kind: 'deliver' as const, orderId: o.id, buyerId: o.buyerId };
      return;
    });
    if (typeof outcome === 'string') requireThat(false, outcome);
    if (outcome && this.notifications) {
      if (outcome.kind === 'pickup') {
        void this.notifications
          .notifyParcelPickedUp({
            id: outcome.orderId,
            campusId: outcome.campusId,
            buyerId: outcome.buyerId,
            stationName: outcome.stationName,
            buildingName: outcome.buildingName,
            fee: outcome.fee,
            discount: outcome.discount,
          })
          .catch(() => undefined);
      } else {
        void this.notifications
          .orderStatusPush({
            businessType: 'parcel',
            id: outcome.orderId,
            orderNo: outcome.orderId,
            userId: outcome.buyerId,
            status: 'delivered',
            statusText: '快递已送达',
          })
          .catch(() => undefined);
      }
    }
    return this.detail(campusId, userId, id);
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
      where: {
        id,
        orderId: o.id,
        actorId,
        stage,
        ...(stage === 'delivery' && o.acceptedAt
          ? { createdAt: { gte: o.acceptedAt } }
          : {}),
      },
      select: { id: true },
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
      data: {
        status: 'completed',
        completedAt: new Date(),
        custodianId: null,
        handoffTo: null,
      },
    });
    await this.finance.onCompleted(tx, updated);
    await event(tx, updated, actorId, kind, note);
  }
  async close(
    tx: Tx,
    o: ParcelOrder,
    actorId: string,
    reason: string,
    options: {
      cause: 'unaccepted' | 'before_pickup' | 'consumer' | 'provider';
      runnerAmount?: number;
    },
  ) {
    const updated = await tx.parcelOrder.update({
      where: { id: o.id },
      data: {
        status: 'closed',
        closedAt: new Date(),
        handoffTo: null,
        custodianId: null,
        issueStatus: o.issueStatus ? 'resolved' : null,
      },
    });
    await this.finance.onClosed(tx, updated, { ...options, reason });
    await event(tx, o, actorId, 'closed', reason);
  }
}
