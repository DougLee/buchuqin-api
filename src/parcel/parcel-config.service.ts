import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { parcelAccess } from '../common/parcel-access';
import { advisoryLock } from '../common/db-lock';
import {
  DEFAULT_SPLIT,
  MAX_PACKAGES_PER_ORDER,
  Mode,
  type ParcelPackageItem,
  Platform,
  Settings,
  Size,
  computeSplit,
  modes,
  normalizeSettings,
  normalizeStationFields,
  platformOf,
  requireThat,
  resolveSplitRules,
  settingsOf,
  sizes,
  validateConfig,
} from './parcel-rules';

export type Tx = Prisma.TransactionClient;
export async function lockKey(tx: Tx, key: string) {
  await advisoryLock(tx, 'parcel:', key, { extended: true });
}

@Injectable()
export class ParcelConfigService {
  constructor(readonly db: PrismaService) {}

  async admin(campusId: string, platformEditable: boolean) {
    const [row, buildings] = await Promise.all([
      this.db.parcelConfig.findUnique({ where: { campusId } }),
      this.db.building.findMany({
        where: { campusId, status: 'active' },
        select: { id: true, name: true, gender: true },
      }),
    ]);
    const s = normalizeSettings(settingsOf(row));
    const runnerIds = [
      ...new Set(
        (s.dedicatedRunners ?? [])
          .map((r) => r.userId)
          .filter((x): x is string => !!x),
      ),
    ];
    if (runnerIds.length) {
      const users = await this.db.user.findMany({
        where: { id: { in: runnerIds } },
        select: { id: true, nickname: true, phone: true, verifiedPhone: true },
      });
      const userMap = new Map(users.map((u) => [u.id, u]));
      s.dedicatedRunners = (s.dedicatedRunners ?? []).map((r) => {
        const u = r.userId ? userMap.get(r.userId) : undefined;
        return {
          ...r,
          name: u?.nickname?.trim() || r.name || r.phone || r.userId || '',
          phone: u?.verifiedPhone || u?.phone || r.phone || '',
        };
      });
    }
    return {
      campusId,
      settings: s,
      platform: platformOf(row),
      buildings,
      platformEditable,
    };
  }

  async save(
    tx: Tx,
    campusId: string,
    kind: 'settings' | 'platform',
    value: unknown,
  ) {
    requireThat(
      value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        JSON.stringify(value).length < 300000,
      '配置格式错误',
    );
    await lockKey(tx, 'campus:' + campusId);
    const old = await tx.parcelConfig.findUnique({ where: { campusId } });
    const settings = normalizeSettings(
      kind === 'settings' ? (value as Settings) : settingsOf(old),
    );
    if (kind === 'settings' && settings.dedicatedRunners?.length) {
      const resolved: NonNullable<Settings['dedicatedRunners']> = [];
      const seenUserIds = new Set<string>();
      for (const r of settings.dedicatedRunners) {
        const phoneStr = (r.phone || '').trim();
        const uid = (r.userId || '').trim();
        const user = uid
          ? await tx.user.findFirst({
              where: { id: uid, campusId },
              select: {
                id: true,
                nickname: true,
                phone: true,
                verifiedPhone: true,
              },
            })
          : phoneStr
            ? await tx.user.findFirst({
                where: {
                  campusId,
                  OR: [{ phone: phoneStr }, { verifiedPhone: phoneStr }],
                },
                select: {
                  id: true,
                  nickname: true,
                  phone: true,
                  verifiedPhone: true,
                },
              })
            : null;
        requireThat(
          user,
          `专职跑腿账号「${phoneStr || uid}」在本校区未找到，请确认该人员已登录本校区小程序并绑定手机号`,
        );
        if (seenUserIds.has(user.id)) continue;
        seenUserIds.add(user.id);
        resolved.push({
          userId: user.id,
          name: user.nickname?.trim() || phoneStr || user.id,
          phone: user.verifiedPhone || user.phone || phoneStr,
          gender: r.gender === 'male' || r.gender === 'female' ? r.gender : '',
          enabled: r.enabled !== false,
          buildingIds: r.buildingIds ?? [],
        });
      }
      settings.dedicatedRunners = resolved;
    }
    const rawP = (
      kind === 'platform' ? value : platformOf(old)
    ) as Partial<Platform>;
    const platform: Platform = {
      ...rawP,
      enabled: rawP.enabled ?? false,
      campusCouponBps: rawP.campusCouponBps ?? 7000,
      platformCouponBps: rawP.platformCouponBps ?? 3000,
      defaultSplit: rawP.defaultSplit ?? { ...DEFAULT_SPLIT },
    };
    validateConfig(settings, platform);
    return tx.parcelConfig.upsert({
      where: { campusId },
      create: { campusId, settings, platform },
      update: { [kind]: kind === 'settings' ? settings : platform },
    });
  }

  private async isEnabled(tx: Tx, campusId: string, p: Platform) {
    const campus = await tx.campus.findUnique({
      where: { id: campusId },
      select: { organizationId: true, parcelEnabled: true },
    });
    if (campus?.organizationId) {
      return (await parcelAccess(tx, campusId)).enabled;
    }
    return p.enabled === true;
  }

  async entry(userId: string, campusId: string) {
    const [row, user, runner, buildings] = await Promise.all([
      this.db.parcelConfig.findUnique({ where: { campusId } }),
      this.db.user.findUnique({
        where: { id: userId },
        select: {
          verifiedPhone: true,
          phone: true,
          phoneVerifiedAt: true,
          phoneVerificationSource: true,
        },
      }),
      this.db.parcelRunner.findUnique({ where: { userId } }),
      this.db.building.findMany({
        where: { campusId, status: 'active' },
        select: { id: true, name: true },
      }),
    ]);
    const s = settingsOf(row);
    const p = platformOf(row);
    const enabled = await this.isEnabled(this.db, campusId, p);
    const stations = enabled
      ? (s.stations ?? [])
          .filter((st) => st.enabled)
          .map((st) => ({
            id: st.id,
            name: st.name,
            fields: normalizeStationFields(st),
            open: s.open !== false,
          }))
      : [];
    const saved = new Map((s.buildings ?? []).map((b) => [b.id, b]));
    const choices = enabled
      ? buildings.map((b) => ({
          id: b.id,
          name: b.name,
          downstairs: true,
          room: true,
          point: saved.get(b.id)?.point || '楼下门口',
          requirement: saved.get(b.id)?.requirement || '',
        }))
      : [];
    let waitingCount = 0;
    let maxReward = 0;
    if (enabled && this.db.parcelOrder) {
      const agg = await this.db.parcelOrder.aggregate({
        where: {
          campusId,
          buyerId: { not: userId },
          status: 'waiting',
          acceptBy: { gt: new Date() },
        },
        _count: { _all: true },
        _max: { reward: true },
      });
      waitingCount = agg._count._all;
      maxReward = agg._max.reward ?? 0;
    }
    return {
      enabled,
      open: enabled && s.open !== false && stations.length > 0,
      waitingCount,
      maxReward,
      service: {
        stations,
        buildings: choices,
        prices: enabled ? s.prices : {},
        urgentFee: enabled ? Math.max(0, Math.round(s.urgentFee ?? 0)) : 0,
      },
      verified:
        !!user?.phoneVerifiedAt &&
        user.phoneVerificationSource === 'wechat' &&
        user.verifiedPhone === user.phone,
      agreed: !!runner?.agreedAt,
    };
  }

  async quote(tx: Tx, campusId: string, body: Record<string, unknown>) {
    const row = await tx.parcelConfig.findUnique({ where: { campusId } });
    const s = settingsOf(row);
    const p = platformOf(row);
    requireThat(
      await this.isEnabled(tx, campusId, p),
      '当前校区未开启跑腿服务',
    );
    requireThat(s.open !== false, '当前暂未营业');
    const mode = body.mode as Mode;
    requireThat(modes.includes(mode), '请选择配送方式');
    const rawItems = Array.isArray(body.items) ? body.items : null;
    const itemSpecs: Array<{
      size: Size;
      code: string;
      screenshotId?: string;
    }> = [];
    if (rawItems && rawItems.length > 0) {
      requireThat(
        rawItems.length <= MAX_PACKAGES_PER_ORDER,
        `每单最多支持 ${MAX_PACKAGES_PER_ORDER} 个取件码`,
      );
      for (const raw of rawItems) {
        const entry =
          raw && typeof raw === 'object'
            ? (raw as Record<string, unknown>)
            : {};
        const itemSize = entry.size as Size;
        requireThat(sizes.includes(itemSize), '请为每个包裹选择规格');
        const itemCode =
          typeof entry.code === 'string' ? entry.code.trim().slice(0, 80) : '';
        const itemShot =
          typeof entry.screenshotId === 'string'
            ? entry.screenshotId.trim().slice(0, 120)
            : '';
        itemSpecs.push({
          size: itemSize,
          code: itemCode,
          ...(itemShot ? { screenshotId: itemShot } : {}),
        });
      }
    } else {
      const size = body.size as Size;
      requireThat(sizes.includes(size), '请选择包裹大小和配送方式');
      itemSpecs.push({
        size,
        code:
          typeof body.pickupCode === 'string'
            ? body.pickupCode.trim().slice(0, 80)
            : '',
      });
    }
    const st = (s.stations ?? []).find(
      (x) => x.enabled && x.id === body.stationId,
    );
    requireThat(
      st && typeof body.buildingId === 'string' && body.buildingId,
      '站点或楼栋不可用',
    );
    const live = await tx.building.findFirst({
      where: { id: body.buildingId, campusId, status: 'active' },
      select: { id: true, name: true },
    });
    if (!live) throw new BadRequestException('楼栋不存在或已停用');
    const saved = (s.buildings ?? []).find((x) => x.id === live.id);
    const point = saved?.point || '楼下门口';
    const requirement = saved?.requirement || '';
    const packages: ParcelPackageItem[] = itemSpecs.map((it) => ({
      code: it.code,
      size: it.size,
      fee: s.prices[it.size][mode],
      ...(it.screenshotId ? { screenshotId: it.screenshotId } : {}),
    }));
    const fee = packages.reduce((sum, it) => sum + it.fee, 0);
    const configuredUrgentFee = Math.max(0, Math.round(s.urgentFee ?? 0));
    const urgent = body.urgent === true && configuredUrgentFee > 0;
    const urgentFee = urgent ? configuredUrgentFee : 0;
    const sizeRank: Record<Size, number> = { small: 1, medium: 2, large: 3 };
    const primarySize = packages.reduce<Size>(
      (best, it) => (sizeRank[it.size] > sizeRank[best] ? it.size : best),
      packages[0].size,
    );
    const split = computeSplit(fee, resolveSplitRules(p));
    return {
      st,
      b: { id: live.id, point, requirement },
      name: live.name,
      size: primarySize,
      mode,
      fee,
      urgent,
      urgentFee,
      packages,
      snapshot: {
        split,
        stationPayee: st.payee || st.name,
        campusCouponBps: p.campusCouponBps ?? 7000,
        platformCouponBps: p.platformCouponBps ?? 3000,
        acceptMinutes: s.acceptMinutes ?? 60,
        pickupMinutes: s.pickupMinutes ?? 45,
        buyerInterventionMinutes: s.buyerInterventionMinutes ?? 30,
        originalFee: fee,
        originalMode: mode,
        originalDiscount: 0,
        originalPoint: point,
        urgent,
        urgentFee,
        packages,
      },
    };
  }
}
