import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { ParcelOrdersService, event, hasCurrentDelivery, lockedOrder } from './parcel-orders.service';
import { AUTO_CONFIRM_MS } from './parcel-rules';

@Injectable()
export class ParcelTimeoutService {
  private readonly log = new Logger(ParcelTimeoutService.name);
  constructor(readonly db: PrismaService, readonly orders: ParcelOrdersService) {}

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
          const unknown = await tx.parcelTrade.count({ where: { orderId: id, kind: 'base', status: 'pending' } });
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
    await Promise.all([this.expirePayments(now, campusId), this.sweepFulfilment(now, campusId)]);
  }

  private async sweepFulfilment(now: Date, campusId?: string) {
    const due = await this.db.parcelOrder.findMany({
      where: {
        ...(campusId ? { campusId } : {}),
        OR: [
          { status: 'waiting', acceptBy: { lte: now } },
          { status: 'accepted', pickupBy: { lte: now }, events: { none: { kind: 'pickup-overdue' } } },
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
        await this.db.$transaction(async (tx) => {
          const o = await lockedOrder(tx, id);
          const ts = new Date();
          if (o.status === 'waiting' && o.acceptBy && o.acceptBy <= ts) {
            await this.orders.close(tx, o, 'system', '无人接单超时');
            return;
          }
          if (o.status === 'delivered' && o.issueStatus !== 'open' && o.deliveredAt && +ts - +o.deliveredAt >= AUTO_CONFIRM_MS && hasCurrentDelivery(o)) {
            await this.orders.complete(tx, o, 'system', 'auto-confirm', '送达满24小时无异议自动确认收货');
            return;
          }
          if (o.status === 'accepted' && o.pickupBy && o.pickupBy <= ts) {
            if (await tx.parcelEvent.findFirst({ where: { orderId: id, kind: 'pickup-overdue' } })) return;
            const note = '已到取件截止时间，请核实取件进度';
            if (o.issueStatus !== 'open') {
              await tx.parcelOrder.update({ where: { id }, data: { issueStatus: 'open', issueAt: ts, issueReason: note } });
              await this.orders.finance.hold(tx, o, note);
            }
            await event(tx, o, 'system', 'pickup-overdue', note);
          }
        });
      } catch (error) {
        this.log.warn('跑腿时限扫描失败 ' + id + ' ' + (error as Error).name);
      }
    }
  }
}
