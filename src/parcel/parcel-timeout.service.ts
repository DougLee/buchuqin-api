import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { ParcelOrdersService, event, hasCurrentDelivery, lockedOrder } from './parcel-orders.service';
import { acceptWindowMs, AUTO_CONFIRM_MS, MAX_TIMEOUT_RELEASES, type OrderSnapshot } from './parcel-rules';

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
            await this.orders.close(tx, o, 'system', '无人接单超时');
            return { refunded: true, stage: 'closed' as const, order: o };
          }
          if (o.status === 'delivered' && o.issueStatus !== 'open' && o.deliveredAt && +ts - +o.deliveredAt >= AUTO_CONFIRM_MS && hasCurrentDelivery(o)) {
            await this.orders.complete(tx, o, 'system', 'auto-confirm', '送达满24小时无异议自动确认收货');
            return { refunded: false, stage: 'completed' as const, order: o };
          }
          if (o.status === 'accepted' && !o.pickedAt && o.pickupBy && o.pickupBy <= ts) {
            const timeoutCount = await tx.parcelEvent.count({
              where: { orderId: id, kind: 'pickup-timeout-release' },
            });
            if (timeoutCount < MAX_TIMEOUT_RELEASES) {
              await tx.parcelOrder.update({
                where: { id },
                data: {
                  status: 'waiting',
                  runnerId: null,
                  acceptedAt: null,
                  pickupBy: null,
                  acceptBy: new Date(ts.getTime() + acceptWindowMs(o.snapshot as unknown as OrderSnapshot)),
                  codeFailures: 0,
                  codeBlockedUntil: null,
                },
              });
              await event(tx, o, 'system', 'pickup-timeout-release', '原接单人超时未取件，已自动退回抢单大厅');
              return { refunded: false, stage: 'released' as const, order: o };
            }
            await this.orders.close(tx, o, 'system', '多次取件超时，已自动关闭并全额退款');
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
