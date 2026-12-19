import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import {
  ParcelOrdersService,
  event,
  hasCurrentDelivery,
  lockedOrder,
} from './parcel-orders.service';
import {
  acceptWindowMs,
  activeStatuses,
  AUTO_CONFIRM_MS,
  MAX_TIMEOUT_RELEASES,
  normalizeSettings,
  pickupWindowMs,
  settingsOf,
  type OrderSnapshot,
} from './parcel-rules';

@Injectable()
export class ParcelTimeoutService {
  private readonly log = new Logger(ParcelTimeoutService.name);
  constructor(
    readonly db: PrismaService,
    readonly orders: ParcelOrdersService,
  ) {}

  private async expirePayments(now: Date, campusId?: string) {
    const unpaid = await this.db.$queryRaw<{ id: string }[]>`
      SELECT o.id FROM "ParcelOrder" o
      WHERE o.status='pending_payment' AND o."payBy" <= ${now}
      ${campusId ? Prisma.sql`AND o."campusId" = ${campusId}` : Prisma.empty}
      AND NOT EXISTS (
        SELECT 1 FROM "ParcelTrade" t WHERE t."orderId"=o.id AND t.kind='base'
        AND t.status='pending' AND t."nextCheckAt" > ${now}
      )
      ORDER BY o."payBy",o.id LIMIT 100`;
    for (const { id } of unpaid) {
      try {
        await this.orders.finance.checkExpiredBase(id);
        await this.db.$transaction(async (tx) => {
          const o = await lockedOrder(tx, id);
          if (o.status !== 'pending_payment' || o.payBy > now) return;
          const unknown = await tx.parcelTrade.count({
            where: { orderId: id, kind: 'base', status: 'pending' },
          });
          if (!unknown) await this.orders.close(tx, o, 'system', '未支付超时');
        });
      } catch (error) {
        this.log.warn('跑腿支付时限待核对 ' + id + ' ' + (error as Error).name);
      }
    }
  }

  @Cron('*/20 * * * * *')
  async sweep(campusId?: string) {
    const now = new Date();
    await this.autoAssignDedicated(now, campusId);
    await Promise.all([
      this.expirePayments(now, campusId),
      this.sweepFulfilment(now, campusId),
    ]);
  }

  /** 大厅等待超过 autoAssignMinutes 后，自动派给校区配置的专职跑腿员（支持楼下与寝室单、负载均衡、避开曾释放本单的同人）。 */
  async autoAssignDedicated(now: Date, campusId?: string) {
    const configs = await this.db.parcelConfig.findMany({
      where: campusId ? { campusId } : undefined,
    });
    for (const cfg of configs) {
      const s = normalizeSettings(settingsOf(cfg));
      const waitMins = s.autoAssignMinutes ?? 0;
      const runners = (s.dedicatedRunners ?? []).filter(
        (r) => r.enabled !== false && !!r.userId,
      );
      if (waitMins <= 0 || !runners.length) continue;

      const cutoff = new Date(now.getTime() - waitMins * 60000);
      const due = await this.db.parcelOrder.findMany({
        where: {
          campusId: cfg.campusId,
          status: 'waiting',
          effectiveAt: { lte: cutoff },
          acceptBy: { gt: now },
        },
        select: { id: true },
        orderBy: [{ effectiveAt: 'asc' }, { id: 'asc' }],
        take: 50,
      });
      if (!due.length) continue;

      const buildingRows = await this.db.building.findMany({
        where: { campusId: cfg.campusId },
        select: { id: true, gender: true },
      });
      const buildingGenderMap = new Map(
        buildingRows.map((b) => [b.id, b.gender || 'mixed']),
      );
      const anyRunnerHasGender = runners.some(
        (r) => r.gender === 'male' || r.gender === 'female',
      );

      for (const { id } of due) {
        try {
          const outcome = await this.db.$transaction(async (tx) => {
            const o = await lockedOrder(tx, id);
            const ts = new Date();
            if (
              o.status !== 'waiting' ||
              !o.effectiveAt ||
              o.effectiveAt > cutoff ||
              !o.acceptBy ||
              o.acceptBy <= ts
            ) {
              return null;
            }
            const priorEvents = await tx.parcelEvent.findMany({
              where: {
                orderId: id,
                kind: {
                  in: [
                    'release',
                    'pickup-timeout-release',
                    'buyer-timeout-release',
                    'auto-assign',
                  ],
                },
              },
              select: { actorId: true, kind: true, createdAt: true },
              orderBy: { createdAt: 'desc' },
            });
            // If order was released back to hall recently, respect a fresh wait window from the release time
            const lastRelease = priorEvents.find(
              (e) => e.kind !== 'auto-assign',
            );
            if (
              lastRelease &&
              ts.getTime() - lastRelease.createdAt.getTime() < waitMins * 60000
            ) {
              return null;
            }
            const snap = o.snapshot as unknown as OrderSnapshot;
            const excluded = new Set([
              ...(Array.isArray(snap.excludedRunnerIds)
                ? snap.excludedRunnerIds
                : []),
              ...priorEvents
                .filter(
                  (e) =>
                    e.kind === 'release' && e.actorId && e.actorId !== 'system',
                )
                .map((e) => e.actorId),
            ]);
            const bGender = buildingGenderMap.get(o.buildingId) || 'mixed';
            const candidates = runners.filter((r) => {
              if (!r.userId || r.userId === o.buyerId || excluded.has(r.userId))
                return false;
              // 专职人员若分配了楼栋，则仅可接这些楼栋的送到寝室订单
              if (
                o.mode === 'room' &&
                r.buildingIds?.length &&
                !r.buildingIds.includes(o.buildingId)
              ) {
                return false;
              }
              // 按楼栋性别匹配专职人员性别（男栋→男专职，女栋→女专职，混合栋不限）
              if (bGender === 'male' || bGender === 'female') {
                if (o.mode === 'room' || anyRunnerHasGender) {
                  if (r.gender !== bGender) return false;
                }
              }
              return true;
            });
            if (!candidates.length) return null;

            const candidateIds = candidates.map((c) => c.userId!);
            const validUsers = await tx.user.findMany({
              where: { id: { in: candidateIds }, campusId: o.campusId },
              select: { id: true },
            });
            const validSet = new Set(validUsers.map((u) => u.id));
            const eligible = candidates.filter((c) => validSet.has(c.userId!));
            if (!eligible.length) return null;

            const loadGroups = await tx.parcelOrder.groupBy({
              by: ['runnerId'],
              where: {
                runnerId: { in: eligible.map((c) => c.userId!) },
                status: { in: activeStatuses },
              },
              _count: { _all: true },
            });
            const loadMap = new Map(
              loadGroups.map((g) => [g.runnerId || '', g._count._all]),
            );
            const maxConcurrent = s.limit ?? 5;
            const underLimit = eligible.filter(
              (c) => (loadMap.get(c.userId!) ?? 0) < maxConcurrent,
            );
            if (!underLimit.length) return null;
            const chosen = underLimit
              .slice()
              .sort(
                (a, b) =>
                  (loadMap.get(a.userId!) ?? 0) - (loadMap.get(b.userId!) ?? 0),
              )[0];

            const pickupBy = new Date(ts.getTime() + pickupWindowMs(snap));
            const updated = await tx.parcelOrder.update({
              where: { id },
              data: {
                runnerId: chosen.userId!,
                acceptedAt: ts,
                pickupBy,
                status: 'accepted',
                codeFailures: 0,
                codeBlockedUntil: null,
              },
            });
            await event(
              tx,
              updated,
              'system',
              'auto-assign',
              `大厅等待超${waitMins}分钟，已自动派单给专职跑腿员${chosen.name ? `（${chosen.name}）` : ''}`,
            );
            return { order: updated, runnerId: chosen.userId! };
          });
          if (outcome) {
            this.orders.notifyProgress(outcome.order, 'accepted');
            this.orders.notifyRunnerAssigned(outcome.order, outcome.runnerId);
          }
        } catch (error) {
          this.log.warn(
            '跑腿专职自动派单失败 ' + id + ' ' + (error as Error).message,
          );
        }
      }
    }
  }

  private async sweepFulfilment(now: Date, campusId?: string) {
    const due = await this.db.parcelOrder.findMany({
      where: {
        ...(campusId ? { campusId } : {}),
        OR: [
          { status: 'waiting', acceptBy: { lte: now } },
          { status: 'accepted', pickupBy: { lte: now } },
          {
            status: 'delivered',
            deliveredAt: { lte: new Date(+now - AUTO_CONFIRM_MS) },
            OR: [{ issueStatus: null }, { issueStatus: { not: 'open' } }],
          },
        ],
      },
      select: { id: true },
      take: 100,
      orderBy: { createdAt: 'asc' },
    });
    for (const { id } of due) {
      try {
        const result = await this.db.$transaction(async (tx) => {
          const o = await lockedOrder(tx, id);
          const ts = new Date();
          if (o.status === 'waiting' && o.acceptBy && o.acceptBy <= ts) {
            const snap = o.snapshot as unknown as OrderSnapshot;
            // 送到寝室订单首次超时无人接单时：先保留在大厅并提示因运力不足可切换送到楼下（自动退差额）
            if (
              o.mode === 'room' &&
              !snap.roomDowngradeSuggested &&
              !snap.roomDowngradeDismissed
            ) {
              const nextSnap: OrderSnapshot = {
                ...snap,
                roomDowngradeSuggested: true,
              };
              const updated = await tx.parcelOrder.update({
                where: { id },
                data: {
                  acceptBy: new Date(ts.getTime() + acceptWindowMs(snap)),
                  snapshot: nextSnap,
                },
              });
              await event(
                tx,
                updated,
                'system',
                'room-downgrade-suggest',
                '送到寝室超时暂无人接单，因楼上运力不足，已提示可切换送到楼下并自动退差额',
              );
              return {
                refunded: false,
                stage: 'released' as const,
                order: updated,
              };
            }
            await this.orders.close(tx, o, 'system', '无人接单超时');
            return { refunded: true, stage: 'closed' as const, order: o };
          }
          if (
            o.status === 'delivered' &&
            o.issueStatus !== 'open' &&
            o.deliveredAt &&
            +ts - +o.deliveredAt >= AUTO_CONFIRM_MS &&
            hasCurrentDelivery(o)
          ) {
            await this.orders.complete(
              tx,
              o,
              'system',
              'auto-confirm',
              '送达满24小时无异议自动确认收货',
            );
            return { refunded: false, stage: 'completed' as const, order: o };
          }
          if (
            o.status === 'accepted' &&
            !o.pickedAt &&
            o.pickupBy &&
            o.pickupBy <= ts
          ) {
            const snap = o.snapshot as unknown as OrderSnapshot;
            // 若当前正等待消费者确认加价补差，30 分钟内不因取件超时惩罚跑腿员，顺延取件截止时间
            if (snap.surcharge?.status === 'pending') {
              const reqAt = Date.parse(snap.surcharge.requestedAt || '');
              if (Number.isFinite(reqAt) && ts.getTime() - reqAt < 30 * 60000) {
                await tx.parcelOrder.update({
                  where: { id },
                  data: { pickupBy: new Date(ts.getTime() + 15 * 60000) },
                });
                return null;
              }
            }
            const timeoutCount = await tx.parcelEvent.count({
              where: { orderId: id, kind: 'pickup-timeout-release' },
            });
            if (timeoutCount < MAX_TIMEOUT_RELEASES) {
              const nextExcluded = [
                ...new Set([
                  ...(snap.excludedRunnerIds ?? []),
                  ...(o.runnerId ? [o.runnerId] : []),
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
                        resolvedAt: ts.toISOString(),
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
                  acceptBy: new Date(ts.getTime() + acceptWindowMs(snap)),
                  codeFailures: 0,
                  codeBlockedUntil: null,
                  snapshot: nextSnap,
                },
              });
              await event(
                tx,
                o,
                'system',
                'pickup-timeout-release',
                o.mode === 'room'
                  ? '原接单人超时未取件，已自动退回抢单大厅（因楼上运力不足，可切换送到楼下并自动退差额）'
                  : '原接单人超时未取件，已自动退回抢单大厅',
              );
              return { refunded: false, stage: 'released' as const, order: o };
            }
            await this.orders.close(
              tx,
              o,
              'system',
              '多次取件超时，已自动关闭并全额退款',
            );
            return { refunded: true, stage: 'closed' as const, order: o };
          }
          return null;
        });
        if (result?.refunded) void this.orders.finance.triggerRefunds(id);
        if (result) this.orders.notifyProgress(result.order, result.stage);
      } catch (error) {
        this.log.warn('跑腿时限扫描失败 ' + id + ' ' + (error as Error).name);
      }
    }
  }
}
