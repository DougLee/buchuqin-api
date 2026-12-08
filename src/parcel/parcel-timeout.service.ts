import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import {
  ParcelOrdersService,
  lockedOrder,
  event,
  hasCurrentDelivery,
} from './parcel-orders.service';
import { AUTO_CONFIRM_MS, settingsOf } from './parcel-rules';
@Injectable()
export class ParcelTimeoutService {
  private readonly log = new Logger(ParcelTimeoutService.name);
  constructor(
    readonly db: PrismaService,
    readonly orders: ParcelOrdersService,
  ) {}
  private async expirePayments(now: Date, campusId?: string) {
    // Leave unknown gateway results queued at their own retry time so other
    // unpaid orders can still release their coupons.
    const unpaid = await this.db.$queryRaw<
      { id: string }[]
    >`SELECT o.id FROM "ParcelOrder" o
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
          if (!unknown)
            await this.orders.close(tx, o, 'system', '未支付超时', {
              cause: 'unaccepted',
            });
        });
      } catch (error) {
        this.log.warn('代拿支付时限待核对 ' + id + ' ' + (error as Error).name);
      }
    }
  }
  @Cron('*/20 * * * * *')
  async sweep(campusId?: string) {
    const now = new Date();
    await Promise.all([
      this.expirePayments(now, campusId),
      this.sweepFulfilment(now, campusId),
    ]);
  }

  private async sweepFulfilment(now: Date, campusId?: string) {
    const where = {
      ...(campusId ? { campusId } : {}),
      OR: [
        { status: 'waiting', acceptBy: { lte: now } },
        {
          status: 'waiting',
          effectiveAt: { lte: new Date(+now - 600000) },
          events: { none: { kind: 'tip-reminder' } },
        },
        {
          status: 'accepted',
          pickupBy: { lte: now },
          events: { none: { kind: 'pickup-overdue' } },
        },
        {
          status: 'delivered',
          deliveredAt: { lte: new Date(+now - AUTO_CONFIRM_MS) },
          OR: [{ issueStatus: null }, { issueStatus: { not: 'open' } }],
        },
      ],
    };
    const due = await this.db.parcelOrder.findMany({
      where,
      select: { id: true },
      take: 100,
      orderBy: { createdAt: 'asc' },
    });
    for (const { id } of due) {
      try {
        await this.db.$transaction(async (tx) => {
          const o = await lockedOrder(tx, id),
            now = new Date();
          if (o.status === 'waiting' && o.acceptBy! <= now) {
            await this.orders.close(tx, o, 'system', '无人接单超时', {
              cause: 'unaccepted',
            });
            return;
          }
          if (
            o.status === 'delivered' &&
            o.issueStatus !== 'open' &&
            o.deliveredAt &&
            +now - +o.deliveredAt >= AUTO_CONFIRM_MS &&
            hasCurrentDelivery(o)
          ) {
            await this.orders.complete(
              tx,
              o,
              'system',
              'auto-confirm',
              '送达满24小时无异议自动确认收货',
            );
            const recipients = [o.buyerId, o.runnerId].filter(
              (u): u is string => !!u,
            );
            for (const uid of recipients) {
              await tx.notification.create({
                data: {
                  userId: uid,
                  orderId: id,
                  businessType: 'parcel',
                  type: 'parcel',
                  title: '快递代拿订单已自动确认收货',
                  content: '送达满24小时无异议，系统已自动确认收货',
                },
              });
            }
            return;
          }
          let kind = '',
            title = '',
            userId = o.buyerId;
          if (
            o.status === 'waiting' &&
            o.effectiveAt &&
            +now - +o.effectiveAt >= 600000
          ) {
            kind = 'tip-reminder';
            title = '订单仍在等待接单，可自愿加价';
          }
          if (o.status === 'accepted' && o.pickupBy && o.pickupBy <= now) {
            kind = 'pickup-overdue';
            title = '已到取件截止时间，请核实取件进度';
            userId = o.runnerId!;
          }
          if (
            !kind ||
            (await tx.parcelEvent.findFirst({
              where: { orderId: id, kind },
            }))
          )
            return;
          if (kind !== 'tip-reminder' && o.issueStatus !== 'open') {
            await tx.parcelOrder.update({
              where: { id },
              data: {
                issueStatus: 'open',
                issueAt: now,
                issueReason: title,
                issuePlanAt: null,
                issueRespondedAt: null,
              },
            });
            await this.orders.finance.hold(tx, o, title);
          }
          await event(tx, o, 'system', kind, title);
          await tx.notification.create({
            data: {
              userId,
              orderId: id,
              businessType: 'parcel',
              type: 'parcel',
              title,
              content: title,
            },
          });
        });
      } catch (e) {
        this.log.warn('代拿订单时限待重试 ' + id + ' ' + (e as Error).name);
      }
    }
  }
  @Cron('15 * * * * *')
  async escalate() {
    const candidates = await this.db.$queryRaw<{ id: string; kind: string }[]>`
      SELECT o.id, timer.kind FROM "ParcelOrder" o JOIN "ParcelConfig" c ON c."campusId"=o."campusId"
      CROSS JOIN LATERAL (VALUES
        ('escalation-response',o."issueAt",c.settings->>'responseMinutes',o."issueRespondedAt" IS NULL),
        ('escalation-plan',o."issueAt",c.settings->>'planMinutes',o."issuePlanAt" IS NULL),
        ('escalation-handoff',o."needsHandoffAt",c.settings->>'handoffMinutes',o."needsHandoffAt" IS NOT NULL)
      ) AS timer(kind,started,minutes,active)
      WHERE o."issueStatus"='open' AND timer.active AND timer.minutes ~ '^[0-9]{1,5}$'
        AND timer.started + (CASE WHEN timer.minutes ~ '^[0-9]{1,5}$' THEN timer.minutes::int END * interval '1 minute') <= (now() AT TIME ZONE 'UTC')
        AND NOT EXISTS (SELECT 1 FROM "ParcelEvent" e WHERE e."orderId"=o.id AND e.kind=timer.kind AND e."createdAt">=timer.started)
      ORDER BY timer.started,o.id LIMIT 100`;
    for (const c of candidates) {
      await this.db.$transaction(async (tx) => {
        const o = await lockedOrder(tx, c.id);
        if (o.issueStatus !== 'open' || !o.issueAt) return;
        const started =
          c.kind === 'escalation-handoff' ? o.needsHandoffAt : o.issueAt;
        if (
          !started ||
          (c.kind === 'escalation-response' && o.issueRespondedAt) ||
          (c.kind === 'escalation-plan' && o.issuePlanAt)
        )
          return;
        const config = settingsOf(
          await tx.parcelConfig.findUnique({ where: { campusId: o.campusId } }),
        );
        const duration =
          c.kind === 'escalation-response'
            ? config.responseMinutes
            : c.kind === 'escalation-plan'
              ? config.planMinutes
              : config.handoffMinutes;
        if (
          !duration ||
          Date.now() < +started + duration * 60000 ||
          (await tx.parcelEvent.findFirst({
            where: { orderId: o.id, kind: c.kind, createdAt: { gte: started } },
          }))
        )
          return;
        await event(
          tx,
          o,
          'system',
          c.kind,
          '逾期未处理，请校区负责人或备用联系人跟进',
        );
      });
    }
    // Unsubmitted SMS screenshots have no business owner after a full day.
    const unused = await this.db.parcelPhoto.findMany({
      where: {
        orderId: null,
        createdAt: { lt: new Date(Date.now() - 86400000) },
      },
      select: { id: true },
      take: 100,
    });
    if (unused.length)
      await this.db.parcelPhoto.deleteMany({
        where: { id: { in: unused.map((x) => x.id) }, orderId: null },
      });
  }
}
