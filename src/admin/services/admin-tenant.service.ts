import { nightAccess, closeNightStores } from '../../common/night-access';
import { syncParcelPlatformEnabled } from '../../common/parcel-access';
import {
  invalidateCampusContext,
  invalidateOrganizationContext,
} from '../../common/campus-context';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { hash } from 'bcryptjs';
import { maskIdCard } from '../../common/sensitive';
import { presignCosUrl } from '../../files/cos-presign';
import type {
  CreateCampusDto,
  CreateOrganizationDto,
  OrganizationBootstrapDto,
  UpdateOrganizationDto,
  UpdateCampusDto,
  UpdateRecruitApplicationDto,
  CreateSlotDto,
  UpdateSlotDto,
  CreateNoticeDto,
  UpdateNoticeDto,
} from '../dto';
import { OFFICIAL_CAMPUS_ID } from '../../common/campus';
import { AdminSharedContext } from './admin-shared';

export class AdminTenantService {
  constructor(private readonly shared: AdminSharedContext) {}

  private get db() {
    return this.shared.db;
  }

  private num(x: unknown) {
    return this.shared.num(x);
  }

  private operatorNames(ids: string[]) {
    return this.shared.operatorNames(ids);
  }

  private audit(
    operator: string,
    action: string,
    entityType: string,
    entityId: string,
    before: unknown,
    after: unknown,
    campusId: string,
    required = false,
  ) {
    return this.shared.audit(
      operator,
      action,
      entityType,
      entityId,
      before,
      after,
      campusId,
      required,
    );
  }

  async campuses(campusId?: string, organizationId?: string) {
    // status=official 是官方商品库伪校区（IKAJSM），不出现在校区列表
    const xs = await this.db.campus.findMany({
      where: {
        status: { not: 'official' },
        ...(organizationId ? { organizationId } : {}),
        ...(campusId !== undefined ? { id: campusId } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!xs.length) return [];
    const campusIds = xs.map((x) => x.id);
    const orgIds = [
      ...new Set(
        xs
          .map((x) => x.organizationId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    // 批量聚合替代每校区 7 次 N+1 查询
    const [orgs, buildings, roomGroups, userGroups] = await Promise.all([
      orgIds.length
        ? this.db.organization.findMany({
            where: { id: { in: orgIds } },
            select: {
              id: true,
              status: true,
              nightEnabled: true,
              parcelEnabled: true,
            },
          })
        : Promise.resolve([]),
      this.db.building.findMany({
        where: { campusId: { in: campusIds } },
        select: { id: true, campusId: true },
      }),
      this.db.room.groupBy({
        by: ['buildingId'],
        where: { building: { campusId: { in: campusIds } } },
        _count: { _all: true },
      }),
      this.db.user.groupBy({
        by: ['campusId'],
        where: { campusId: { in: campusIds } },
        _count: { _all: true },
      }),
    ]);
    const orgMap = new Map(orgs.map((o) => [o.id, o]));
    const buildingCountByCampus = new Map<string, number>();
    const buildingToCampus = new Map<string, string>();
    for (const b of buildings) {
      buildingToCampus.set(b.id, b.campusId);
      buildingCountByCampus.set(
        b.campusId,
        (buildingCountByCampus.get(b.campusId) ?? 0) + 1,
      );
    }
    const roomCountByCampus = new Map<string, number>();
    for (const rg of roomGroups) {
      const cId = buildingToCampus.get(rg.buildingId);
      if (cId)
        roomCountByCampus.set(
          cId,
          (roomCountByCampus.get(cId) ?? 0) + rg._count._all,
        );
    }
    const userCountByCampus = new Map(
      userGroups.map((u) => [u.campusId, u._count._all]),
    );
    return xs.map((x) => {
      const org = x.organizationId ? orgMap.get(x.organizationId) : undefined;
      const orgActive = org?.status === 'active';
      const nightAuthorized = org?.nightEnabled === true && orgActive;
      const nightEnrolled = x.nightEnabled === true;
      const parcelAuthorized = org?.parcelEnabled === true && orgActive;
      const parcelEnrolled = x.parcelEnabled === true;
      return {
        ...x,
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
        buildings: buildingCountByCampus.get(x.id) ?? 0,
        rooms: roomCountByCampus.get(x.id) ?? 0,
        users: userCountByCampus.get(x.id) ?? 0,
      };
    });
  }

  /* ---------- 多租户组织基线（IKKRMM，ADR-0001）：平台视角最小只读端点 ---------- */
  // 本阶段组织 A 单租户运行：端点仅供平台核对归属与聚合，组织维护（建组/
  // 微信配置/开通组织 B）属 IKKRMS；权限为平台级（access-policy 拦校区授予）。

  /** 组织列表：每组织聚合校区数（不含平台伪校区）与用户数（经校区归属汇总）。 */
  async organizations(organizationId?: string) {
    const [orgs, campusRows, userAgg] = await Promise.all([
      this.db.organization.findMany({
        where: organizationId ? { id: organizationId } : {},
        orderBy: { createdAt: 'asc' },
      }),
      // 校区归属快照（organizationId 可空=平台层，不进聚合）
      this.db.campus.findMany({
        where: { organizationId: { not: null }, status: { not: 'official' } },
        select: { id: true, organizationId: true },
      }),
      this.db.user.groupBy({
        by: ['campusId'],
        _count: { _all: true },
      }),
    ]);
    const usersByCampus = new Map(
      userAgg.map((u) => [u.campusId, u._count._all]),
    );
    return orgs.map((o) => {
      const own = campusRows.filter((c) => c.organizationId === o.id);
      return {
        id: o.id,
        name: o.name,
        shortName: o.shortName,
        status: o.status,
        nightEnabled: o.nightEnabled,
        parcelEnabled: o.parcelEnabled,
        createdAt: o.createdAt,
        campusCount: own.length,
        userCount: own.reduce((n, c) => n + (usersByCampus.get(c.id) ?? 0), 0),
        // IKKRMS：列表补微信配置位（编辑抽屉直接用，不必逐行拉详情）
        wxAppId: o.wxAppId,
        // wxPayPublicKey 非敏感回读（2026-10-20 道哥实锤的覆盖 bug）：列表行
        // 缺此字段会让编辑表单回填空串、保存时提交空串=清空公钥——支付回调
        // 验签静默失效。此处必须与 organizationView 同源透出。
        wxPayPublicKey: o.wxPayPublicKey,
        deliveryWxAppId: o.deliveryWxAppId,
        deliveryNotifyTemplateId: o.deliveryNotifyTemplateId,
        mchId: o.mchId,
        serialNo: o.serialNo,
        notifyDomain: o.notifyDomain,
        hasWxSecret: o.wxSecret != null,
        hasDeliveryWxSecret: o.deliveryWxSecret != null,
        hasMchApiV3Key: o.mchApiV3Key != null,
        hasPrivateKey: o.privateKey != null,
        // IKP34J 服务号（组织级路由）：非敏感位透出，Secret 只回布尔
        gzhAppId: o.gzhAppId,
        gzhToken: o.gzhToken,
        gzhTemplateId: o.gzhTemplateId,
        gzhQrcodeUrl: o.gzhQrcodeUrl,
        hasGzhSecret: o.gzhSecret != null,
      };
    });
  }

  /** 组织详情：校区清单 + 聚合；微信敏感凭据只回「已配置」位，不回明文。 */
  async organizationDetail(id: string) {
    const org = await this.db.organization.findUnique({ where: { id } });
    if (!org) throw new BadRequestException(`组织不存在: ${id}`);
    const campuses = await this.db.campus.findMany({
      where: { organizationId: id, status: { not: 'official' } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        shortName: true,
        type: true,
        status: true,
        createdAt: true,
      },
    });
    const userAgg = await this.db.user.groupBy({
      by: ['campusId'],
      _count: { _all: true },
      where: { campusId: { in: campuses.map((c) => c.id) } },
    });
    const userCount = userAgg.reduce((n, u) => n + u._count._all, 0);
    return {
      id: org.id,
      name: org.name,
      shortName: org.shortName,
      status: org.status,
      nightEnabled: org.nightEnabled,
      parcelEnabled: org.parcelEnabled,
      createdAt: org.createdAt,
      // 微信配置（ADR-0001 决策 2 预留）：非敏感位透出，敏感凭据只回布尔
      wxAppId: org.wxAppId,
      deliveryWxAppId: org.deliveryWxAppId,
      deliveryNotifyTemplateId: org.deliveryNotifyTemplateId,
      mchId: org.mchId,
      serialNo: org.serialNo,
      notifyDomain: org.notifyDomain,
      hasWxSecret: org.wxSecret != null,
      hasDeliveryWxSecret: org.deliveryWxSecret != null,
      hasMchApiV3Key: org.mchApiV3Key != null,
      hasPrivateKey: org.privateKey != null,
      // IKP34J 服务号（组织级路由）：非敏感位透出，Secret 只回布尔
      gzhAppId: org.gzhAppId,
      gzhToken: org.gzhToken,
      gzhTemplateId: org.gzhTemplateId,
      gzhQrcodeUrl: org.gzhQrcodeUrl,
      hasGzhSecret: org.gzhSecret != null,
      campuses,
      campusCount: campuses.length,
      userCount,
    };
  }

  /* ---------- 组织 CRUD + 开通（IKKRMS，ADR-0001）：平台端开通组织 B ---------- */
  // 全部写端点超管专属（access-policy isSuperOnlyOperation 拦截）；registry
  // organizations.write 按钮节点仅供权限目录展示与角色编辑，判权不消费。

  /** 组织行 → API 返回（敏感凭据只回布尔，与 organizationDetail 同口径）。 */
  private organizationView(org: {
    id: string;
    name: string;
    shortName: string;
    status: string;
    nightEnabled: boolean;
    parcelEnabled: boolean;
    createdAt: Date;
    wxAppId: string | null;
    deliveryWxAppId: string | null;
    deliveryWxSecret: string | null;
    deliveryNotifyTemplateId: string | null;
    mchId: string | null;
    serialNo: string | null;
    notifyDomain: string | null;
    wxPayPublicKey: string | null;
    gzhAppId: string | null;
    gzhSecret: string | null;
    gzhToken: string | null;
    gzhTemplateId: string | null;
    gzhQrcodeUrl: string | null;
    wxSecret: string | null;
    mchApiV3Key: string | null;
    privateKey: string | null;
  }) {
    return {
      id: org.id,
      name: org.name,
      shortName: org.shortName,
      status: org.status,
      nightEnabled: org.nightEnabled,
      parcelEnabled: org.parcelEnabled,
      createdAt: org.createdAt,
      wxAppId: org.wxAppId,
      deliveryWxAppId: org.deliveryWxAppId,
      deliveryNotifyTemplateId: org.deliveryNotifyTemplateId,
      mchId: org.mchId,
      serialNo: org.serialNo,
      notifyDomain: org.notifyDomain,
      // 微信支付公钥非敏感（公钥本就是对外信任锚），回读供编辑表单回显
      wxPayPublicKey: org.wxPayPublicKey,
      // IKP34J 服务号（组织级路由）：非敏感位透出，Secret 只回布尔
      gzhAppId: org.gzhAppId,
      gzhToken: org.gzhToken,
      gzhTemplateId: org.gzhTemplateId,
      gzhQrcodeUrl: org.gzhQrcodeUrl,
      hasWxSecret: org.wxSecret != null,
      hasDeliveryWxSecret: org.deliveryWxSecret != null,
      hasMchApiV3Key: org.mchApiV3Key != null,
      hasPrivateKey: org.privateKey != null,
      hasGzhSecret: org.gzhSecret != null,
    };
  }

  /**
   * 组织唯一性查重（name/shortName/wxAppId）。ADR 决策（IKKRMS 钉死）：
   * wxAppId 一经登记，AppID→组织映射即生效（IKKRMO resolveOrganizationByAppId
   * 命中即把该小程序的登录/注册/切校区限定进本组织校区集合）——登记与换绑
   * 两个入口都必须查重，否则两个组织挂同一 AppID 时映射不确定（findFirst
   * 谁先命中算谁）。组织 A 现状 wxAppId=NULL 不参与比较（NULL≠NULL）。
   */
  private async assertOrganizationUnique(
    checks: Array<{
      field: 'name' | 'shortName' | 'wxAppId' | 'deliveryWxAppId';
      label: string;
      value?: string | null;
    }>,
    excludeId?: string,
  ) {
    for (const c of checks) {
      const v = c.value?.trim();
      if (!v) continue;
      const appIdField = c.field === 'wxAppId' || c.field === 'deliveryWxAppId';
      const hit = await this.db.organization.findFirst({
        where: {
          ...(appIdField
            ? { OR: [{ wxAppId: v }, { deliveryWxAppId: v }] }
            : { [c.field]: v }),
          ...(excludeId ? { id: { not: excludeId } } : {}),
        },
        select: { id: true },
      });
      if (hit)
        throw new BadRequestException(`${c.label} 已被其他组织登记: ${v}`);
    }
  }

  /** 组织新增（超管）：name/shortName/wxAppId 必填唯一；微信凭据可随后补。 */
  async createOrganization(body: CreateOrganizationDto, operator: string) {
    if (
      body.deliveryWxAppId?.trim() &&
      body.deliveryWxAppId.trim() === body.wxAppId.trim()
    )
      throw new BadRequestException('用户端与履约端不能登记相同 AppID');
    await this.assertOrganizationUnique([
      { field: 'name', label: '组织名称', value: body.name },
      { field: 'shortName', label: '组织简称', value: body.shortName },
      { field: 'wxAppId', label: '小程序 AppID', value: body.wxAppId },
      {
        field: 'deliveryWxAppId',
        label: '履约端 AppID',
        value: body.deliveryWxAppId,
      },
    ]);
    const org = await this.db.organization.create({
      data: {
        name: body.name.trim(),
        nightEnabled: body.nightEnabled ?? false,
        parcelEnabled: body.parcelEnabled ?? false,
        shortName: body.shortName.trim(),
        wxAppId: body.wxAppId.trim(),
        ...(body.wxSecret ? { wxSecret: body.wxSecret } : {}),
        ...(body.deliveryWxAppId
          ? { deliveryWxAppId: body.deliveryWxAppId.trim() }
          : {}),
        ...(body.deliveryWxSecret
          ? { deliveryWxSecret: body.deliveryWxSecret }
          : {}),
        ...(body.deliveryNotifyTemplateId
          ? {
              deliveryNotifyTemplateId: body.deliveryNotifyTemplateId.trim(),
            }
          : {}),
        ...(body.mchId ? { mchId: body.mchId } : {}),
        ...(body.mchApiV3Key ? { mchApiV3Key: body.mchApiV3Key } : {}),
        ...(body.serialNo ? { serialNo: body.serialNo } : {}),
        ...(body.privateKey ? { privateKey: body.privateKey } : {}),
        ...(body.notifyDomain
          ? { notifyDomain: body.notifyDomain.trim() }
          : {}),
        // IKP34J 服务号（组织级路由）：Secret 只写不回读，其余随组织行落库
        ...(body.gzhAppId ? { gzhAppId: body.gzhAppId.trim() } : {}),
        ...(body.gzhSecret ? { gzhSecret: body.gzhSecret } : {}),
        ...(body.gzhToken ? { gzhToken: body.gzhToken.trim() } : {}),
        ...(body.gzhTemplateId
          ? { gzhTemplateId: body.gzhTemplateId.trim() }
          : {}),
        ...(body.gzhQrcodeUrl
          ? { gzhQrcodeUrl: body.gzhQrcodeUrl.trim() }
          : {}),
      },
    });
    await this.audit(
      operator,
      'organization.create',
      'organization',
      org.id,
      null,
      // 审计同样只留敏感字段布尔位（同改密 passwordReset 口径）
      {
        name: org.name,
        shortName: org.shortName,
        wxAppId: org.wxAppId,
        wxSecretConfigured: org.wxSecret != null,
        deliveryWxAppId: org.deliveryWxAppId,
        deliveryWxSecretConfigured: org.deliveryWxSecret != null,
        mchId: org.mchId,
      },
      '',
    );
    return this.organizationView(org);
  }

  /**
   * 组织编辑（超管；含微信配置更新）。合并语义：未传不动；wxSecret/
   * mchApiV3Key/privateKey 等只写不回读字段显式 null=清除、空串视同清除；
   * wxAppId 换绑唯一性强校验（见 assertOrganizationUnique ADR 注释）。
   */
  async updateOrganization(
    id: string,
    body: UpdateOrganizationDto,
    operator: string,
  ) {
    const before = await this.db.organization.findUnique({ where: { id } });
    if (!before) throw new BadRequestException(`组织不存在: ${id}`);
    const nextUserAppId =
      body.wxAppId === undefined
        ? before.wxAppId
        : body.wxAppId?.trim() || null;
    const nextDeliveryAppId =
      body.deliveryWxAppId === undefined
        ? before.deliveryWxAppId
        : body.deliveryWxAppId?.trim() || null;
    if (nextUserAppId && nextUserAppId === nextDeliveryAppId)
      throw new BadRequestException('用户端与履约端不能登记相同 AppID');
    await this.assertOrganizationUnique(
      [
        { field: 'name', label: '组织名称', value: body.name },
        { field: 'shortName', label: '组织简称', value: body.shortName },
        { field: 'wxAppId', label: '小程序 AppID', value: body.wxAppId },
        {
          field: 'deliveryWxAppId',
          label: '履约端 AppID',
          value: body.deliveryWxAppId,
        },
      ],
      id,
    );
    const after = await this.db.$transaction(async (tx) => {
      const updated = await tx.organization.update({
        where: { id },
        data: {
          ...(body.nightEnabled !== undefined
            ? { nightEnabled: body.nightEnabled }
            : {}),
          ...(body.parcelEnabled !== undefined
            ? { parcelEnabled: body.parcelEnabled }
            : {}),
          ...(body.name !== undefined ? { name: body.name.trim() } : {}),
          ...(body.shortName !== undefined
            ? { shortName: body.shortName.trim() }
            : {}),
          ...(body.wxAppId !== undefined
            ? { wxAppId: body.wxAppId?.trim() || null }
            : {}),
          ...(body.wxSecret !== undefined
            ? { wxSecret: body.wxSecret || null }
            : {}),
          ...(body.deliveryWxAppId !== undefined
            ? { deliveryWxAppId: body.deliveryWxAppId?.trim() || null }
            : {}),
          ...(body.deliveryWxSecret !== undefined
            ? { deliveryWxSecret: body.deliveryWxSecret || null }
            : {}),
          ...(body.deliveryNotifyTemplateId !== undefined
            ? {
                deliveryNotifyTemplateId:
                  body.deliveryNotifyTemplateId?.trim() || null,
              }
            : {}),
          ...(body.mchId !== undefined ? { mchId: body.mchId || null } : {}),
          ...(body.mchApiV3Key !== undefined
            ? { mchApiV3Key: body.mchApiV3Key || null }
            : {}),
          ...(body.serialNo !== undefined
            ? { serialNo: body.serialNo || null }
            : {}),
          ...(body.privateKey !== undefined
            ? { privateKey: body.privateKey || null }
            : {}),
          ...(body.notifyDomain !== undefined
            ? { notifyDomain: body.notifyDomain?.trim() || null }
            : {}),
          // 微信支付公钥（非敏感，空串=清除）：2024+ 新商户回调验签信任锚
          ...(body.wxPayPublicKey !== undefined
            ? { wxPayPublicKey: body.wxPayPublicKey?.trim() || null }
            : {}),
          // IKP34J 服务号：Secret 同 wxSecret 口径（显式 null=清除），其余非敏感
          ...(body.gzhAppId !== undefined
            ? { gzhAppId: body.gzhAppId?.trim() || null }
            : {}),
          ...(body.gzhSecret !== undefined
            ? { gzhSecret: body.gzhSecret || null }
            : {}),
          ...(body.gzhToken !== undefined
            ? { gzhToken: body.gzhToken?.trim() || null }
            : {}),
          ...(body.gzhTemplateId !== undefined
            ? { gzhTemplateId: body.gzhTemplateId?.trim() || null }
            : {}),
          ...(body.gzhQrcodeUrl !== undefined
            ? { gzhQrcodeUrl: body.gzhQrcodeUrl?.trim() || null }
            : {}),
        },
      });
      if (
        body.nightEnabled !== undefined &&
        body.nightEnabled !== before.nightEnabled
      ) {
        const campuses = await tx.campus.findMany({
          where: { organizationId: id },
          select: { id: true },
        });
        await tx.campus.updateMany({
          where: { organizationId: id },
          data: { nightEnabled: false },
        });
        await closeNightStores(
          tx,
          campuses.map((c) => c.id),
        );
      }
      if (
        body.parcelEnabled !== undefined &&
        body.parcelEnabled !== before.parcelEnabled &&
        !body.parcelEnabled
      ) {
        const campuses = await tx.campus.findMany({
          where: { organizationId: id },
          select: { id: true },
        });
        await tx.campus.updateMany({
          where: { organizationId: id },
          data: { parcelEnabled: false },
        });
        await syncParcelPlatformEnabled(
          tx,
          campuses.map((c) => c.id),
          false,
        );
      }
      return updated;
    });
    await this.audit(
      operator,
      'organization.update',
      'organization',
      id,
      this.organizationAuditView(before),
      this.organizationAuditView(after),
      '',
    );
    invalidateOrganizationContext(id);
    return this.organizationView(after);
  }

  /** 审计快照（非敏感字段透出，敏感凭据只留布尔位）。 */
  private organizationAuditView(org: {
    nightEnabled: boolean;
    parcelEnabled: boolean;
    name: string;
    shortName: string;
    wxAppId: string | null;
    deliveryWxAppId: string | null;
    deliveryWxSecret: string | null;
    deliveryNotifyTemplateId: string | null;
    mchId: string | null;
    serialNo: string | null;
    notifyDomain: string | null;
    gzhAppId: string | null;
    gzhSecret: string | null;
    gzhToken: string | null;
    gzhTemplateId: string | null;
    gzhQrcodeUrl: string | null;
    wxSecret: string | null;
    mchApiV3Key: string | null;
    privateKey: string | null;
  }) {
    return {
      name: org.name,
      nightEnabled: org.nightEnabled,
      parcelEnabled: org.parcelEnabled,
      shortName: org.shortName,
      wxAppId: org.wxAppId,
      deliveryWxAppId: org.deliveryWxAppId,
      deliveryNotifyTemplateId: org.deliveryNotifyTemplateId,
      mchId: org.mchId,
      serialNo: org.serialNo,
      notifyDomain: org.notifyDomain,
      gzhAppId: org.gzhAppId,
      gzhToken: org.gzhToken,
      gzhTemplateId: org.gzhTemplateId,
      gzhQrcodeUrl: org.gzhQrcodeUrl,
      hasWxSecret: org.wxSecret != null,
      hasDeliveryWxSecret: org.deliveryWxSecret != null,
      hasMchApiV3Key: org.mchApiV3Key != null,
      hasPrivateKey: org.privateKey != null,
      hasGzhSecret: org.gzhSecret != null,
    };
  }

  /** 组织启停（超管）。停用后组织校区/账号的联动处置属 IKKRMP，本阶段不消费。 */
  async setOrganizationStatus(
    id: string,
    status: 'active' | 'disabled',
    operator: string,
  ) {
    const before = await this.db.organization.findUnique({ where: { id } });
    if (!before) throw new BadRequestException(`组织不存在: ${id}`);
    const after = await this.db.$transaction(async (tx) => {
      const updated = await tx.organization.update({
        where: { id },
        data: { status },
      });
      if (status === 'disabled') {
        const campuses = await tx.campus.findMany({
          where: { organizationId: id },
          select: { id: true },
        });
        await tx.campus.updateMany({
          where: { organizationId: id },
          data: { nightEnabled: false, parcelEnabled: false },
        });
        await closeNightStores(
          tx,
          campuses.map((c) => c.id),
        );
        await syncParcelPlatformEnabled(
          tx,
          campuses.map((c) => c.id),
          false,
        );
      }
      return updated;
    });
    await this.audit(
      operator,
      'organization.status',
      'organization',
      id,
      { status: before.status },
      { status },
      '',
    );
    invalidateOrganizationContext(id);
    return this.organizationView(after);
  }

  /**
   * 开通组织一条龙（IKKRMS，超管）：组织管理员账号 + 首个校区一次提交。
   * - 管理员：orgLevel='org' + organizationId 绑定（IKKRMP 数据边界源头），
   *   默认绑 org-admin 预设角色（IKKRMQ：平台级授权+org 级收口），运营
   *   落点 campusId=本组织首个校区；
   * - 校区：organizationId 归属 + 官方库模板类别集初始化（同 IKAJSL 建校区）；
   * - 幂等：已有管理员或校区时返回现状不重复建（部分开通可续开——两段各自
   *   判存在，重复提交零副作用）。
   */
  async bootstrapOrganization(
    id: string,
    body: OrganizationBootstrapDto,
    operator: string,
  ) {
    const org = await this.db.organization.findUnique({ where: { id } });
    if (!org) throw new BadRequestException(`组织不存在: ${id}`);
    if (org.status !== 'active')
      throw new BadRequestException('组织已停用，请先启用再开通');
    // 幂等现状：管理员=orgLevel='org' 且固定本组织的最早账号（停用也算已建，
    // 不静默另建二号管理员）；校区=本组织最早非官方库校区
    let admin = await this.db.adminAccount.findFirst({
      where: { orgLevel: 'org', organizationId: id },
      orderBy: { createdAt: 'asc' },
    });
    let campus = await this.db.campus.findFirst({
      where: { organizationId: id, status: { not: 'official' } },
      orderBy: { createdAt: 'asc' },
    });
    let adminCreated = false;
    let campusCreated = false;
    if (!campus) {
      campus = await this.createCampusWithTemplates(
        {
          name: body.campusName,
          shortName: body.campusShortName,
          warehouseName: body.campusWarehouseName,
        },
        operator,
        id,
      );
      campusCreated = true;
    }
    if (!admin) {
      // org-admin 预设角色（启动同步登记）：缺失/停用时明确报错而非静默裸建
      const role = await this.db.adminRole.findUnique({
        where: { code: 'org-admin' },
      });
      if (!role || role.status !== 'active')
        throw new BadRequestException(
          '预设角色 org-admin 缺失或已停用，无法开通组织管理员（重启服务触发启动同步可恢复）',
        );
      if (
        await this.db.adminAccount.findUnique({
          where: { username: body.adminUsername },
          select: { id: true },
        })
      )
        throw new BadRequestException('用户名已存在');
      const passwordHash = await hash(body.adminPassword, 10);
      admin = await this.db.$transaction(async (tx) => {
        const acc = await tx.adminAccount.create({
          data: {
            username: body.adminUsername,
            passwordHash,
            nickname: body.adminNickname?.trim() ?? '',
            role: 'rbac',
            campusId: campus.id,
            rbacMigrated: true,
            orgLevel: 'org',
            organizationId: id,
          },
        });
        // IKKRMQ 口径：org-admin 按平台级授权（组织域读+经营面），数据边界
        // 由账号 orgLevel='org' 收口（层级优先于角色视角）
        await tx.adminAccountRole.create({
          data: {
            accountId: acc.id,
            roleId: role.id,
            scope: 'platform',
            campusId: null,
            grantedBy: operator,
          },
        });
        return acc;
      });
      adminCreated = true;
    }
    if (adminCreated || campusCreated)
      await this.audit(
        operator,
        'organization.bootstrap',
        'organization',
        id,
        null,
        {
          adminCreated,
          campusCreated,
          admin: { username: admin.username, nickname: admin.nickname },
          campus: { name: campus.name, shortName: campus.shortName },
        },
        campus.id,
      );
    return {
      organization: this.organizationView(org),
      created: { admin: adminCreated, campus: campusCreated },
      admin: {
        id: admin.id,
        username: admin.username,
        nickname: admin.nickname,
        status: admin.status,
      },
      campus: {
        id: campus.id,
        name: campus.name,
        shortName: campus.shortName,
        status: campus.status,
      },
    };
  }

  /** 校区本体新增（IKAJSL）：新校区接入入口，仅总部长（controller 守卫）。 */
  async createCampus(
    body: CreateCampusDto,
    operator: string,
    organizationId: string,
  ) {
    const organization = await this.db.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, status: true },
    });
    if (!organization)
      throw new BadRequestException(`组织不存在: ${organizationId}`);
    if (organization.status !== 'active')
      throw new BadRequestException('停用组织不能新增校区');
    return this.createCampusWithTemplates(
      {
        name: body.name,
        shortName: body.shortName,
        warehouseName: body.warehouseName,
        address: body.address,
        buildingManagerBaseSalary: body.buildingManagerBaseSalary,
        deliveryFeeInstant: body.deliveryFeeInstant,
        deliveryFeeScheduled: body.deliveryFeeScheduled,
        deliveryThreshold: body.deliveryThreshold,
      },
      operator,
      organization.id,
    );
  }

  /**
   * 建校区 + 官方库模板类别初始化（IKAJSL 建校区与 IKKRMS 开通首校区共用）。
   * organizationId 缺省=平台层（现状语义零变化）。
   */
  private async createCampusWithTemplates(
    body: {
      name: string;
      shortName: string;
      warehouseName: string;
      address?: string;
      buildingManagerBaseSalary?: number;
      deliveryFeeInstant?: number;
      deliveryFeeScheduled?: number;
      deliveryThreshold?: number;
    },
    operator: string,
    organizationId?: string,
  ) {
    const campus = await this.db.campus.create({
      data: {
        name: body.name,
        shortName: body.shortName,
        warehouseName: body.warehouseName,
        address: body.address ?? '',
        ...(organizationId ? { organizationId } : {}),
        // IKDOIU：楼长月度底薪（分，0=无底薪），settlements 物化时读取
        ...(body.buildingManagerBaseSalary != null
          ? { buildingManagerBaseSalary: body.buildingManagerBaseSalary }
          : {}),
        ...(body.deliveryFeeInstant != null
          ? { deliveryFeeInstant: body.deliveryFeeInstant }
          : {}),
        ...(body.deliveryFeeScheduled != null
          ? { deliveryFeeScheduled: body.deliveryFeeScheduled }
          : {}),
        ...(body.deliveryThreshold != null
          ? { deliveryThreshold: body.deliveryThreshold }
          : {}),
      },
    });
    // IKKA1S：新校区初始化——复制官方库模板类别集（一套初始分类）
    const templates = await this.db.category.findMany({
      where: { campusId: OFFICIAL_CAMPUS_ID },
    });
    if (templates.length)
      await this.db.category.createMany({
        data: templates.map((t) => ({
          campusId: campus.id,
          name: t.name,
          sort: t.sort,
          image: t.image,
          hidden: t.hidden,
        })),
      });
    await this.audit(
      operator,
      'campus.create',
      'campus',
      campus.id,
      null,
      { name: campus.name, shortName: campus.shortName },
      campus.id,
    );
    return campus;
  }

  /** 校区信息修改（IKAJSL）：仅总部长；官方库伪校区不可改。 */
  async updateCampus(id: string, body: UpdateCampusDto, operator: string) {
    const before = await this.db.campus.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('校区不存在');
    if (before.status === 'official')
      throw new BadRequestException('官方商品库校区不可修改');
    // IKFOPY：总部仓是系统预置中转仓——名称可改，但不可停用（停用即从
    // 授权切换/库存视角消失，中转链路断）；type 永不改（DTO 亦无此字段）
    if (before.type === 'hq' && body.status && body.status !== 'active')
      throw new BadRequestException('总部仓不可停用');
    if (body.organizationId && body.organizationId !== before.organizationId) {
      const organization = await this.db.organization.findUnique({
        where: { id: body.organizationId },
        select: { id: true, status: true },
      });
      if (!organization)
        throw new BadRequestException(`组织不存在: ${body.organizationId}`);
      if (organization.status !== 'active')
        throw new BadRequestException('不能将校区转移到停用组织');
    }
    if (body.nightEnabled === true) {
      const organizationId = body.organizationId ?? before.organizationId;
      const org = organizationId
        ? await this.db.organization.findUnique({
            where: { id: organizationId },
            select: { nightEnabled: true, status: true },
          })
        : null;
      if (before.type === 'hq' || !org?.nightEnabled || org.status !== 'active')
        throw new ForbiddenException('所属组织尚未获授权开通夜宵服务');
    }
    if (body.parcelEnabled === true) {
      const organizationId = body.organizationId ?? before.organizationId;
      const org = organizationId
        ? await this.db.organization.findUnique({
            where: { id: organizationId },
            select: { parcelEnabled: true, status: true },
          })
        : null;
      if (
        before.type === 'hq' ||
        !org?.parcelEnabled ||
        org.status !== 'active'
      )
        throw new ForbiddenException('所属组织尚未获授权开通跑腿服务');
    }
    const after = await this.db.$transaction(async (tx) => {
      const updated = await tx.campus.update({
        where: { id },
        data: {
          ...(body.nightEnabled !== undefined
            ? { nightEnabled: body.nightEnabled }
            : body.organizationId &&
                body.organizationId !== before.organizationId
              ? { nightEnabled: false }
              : {}),
          ...(body.parcelEnabled !== undefined
            ? { parcelEnabled: body.parcelEnabled }
            : body.organizationId &&
                body.organizationId !== before.organizationId
              ? { parcelEnabled: false }
              : {}),
          ...(body.organizationId
            ? { organizationId: body.organizationId }
            : {}),
          ...(body.name != null ? { name: body.name } : {}),
          ...(body.shortName != null ? { shortName: body.shortName } : {}),
          ...(body.warehouseName != null
            ? { warehouseName: body.warehouseName }
            : {}),
          ...(body.address != null ? { address: body.address } : {}),
          ...(body.status ? { status: body.status } : {}),
          // IKDOIU：楼长月度底薪（分，0=无底薪）
          ...(body.buildingManagerBaseSalary != null
            ? { buildingManagerBaseSalary: body.buildingManagerBaseSalary }
            : {}),
          // IKHMF1：客服电话（校区自定义，小程序拨号展示）
          ...(body.servicePhone != null
            ? { servicePhone: body.servicePhone }
            : {}),
          ...(body.serviceQrcode != null
            ? { serviceQrcode: body.serviceQrcode }
            : {}),
          // IKQXSD 售后福利群二维码：用户端售后页展示，空串=未配置
          ...(body.afterSalesGroupQrcode != null
            ? { afterSalesGroupQrcode: body.afterSalesGroupQrcode }
            : {}),
          // IKM55A 订单自动出库：平台/组织角色经 campuses/:id 全量更新
          ...(body.autoOutboundEnabled === undefined ||
          body.autoOutboundEnabled === null
            ? {}
            : { autoOutboundEnabled: body.autoOutboundEnabled }),
          ...(body.autoOutboundDelaySeconds != null
            ? { autoOutboundDelaySeconds: body.autoOutboundDelaySeconds }
            : {}),
          // IKRSJ2：小票库位打印开关（可选不传不动）
          ...(body.receiptShowLocation === undefined ||
          body.receiptShowLocation === null
            ? {}
            : { receiptShowLocation: body.receiptShowLocation }),
          // 小票二维码打印开关（可选不传不动）
          ...(body.receiptShowQrcode === undefined ||
          body.receiptShowQrcode === null
            ? {}
            : { receiptShowQrcode: body.receiptShowQrcode }),
          // IKHMKR：无楼长提示（校区自定义，空串=回落默认文案）
          ...(body.noManagerTip != null
            ? { noManagerTip: body.noManagerTip }
            : {}),
          // IKSN20：预约达营销文案 + 商品详情页「配送到寝」说明三段
          ...(body.scheduledGiftText != null
            ? { scheduledGiftText: body.scheduledGiftText }
            : {}),
          ...(body.deliveryStoryTitle != null
            ? { deliveryStoryTitle: body.deliveryStoryTitle }
            : {}),
          ...(body.deliveryStoryMain != null
            ? { deliveryStoryMain: body.deliveryStoryMain }
            : {}),
          ...(body.deliveryStoryDesc != null
            ? { deliveryStoryDesc: body.deliveryStoryDesc }
            : {}),
          // IKRSJ3 #114：群二维码弹窗文案（校区自定义，空串=回落默认文案）
          ...(body.groupQrcodeTip != null
            ? { groupQrcodeTip: body.groupQrcodeTip }
            : {}),
          // IKS0W7：栏目标签文案（空串=前端回落默认文案；不传不动）
          ...(body.seckillLabel != null
            ? { seckillLabel: body.seckillLabel }
            : {}),
          ...(body.featuredLabel != null
            ? { featuredLabel: body.featuredLabel }
            : {}),
          ...(body.homeFeaturedLabel != null
            ? { homeFeaturedLabel: body.homeFeaturedLabel }
            : {}),
          ...(body.clearanceLabel != null
            ? { clearanceLabel: body.clearanceLabel }
            : {}),
          // IKRSIZ #108：楼长销售额展示开关（关=配送端不下发销售额）
          ...(body.managerSalesVisible === undefined ||
          body.managerSalesVisible === null
            ? {}
            : { managerSalesVisible: body.managerSalesVisible }),
          // IKRSIX #112：楼长提成模式/比例（可选不传不动）
          ...(body.managerCommissionMode != null
            ? { managerCommissionMode: body.managerCommissionMode }
            : {}),
          ...(body.managerCommissionRate != null
            ? { managerCommissionRate: body.managerCommissionRate }
            : {}),
          // IKRSIY #195：企微微信客服链接（空串=未配置，走旧客服弹层）
          ...(body.serviceKfUrl != null
            ? { serviceKfUrl: body.serviceKfUrl }
            : {}),
          ...(body.serviceKfCorpId != null
            ? { serviceKfCorpId: body.serviceKfCorpId }
            : {}),
          // IKRSIY #107：用户订单详情下发骑手/楼长真实电话开关
          ...(body.showDeliveryContacts === undefined ||
          body.showDeliveryContacts === null
            ? {}
            : { showDeliveryContacts: body.showDeliveryContacts }),
          // IKRSIY #91：到店前退款是否退配送费的校区级覆盖（默认不退）
          ...(body.refundDeliveryFeeBeforeArrive === undefined ||
          body.refundDeliveryFeeBeforeArrive === null
            ? {}
            : {
                refundDeliveryFeeBeforeArrive:
                  body.refundDeliveryFeeBeforeArrive,
              }),
          // 打烊窗/手动闭店（可选不传不动）：平台账号管理任意校区配送营业配置
          ...(body.closeStart ? { closeStart: body.closeStart } : {}),
          ...(body.closeEnd ? { closeEnd: body.closeEnd } : {}),
          ...(body.manualClosed === undefined || body.manualClosed === null
            ? {}
            : { manualClosed: body.manualClosed }),
          ...(body.deliveryFeeInstant != null
            ? { deliveryFeeInstant: body.deliveryFeeInstant }
            : {}),
          ...(body.deliveryFeeScheduled != null
            ? { deliveryFeeScheduled: body.deliveryFeeScheduled }
            : {}),
          ...(body.deliveryThreshold != null
            ? { deliveryThreshold: body.deliveryThreshold }
            : {}),
        },
      });
      if (
        body.nightEnabled === false ||
        (body.organizationId && body.organizationId !== before.organizationId)
      )
        await closeNightStores(tx, [id]);
      if (body.parcelEnabled !== undefined) {
        await syncParcelPlatformEnabled(tx, [id], body.parcelEnabled);
      } else if (
        body.organizationId &&
        body.organizationId !== before.organizationId
      ) {
        await syncParcelPlatformEnabled(tx, [id], false);
      }
      return updated;
    });
    await this.audit(
      operator,
      'campus.update',
      'campus',
      id,
      {
        name: before.name,
        status: before.status,
        organizationId: before.organizationId,
        nightEnabled: before.nightEnabled,
        parcelEnabled: before.parcelEnabled,
      },
      {
        name: after.name,
        status: after.status,
        organizationId: after.organizationId,
        nightEnabled: after.nightEnabled,
        parcelEnabled: after.parcelEnabled,
      },
      id,
    );
    invalidateCampusContext(id);
    return after;
  }

  /* ---------- C 端用户管理（IKAJSW）：列表 + 订单/消费聚合 + 统计 ---------- */
  /**
   * 用户列表（分页 + 楼栋/注册时间/关键词筛选）。订单数与累计消费按
   * 有效支付单（paidAt 非空）聚合；默认地址取 isDefault，无默认取最新一条。
   */
  async users(
    campusId: string,
    opts: {
      buildingId?: string;
      dateFrom?: string;
      dateTo?: string;
      keyword?: string;
      page: number;
      pageSize: number;
      /** IKKKC2：定向发券场景回明文手机号（默认脱敏口径不变） */
      plainPhone?: boolean;
    },
  ) {
    const where: Prisma.UserWhereInput = {
      // IKAJSL：campusId 空 = 总部跨校区视角
      ...(campusId ? { campusId } : {}),
      ...(opts.keyword
        ? {
            OR: [
              { nickname: { contains: opts.keyword } },
              { phone: { contains: opts.keyword } },
              { openid: { contains: opts.keyword } },
            ],
          }
        : {}),
      ...(opts.dateFrom || opts.dateTo
        ? {
            createdAt: {
              ...(opts.dateFrom ? { gte: new Date(opts.dateFrom) } : {}),
              ...(opts.dateTo
                ? { lte: new Date(`${opts.dateTo}T23:59:59`) }
                : {}),
            },
          }
        : {}),
      // 楼栋筛选：该楼栋存在地址（含非默认）即命中——搬家用户也能被筛出
      ...(opts.buildingId
        ? { addresses: { some: { buildingId: opts.buildingId } } }
        : {}),
    };
    const [total, pageUsers] = await Promise.all([
      this.db.user.count({ where }),
      this.db.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (opts.page - 1) * opts.pageSize,
        take: opts.pageSize,
      }),
    ]);
    const ids = pageUsers.map((u) => u.id);
    // 订单聚合（本页用户）：有效支付单的笔数与实付金额
    const [orderAgg, addresses] = await Promise.all([
      ids.length
        ? this.db.order.groupBy({
            by: ['userId'],
            where: {
              userId: { in: ids },
              paidAt: { not: null },
              ...(campusId ? { campusId } : {}),
            },
            _count: { _all: true },
            _sum: { payableAmount: true },
          })
        : Promise.resolve([]),
      ids.length
        ? this.db.address.findMany({
            where: { userId: { in: ids } },
            // Address 无 createdAt：默认地址优先，其余取首条（无时间戳可排序）
            orderBy: { isDefault: 'desc' },
          })
        : Promise.resolve([]),
    ]);
    const aggById = new Map(
      orderAgg.map((row) => [
        row.userId,
        {
          orderCount: row._count._all,
          totalSpend: this.num(row._sum.payableAmount ?? 0),
        },
      ]),
    );
    const defaultAddressByUser = new Map<string, (typeof addresses)[number]>();
    for (const addr of addresses)
      if (!defaultAddressByUser.has(addr.userId))
        defaultAddressByUser.set(addr.userId, addr);
    const mask = (value: string) =>
      value && value.length > 6
        ? `${value.slice(0, 3)}****${value.slice(-3)}`
        : value;
    return {
      total,
      items: pageUsers.map((u) => {
        const addr = defaultAddressByUser.get(u.id);
        return {
          id: u.id,
          nickname: u.nickname,
          openidMasked: mask(u.openid ?? ''),
          // 手机号明文恒给（道哥 2026-11-01：后台手机号不脱敏；
          // 原 phoneMasked 字段名保留兼容旧前端，值已明文）
          phoneMasked: u.phone ?? '',
          ...(opts.plainPhone ? { phone: u.phone } : {}),
          buildingName: addr?.buildingName ?? '',
          room: addr?.room ?? '',
          createdAt: u.createdAt.toISOString(),
          ...(aggById.get(u.id) ?? { orderCount: 0, totalSpend: 0 }),
        };
      }),
    };
  }

  /** 用户统计（IKAJSW）：总量/今日新增/本月活跃/人均订单；企微绑定率字段预留。
   *  IKAJSL：campusId 空 = 全校区合计。 */
  async userStats(campusId: string) {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);
    // scope 复用四处：campusId 空 = 总部不限定
    const scope = campusId ? { campusId } : {};
    const [total, todayNew, monthActiveUsers, paidAgg] = await Promise.all([
      this.db.user.count({ where: scope }),
      this.db.user.count({
        where: { ...scope, createdAt: { gte: startOfToday } },
      }),
      this.db.order.findMany({
        where: {
          ...scope,
          createdAt: { gte: startOfMonth },
          paidAt: { not: null },
        },
        select: { userId: true },
        distinct: ['userId'],
      }),
      this.db.order.aggregate({
        where: { ...scope, paidAt: { not: null } },
        _count: { _all: true },
      }),
    ]);
    return {
      total,
      todayNew,
      monthActive: monthActiveUsers.length,
      // 人均订单：有效支付单总量 / 有过消费的用户数（分母为 0 时记 0）
      avgOrders: total ? Number((paidAgg._count._all / total).toFixed(1)) : 0,
      // 企微绑定率（IKAJSW 预留）：接入企微 API 后供数
      wechatWorkBindRate: null,
    };
  }

  /** 单个用户的订单流水（IKAJSW 详情抽屉）：复用订单列表口径（金额分、手机脱敏）。
   *  IKAJSL：campusId 空 = 总部跨校区视角。 */
  async userOrders(userId: string, campusId: string) {
    const xs = await this.db.order.findMany({
      where: { userId, ...(campusId ? { campusId } : {}) },
      include: { user: { select: { id: true, nickname: true, phone: true } } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return xs.map((x) => ({
      id: x.id,
      orderNo: x.orderNo,
      status: x.status,
      statusText: x.statusText,
      payableAmount: this.num(x.payableAmount),
      createdAt: x.createdAt.toISOString(),
    }));
  }

  /** 查看用户明文手机号（IKDG8V）：列表恒脱敏（maskPhone），明文按需
   *  单查返回 + 审计留痕（敏感数据查看留痕，同后台操作惯例）。 */
  async revealUserPhone(id: string, operator: string, campusId: string) {
    const user = await this.db.user.findFirst({
      where: { id, ...(campusId ? { campusId } : {}) },
      select: { id: true, phone: true, campusId: true },
    });
    if (!user) throw new NotFoundException('用户不存在');
    await this.audit(
      operator,
      'users.phone-reveal',
      'user',
      user.id,
      null,
      { revealed: true },
      user.campusId,
      true,
    );
    return { id: user.id, phone: user.phone };
  }

  /** 审计留痕（全局 ~49 处调用）：写入失败只 warn 不抛——业务更新在审计前
   *  已提交，审计故障不应把成功的操作变成 500（IKC1AA「更新报错但实际
   *  已生效」的假报错即此形状）。 */
  /* ---------- 楼长招募（IKEAGE，2026-09-09）：C 端报名 → 面试审批 → 实习楼长 ---------- */
  /** 报名列表：campusId 空串=不限（hq/admin 跨校区视角）；附校区名与通过后的工号。 */
  async recruitApplications(
    campusId: string,
    status?: string,
    keyword?: string,
  ) {
    const xs = await this.db.recruitingApplication.findMany({
      where: {
        ...(campusId ? { campusId } : {}),
        ...(status ? { status } : {}),
        ...(keyword
          ? {
              OR: [
                { name: { contains: keyword } },
                { phone: { contains: keyword } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    const campuses = await this.db.campus.findMany({
      where: { status: { not: 'official' } },
      select: { id: true, name: true, shortName: true },
    });
    const nameById = new Map(
      campuses.map((c) => [c.id, c.shortName || c.name]),
    );
    // approved 行附带工号（列表直接展示，不必逐行开详情）
    const staffIds = xs.filter((x) => x.staffId).map((x) => x.staffId!);
    const staffByid = staffIds.length
      ? new Map(
          (
            await this.db.staff.findMany({
              where: { id: { in: staffIds } },
              select: { id: true, staffNo: true },
            })
          ).map((s) => [s.id, s.staffNo]),
        )
      : new Map<string, string>();
    return xs.map((x) => ({
      ...x,
      // RBAC V1（goal 硬要求）：候选人列表不回后台证件与运营备注——
      // 身份证号/照片/备注仅经 /recruit-applications/:id/idcard 专用端点（权限+审计）读取
      idCardNo: undefined,
      idCardImages: undefined,
      staffRemark: undefined,
      hasIdCard: Boolean(x.idCardNo || x.idCardImages),
      campusName: nameById.get(x.campusId) ?? '',
      staffNo: x.staffId ? (staffByid.get(x.staffId) ?? '') : '',
    }));
  }

  /** 身份证/运营备注专用读取（RBAC V1）：recruit.idcard.read 或 recruit.note
   *  持有者可用；身份证照片回 COS 临时签名 URL（5 分钟，私有读）。 */
  async recruitIdcard(id: string, campusId: string) {
    const found = campusId
      ? await this.db.recruitingApplication.findFirst({
          where: { id, campusId },
        })
      : await this.db.recruitingApplication.findUnique({ where: { id } });
    if (!found) throw new NotFoundException('报名不存在');
    const images = Array.isArray(found.idCardImages)
      ? (found.idCardImages as unknown as string[])
      : [];
    return {
      id: found.id,
      name: found.name,
      idCardNo: found.idCardNo,
      idCardImages: images.map((u) => presignCosUrl(u, 300)),
      staffRemark: found.staffRemark,
    };
  }

  /** 状态 Tab 计数（IKEAGE）：pending/interviewing/approved/rejected。 */
  async recruitStatusCounts(campusId: string) {
    const grouped = await this.db.recruitingApplication.groupBy({
      by: ['status'],
      where: campusId ? { campusId } : {},
      _count: true,
    });
    return Object.fromEntries(grouped.map((g) => [g.status, g._count]));
  }

  /** 资料补录（IKEAGE）：身份证号/照片/运营备注随时可补，不占状态机。 */
  async updateRecruitApplication(
    id: string,
    body: UpdateRecruitApplicationDto,
    operator: string,
    campusId: string,
  ) {
    const found = campusId
      ? await this.db.recruitingApplication.findFirst({
          where: { id, campusId },
        })
      : await this.db.recruitingApplication.findUnique({ where: { id } });
    if (!found) throw new NotFoundException('报名不存在');
    const updated = await this.db.recruitingApplication.update({
      where: { id },
      data: {
        idCardNo:
          body.idCardNo === undefined ? undefined : body.idCardNo.trim(),
        idCardImages: body.idCardImages as unknown as Prisma.InputJsonValue,
        // IKEAGE：运营备注独立字段（原误绑候选人 note，已切分）
        staffRemark:
          body.staffRemark === undefined ? undefined : body.staffRemark.trim(),
      },
    });
    await this.audit(
      operator,
      'recruit.update',
      'recruitingApplication',
      id,
      // RBAC V1：审计不留身份证明文（掩码保尾 2 位供核对）
      {
        idCardNo: maskIdCard(found.idCardNo),
        hasStaffRemark: Boolean(found.staffRemark),
      },
      {
        idCardNo: maskIdCard(updated.idCardNo),
        hasStaffRemark: Boolean(updated.staffRemark),
      },
      found.campusId,
    );
    return updated;
  }

  /** 待联系 → 面试中（运营已联系上候选人）。 */
  async recruitTransition(id: string, operator: string, campusId: string) {
    const found = campusId
      ? await this.db.recruitingApplication.findFirst({
          where: { id, campusId },
        })
      : await this.db.recruitingApplication.findUnique({ where: { id } });
    if (!found) throw new NotFoundException('报名不存在');
    if (found.status !== 'pending')
      throw new BadRequestException('仅「待联系」状态可进入面试');
    const updated = await this.db.recruitingApplication.update({
      where: { id },
      data: { status: 'interviewing' },
    });
    await this.audit(
      operator,
      'recruit.interview',
      'recruitingApplication',
      id,
      { status: found.status },
      { status: updated.status },
      found.campusId,
    );
    return updated;
  }

  /** 拒绝（IKEAGE）：原因 C 端进度页展示；被拒后候选人可重新报名。 */
  async recruitReject(
    id: string,
    reason: string,
    operator: string,
    campusId: string,
  ) {
    if (!reason.trim())
      throw new BadRequestException('请填写拒绝原因（候选人可见）');
    const found = campusId
      ? await this.db.recruitingApplication.findFirst({
          where: { id, campusId },
        })
      : await this.db.recruitingApplication.findUnique({ where: { id } });
    if (!found) throw new NotFoundException('报名不存在');
    if (found.status !== 'pending' && found.status !== 'interviewing')
      throw new BadRequestException('该报名已结束流程');
    const auditName =
      (await this.operatorNames([operator])).get(operator) ?? '';
    const updated = await this.db.recruitingApplication.update({
      where: { id },
      data: {
        status: 'rejected',
        rejectReason: reason.trim(),
        auditBy: operator,
        auditByName: auditName,
        auditedAt: new Date(),
      },
    });
    await this.audit(
      operator,
      'recruit.reject',
      'recruitingApplication',
      id,
      { status: found.status },
      { status: 'rejected', reason: reason.trim() },
      found.campusId,
    );
    return updated;
  }

  /**
   * 审批通过（IKEAGE）：事务内生成工号 IBM-{序号} + 创建实习楼长
   * （campusId=报名校区，非操作者校区；与正式楼长同权同价，仅角色标记）。
   */
  async recruitApprove(id: string, operator: string, campusId: string) {
    const result = await this.db.$transaction(async (tx) => {
      const found = campusId
        ? await tx.recruitingApplication.findFirst({
            where: { id, campusId },
          })
        : await tx.recruitingApplication.findUnique({ where: { id } });
      if (!found) throw new NotFoundException('报名不存在');
      if (found.status === 'approved')
        throw new BadRequestException('该报名已通过');
      if (found.status === 'rejected')
        throw new BadRequestException('该报名已被拒绝');
      // 工号：IBM-{3位序号}，同前缀最大 +1（跨校区唯一序号段）
      const last = await tx.staff.findFirst({
        where: { staffNo: { startsWith: 'IBM-' } },
        orderBy: { staffNo: 'desc' },
        select: { staffNo: true },
      });
      const seq = last ? Number(last.staffNo.slice(4)) + 1 : 1;
      const staffNo = `IBM-${String(seq).padStart(3, '0')}`;
      const staff = await tx.staff.create({
        data: {
          campusId: found.campusId,
          name: found.name,
          role: 'intern-building-manager',
          roleText: `${found.buildingName}实习楼长`,
          staffNo,
          buildingId: found.buildingId,
          building: found.buildingName,
          status: 'online',
          onTimeRate: 100,
          income: 0,
        },
      });
      const account = await tx.adminAccount.findUnique({
        where: { id: operator },
        select: { nickname: true, username: true },
      });
      const auditName = account?.nickname || account?.username || '';
      const application = await tx.recruitingApplication.update({
        where: { id },
        data: {
          status: 'approved',
          staffId: staff.id,
          auditBy: operator,
          auditByName: auditName,
          auditedAt: new Date(),
        },
      });
      return { application, staff };
    });
    await this.audit(
      operator,
      'recruit.approve',
      'recruitingApplication',
      id,
      { status: 'pending' },
      { status: 'approved', staffNo: result.staff.staffNo },
      result.application.campusId,
    );
    return result;
  }

  /* ---------- IKHM1O 校区配置聚合页：一次拉全该校区全部配置 ---------- */

  /** 聚合读（campuses 读权限）：档案+配送营业+底薪（campus 行）+ 送达时段 + 公告。 */
  async campusConfig(campusId: string) {
    const [campus, slots, notices] = await Promise.all([
      this.db.campus.findFirstOrThrow({
        where: { id: campusId },
        select: {
          id: true,
          name: true,
          shortName: true,
          warehouseName: true,
          address: true,
          status: true,
          type: true,
          deliveryFeeInstant: true,
          deliveryFeeScheduled: true,
          deliveryThreshold: true,
          closeStart: true,
          closeEnd: true,
          manualClosed: true,
          buildingManagerBaseSalary: true,
          // IKRSIZ #112：提成方式/比例随配置回读（此前漏下发，保存后回显恒旧值）
          managerCommissionMode: true,
          managerCommissionRate: true,
          // 本轮新增校区配置的读链路补齐（道哥 2026-10-31 排查：写通读漏同款，
          // 群文案/销售额开关/企微客服/配送人开关/到店前退款开关全部回显旧值）
          groupQrcodeTip: true,
          // IKS0W7 栏目标签文案随配置回读（写通读漏会回显旧值）
          seckillLabel: true,
          featuredLabel: true,
          homeFeaturedLabel: true,
          clearanceLabel: true,
          managerSalesVisible: true,
          serviceKfUrl: true,
          serviceKfCorpId: true,
          showDeliveryContacts: true,
          refundDeliveryFeeBeforeArrive: true,
          // IKHMF1 客服电话：校区自定义，聚合页档案 Tab 编辑
          servicePhone: true,
          // IKKTWM 客服二维码：同档案 Tab 编辑
          serviceQrcode: true,
          // IKQXSD 售后福利群二维码：同档案 Tab 编辑
          afterSalesGroupQrcode: true,
          // IKM55A 订单自动出库：配送与营业 Tab 编辑
          autoOutboundEnabled: true,
          autoOutboundDelaySeconds: true,
          // IKHMKR 无楼长提示：校区自定义，聚合页配送 Tab 编辑
          noManagerTip: true,
          // IKRSJ2 小票库位打印开关：聚合页配送 Tab 编辑（写通读漏会回显旧值）
          receiptShowLocation: true,
          receiptShowQrcode: true,
          // IKSN20 预约达营销文案+商品页配送说明三段：写通读漏会回显空
          scheduledGiftText: true,
          deliveryStoryTitle: true,
          deliveryStoryMain: true,
          deliveryStoryDesc: true,
        },
      }),
      this.db.deliverySlot.findMany({
        where: { campusId },
        orderBy: { label: 'asc' },
      }),
      this.db.notice.findMany({
        where: { campusId },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    const access = await nightAccess(this.db, campusId);
    return {
      campus,
      slots,
      notices: notices.filter(
        (n) => n.businessType !== 'night' || access.enabled,
      ),
      nightAccess: access,
    };
  }

  /* ---------- 送达时段管理（IKHM1O 补窟窿：原无后台入口） ---------- */

  async createSlot(body: CreateSlotDto, operator: string, scope: string) {
    const campusId = scope || body.campusId;
    const slot = await this.db.deliverySlot.create({
      data: {
        campusId,
        label: body.label,
        capacity: body.capacity ?? 100,
      },
    });
    await this.audit(
      operator,
      'slot.create',
      'delivery-slot',
      slot.id,
      null,
      slot,
      campusId,
    );
    return slot;
  }

  async updateSlot(
    id: string,
    body: UpdateSlotDto,
    operator: string,
    scope: string,
  ) {
    const before = await this.db.deliverySlot.findFirst({
      where: { id, ...(scope ? { campusId: scope } : {}) },
    });
    if (!before) throw new NotFoundException('记录不存在');
    const after = await this.db.deliverySlot.update({
      where: { id },
      data: {
        ...(body.label != null ? { label: body.label } : {}),
        ...(body.capacity != null ? { capacity: body.capacity } : {}),
        ...(body.available != null ? { available: body.available } : {}),
      },
    });
    await this.audit(
      operator,
      'slot.update',
      'delivery-slot',
      id,
      before,
      after,
      before.campusId,
    );
    return after;
  }

  async deleteSlot(id: string, operator: string, scope: string) {
    const before = await this.db.deliverySlot.findFirst({
      where: { id, ...(scope ? { campusId: scope } : {}) },
    });
    if (!before) throw new NotFoundException('记录不存在');
    await this.db.deliverySlot.delete({ where: { id } });
    await this.audit(
      operator,
      'slot.delete',
      'delivery-slot',
      id,
      before,
      null,
      before.campusId,
    );
    return { id, deleted: true };
  }

  /* ---------- 公告（IKHM1P）：校区多条 + 生效窗 + 启停 ---------- */

  async notices(campusId: string, businessType = 'day') {
    if (!['day', 'night'].includes(businessType))
      throw new BadRequestException('业务类型不正确');
    return this.db.notice.findMany({
      where: { campusId, businessType },
      orderBy: { createdAt: 'asc' },
    });
  }

  async createNotice(body: CreateNoticeDto, operator: string, scope: string) {
    const campusId = scope || body.campusId;
    const startsAt = new Date(body.startsAt);
    const endsAt = new Date(body.endsAt);
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()))
      throw new BadRequestException('时间格式不正确');
    if (endsAt <= startsAt)
      throw new BadRequestException('结束时间必须晚于开始时间');
    const notice = await this.db.notice.create({
      data: {
        campusId,
        businessType: body.businessType ?? 'day',
        content: body.content,
        startsAt,
        endsAt,
      },
    });
    await this.audit(
      operator,
      'notice.create',
      'notice',
      notice.id,
      null,
      notice,
      campusId,
    );
    return notice;
  }

  async updateNotice(
    id: string,
    body: UpdateNoticeDto,
    operator: string,
    scope: string,
  ) {
    const before = await this.db.notice.findFirst({
      where: { id, ...(scope ? { campusId: scope } : {}) },
    });
    if (!before) throw new NotFoundException('记录不存在');
    const startsAt = body.startsAt ? new Date(body.startsAt) : undefined;
    const endsAt = body.endsAt ? new Date(body.endsAt) : undefined;
    if (startsAt && Number.isNaN(startsAt.getTime()))
      throw new BadRequestException('开始时间格式不正确');
    if (endsAt && Number.isNaN(endsAt.getTime()))
      throw new BadRequestException('结束时间格式不正确');
    const nextStart = startsAt ?? before.startsAt;
    const nextEnd = endsAt ?? before.endsAt;
    if (nextEnd <= nextStart)
      throw new BadRequestException('结束时间必须晚于开始时间');
    const after = await this.db.notice.update({
      where: { id },
      data: {
        ...(body.content != null ? { content: body.content } : {}),
        ...(startsAt ? { startsAt } : {}),
        ...(endsAt ? { endsAt } : {}),
        ...(body.status ? { status: body.status } : {}),
      },
    });
    await this.audit(
      operator,
      'notice.update',
      'notice',
      id,
      before,
      after,
      before.campusId,
    );
    return after;
  }

  async deleteNotice(id: string, operator: string, scope: string) {
    const before = await this.db.notice.findFirst({
      where: { id, ...(scope ? { campusId: scope } : {}) },
    });
    if (!before) throw new NotFoundException('记录不存在');
    await this.db.notice.delete({ where: { id } });
    await this.audit(
      operator,
      'notice.delete',
      'notice',
      id,
      before,
      null,
      before.campusId,
    );
    return { id, deleted: true };
  }
}
