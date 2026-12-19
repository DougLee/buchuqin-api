import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { parsePagination } from '../common/pagination';
import { PrismaService } from '../database/prisma.service';
import { ParcelConfigService, lockKey } from './parcel-config.service';
import { ParcelFinanceService } from './parcel-finance.service';
import {
  Input,
  ParcelOrdersService,
  event,
  lockedOrder,
} from './parcel-orders.service';
import {
  type OrderSnapshot,
  type Settings,
  activeStatuses,
  integer,
  normalizeSettings,
  pickupWindowMs,
  requireThat,
  stringValue,
} from './parcel-rules';
import { parcelStats } from './parcel-stats';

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
        const before = await tx.parcelConfig.findUnique({
          where: { campusId },
        });
        const after = await this.config.save(tx, campusId, kind, value);
        await tx.auditLog.create({
          data: {
            campusId,
            operator: actor,
            entityType: 'parcelConfig',
            entityId: campusId,
            action: 'parcel.' + kind,
            before: before?.[kind] ?? undefined,
            after: after[kind] ?? undefined,
          },
        });
        if (
          kind === 'platform' &&
          (after.platform as { enabled?: boolean }).enabled === false
        ) {
          const unpaid = await tx.parcelOrder.findMany({
            where: { campusId, status: 'pending_payment' },
          });
          for (const o of unpaid)
            await this.orders.close(tx, o, actor, '跑腿服务暂停');
        }
      },
      { timeout: 30000 },
    );
    return { saved: true };
  }

  private async userNameMap(ids: Array<string | null | undefined>) {
    const unique = [...new Set(ids.filter((x): x is string => !!x))];
    const map = new Map<string, string>([['system', '系统']]);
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
      map.set(
        u.id,
        nick && phone ? `${nick}（${phone}）` : nick || phone || u.id,
      );
    }
    for (const a of admins) {
      if (!map.has(a.id))
        map.set(a.id, a.nickname?.trim() || a.username?.trim() || a.id);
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
    const [rawList, total, dedicatedRunners] = await Promise.all([
      this.db.parcelOrder.findMany({
        where,
        select: {
          id: true,
          buyerId: true,
          runnerId: true,
          buildingId: true,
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
          pickedAt: true,
          pickupBy: true,
          acceptBy: true,
          snapshot: true,
        },
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
      }),
      this.db.parcelOrder.count({ where }),
      this.dedicatedRunnersWithLoad(campusId),
    ]);
    const names = await this.userNameMap(
      rawList.flatMap((o) => [o.buyerId, o.runnerId, o.custodianId]),
    );
    const list = rawList.map(({ snapshot: stored, ...o }) => {
      const snap = (stored && typeof stored === 'object' ? stored : {}) as {
        packages?: unknown[];
      };
      return {
        ...o,
        packageCount:
          Array.isArray(snap.packages) && snap.packages.length
            ? snap.packages.length
            : 1,
        buyerName: names.get(o.buyerId) || o.buyerId,
        runnerName: o.runnerId ? names.get(o.runnerId) || o.runnerId : null,
        custodianName: o.custodianId
          ? names.get(o.custodianId) || o.custodianId
          : null,
      };
    });
    return { list, total, page, pageSize, dedicatedRunners };
  }

  /** 读取本校区已启用的专职跑腿员及其当前在途单数（供管理端手动派单，不依赖 parcel-settings 权限）。 */
  private async dedicatedRunnersWithLoad(campusId: string) {
    const cfg = await this.db.parcelConfig.findUnique({
      where: { campusId },
      select: { settings: true },
    });
    const settings = normalizeSettings(
      (cfg?.settings ?? {}) as unknown as Settings,
    );
    const enabledRunners = (settings.dedicatedRunners ?? []).filter(
      (r): r is typeof r & { userId: string } =>
        r.enabled !== false && typeof r.userId === 'string' && !!r.userId,
    );
    if (!enabledRunners.length) return [];
    const userIds = [...new Set(enabledRunners.map((r) => r.userId))];
    const [users, loadGroups] = await Promise.all([
      this.db.user.findMany({
        where: { id: { in: userIds }, campusId },
        select: { id: true, nickname: true, phone: true },
      }),
      this.db.parcelOrder.groupBy({
        by: ['runnerId'],
        where: {
          runnerId: { in: userIds },
          status: { in: [...activeStatuses] },
        },
        _count: { _all: true },
      }),
    ]);
    const userMap = new Map(users.map((u) => [u.id, u]));
    const loadMap = new Map(
      loadGroups.map((g) => [g.runnerId || '', g._count._all]),
    );
    const maxLimit = settings.limit ?? 5;
    return enabledRunners
      .filter((r) => userMap.has(r.userId))
      .map((r) => {
        const u = userMap.get(r.userId)!;
        return {
          userId: r.userId,
          name: r.name || u.nickname || u.phone || r.userId,
          phone: r.phone || u.phone || '',
          gender: r.gender || '',
          buildingIds: r.buildingIds ?? [],
          activeCount: loadMap.get(r.userId) ?? 0,
          maxLimit,
        };
      });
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
    const [finance, trades, refunds, postings, dedicatedRunners] =
      await Promise.all([
        this.db.parcelFinanceState.findUnique({ where: { orderId: id } }),
        this.db.parcelTrade.findMany({ where: { orderId: id } }),
        this.db.parcelRefundLine.findMany({ where: { orderId: id } }),
        this.db.parcelPosting.findMany({ where: { orderId: id } }),
        this.dedicatedRunnersWithLoad(campusId),
      ]);
    const names = await this.userNameMap([
      o.buyerId,
      o.runnerId,
      o.custodianId,
      ...o.events.map((e) => e.actorId),
      ...postings.filter((p) => p.role === 'runner').map((p) => p.payee),
    ]);
    const snap = (
      o.snapshot && typeof o.snapshot === 'object' ? o.snapshot : {}
    ) as {
      pickupFields?: Array<{ key: string; label: string; value: string }>;
      packages?: Array<{ code: string; size: string; fee: number }>;
      pickupPhotos?: Array<{
        kind: string;
        photoId: string;
        packageIndex?: number;
        label?: string;
      }>;
      pickupScreenshots?: string[];
      remark?: string;
      downgradedFromRoom?: boolean;
      surcharge?: Record<string, unknown>;
    };
    const pickupFields =
      Array.isArray(snap.pickupFields) && snap.pickupFields.length
        ? snap.pickupFields
        : o.pickupCode
          ? [{ key: 'pickupCode', label: '取件码', value: o.pickupCode }]
          : [];
    const packages =
      Array.isArray(snap.packages) && snap.packages.length
        ? snap.packages
        : [{ code: o.pickupCode, size: o.size, fee: o.fee }];
    const pickupPhotos =
      Array.isArray(snap.pickupPhotos) && snap.pickupPhotos.length
        ? snap.pickupPhotos
        : [];
    const pickupScreenshots =
      Array.isArray(snap.pickupScreenshots) && snap.pickupScreenshots.length
        ? snap.pickupScreenshots
        : o.pickupScreenshot
          ? [o.pickupScreenshot]
          : [];
    return {
      ...o,
      pickupFields,
      packages,
      packageCount: packages.length,
      pickupPhotos,
      pickupScreenshots,
      remark: typeof snap.remark === 'string' ? snap.remark : '',
      downgradedFromRoom: !!snap.downgradedFromRoom,
      surcharge: snap.surcharge ?? null,
      events: o.events.map((e) => ({
        ...e,
        actorName: names.get(e.actorId) || e.actorId,
      })),
      buyerName: names.get(o.buyerId) || o.buyerId,
      runnerName: o.runnerId ? names.get(o.runnerId) || o.runnerId : null,
      custodianName: o.custodianId
        ? names.get(o.custodianId) || o.custodianId
        : null,
      finance,
      trades,
      refunds,
      dedicatedRunners,
      postings: postings.map((p) => ({
        ...p,
        payeeName:
          p.role === 'runner'
            ? names.get(p.payee) || p.payee
            : p.role === 'campus'
              ? '校区运营'
              : p.role === 'platform'
                ? '平台'
                : o.stationName || p.payee,
      })),
    };
  }

  async action(
    campusId: string,
    id: string,
    actor: string,
    body: Input,
    includeReceiptCode = false,
  ) {
    const action = String(body.action);
    const reason =
      action === 'assign-runner'
        ? stringValue(body.reason ?? '', '备注', 1000, true)
        : stringValue(body.reason, '核实依据或原因', 1000);
    const outcome = await this.db.$transaction(async (tx) => {
      const o = await lockedOrder(tx, id);
      if (o.campusId !== campusId)
        throw new ForbiddenException('订单不属于当前校区');
      let assignedRunnerId = '';
      let auditBefore: Record<string, unknown> | undefined;
      let auditAfter: Record<string, unknown> = { reason };
      let updatedOrder = o;
      switch (action) {
        case 'assign-runner': {
          const reassign = o.status === 'accepted';
          requireThat(
            o.status === 'waiting' || (o.status === 'accepted' && !o.pickedAt),
            '仅待接单或待取件（未取件）订单可指派专职跑腿员',
          );
          const runnerId = stringValue(body.runnerId, '专职跑腿员', 80);
          requireThat(runnerId !== o.buyerId, '不能将订单指派给下单人本人');
          requireThat(
            runnerId !== o.runnerId,
            '该专职跑腿员已是本单当前接单人',
          );
          const cfg = await tx.parcelConfig.findUnique({
            where: { campusId },
            select: { settings: true },
          });
          const settings = normalizeSettings(
            (cfg?.settings ?? {}) as unknown as Settings,
          );
          const dedicated = (settings.dedicatedRunners ?? []).find(
            (r) => r.enabled !== false && r.userId === runnerId,
          );
          requireThat(dedicated, '仅支持指派本校区已启用的专职跑腿员');
          const targetUser = await tx.user.findFirst({
            where: { id: runnerId, campusId },
            select: { id: true, nickname: true, phone: true },
          });
          requireThat(targetUser, '目标专职跑腿员账号不存在或不属于本校区');
          await lockKey(tx, 'runner:' + runnerId);
          const now = new Date();
          const snap = o.snapshot as unknown as OrderSnapshot;
          const pickupBy = new Date(now.getTime() + pickupWindowMs(snap));
          const runnerLabel =
            dedicated.name ||
            targetUser.nickname ||
            targetUser.phone ||
            runnerId;
          const effectiveReason =
            reason || (reassign ? '管理员改派专职跑腿员' : '管理员手动派单');
          updatedOrder = await tx.parcelOrder.update({
            where: { id },
            data: {
              runnerId,
              acceptedAt: now,
              pickupBy,
              status: 'accepted',
              codeFailures: 0,
              codeBlockedUntil: null,
            },
          });
          await event(
            tx,
            updatedOrder,
            actor,
            'admin-assign',
            `管理员${reassign ? '改派' : '指派'}给专职跑腿员（${runnerLabel}）${reason ? `：${reason}` : ''}`,
          );
          assignedRunnerId = runnerId;
          auditBefore = { status: o.status, runnerId: o.runnerId };
          auditAfter = {
            runnerId,
            runnerName: runnerLabel,
            reassign,
            reason: effectiveReason,
          };
          break;
        }
        case 'admin-confirm': {
          requireThat(
            ['delivering', 'delivered'].includes(o.status) && !!o.runnerId,
            '仅配送中或已送达订单可核实收货',
          );
          if (o.issueStatus === 'open') {
            await tx.parcelOrder.update({
              where: { id },
              data: { issueStatus: 'resolved' },
            });
            await this.finance.releaseHold(tx, o);
          }
          await this.orders.complete(tx, o, actor, 'admin-confirm', reason);
          break;
        }
        case 'terminate': {
          requireThat(
            !['completed', 'closed'].includes(o.status),
            '已完成或已关闭订单不可终止',
          );
          if (o.issueStatus === 'open') {
            await tx.parcelOrder.update({
              where: { id },
              data: { issueStatus: 'resolved' },
            });
          }
          await this.orders.close(tx, o, actor, reason);
          break;
        }
        case 'refund': {
          const amount = integer(body.amount, 1, 1000000, '退款金额');
          await this.finance.refundOrder(
            tx,
            o,
            amount,
            reason,
            Boolean(body.voidUnbilled),
          );
          if (o.issueStatus === 'open') {
            await tx.parcelOrder.update({
              where: { id },
              data: { issueStatus: 'resolved' },
            });
          }
          await event(tx, o, actor, 'refund', reason);
          break;
        }
        case 'resolve': {
          requireThat(o.issueStatus === 'open', '没有待处理异常');
          await this.finance.releaseHold(tx, o);
          await tx.parcelOrder.update({
            where: { id },
            data: { issueStatus: 'resolved' },
          });
          await event(tx, o, actor, 'resolve', reason);
          break;
        }
        default:
          requireThat(false, '不支持的运营操作');
      }
      await tx.auditLog.create({
        data: {
          campusId,
          operator: actor,
          entityType: 'parcelOrder',
          entityId: id,
          action: 'parcel.' + action,
          ...(auditBefore
            ? { before: auditBefore as Record<string, string | null> }
            : {}),
          after: auditAfter as Record<string, string | boolean | null>,
        },
      });
      return { order: updatedOrder, assignedRunnerId };
    });
    if (action === 'terminate' || action === 'refund') {
      void this.finance.triggerRefunds(id);
    }
    if (action === 'assign-runner' && outcome.assignedRunnerId) {
      this.orders.notifyProgress(outcome.order, 'accepted');
      this.orders.notifyRunnerAssigned(outcome.order, outcome.assignedRunnerId);
    }
    const stageMap = {
      'admin-confirm': 'completed',
      terminate: 'closed',
      refund: 'refunded',
      resolve: 'resolved',
    } as const;
    const stage = stageMap[action as keyof typeof stageMap];
    if (stage) this.orders.notifyProgress(outcome.order, stage);
    return this.detail(campusId, id, includeReceiptCode);
  }

  stats(campusId: string, query: Record<string, string> = {}) {
    return parcelStats(this.db, campusId, query);
  }
}
