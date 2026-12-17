import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../database/prisma.service';
import { TtlCache } from './ttl-cache';

type CampusDb = PrismaService | Prisma.TransactionClient;

export interface CampusAccessContext {
  organizationId: string | null;
  marketingEnabled: boolean;
  staffDelivery: boolean;
  nightAccess: {
    authorized: boolean;
    enrolled: boolean;
    enabled: boolean;
  };
  parcelAccess: {
    authorized: boolean;
    enrolled: boolean;
    enabled: boolean;
  };
}

const DEFAULT_CONTEXT: CampusAccessContext = {
  organizationId: null,
  marketingEnabled: true,
  staffDelivery: false,
  nightAccess: { authorized: false, enrolled: false, enabled: false },
  parcelAccess: { authorized: false, enrolled: false, enabled: false },
};

const CAMPUS_CTX_TTL_MS = 15_000;
const campusContextCache = new TtlCache<CampusAccessContext>(500);

function allowlist(
  value: Prisma.JsonValue | null | undefined,
): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((x) => typeof x === 'string') ? value : null;
}

/** 仅在非 test 环境且传入根 PrismaService（非事务客户端）时启用短 TTL 缓存。 */
function shouldUseCache(db: CampusDb): boolean {
  if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID)
    return false;
  return typeof (db as PrismaService).$transaction === 'function';
}

async function loadCampusContext(
  db: CampusDb,
  campusId: string,
): Promise<CampusAccessContext> {
  const campus = await db.campus.findUnique({
    where: { id: campusId },
    select: {
      organizationId: true,
      features: true,
      nightEnabled: true,
      parcelEnabled: true,
    },
  });
  const organizationId = campus?.organizationId ?? null;
  const org = organizationId
    ? await db.organization.findUnique({
        where: { id: organizationId },
        select: {
          status: true,
          capabilities: true,
          nightEnabled: true,
          parcelEnabled: true,
          deliveryMode: true,
        },
      })
    : null;

  const orgActive = org?.status === 'active';
  const nightAuthorized = org?.nightEnabled === true && orgActive;
  const nightEnrolled = campus?.nightEnabled === true;
  const parcelAuthorized = org?.parcelEnabled === true && orgActive;
  const parcelEnrolled = campus?.parcelEnabled === true;

  let marketing = true;
  if (organizationId && org) {
    const caps = allowlist(org.capabilities);
    if (caps && !caps.includes('marketing')) {
      marketing = false;
    } else {
      const feats = allowlist(campus?.features);
      if (feats && !feats.includes('marketing')) marketing = false;
    }
  }

  return {
    organizationId,
    marketingEnabled: marketing,
    staffDelivery: org?.deliveryMode === 'staff_delivery',
    nightAccess: {
      authorized: nightAuthorized,
      enrolled: nightEnrolled,
      enabled: nightAuthorized && nightEnrolled,
    },
    parcelAccess: {
      authorized: parcelAuthorized,
      enrolled: parcelEnrolled,
      enabled: parcelAuthorized && parcelEnrolled,
    },
  };
}

/**
 * 统一读取校区+组织能力开关（单次加载、15s 内存 TTL 缓存 + 在途去重）。
 * 消除 /home、夜宵、跑腿、营销等热路径里对 Campus/Organization 的重复串行查询。
 */
export async function getCampusContext(
  db: CampusDb,
  campusId?: string | null,
): Promise<CampusAccessContext> {
  if (!campusId) return DEFAULT_CONTEXT;
  if (!shouldUseCache(db)) return loadCampusContext(db, campusId);
  return campusContextCache.getOrLoad(campusId, CAMPUS_CTX_TTL_MS, () =>
    loadCampusContext(db, campusId),
  );
}

/** 校区配置变更时精确失效。 */
export function invalidateCampusContext(campusId?: string | null): void {
  if (!campusId) campusContextCache.clear();
  else campusContextCache.delete(campusId);
}

/** 组织配置/开关变更时失效该组织下全部校区缓存。 */
export function invalidateOrganizationContext(
  organizationId?: string | null,
): void {
  if (!organizationId) {
    campusContextCache.clear();
    return;
  }
  campusContextCache.deleteWhere(
    (_key, ctx) => ctx.organizationId === organizationId,
  );
}
