import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import {
  Platform,
  Settings,
  DEFAULT_TIPS,
  DEFAULT_SPLIT,
  normalizeSettings,
  resolveSplitRules,
  platformOf,
  settingsOf,
  requireThat,
  validateConfig,
  stationHours,
  sizes,
  modes,
  Size,
  Mode,
  computeSplit,
} from './parcel-rules';

export type Tx = Prisma.TransactionClient;
export async function lockKey(tx: Tx, key: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'parcel:' + key},0))`;
}
@Injectable()
export class ParcelConfigService {
  constructor(readonly db: PrismaService) {}
  async admin(campusId: string, platformEditable: boolean) {
    const [row, buildings] = await Promise.all([
      this.db.parcelConfig.findUnique({ where: { campusId } }),
      this.db.building.findMany({
        where: { campusId, status: 'active' },
        select: { id: true, name: true },
      }),
    ]);
    return {
      campusId,
      settings: settingsOf(row),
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
      ),
      platform = {
        ...(kind === 'platform' ? (value as Platform) : platformOf(old)),
      };
    if (platform.enabled == null) platform.enabled = false;
    if (
      platform.campusCouponBps == null &&
      platform.platformCouponBps == null
    ) {
      platform.campusCouponBps = 7000;
      platform.platformCouponBps = 3000;
    }
    if (
      !platform.defaultSplit &&
      (!platform.splits || Object.keys(platform.splits).length === 0)
    ) {
      platform.defaultSplit = { ...DEFAULT_SPLIT };
    }
    const buildings = await tx.building.findMany({
      where: { campusId, status: 'active' },
      select: { id: true },
    });
    validateConfig(settings, platform, new Set(buildings.map((b) => b.id)));
    return tx.parcelConfig.upsert({
      where: { campusId },
      create: {
        campusId,
        settings,
        platform,
      },
      update: { [kind]: kind === 'settings' ? settings : platform },
    });
  }
  async entry(userId: string, campusId: string) {
    const [row, user, runner, binding, buildings] = await Promise.all([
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
      this.db.parcelBinding.findUnique({
        where: { campusId_userId: { campusId, userId } },
      }),
      this.db.building.findMany({
        where: { campusId, status: 'active' },
        select: { id: true, name: true },
      }),
    ]);
    const s = settingsOf(row),
      p = platformOf(row),
      enabled = p.enabled === true;
    const stations = enabled
        ? s.stations
            .filter((st) => st.enabled)
            .map((st) => ({
              id: st.id,
              name: st.name,
              needName: !!st.needName,
              needPhone: !!st.needPhone,
              open: stationHours(s, st).open,
            }))
        : [];
    const savedBuildings = new Map((s.buildings ?? []).map((b) => [b.id, b]));
    const choices = enabled
      ? buildings.map((b) => {
          const saved = savedBuildings.get(b.id);
          return {
            id: b.id,
            name: b.name,
            downstairs: true,
            room: true,
            point: saved?.point || '楼下门口',
            freeAccess: true,
            requirement: saved?.requirement || '',
          };
        })
      : [];
    return {
      enabled,
      open: enabled && s.open !== false && stations.some((x) => x.open),
      service: {
        stations,
        buildings: choices,
        prices: enabled ? s.prices : {},
        tips: enabled
          ? s.tips?.length
            ? s.tips
            : [...DEFAULT_TIPS]
          : [],
        openAt: s.openAt || undefined,
        closeAt: s.closeAt || undefined,
      },
      verified:
        !!user?.phoneVerifiedAt &&
        user.phoneVerificationSource === 'wechat' &&
        user.verifiedPhone === user.phone,
      agreed: !!runner?.agreedAt,
      boundBuildingId: binding?.buildingId ?? null,
    };
  }
  async quote(tx: Tx, campusId: string, body: Record<string, unknown>) {
    const row = await tx.parcelConfig.findUnique({ where: { campusId } });
    const s = settingsOf(row),
      p = platformOf(row);
    requireThat(p.enabled, '当前校区未开启快递代拿');
    const size = body.size as Size,
      mode = body.mode as Mode;
    requireThat(
      sizes.includes(size) && modes.includes(mode),
      '请选择包裹大小和配送方式',
    );
    const st = s.stations.find((x) => x.enabled && x.id === body.stationId);
    requireThat(st && typeof body.buildingId === 'string' && body.buildingId, '站点或楼栋不可用');
    const live = await tx.building.findFirst({
      where: { id: body.buildingId, campusId, status: 'active' },
      select: { id: true, name: true },
    });
    if (!live) throw new BadRequestException('楼栋不存在或已停用');
    const savedBuilding = (s.buildings ?? []).find((x) => x.id === live.id);
    const b = {
      id: live.id,
      downstairs: true,
      room: true,
      point: savedBuilding?.point || '楼下门口',
      freeAccess: true,
      requirement: savedBuilding?.requirement || '',
    };
    const hours = stationHours(s, st);
    requireThat(hours.open, '当前时段暂不接新单');
    const fee = s.prices[size][mode],
      downstairsFee = s.prices[size].downstairs;
    const split = computeSplit(fee, resolveSplitRules(p, st.id, size, mode));
    return {
      st,
      b,
      name: live.name,
      size,
      mode,
      fee,
      hours,
      snapshot: {
        split,
        originalSplit: split,
        downstairsSplit: computeSplit(
          downstairsFee,
          resolveSplitRules(p, st.id, size, 'downstairs'),
        ),
        downstairsFee,
        stationPayee: st.payee || st.name,
        campusCouponBps: p.campusCouponBps ?? 7000,
        platformCouponBps: p.platformCouponBps ?? 3000,
        pickupMinutes: s.pickupMinutes ?? 45,
        stationCloseAt: hours.stationStop
          ? hours.stationStop.toISOString()
          : null,
        originalFee: fee,
        originalMode: mode,
        originalPoint: b.point || '楼下门口',
        tips: s.tips?.length ? s.tips : [...DEFAULT_TIPS],
      },
    };
  }
}
