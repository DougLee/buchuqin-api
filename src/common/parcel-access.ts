import { Prisma } from '@prisma/client';
import type { PrismaService } from '../database/prisma.service';

type ParcelDb = PrismaService | Prisma.TransactionClient;

/** Organization permission and campus enrollment are independent switches, matching nightAccess. */
export async function parcelAccess(db: ParcelDb, campusId?: string | null) {
  const campus = campusId
    ? await db.campus.findUnique({
        where: { id: campusId },
        select: { organizationId: true, parcelEnabled: true },
      })
    : null;
  const org = campus?.organizationId
    ? await db.organization.findUnique({
        where: { id: campus.organizationId },
        select: { parcelEnabled: true, status: true },
      })
    : null;
  const authorized = org?.parcelEnabled === true && org.status === 'active';
  const enrolled = campus?.parcelEnabled === true;
  return { authorized, enrolled, enabled: authorized && enrolled };
}

/** Existing parcel orders/bills remain accessible in admin after either switch is disabled. */
export async function hasCampusParcelHistory(db: ParcelDb, campusId?: string | null) {
  if (!campusId) return false;
  const [order, bill] = await Promise.all([
    db.parcelOrder.findFirst({ where: { campusId }, select: { id: true } }),
    db.parcelBill.findFirst({ where: { campusId }, select: { id: true } }),
  ]);
  return !!(order || bill);
}

/** Keep ParcelConfig.platform.enabled aligned when campus/org switches toggle. */
export async function syncParcelPlatformEnabled(tx: Prisma.TransactionClient, campusIds: string[], enabled: boolean) {
  for (const campusId of campusIds) {
    const existing = await tx.parcelConfig.findUnique({ where: { campusId } });
    const prevPlatform = (existing?.platform && typeof existing.platform === 'object' ? existing.platform : {}) as Record<string, unknown>;
    const nextPlatform = {
      campusCouponBps: 7000,
      platformCouponBps: 3000,
      ...prevPlatform,
      enabled,
    };
    const prevSettings = (existing?.settings && typeof existing.settings === 'object' ? existing.settings : { open: true, limit: 5, stations: [], prices: {} }) as Record<string, unknown>;
    await tx.parcelConfig.upsert({
      where: { campusId },
      create: { campusId, settings: prevSettings as Prisma.InputJsonValue, platform: nextPlatform as Prisma.InputJsonValue },
      update: { platform: nextPlatform as Prisma.InputJsonValue },
    });
    if (!enabled) {
      await tx.parcelOrder.updateMany({
        where: { campusId, status: 'pending_payment' },
        data: { status: 'closed', closedAt: new Date() },
      });
    }
  }
}
