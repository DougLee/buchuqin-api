import { parcelStats } from './parcel-stats';
import {
  Injectable,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import {
  ParcelOrdersService,
  Input,
  event,
  hasCurrentDelivery,
  lockedOrder,
  snapshot,
} from './parcel-orders.service';
import { ParcelConfigService } from './parcel-config.service';
import { ParcelFinanceService } from './parcel-finance.service';
import { integer, requireThat, stringValue } from './parcel-rules';
import { parsePagination } from '../common/pagination';
@Injectable()
export class ParcelAdminService {
  constructor(
    readonly db: PrismaService,
    readonly orders: ParcelOrdersService,
    readonly config: ParcelConfigService,
    readonly finance: ParcelFinanceService,
  ) {}
  async save(
    campusId: string,
    kind: 'settings' | 'platform',
    value: unknown,
    actor: string,
  ) {
    await this.db.$transaction(
      async (tx) => {
        const row = await this.config.save(tx, campusId, kind, value);
        if (
          kind === 'platform' &&
          !(row.platform as { enabled?: boolean }).enabled
        ) {
          const orders = await tx.parcelOrder.findMany({
            where: { campusId, status: 'pending_payment' },
            select: { id: true },
            orderBy: { id: 'asc' },
          });
          for (const { id } of orders) {
            const o = await lockedOrder(tx, id);
            if (o.status === 'pending_payment')
              await this.orders.close(tx, o, actor, '校区关闭新业务', {
                cause: 'unaccepted',
              });
          }
        }
      },
      { timeout: 30000 },
    );
    return { saved: true };
  }
  private async userNameMap(ids: Array<string | null | undefined>) {
    const unique = [...new Set(ids.filter((x): x is string => !!x))];
    const map = new Map<string, string>();
    map.set('system', '系统');
    const lookup = unique.filter((id) => id !== 'system');
    if (!lookup.length) return map;
    const [users, admins] = await Promise.all([
      this.db.user.findMany({
        where: { id: { in: lookup } },
        select: { id: true, nickname: true, phone: true },
      }),
      this.db.adminAccount.findMany({
        where: { id: { in: lookup } },
        select: { id: true, nickname: true, username: true },
      }),
    ]);
    for (const u of users) {
      const nick = u.nickname?.trim();
      const phone = u.phone?.trim();
      const label =
        nick && phone
          ? `${nick}（${phone}）`
          : nick || phone || u.id;
      map.set(u.id, label);
    }
    for (const a of admins) {
      if (!map.has(a.id)) {
        map.set(a.id, a.nickname?.trim() || a.username?.trim() || a.id);
      }
    }
    return map;
  }
  async list(campusId: string, query: Record<string, string>) {
    const where = {
      campusId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.issue ? { issueStatus: query.issue } : {}),
      ...(query.q ? { id: { contains: query.q } } : {}),
    };
    const { page, pageSize } = parsePagination(query.page, query.pageSize);
    const [rawList, total] = await Promise.all([
      this.db.parcelOrder.findMany({
        where,
        select: {
          id: true,
          buyerId: true,
          runnerId: true,
          stationName: true,
          buildingName: true,
          size: true,
          mode: true,
          fee: true,
          tip: true,
          reward: true,
          discount: true,
          status: true,
          custodianId: true,
          issueStatus: true,
          issueReason: true,
          createdAt: true,
          acceptedAt: true,
          pickupBy: true,
          acceptBy: true,
        },
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
      }),
      this.db.parcelOrder.count({ where }),
    ]);
    const names = await this.userNameMap(
      rawList.flatMap((o) => [o.buyerId, o.runnerId, o.custodianId]),
    );
    const list = rawList.map((o) => ({
      ...o,
      buyerName: names.get(o.buyerId) || o.buyerId,
      runnerName: o.runnerId ? names.get(o.runnerId) || o.runnerId : null,
      custodianName: o.custodianId
        ? names.get(o.custodianId) || o.custodianId
        : null,
    }));
    return { list, total, page, pageSize };
  }
  async detail(campusId: string, id: string, includeReceiptCode = false) {
    const o = await this.db.parcelOrder.findFirst({
      where: { id, campusId },
      ...(includeReceiptCode ? {} : { omit: { receiptCode: true } }),
      include: {
        events: { orderBy: { createdAt: 'asc' } },
        photos: { select: { id: true, stage: true, createdAt: true } },
      },
    });
    if (!o) throw new NotFoundException('订单不存在');
    const [finance, trades, refunds, postings] = await Promise.all([
      this.db.parcelFinanceState.findUnique({ where: { orderId: id } }),
      this.db.parcelTrade.findMany({ where: { orderId: id } }),
      this.db.parcelRefundLine.findMany({ where: { orderId: id } }),
      this.db.parcelPosting.findMany({ where: { orderId: id } }),
    ]);
    const names = await this.userNameMap([
      o.buyerId,
      o.runnerId,
      o.custodianId,
      o.handoffTo,
      ...o.events.map((e) => e.actorId),
      ...postings.filter((p) => p.role === 'runner').map((p) => p.payee),
    ]);
    const events = o.events.map((e) => ({
      ...e,
      actorName: names.get(e.actorId) || e.actorId,
    }));
    const enrichedPostings = postings.map((p) => ({
      ...p,
      payeeName:
        p.role === 'runner'
          ? names.get(p.payee) || p.payee
          : p.role === 'campus'
            ? '校区运营'
            : p.role === 'platform'
              ? '平台'
              : o.stationName || p.payee,
    }));
    return {
      ...o,
      events,
      buyerName: names.get(o.buyerId) || o.buyerId,
      runnerName: o.runnerId ? names.get(o.runnerId) || o.runnerId : null,
      custodianName: o.custodianId
        ? names.get(o.custodianId) || o.custodianId
        : null,
      handoffToName: o.handoffTo
        ? names.get(o.handoffTo) || o.handoffTo
        : null,
      finance,
      trades,
      refunds,
      postings: enrichedPostings,
    };
  }
  async runners(campusId: string, id: string, q?: string) {
    const order = await this.db.parcelOrder.findFirst({
      where: { campusId, id },
    });
    if (!order) throw new NotFoundException('订单不存在');
    const users = await this.db.user.findMany({
      where: {
        campusId,
        role: 'user',
        phoneVerifiedAt: { not: null },
        ...(q ? { OR: [{ id: q }, { nickname: { contains: q } }] } : {}),
      },
      select: { id: true, nickname: true },
      take: 100,
      orderBy: { id: 'asc' },
    });
    const list = [] as typeof users;
    for (const u of users) {
      if (order.runnerId === u.id) continue;
      try {
        await this.orders.eligible(this.db, u.id, order);
        list.push(u);
      } catch (e) {
        if ((e as { status?: number }).status !== 400) throw e;
      }
    }
    return { list, total: list.length };
  }
  async action(
    campusId: string,
    id: string,
    actor: string,
    body: Input,
    includeReceiptCode = false,
  ) {
    const reason = stringValue(body.reason, '核实依据或原因', 1000),
      action = String(body.action);
    if (action === 'retry-refund') {
      await this.finance.retryClosedRefund(
        campusId,
        id,
        stringValue(body.lineId, '退款记录'),
        actor,
        stringValue(body.expectedRefundNo, '原退款单号'),
        reason,
      );
      return this.detail(campusId, id, includeReceiptCode);
    }
    await this.db.$transaction(async (tx) => {
      let o = await lockedOrder(tx, id);
      if (o.campusId !== campusId)
        throw new ForbiddenException('订单不属于当前校区');
      const historical =
        o.pickedAt && !o.runnerId
          ? await tx.parcelEvent.findFirst({
              where: {
                orderId: id,
                kind: { in: ['accept', 'handoff-accept'] },
              },
              orderBy: { createdAt: 'desc' },
            })
          : null;
      let handoffProof = '';
      if (action === 'takeover' || action === 'handoff-ready') {
        const reference = stringValue(body.reference, '交接凭据', 500, true);
        const photo = body.photo
          ? await this.orders.photo(tx, o, actor, 'admin-handoff', body.photo)
          : '';
        requireThat(reference || photo, '请上传交接照片或填写交接依据');
        handoffProof = [reference, photo ? '照片 ' + photo : '']
          .filter(Boolean)
          .join(' · ');
      }
      switch (action) {
        case 'assign': {
          requireThat(
            ['waiting', 'accepted', 'delivering'].includes(o.status) &&
              (!o.acceptBy ||
                o.status !== 'waiting' ||
                o.acceptBy > new Date()),
            '当前状态不能指派',
          );
          const next = stringValue(body.runnerId, '接手人');
          requireThat(o.runnerId !== next, '已是当前接单人');
          await this.orders.eligible(tx, next, o);
          await tx.parcelOrder.update({
            where: { id },
            data: { handoffTo: next },
          });
          await event(tx, o, actor, 'assign', reason);
          await tx.notification.create({
            data: {
              userId: next,
              orderId: id,
              businessType: 'parcel',
              type: 'parcel',
              title: '跑腿服务接手邀请',
              content: '请在我接的单中确认是否接手。',
            },
          });
          break;
        }
        case 'takeover': {
          requireThat(
            !!o.pickedAt &&
              !!o.runnerId &&
              !!o.custodianId &&
              ['delivering', 'delivered'].includes(o.status),
            '当前无可交接的包裹',
          );
          const place = stringValue(body.place, '实际交接地点');
          await tx.parcelOrder.update({
            where: { id },
            data: {
              status: 'delivering',
              deliveredAt: null,
              deliveryPhoto: null,
              receiptRemindedAt: null,
              custodianId: actor,
              runnerId: null,
              handoffTo: null,
              needsHandoffAt: null,
              issueStatus: 'open',
              issueAt: o.issueAt ?? new Date(),
              issuePlanAt: new Date(),
              issueReason: reason,
            },
          });
          await this.finance.hold(tx, o, reason);
          await event(
            tx,
            o,
            actor,
            'takeover',
            [
              place,
              reason,
              handoffProof,
              o.deliveredAt && '原送达时间 ' + o.deliveredAt.toISOString(),
              o.deliveryPhoto && '原送达凭证 ' + o.deliveryPhoto,
            ]
              .filter(Boolean)
              .join(' · '),
          );
          break;
        }
        case 'handoff-ready': {
          requireThat(
            o.custodianId === actor && o.handoffTo && !!o.pickedAt,
            '当前无可确认交接',
          );
          await event(
            tx,
            o,
            actor,
            'handoff-proof',
            reason + ' · ' + handoffProof,
          );
          await event(tx, o, actor, 'handoff-ready', o.handoffTo);
          break;
        }
        case 'confirm': {
          if (o.status === 'completed') return;
          if (!hasCurrentDelivery(o)) {
            requireThat(
              o.status === 'delivering' &&
                !!o.runnerId &&
                o.runnerId === o.custodianId,
              '请先核实已取件并已实际交付',
            );
            const takeover = await tx.parcelEvent.findFirst({
              where: { orderId: id, kind: 'takeover' },
              select: { id: true },
            });
            requireThat(!takeover, '接管后须由最终配送人重新送达并留证');
          }
          await this.orders.complete(tx, o, actor, 'admin-confirm', reason);
          break;
        }
        case 'terminate': {
          if (o.status === 'closed') return;
          requireThat(
            !['completed', 'pending_payment'].includes(o.status),
            '当前无法异常终止',
          );
          const cause = String(body.cause);
          requireThat(
            o.pickedAt
              ? ['provider', 'consumer'].includes(cause)
              : [
                  o.status === 'waiting' ? 'unaccepted' : 'before_pickup',
                ].includes(cause),
            '原因与实物状态不符',
          );
          const disposition = o.pickedAt
            ? stringValue(body.disposition, '实际包裹去向或核实结果', 500)
            : '';
          const runnerAmount = integer(
            body.runnerAmount ?? 0,
            0,
            o.reward + o.tip,
            '核定报酬',
          );
          if (historical)
            o = await tx.parcelOrder.update({
              where: { id },
              data: { runnerId: historical.actorId },
            });
          await this.orders.close(
            tx,
            o,
            actor,
            [reason, disposition].filter(Boolean).join(' · '),
            {
              cause: cause as
                'provider' | 'consumer' | 'before_pickup' | 'unaccepted',
              runnerAmount,
            },
          );
          break;
        }
        case 'downgrade': {
          requireThat(
            o.mode === 'room' &&
              ['accepted', 'delivering'].includes(o.status) &&
              body.consumerAgreed === true,
            '须取得消费者同意并记录',
          );
          const snap = snapshot(o);
          const voluntary = body.consumerRequested === true;
          if (!voluntary)
            requireThat(
              snap.downstairsFee <= o.fee,
              '降级报价高于原报价，差额归属待人工核定',
            );
          const fee = voluntary ? o.fee : snap.downstairsFee,
            split = voluntary ? snap.split : snap.downstairsSplit;
          const updated = await tx.parcelOrder.update({
            where: { id },
            data: {
              mode: 'downstairs',
              fee,
              discount: Math.min(o.discount, fee),
              reward: split.runner,
              snapshot: { ...snap, split },
              requirement: '',
            },
          });
          if (!voluntary) await this.finance.onDowngrade(tx, o, updated);
          await event(tx, o, actor, 'downgrade', reason);
          break;
        }
        case 'refund': {
          requireThat(
            o.status === 'completed' || o.status === 'closed',
            '请先完成或关闭订单',
          );
          const result = await this.finance.aftersale(tx, o, body);
          if ('unchanged' in result) break;
          if ('review' in result) {
            await event(tx, o, actor, 'refund-allocation-pending', reason);
            break;
          }
          if (!result.keepIssue)
            await tx.parcelOrder.update({
              where: { id },
              data: { issueStatus: 'resolved' },
            });
          await event(tx, o, actor, 'refund', reason);
          break;
        }
        case 'respond':
        case 'plan':
        case 'resolve': {
          requireThat(o.issueStatus === 'open', '没有待处理异常');
          if (action === 'resolve') {
            const finance = await tx.parcelFinanceState.findUnique({
              where: { orderId: id },
            });
            requireThat(
              finance?.pendingAllocation == null,
              '请先核定两笔原交易的退款分配',
            );
            await this.finance.releaseHold(tx, o);
          }
          await tx.parcelOrder.update({
            where: { id },
            data:
              action === 'resolve'
                ? { issueStatus: 'resolved' }
                : action === 'respond'
                  ? { issueRespondedAt: new Date() }
                  : {
                      issueRespondedAt: o.issueRespondedAt ?? new Date(),
                      issuePlanAt: new Date(),
                      needsHandoffAt:
                        body.needsHandoff === true ? new Date() : null,
                    },
          });
          await event(tx, o, actor, action, reason);
          break;
        }
        default:
          requireThat(false, '不支持的运营操作');
      }
    });
    return this.detail(campusId, id, includeReceiptCode);
  }
  stats(campusId: string, query: Record<string, string> = {}) {
    return parcelStats(this.db, campusId, query);
  }
}
