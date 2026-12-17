import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, AdminAccount } from '@prisma/client';
import { hash } from 'bcryptjs';
import type { CreateAccountDto, UpdateAccountDto } from '../dto';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../database/prisma.service';
import { HQ_CAMPUS_ID } from '../../common/campus';
import { advisoryLock } from '../../common/db-lock';
import { nightAccess, hasCampusNightHistory } from '../../common/night-access';
import {
  parcelAccess,
  hasCampusParcelHistory,
} from '../../common/parcel-access';
import { isSuperOnlyOperation, PLATFORM_PATTERNS } from './access-policy';
import {
  ALL_PERM_PATTERNS,
  MENU_NODES,
  PRESET_ROLES,
  ROLE_TEMPLATES,
  SUPER_ROLE_CODE,
  LEGACY_ROLE_MAP,
} from './registry';
import {
  CAPABILITIES,
  CAPABILITY_BY_CODE,
  assertNoCapabilityOverlap,
} from './capabilities';

/**
 * RBAC 服务（蛋词体系对齐版，2026-09-19 拍板 B）：
 * - 菜单+按钮权限合一棵树（AdminMenu，perms=URL 模式逗号串）；
 * - 判权=用户 perms 模式集与请求 method+path 匹配（matchUrl）；
 * - 保留 buchuqin 内核：super-admin 通配 / 会话版本踢线 / 审计同事务 / 校区 scope。
 * 缓存：key 含 (sessionVersion, rbacVersion, campusId)，授权变更 bump 即失效；读取失败默认拒绝。
 */

export interface RbacContext {
  accountId: string;
  username: string;
  nickname: string;
  campusId: string;
  platform: boolean;
  super: boolean;
  campuses: string[];
  /** URL 模式串（"METHOD /admin/…"）并集 */
  patterns: Set<string>;
  /** Only patterns granted by platform-scoped roles; prevents mixed-scope escalation. */
  platformPatterns?: Set<string>;
  /** 可见菜单节点 code（目录+菜单行，非按钮） */
  menuCodes: Set<string>;
  /**
   * IKKRMM（ADR-0001）：上下文校区的组织归属——账号→campusId→campus.
   * organizationId 推导；平台账号（平台级授权）属平台层无组织（null）。
   * IKKRMP 起：账号显式 organizationId（组织级固定组织）优先于推导。
   * 可空：旧上下文（spec 夹具/缓存）缺省视为未知。
   */
  organizationId?: string | null;
  /**
   * IKKRMP（ADR-0001）：账号固定数据边界层级——'platform' 跨组织不受限 |
   * 'org' 组织级（organizationId 固定组织，目标校区必须属于该组织）|
   * 'campus' 校区级（恒本校区/授权集）。账号列 NULL=历史账号按 campusId
   * 推导：空串或 campus-hq→platform，其余→campus。判权不受影响，仅
   * campusScope/scopedCampus/assertCampusAllowed 消费（org 级）。
   */
  orgLevel?: 'platform' | 'org' | 'campus';
}

/**
 * IKKRMP（ADR-0001）：历史账号（orgLevel 列 NULL）的层级推导——campusId
 * 空串或 campus-hq（总部仓）视作平台级，其余校区级。推导式与存量行为
 * 等价：组织 A 现有账号全部走推导=行为零变化。
 */
export function resolveOrgLevel(campusId: string): 'platform' | 'campus' {
  return !campusId || campusId === HQ_CAMPUS_ID ? 'platform' : 'campus';
}

const ORG_LEVELS = ['platform', 'org', 'campus'] as const;
type OrgLevel = (typeof ORG_LEVELS)[number];

/** 列值归一：合法层级原样；NULL/非法值回落 campusId 推导（防御脏数据放大边界） */
function normalizeOrgLevel(raw: string | null, campusId: string): OrgLevel {
  return ORG_LEVELS.includes(raw as OrgLevel)
    ? (raw as OrgLevel)
    : resolveOrgLevel(campusId);
}

/**
 * IKKRMQ：授权操作者（分配边界判定输入）。super/orgLevel 由控制器从有效
 * 上下文透传；缺省视为非超管平台层（分配权空集，fail closed）——服务层
 * 防御不依赖守卫（现状账号写端点超管独占，未来开放组织/校区下放时复用）。
 */
export interface GrantActor {
  id: string;
  username: string;
  super?: boolean;
  orgLevel?: OrgLevel;
}

/**
 * IKKRMQ 分配边界（纯函数，spec 钉死）：角色是否可由该操作者授予该目标账号。
 * - 超管操作者：不限制（全可）；
 * - org 级操作者：仅 assignableBy ∈ {org, campus}（platform=平台独占不下放）；
 * - campus 级操作者：仅 assignableBy = campus；
 * - 非超管平台层操作者：一律不可（平台层分配权超管独占，现状收紧）；
 * - applicableLevel 适配目标账号层级：null 不限；否则必须等于目标 orgLevel
 *   （平台级目标不匹配任何具层级角色——org/campus 专用角色不下放给平台账号）。
 */
export function canAssignRole(
  operator: { super?: boolean; orgLevel?: OrgLevel },
  role: { assignableBy?: string | null; applicableLevel?: string | null },
  targetLevel: OrgLevel,
): boolean {
  if (operator.super) return true;
  const allowed: Record<OrgLevel, string[]> = {
    platform: [],
    org: ['org', 'campus'],
    campus: ['campus'],
  };
  const assignableBy = role.assignableBy ?? 'platform';
  if (!allowed[operator.orgLevel ?? 'platform'].includes(assignableBy))
    return false;
  const applicable = role.applicableLevel ?? null;
  return applicable === null || applicable === targetLevel;
}

/** URL 模式匹配：模式 "METHOD /admin/x/:id" 与请求比对，:seg 通配单段 */
export function matchUrl(
  patterns: Iterable<string>,
  method: string,
  path: string,
): boolean {
  const segs = path.replace(/\/+$/, '').split('/');
  for (const p of patterns) {
    const sp = p.indexOf(' ');
    if (sp < 0) continue;
    if (p.slice(0, sp) !== method) continue;
    const pat = p
      .slice(sp + 1)
      .replace(/\/+$/, '')
      .split('/');
    if (pat.length !== segs.length) continue;
    let ok = true;
    for (let i = 0; i < pat.length; i++) {
      if (pat[i].startsWith(':')) continue;
      if (pat[i] !== segs[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

import { TtlCache } from '../../common/ttl-cache';

const SUPER_GUARD_LOCK = 728281001;

@Injectable()
export class RbacService {
  private readonly logger = new Logger(RbacService.name);
  private readonly cache = new TtlCache<RbacContext>(1000);
  private static readonly TTL_MS = 15_000;

  constructor(private readonly db: PrismaService) {}

  /* ==================== 显式同步：菜单树登记 + 存量迁移 ==================== */

  /**
   * 幂等显式同步（服务启动时不会自动执行）：
   * 1) MENU_NODES 仅在菜单从未初始化时首灌；后续删除不会被启动同步恢复；
   * 2) 内置超管；模板角色首灌 role_menu（seeded 标记）；
   * 3) 存量角色迁移：未迁移且无 role_menu 行的角色，旧 role_permissions(权限码)+role.menus(菜单key)
   *    → role_menu（按 code 找行）；
   * 4) 旧静态角色账号 → AdminAccountRole（同首版逻辑）。
   */
  async syncRegistry(): Promise<void> {
    // IKKRMR：capability 字典静态自检（启动即拒，不进事务）——
    // 1) 同一 URL 模式被两个 capability 声明（歧义重叠，判权语义不清）；
    // 2) capability 引用未登记的菜单 perms 模式（字典与菜单树漂移——
    //    端点改名/菜单撤模式后 capability 静默失效）。
    assertNoCapabilityOverlap();
    const registeredPerms = new Set(ALL_PERM_PATTERNS);
    const unknownPerms = [
      ...new Set(CAPABILITIES.flatMap((c) => c.patterns)),
    ].filter((p) => !registeredPerms.has(p));
    if (unknownPerms.length)
      throw new Error(
        `capability 引用未登记的接口权限模式: ${unknownPerms.join(',')}（先在 registry MENU_NODES 登记对应 perms）`,
      );
    let changed = false;
    await this.db.$transaction(async (tx) => {
      await this.lockSuperGuard(tx);
      const rbacState = await tx.rbacState.upsert({
        where: { id: 'global' },
        update: {},
        create: { id: 'global', version: 0 },
      });
      // 1) 菜单树只首灌一次（两轮：先目录后子节点，保证父行存在）。
      // menusSeeded=true 后数据库成为唯一真源，管理员删除的节点不会在重启时复活。
      if (!rbacState.menusSeeded) {
        for (const pass of [0, 1]) {
          for (const node of MENU_NODES.filter((n) =>
            pass === 0 ? !n.parent : !!n.parent,
          )) {
            const parentId = node.parent
              ? ((
                  await tx.adminMenu.findUnique({
                    where: { code: node.parent },
                  })
                )?.id ?? null)
              : null;
            const existing = await tx.adminMenu.findUnique({
              where: { code: node.code },
            });
            if (!existing) {
              await tx.adminMenu.create({
                data: {
                  code: node.code,
                  name: node.name,
                  type: node.type,
                  perms: (node.perms ?? []).join(','),
                  path: node.path ?? '',
                  viewPath: node.type === 1 ? node.code : '',
                  icon: node.icon ?? '',
                  orderNum: node.order,
                  parentId,
                },
              });
              changed = true;
            }
          }
        }
        await tx.rbacState.update({
          where: { id: 'global' },
          data: { menusSeeded: true },
        });
        changed = true;
      }
      // 2) 内置超管
      const superRole = await tx.adminRole.upsert({
        where: { code: SUPER_ROLE_CODE },
        update: {},
        create: {
          code: SUPER_ROLE_CODE,
          name: '超级管理员',
          remark: '内置：全部权限（通配），不可编辑/删除',
          builtin: true,
          seeded: true,
        },
      });
      if (superRole.status !== 'active') {
        await tx.adminRole.update({
          where: { id: superRole.id },
          data: { status: 'active' },
        });
        changed = true;
      }
      // 3) 旧四类迁移角色已退役。ROLE_TEMPLATES 仅保留为旧权限语义和测试
      // 兼容定义，绝不能再持久化；手动调用同步时也清理历史残留及其授权。
      const codeToId = new Map(
        (await tx.adminMenu.findMany({ select: { id: true, code: true } })).map(
          (m) => [m.code, m.id],
        ),
      );
      const retiredRoleIds = (
        await tx.adminRole.findMany({
          where: { code: { in: ROLE_TEMPLATES.map((role) => role.code) } },
          select: { id: true },
        })
      ).map((role) => role.id);
      if (retiredRoleIds.length) {
        await tx.adminAccountRole.deleteMany({
          where: { roleId: { in: retiredRoleIds } },
        });
        await tx.adminRoleMenu.deleteMany({
          where: { roleId: { in: retiredRoleIds } },
        });
        await tx.adminRolePermission.deleteMany({
          where: { roleId: { in: retiredRoleIds } },
        });
        await tx.adminRole.deleteMany({
          where: { id: { in: retiredRoleIds } },
        });
        changed = true;
      }
      // 3.5) 预设角色（IKKRMQ 统一角色管理）：org-admin / campus-admin /
      // campus-operator 首次登记（名称/说明/分配边界）并首灌菜单；已有行不
      // 覆盖后台修改（seeded 后不再重置）。super-admin 已由内置超管 upsert
      // 维护（通配无菜单行），跳过。
      for (const p of PRESET_ROLES) {
        if (p.code === SUPER_ROLE_CODE) continue;
        const preset = await tx.adminRole.upsert({
          where: { code: p.code },
          // 幂等同步=收敛到定义：存量行（如旧 assignableBy=platform）刷成预设边界
          update: {
            assignableBy: p.assignableBy,
            applicableLevel: p.applicableLevel,
          },
          create: {
            code: p.code,
            name: p.name,
            remark: p.remark,
            seeded: false,
            assignableBy: p.assignableBy,
            applicableLevel: p.applicableLevel,
          },
        });
        if (preset.seeded || preset.menusMigrated) continue;
        await tx.adminRoleMenu.createMany({
          data: p.menuCodes
            .map((c) => codeToId.get(c))
            .filter((id): id is string => !!id)
            .map((menuId) => ({ roleId: preset.id, menuId })),
          skipDuplicates: true,
        });
        await tx.adminRole.update({
          where: { id: preset.id },
          data: { seeded: true },
        });
        changed = true;
      }
      // 4) 存量角色迁移：无 role_menu 行的角色（首版权限体系/两层菜单体系 → 菜单树）
      const staleRoles = await tx.adminRole.findMany({
        where: {
          builtin: false,
          menusMigrated: false,
          adminRoleMenus: { none: {} },
        },
        include: {
          permissions: { include: { permission: { select: { code: true } } } },
        },
      });
      for (const role of staleRoles) {
        const codes = new Set<string>([
          ...role.permissions.map((p) => p.permission.code),
          ...((role.menus as unknown as string[] | null) ?? []),
        ]);
        const menuIds = [...codes]
          .map((c) => codeToId.get(c))
          .filter((id): id is string => !!id);
        if (menuIds.length) {
          await tx.adminRoleMenu.createMany({
            data: menuIds.map((menuId) => ({ roleId: role.id, menuId })),
            skipDuplicates: true,
          });
          changed = true;
          this.logger.log(
            `角色 ${role.code} 已迁移到菜单树（${menuIds.length} 节点）`,
          );
        }
      }
      await tx.adminRole.updateMany({
        where: { menusMigrated: false },
        data: { menusMigrated: true },
      });
      // 5) 旧账号迁移（同首版：零绑定 + 旧五角色 → 模板授权）
      const legacyAccounts = await tx.adminAccount.findMany({
        where: {
          rbacMigrated: false,
          rbacRoles: { none: {} },
          role: { in: Object.keys(LEGACY_ROLE_MAP) },
        },
        include: { accesses: { select: { campusId: true } } },
      });
      const campusIds = new Set(
        (await tx.campus.findMany({ select: { id: true } })).map((c) => c.id),
      );
      for (const acc of legacyAccounts) {
        const plan = LEGACY_ROLE_MAP[acc.role];
        const role = await tx.adminRole.findUnique({
          where: { code: plan.template },
        });
        if (!role) continue;
        if (plan.scope === 'platform') {
          await tx.adminAccountRole.create({
            data: {
              accountId: acc.id,
              roleId: role.id,
              scope: 'platform',
              grantedBy: 'migration',
            },
          });
        } else {
          const targets = [
            ...new Set([acc.campusId, ...acc.accesses.map((a) => a.campusId)]),
          ].filter((c) => campusIds.has(c));
          if (!targets.length) continue;
          await tx.adminAccountRole.createMany({
            data: targets.map((c) => ({
              accountId: acc.id,
              roleId: role.id,
              scope: 'campus',
              campusId: c,
              grantedBy: 'migration',
            })),
          });
        }
        changed = true;
      }
      await tx.adminAccount.updateMany({
        where: { rbacMigrated: false },
        data: { rbacMigrated: true },
      });
      if (changed) await this.bumpVersion(tx);
    });
    if (changed) this.cache.clear();
  }

  /* ==================== 版本与缓存 ==================== */

  private async bumpVersion(tx: Prisma.TransactionClient) {
    const state = await tx.rbacState.update({
      where: { id: 'global' },
      data: { version: { increment: 1 } },
    });
    return state.version;
  }

  private async currentVersion(): Promise<number> {
    const s = await this.db.rbacState.findUnique({ where: { id: 'global' } });
    if (!s) throw new ServiceUnavailableException('权限状态不可用，请稍后重试');
    return s.version;
  }

  async knownCampusIds(): Promise<Set<string>> {
    // Campus creation does not alter RbacState; read current membership so another
    // instance immediately recognizes newly-created targets for platform grants.
    return new Set(
      (await this.db.campus.findMany({ select: { id: true } })).map(
        (c) => c.id,
      ),
    );
  }

  /* ==================== 有效权限读取 ==================== */

  /**
   * 账号在上下文校区的有效授权：patterns=平台级全部菜单行 perms ∪ 校区级（=上下文）
   * 菜单行 perms；menuCodes=目录/菜单行 code 并集。授权读取失败默认拒绝。
   */
  assertSession(account: AdminAccount, tokenSv?: number): void {
    if (account.status !== 'active')
      throw new UnauthorizedException('账号已停用');
    if ((tokenSv ?? 0) !== account.sessionVersion)
      // ADMIN_SINGLE_SESSION 顶下线场景：文案明确化（道哥 2026-09-24）
      throw new UnauthorizedException(
        '该账号已在其他设备登录，您已被顶下线；如非本人操作请及时改密',
      );
  }

  async getEffective(account: AdminAccount): Promise<RbacContext> {
    const version = await this.currentVersion();
    const key = `${account.id}|${account.sessionVersion}|${version}|${account.campusId}`;
    const hit = this.cache.get(key);
    if (hit) return hit;

    const grants = await this.db.adminAccountRole.findMany({
      where: { accountId: account.id },
      include: { role: true },
    });
    const roleIds: string[] = [];
    const platformRoleIds: string[] = [];
    let platform = false;
    let superAdmin = false;
    const campusGrantIds = new Set<string>();
    for (const g of grants) {
      if (g.role.status !== 'active') continue;
      if (g.role.code === SUPER_ROLE_CODE && g.scope === 'platform') {
        platform = true;
        superAdmin = true;
        continue;
      }
      if (g.role.code === SUPER_ROLE_CODE) continue; // Invalid legacy campus-super binding is never global.
      if (g.scope === 'platform') {
        platform = true;
        roleIds.push(g.roleId);
        platformRoleIds.push(g.roleId);
      } else if (g.campusId) {
        campusGrantIds.add(g.campusId);
        // 校区级角色仅在上下文校区生效（=account.campusId；切换校区换绑定后重算）
        if (g.campusId === account.campusId) roleIds.push(g.roleId);
      }
    }
    const menus = roleIds.length
      ? await this.db.adminMenu.findMany({
          where: {
            status: 'active',
            roleMenus: { some: { roleId: { in: roleIds } } },
          },
          include: {
            roleMenus: { where: { roleId: { in: platformRoleIds } } },
          },
        })
      : [];
    const patterns = new Set<string>();
    const platformPatterns = new Set<string>();
    const menuCodes = new Set<string>();
    for (const rm of menus) {
      for (const p of rm.perms
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)) {
        patterns.add(p);
        if (rm.roleMenus.length) platformPatterns.add(p);
      }
      if (rm.type !== 2) menuCodes.add(rm.code);
    }
    const ctx: RbacContext = {
      accountId: account.id,
      username: account.username,
      nickname: account.nickname || account.username,
      campusId: account.campusId,
      platform,
      super: superAdmin,
      campuses: [...campusGrantIds],
      patterns,
      platformPatterns,
      menuCodes,
      // IKKRMP：organizationId 装载——账号显式固定组织优先（组织级账号）；
      // 否则沿用 IKKRMM 推导：校区级账号=上下文校区的组织，平台级账号=
      // 平台层（无组织）；campusId 落不到真实校区（空串/已删）→ null。
      organizationId: account.organizationId
        ? account.organizationId
        : platform
          ? null
          : ((
              await this.db.campus.findUnique({
                where: { id: account.campusId },
                select: { organizationId: true },
              })
            )?.organizationId ?? null),
      // IKKRMP：orgLevel 记入 ctx——显式列优先（非法值防御性回落推导）；
      // 历史账号（NULL）按 campusId 推导：空串或 campus-hq（总部仓）视作
      // 平台级，其余校区级。推导结果与存量行为等价（不改变 campusScope 等
      // 既有分支，仅 org 级新增边界）。
      orgLevel: normalizeOrgLevel(account.orgLevel, account.campusId),
    };
    this.cache.set(key, ctx, RbacService.TTL_MS);
    return ctx;
  }

  /** URL 判权（超管通配；蛋词模式核心） */
  allow(ctx: RbacContext, method: string, path: string): boolean {
    if (ctx.super) return true;
    if (isSuperOnlyOperation(method, path)) return false;
    if (matchUrl(PLATFORM_PATTERNS, method, path))
      return matchUrl(ctx.platformPatterns ?? [], method, path);
    return matchUrl(ctx.patterns, method, path);
  }

  /**
   * IKKRMR：按业务 capability 判权——cap 的 URL 模式集内任一模式为账号
   * 有效权限（复用 allow 全语义：超管通配 / 平台窄化 / 菜单 perms 匹配）
   * 即视为持有。未登记 capability 恒 false（fail closed）。配套门禁：
   * orders actions 端点对 action 值复检（AdminController），未登记 action
   * 直接 403——新增 action 不再有「通配自动获权」。
   */
  allowCapability(ctx: RbacContext, capability: string): boolean {
    const def = CAPABILITY_BY_CODE.get(capability);
    if (!def) return false;
    return def.patterns.some((p) => {
      const sp = p.indexOf(' ');
      return sp > 0 && this.allow(ctx, p.slice(0, sp), p.slice(sp + 1));
    });
  }

  /**
   * IKKRMR：capability 字典下发（GET /admin/rbac/capabilities，登录可读
   * 白名单）——字典本体 + 当前账号持有情况（granted），前端按钮判权数据源
   * （IKKRMY 消费；本端点只供数据不承判权）。
   */
  listCapabilities(ctx?: RbacContext) {
    return CAPABILITIES.map((c) => ({
      code: c.code,
      name: c.name,
      remark: c.remark ?? '',
      patterns: [...c.patterns],
      granted: ctx ? this.allowCapability(ctx, c.code) : false,
    }));
  }

  /**
   * IKKRMP（ADR-0001）数据边界：组织级账号的目标校区必须属于账号固定组织
   * （campus.organizationId === ctx.organizationId）。平台级不受限；校区级
   * 不走本方法（恒本校区/授权集，由 campusScope/scopedCampus/assertCampusAllowed
   * 既有逻辑保证）。违者：校区不存在 400 / 越组织 403。每次请求实时查库
   * （不走 15s 权限缓存）——校区换绑组织即刻生效，?campus= 切换不改变边界。
   */
  async assertCampusInScope(ctx: RbacContext, campusId: string): Promise<void> {
    if (ctx.orgLevel !== 'org' || !ctx.organizationId) return;
    const campus = await this.db.campus.findUnique({
      where: { id: campusId },
      select: { organizationId: true },
    });
    if (!campus) throw new BadRequestException('目标校区不存在');
    if ((campus.organizationId ?? null) !== ctx.organizationId)
      throw new ForbiddenException('目标校区不属于账号所属组织');
  }

  /**
   * 组织级账号的单校区操作落点：显式目标优先；其次使用仍属于本组织的账号
   * 落点；最后选择本组织最早启用的运营校区。绝不回退到其他组织。
   */
  async resolveCampusInScope(
    ctx: RbacContext,
    requestedCampus?: string,
  ): Promise<string> {
    const requested = requestedCampus?.trim() ?? '';
    if (ctx.orgLevel !== 'org' || !ctx.organizationId)
      return requested || ctx.campusId;
    if (requested) {
      await this.assertCampusInScope(ctx, requested);
      return requested;
    }
    const campus = await this.db.campus.findFirst({
      where: {
        organizationId: ctx.organizationId,
        status: { not: 'official' },
        ...(ctx.campusId ? { id: ctx.campusId } : {}),
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    if (campus) return campus.id;
    const fallback = await this.db.campus.findFirst({
      where: {
        organizationId: ctx.organizationId,
        status: { not: 'official' },
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!fallback) throw new BadRequestException('当前组织暂无可用校区');
    return fallback.id;
  }

  /* ==================== permmenu 契约（对齐蛋词 {perms, menus}） ==================== */

  async buildMeResponse(account: AdminAccount, selectedCampus?: string) {
    const ctx = await this.getEffective(account);
    const campusId =
      selectedCampus === undefined ? account.campusId : selectedCampus;
    if (campusId) await this.assertCampusInScope(ctx, campusId);
    const access = await nightAccess(this.db, campusId);
    const history =
      !access.enabled && (await hasCampusNightHistory(this.db, campusId));
    const pAccess = await parcelAccess(this.db, campusId);
    const pHistory =
      !pAccess.enabled && (await hasCampusParcelHistory(this.db, campusId));
    const grants = await this.db.adminAccountRole.findMany({
      where: { accountId: account.id },
      include: { role: true },
      orderBy: { createdAt: 'asc' },
    });
    // 菜单行：超管=全部 type!=2；否则角色菜单并集。parentId 输出 code 便于前端组树。
    const rows = ctx.super
      ? await this.db.adminMenu.findMany({
          where: { type: { not: 2 }, status: 'active' },
          orderBy: [{ orderNum: 'asc' }],
        })
      : ctx.menuCodes.size
        ? await this.db.adminMenu.findMany({
            where: { code: { in: [...ctx.menuCodes] }, status: 'active' },
            orderBy: [{ orderNum: 'asc' }],
          })
        : [];
    const allRows = await this.db.adminMenu.findMany({
      where: { type: { not: 2 }, status: 'active' },
    });
    const byId = new Map(allRows.map((m) => [m.id, m]));
    const authorizedIds = new Set(
      rows.filter((m) => m.type === 1).map((m) => m.id),
    );
    const expanded = new Map(rows.map((m) => [m.id, m]));
    for (const row of rows) {
      let parent = row.parentId;
      const seen = new Set<string>();
      while (parent && !seen.has(parent)) {
        seen.add(parent);
        const ancestor = byId.get(parent);
        if (!ancestor) break;
        expanded.set(ancestor.id, ancestor);
        parent = ancestor.parentId;
      }
    }
    const parentCode = new Map(allRows.map((m) => [m.id, m.code]));
    return {
      account: {
        id: account.id,
        username: account.username,
        nickname: account.nickname,
        status: account.status,
        campusId: account.campusId,
        // 显式账号层级优先；历史 NULL 账号继续按旧 platform 授权语义回退，
        // 避免仅因 campus-hq 推导结果就在前端意外放大成全平台看板。
        orgLevel:
          account.orgLevel === 'platform' ||
          account.orgLevel === 'org' ||
          account.orgLevel === 'campus'
            ? account.orgLevel
            : ctx.platform
              ? 'platform'
              : 'campus',
        organizationId: ctx.organizationId ?? null,
      },
      platform: ctx.platform,
      platformPerms: [...(ctx.platformPatterns ?? [])].sort(),
      super: ctx.super,
      contextCampusId: account.campusId,
      roles: grants.map((g) => ({
        id: g.role.id,
        code: g.role.code,
        name: g.role.name,
        scope: g.scope,
        campusId: g.campusId,
        status: g.role.status,
        builtin: g.role.builtin,
      })),
      perms: ctx.super
        ? ['*']
        : [...ctx.patterns]
            .filter((pattern) => {
              const space = pattern.indexOf(' ');
              return this.allow(
                ctx,
                pattern.slice(0, space),
                pattern.slice(space + 1),
              );
            })
            .sort(),
      nightAccess: { ...access, history },
      parcelAccess: { ...pAccess, history: pHistory },
      menus: [...expanded.values()]
        .filter(
          (m) =>
            access.enabled ||
            (history &&
              [
                'g.night',
                'night-stores',
                'night-orders',
                'night-settlements',
              ].includes(m.code)) ||
            (m.code !== 'g.night' && !m.code.startsWith('night-')),
        )
        .filter(
          (m) =>
            pAccess.enabled ||
            (pHistory &&
              [
                'g.parcel',
                'parcel-orders',
                'parcel-settings',
                'parcel-coupons',
                'parcel-finance',
              ].includes(m.code)) ||
            (m.code !== 'g.parcel' && !m.code.startsWith('parcel-')),
        )
        .sort((a, b) => a.orderNum - b.orderNum || a.code.localeCompare(b.code))
        .map((m) => ({
          id: m.id,
          code: m.code,
          parentId: m.parentId ? (parentCode.get(m.parentId) ?? null) : null,
          name: m.name,
          type: m.type,
          path: m.path,
          viewPath: m.viewPath,
          icon: m.icon,
          orderNum: m.orderNum,
          isShow: m.isShow,
          keepAlive: m.keepAlive,
          authorized: authorizedIds.has(m.id),
        })),
      switchableCampuses: await this.switchableCampuses(ctx),
      rbacVersion: await this.currentVersion(),
    };
  }

  private async switchableCampuses(ctx: RbacContext): Promise<string[]> {
    if (ctx.super)
      return (await this.db.campus.findMany({ select: { id: true } })).map(
        (c) => c.id,
      );
    if (ctx.orgLevel === 'org' && ctx.organizationId)
      return (
        await this.db.campus.findMany({
          where: {
            organizationId: ctx.organizationId,
            status: { not: 'official' },
          },
          select: { id: true },
          orderBy: { createdAt: 'asc' },
        })
      ).map((campus) => campus.id);
    return ctx.campuses;
  }

  /* ==================== 审计 ==================== */

  private async audit(
    tx: Prisma.TransactionClient,
    entry: {
      operator: string;
      action: string;
      entityType: string;
      entityId: string;
      campusId?: string;
      before?: unknown;
      after?: unknown;
    },
  ) {
    await tx.auditLog.create({
      data: {
        campusId: entry.campusId ?? '',
        operator: entry.operator,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        before: entry.before ?? undefined,
        after: entry.after ?? undefined,
      },
    });
  }

  async auditSensitiveAccess(
    operator: string,
    action: string,
    entityId: string,
    campusId: string,
  ) {
    try {
      await this.db.auditLog.create({
        data: {
          campusId,
          operator,
          action,
          entityType: 'sensitive-access',
          entityId,
        },
      });
    } catch (e) {
      this.logger.warn(
        `敏感访问审计写入失败 ${action}/${entityId}: ${String(e)}`,
      );
      throw new ServiceUnavailableException('审计服务暂不可用，请稍后重试');
    }
  }

  /* ==================== 超管保护 ==================== */

  private async countActiveSupers(
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    return tx.adminAccountRole.count({
      where: {
        scope: 'platform',
        role: { code: SUPER_ROLE_CODE, status: 'active' },
        account: { status: 'active' },
      },
    });
  }

  private async lockSuperGuard(tx: Prisma.TransactionClient) {
    await advisoryLock(tx, SUPER_GUARD_LOCK);
  }

  /* ==================== 账号-角色授权管理（仅超管） ==================== */

  async setAccountRoles(
    actor: GrantActor,
    accountId: string,
    grants: {
      roleCode: string;
      scope: 'platform' | 'campus';
      campusId?: string | null;
    }[],
  ) {
    await this.db.$transaction(async (tx) => {
      await this.lockSuperGuard(tx);
      await this.replaceAccountGrants(tx, actor, accountId, grants);
    });
    this.cache.clear();
    return grants;
  }

  private async replaceAccountGrants(
    tx: Prisma.TransactionClient,
    actor: GrantActor,
    accountId: string,
    grants: {
      roleCode: string;
      scope: 'platform' | 'campus';
      campusId?: string | null;
    }[],
    /** IKKRMQ：目标账号层级（updateAccount 同请求合并态优先；缺省用账号现行值） */
    targetOrgLevel?: string | null,
  ) {
    const before = await tx.adminAccountRole.findMany({
      where: { accountId },
      include: { role: { select: { code: true } } },
    });
    const account = await tx.adminAccount.findUnique({
      where: { id: accountId },
    });
    if (!account) throw new BadRequestException('账号不存在');
    const grantKeys = grants.map(
      (g) => `${g.roleCode}:${g.scope}:${g.campusId ?? ''}`,
    );
    if (new Set(grantKeys).size !== grants.length)
      throw new BadRequestException('存在重复角色与校区授权');
    const roleCodes = new Set(grants.map((grant) => grant.roleCode));
    if (roleCodes.size > 1)
      throw new BadRequestException('每个账号只能授予一个角色');
    // IKKRMQ：目标账号层级（分配边界适配用）——历史账号 NULL 按 campusId 推导
    const targetLevel = normalizeOrgLevel(
      targetOrgLevel !== undefined ? targetOrgLevel : account.orgLevel,
      account.campusId,
    );
    // 校区管理员是单校区岗位：角色仍只描述功能，但该内置角色的业务约束
    // 要求账号数据边界为 campus，且本次所有角色授权都落在同一个校区。
    // 服务端强制校验，避免绕过后台页面直接调用 API 创建多校区管理员。
    const singleCampusRoleCodes = new Set([
      'campus-admin',
      'campus-operator',
      'campus-operations',
    ]);
    if (grants.some((grant) => singleCampusRoleCodes.has(grant.roleCode))) {
      const campusIds = new Set(
        grants.flatMap((grant) =>
          grant.scope === 'campus' && grant.campusId ? [grant.campusId] : [],
        ),
      );
      if (
        targetLevel !== 'campus' ||
        grants.some((grant) => grant.scope !== 'campus') ||
        campusIds.size !== 1
      ) {
        throw new BadRequestException('校区管理员或校区运营只能绑定一个校区');
      }
    }
    for (const g of grants) {
      if (g.scope !== 'platform' && g.scope !== 'campus')
        throw new BadRequestException('授权范围只允许 platform/campus');
      // 超级管理员为系统内置唯一身份（道哥 2026-09-22）：不走授权通道，
      // 仅由启动同步维护在系统主账号上；角色下拉亦不显示
      if (g.roleCode === SUPER_ROLE_CODE)
        throw new BadRequestException(
          '超级管理员不可授予，系统仅保留内置超级管理员账号',
        );
      if (g.scope === 'platform' && g.campusId)
        throw new BadRequestException('平台范围不能指定校区');
      if (g.scope === 'campus' && !g.campusId)
        throw new BadRequestException('校区级授权必须指定校区');
      const role = await tx.adminRole.findUnique({
        where: { code: g.roleCode },
      });
      if (!role) throw new BadRequestException(`角色不存在: ${g.roleCode}`);
      if (g.scope === 'campus') {
        const campus = await tx.campus.findUnique({
          where: { id: g.campusId! },
        });
        if (!campus) throw new BadRequestException(`校区不存在: ${g.campusId}`);
      }
      // IKKRMQ 分配边界（service 层防御）：非超管操作者只能分配被标记为
      // 允许下放（assignableBy）且适用目标账号层级（applicableLevel）的角色；
      // 超管全可。现状账号写端点超管独占，本条为未来组织/校区下放的闸门。
      if (!canAssignRole(actor, role, targetLevel))
        throw new ForbiddenException(
          `角色 ${g.roleCode} 不允许由当前操作者分配（assignableBy=${role.assignableBy}` +
            `${role.applicableLevel ? `, applicableLevel=${role.applicableLevel}` : ''}，目标账号层级=${targetLevel}）`,
        );
    }
    const isSuperAccount = before.some(
      (b) => b.role.code === SUPER_ROLE_CODE && b.scope === 'platform',
    );
    if (isSuperAccount && account.status === 'active') {
      const keepsSuper = grants.some(
        (g) => g.roleCode === SUPER_ROLE_CODE && g.scope === 'platform',
      );
      if (!keepsSuper) {
        const others = await this.countActiveSupers(tx);
        if (others <= 1)
          throw new ForbiddenException('必须保留至少一个有效的超级管理员');
      }
    }
    const roleIds = new Map(
      (await tx.adminRole.findMany({ select: { id: true, code: true } })).map(
        (r) => [r.code, r.id],
      ),
    );
    await tx.adminAccountRole.deleteMany({ where: { accountId } });
    if (grants.length) {
      await tx.adminAccountRole.createMany({
        data: grants.map((g) => ({
          accountId,
          roleId: roleIds.get(g.roleCode)!,
          scope: g.scope,
          campusId: g.scope === 'campus' ? g.campusId! : null,
          grantedBy: actor.username,
        })),
      });
    }
    // 默认校区跟随授权（IKHMKR2 道 2026-09-22）：campusId 必须落在 campus 级
    // 授权集合内，失配（旧数据/换绑）则自动对齐首个校区级授权——
    // 防止登录上下文落在无授权校区导致空白侧栏（lidaomin 案例）
    const campusGrantIds = grants
      .filter((g) => g.scope === 'campus' && g.campusId)
      .map((g) => g.campusId!);
    if (campusGrantIds.length && !campusGrantIds.includes(account.campusId))
      await tx.adminAccount.update({
        where: { id: accountId },
        data: { campusId: campusGrantIds[0] },
      });
    await tx.adminAccount.update({
      where: { id: accountId },
      data: { sessionVersion: { increment: 1 }, rbacMigrated: true },
    });
    await this.bumpVersion(tx);
    await this.audit(tx, {
      operator: actor.username,
      action: 'rbac.grant.set',
      entityType: 'admin-account',
      entityId: accountId,
      campusId: account.campusId,
      before: before.map((b) => ({
        role: b.role.code,
        scope: b.scope,
        campusId: b.campusId,
      })),
      after: grants,
    });
  }

  /* ==================== 账号状态/改密 ==================== */

  async setAccountStatus(
    actor: { username: string },
    accountId: string,
    status: 'active' | 'disabled',
  ) {
    const r = await this.db.$transaction(async (tx) => {
      await this.lockSuperGuard(tx);
      return this.changeAccountStatus(tx, actor, accountId, status);
    });
    this.cache.clear();
    return r;
  }

  private async changeAccountStatus(
    tx: Prisma.TransactionClient,
    actor: { username: string },
    accountId: string,
    status: 'active' | 'disabled',
  ) {
    const account = await tx.adminAccount.findUnique({
      where: { id: accountId },
    });
    if (!account) throw new BadRequestException('账号不存在');
    if (account.status === status) return { id: accountId, status };
    if (status === 'disabled') {
      const isSuper = await tx.adminAccountRole.count({
        where: {
          accountId,
          scope: 'platform',
          role: { code: SUPER_ROLE_CODE },
        },
      });
      if (isSuper > 0) {
        const others = await this.countActiveSupers(tx);
        if (others <= 1)
          throw new ForbiddenException('不能停用最后一个有效的超级管理员');
      }
    }
    await tx.adminAccount.update({
      where: { id: accountId },
      data: { status },
    });
    await tx.adminAccount.update({
      where: { id: accountId },
      data: { sessionVersion: { increment: 1 } },
    });
    await this.bumpVersion(tx);
    await this.audit(tx, {
      operator: actor.username,
      action: `rbac.account.${status}`,
      entityType: 'admin-account',
      entityId: accountId,
      campusId: account.campusId,
      before: { status: account.status },
      after: { status },
    });
    return { id: accountId, status };
  }

  /**
   * IKKRMP：账号固定层级/组织入参校验与归一（仅超管可达——accounts 写端点
   * isSuperOnlyOperation 已拦截非超管）。合并语义：update 未传字段沿用现值，
   * 显式 null=清除回历史推导。规则（issue 拍板）：
   * - org 级必须指定组织，且组织须已存在；
   * - platform 级不得指定组织；campus/未定级同理（归属恒由 campusId 推导）。
   */
  private async resolveAccountOrgFields(
    input: {
      orgLevel?: 'platform' | 'org' | 'campus' | null;
      organizationId?: string | null;
    },
    existing?: {
      orgLevel: string | null;
      organizationId: string | null;
    } | null,
  ): Promise<{ orgLevel: string | null; organizationId: string | null }> {
    const orgLevel =
      input.orgLevel !== undefined
        ? (input.orgLevel ?? null)
        : (existing?.orgLevel ?? null);
    const organizationId =
      input.organizationId !== undefined
        ? input.organizationId?.trim() || null
        : (existing?.organizationId ?? null);
    if (orgLevel === 'org') {
      if (!organizationId)
        throw new BadRequestException('组织级账号必须指定所属组织');
      const org = await this.db.organization.findUnique({
        where: { id: organizationId },
        select: { id: true },
      });
      if (!org) throw new BadRequestException(`组织不存在: ${organizationId}`);
    } else if (organizationId) {
      throw new BadRequestException(
        '仅组织级账号可固定组织（platform/campus 级归属由校区推导）',
      );
    }
    return { orgLevel, organizationId };
  }

  /** Account fields, grants and audit commit together; all super changes share one lock. */
  async createAccount(actor: GrantActor, input: CreateAccountDto) {
    const passwordHash = await hash(input.password, 10);
    const org = await this.resolveAccountOrgFields(input);
    const account = await this.db.$transaction(async (tx) => {
      await this.lockSuperGuard(tx);
      if (
        await tx.adminAccount.findUnique({
          where: { username: input.username },
        })
      )
        throw new BadRequestException('用户名已存在');
      const campusId =
        input.grants?.find((g) => g.scope === 'campus')?.campusId ?? '';
      const created = await tx.adminAccount.create({
        data: {
          username: input.username,
          nickname: input.nickname ?? '',
          passwordHash,
          role: 'rbac',
          campusId,
          rbacMigrated: true,
          orgLevel: org.orgLevel,
          organizationId: org.organizationId,
        },
      });
      await this.replaceAccountGrants(
        tx,
        actor,
        created.id,
        input.grants ?? [],
      );
      await this.audit(tx, {
        operator: actor.username,
        action: 'rbac.account.create',
        entityType: 'admin-account',
        entityId: created.id,
        campusId,
        after: {
          username: input.username,
          nickname: created.nickname,
          orgLevel: org.orgLevel,
          organizationId: org.organizationId,
        },
      });
      return { id: created.id, username: created.username, campusId };
    });
    this.cache.clear();
    return account;
  }

  async updateAccount(
    actor: GrantActor,
    accountId: string,
    input: UpdateAccountDto,
  ) {
    if (
      input.nickname === undefined &&
      !input.password &&
      !input.status &&
      !input.grants &&
      input.orgLevel === undefined &&
      input.organizationId === undefined
    )
      throw new BadRequestException('没有可更新的字段');
    const passwordHash = input.password
      ? await hash(input.password, 10)
      : undefined;
    const account = await this.db.$transaction(async (tx) => {
      await this.lockSuperGuard(tx);
      const before = await tx.adminAccount.findUnique({
        where: { id: accountId },
      });
      if (!before) throw new BadRequestException('账号不存在');
      // 内置超管（道哥 2026-09-22）：系统唯一身份，不可编辑
      if (before.username === 'admin')
        throw new BadRequestException('内置超级管理员账号不可编辑');
      const org = await this.resolveAccountOrgFields(input, before);
      const orgChanged =
        org.orgLevel !== before.orgLevel ||
        org.organizationId !== before.organizationId;
      // IKKRMQ：同请求改层级+授权时按合并态校验分配边界（grants 先于账号行落库）
      if (input.grants)
        await this.replaceAccountGrants(
          tx,
          actor,
          accountId,
          input.grants,
          org.orgLevel,
        );
      if (input.status)
        await this.changeAccountStatus(tx, actor, accountId, input.status);
      const updated = await tx.adminAccount.update({
        where: { id: accountId },
        data: {
          ...(input.nickname !== undefined ? { nickname: input.nickname } : {}),
          ...(orgChanged
            ? { orgLevel: org.orgLevel, organizationId: org.organizationId }
            : {}),
          ...(passwordHash ? { passwordHash } : {}),
          // IKKRMP：数据边界变更即刻生效——bump 会话版本踢旧 token（同改密口径）
          ...(orgChanged || passwordHash
            ? { sessionVersion: { increment: 1 } }
            : {}),
        },
        select: {
          id: true,
          username: true,
          nickname: true,
          status: true,
          role: true,
        },
      });
      if (orgChanged) {
        await this.bumpVersion(tx);
        await this.audit(tx, {
          operator: actor.username,
          action: 'rbac.account.update',
          entityType: 'admin-account',
          entityId: accountId,
          campusId: before.campusId,
          before: {
            orgLevel: before.orgLevel,
            organizationId: before.organizationId,
          },
          after: { orgLevel: org.orgLevel, organizationId: org.organizationId },
        });
      }
      if (input.nickname !== undefined || passwordHash)
        await this.audit(tx, {
          operator: actor.username,
          action: 'rbac.account.update',
          entityType: 'admin-account',
          entityId: accountId,
          campusId: before.campusId,
          before: { nickname: before.nickname },
          after: { nickname: updated.nickname, passwordReset: !!passwordHash },
        });
      return updated;
    });
    this.cache.clear();
    return account;
  }

  async deleteAccount(actor: GrantActor, accountId: string) {
    if (actor.id === accountId)
      throw new BadRequestException('不能删除当前登录账号');
    await this.db.$transaction(async (tx) => {
      await this.lockSuperGuard(tx);
      const account = await tx.adminAccount.findUnique({
        where: { id: accountId },
      });
      if (!account) throw new BadRequestException('账号不存在');
      // 内置超管（道哥 2026-09-22）：系统唯一身份，不可删除
      if (account.username === 'admin')
        throw new BadRequestException('内置超级管理员账号不可删除');
      const isSuper = await tx.adminAccountRole.count({
        where: {
          accountId,
          scope: 'platform',
          role: { code: SUPER_ROLE_CODE, status: 'active' },
        },
      });
      if (
        isSuper &&
        account.status === 'active' &&
        (await this.countActiveSupers(tx)) <= 1
      )
        throw new ForbiddenException('必须保留至少一个有效的超级管理员');
      await tx.adminAccount.delete({ where: { id: accountId } });
      await this.bumpVersion(tx);
      await this.audit(tx, {
        operator: actor.username,
        action: 'rbac.account.delete',
        entityType: 'admin-account',
        entityId: accountId,
        campusId: account.campusId,
        before: { username: account.username, nickname: account.nickname },
      });
    });
    this.cache.clear();
    return { id: accountId, deleted: true };
  }

  /** 重置密码（超管操作）：bump 会话版本，该账号全部旧 token 失效。 */
  async resetAccountPassword(
    actor: { username: string },
    accountId: string,
    password: string,
  ) {
    if (!password || password.length < 8)
      throw new BadRequestException('密码至少 8 位');
    const passwordHash = await hash(password, 10);
    await this.db.$transaction(async (tx) => {
      const account = await tx.adminAccount.findUnique({
        where: { id: accountId },
      });
      if (!account) throw new BadRequestException('账号不存在');
      await tx.adminAccount.update({
        where: { id: accountId },
        data: { passwordHash, sessionVersion: { increment: 1 } },
      });
      await this.audit(tx, {
        operator: actor.username,
        action: 'rbac.account.reset-password',
        entityType: 'admin-account',
        entityId: accountId,
        campusId: account.campusId,
      });
    });
    this.cache.clear();
  }

  /* ==================== 角色管理（仅超管；menuCodes 全量重设） ==================== */

  listRoles() {
    return this.db.adminRole.findMany({
      orderBy: { createdAt: 'asc' },
      include: {
        _count: { select: { accounts: true } },
        adminRoleMenus: { include: { menu: { select: { code: true } } } },
      },
    });
  }

  /** 菜单树（管理页/角色勾选用）：按 orderNum 排序扁平行（前端组树），带 perms 模式。 */
  listMenus() {
    return this.db.adminMenu.findMany({
      where: { status: 'active' },
      orderBy: [{ orderNum: 'asc' }],
    });
  }

  /* ==================== 菜单管理（端点判权=rbac.menus.write 模式） ==================== */

  catalog() {
    return {
      views: MENU_NODES.filter((n) => n.type === 1).map((n) => ({
        key: n.code,
        name: n.name,
      })),
      permissions: ALL_PERM_PATTERNS.map((pattern) => ({
        pattern,
        name: MENU_NODES.filter((n) => n.perms?.includes(pattern))
          .map((n) => n.name)
          .join(' / '),
      })),
    };
  }

  private validateView(type: number, path: string, view: string) {
    if (type !== 1) return;
    if (
      !/^\/(?:[a-zA-Z0-9_-]+\/?)*$/.test(path) ||
      ['/login', '/access-denied'].includes(path)
    )
      throw new BadRequestException(
        '菜单路由必须为站内路径，且不能覆盖登录或无权限页',
      );
    const internal = MENU_NODES.some((n) => n.type === 1 && n.code === view);
    let external = false;
    try {
      external = new URL(view).protocol === 'https:';
    } catch {
      /* internal key */
    }
    if (!internal && !external)
      throw new BadRequestException('请选择已登记页面或填写 HTTPS 外链');
  }

  private static readonly PERM_PATTERN_RE =
    /^(GET|POST|PATCH|PUT|DELETE) \/admin\/\S+$/;

  /** perms 数组校验（蛋词模式串），返回可入库的逗号串 */
  private validatePerms(perms?: string[]): string | undefined {
    if (perms === undefined) return undefined;
    const bad = perms.filter((p) => !RbacService.PERM_PATTERN_RE.test(p));
    if (bad.length)
      throw new BadRequestException(
        `perms 模式非法（须为 "METHOD /admin/…"）: ${bad.join(',')}`,
      );
    const unknown = perms.filter((p) => !ALL_PERM_PATTERNS.includes(p));
    if (unknown.length) throw new BadRequestException('请选择已登记的接口权限');
    return [...new Set(perms)].join(',');
  }

  /** 建菜单节点（code 自动生成 custom-*，不与初始模板编码冲突） */
  async createMenu(
    actor: { username: string },
    input: {
      name: string;
      type: number;
      parentCode?: string;
      parentId?: string | null;
      viewPath?: string;
      keepAlive?: boolean;
      isShow?: boolean;
      perms?: string[];
      path?: string;
      icon?: string;
      orderNum?: number;
    },
  ) {
    if (![0, 1, 2].includes(input.type))
      throw new BadRequestException('type 只允许 0 目录 / 1 菜单 / 2 按钮');
    if (!input.name?.trim()) throw new BadRequestException('菜单名称不能为空');
    const perms = this.validatePerms(input.perms);
    const code = `custom-${randomUUID().slice(0, 8)}`;
    this.validateView(input.type, input.path ?? '', input.viewPath ?? '');
    const created = await this.db.$transaction(async (tx) => {
      await this.lockSuperGuard(tx);
      if (
        input.type === 1 &&
        (await tx.adminMenu.findFirst({ where: { type: 1, path: input.path } }))
      )
        throw new BadRequestException('该菜单路由已存在');
      let parentId: string | null = null;
      if (input.parentCode || input.parentId) {
        const parent = await tx.adminMenu.findUnique({
          where: input.parentId
            ? { id: input.parentId }
            : { code: input.parentCode },
        });
        if (!parent)
          throw new BadRequestException(`父节点不存在: ${input.parentCode}`);
        if (parent.type === 2)
          throw new BadRequestException('按钮节点下不可再挂子节点');
        parentId = parent.id;
      }
      const menu = await tx.adminMenu.create({
        data: {
          code,
          name: input.name.trim(),
          type: input.type,
          parentId,
          perms: perms ?? '',
          path: input.path ?? '',
          viewPath: input.viewPath ?? '',
          keepAlive: input.keepAlive ?? false,
          isShow: input.isShow ?? true,
          icon: input.icon ?? '',
          orderNum: input.orderNum ?? 0,
        },
      });
      await this.bumpVersion(tx);
      await this.audit(tx, {
        operator: actor.username,
        action: 'rbac.menu.create',
        entityType: 'admin-menu',
        entityId: menu.id,
        campusId: '',
        after: {
          code,
          name: menu.name,
          type: input.type,
          parentId,
          perms: input.perms ?? [],
        },
      });
      return menu;
    });
    this.cache.clear();
    return created;
  }

  /** 改菜单节点：所有节点均允许维护结构与表现字段。 */
  async updateMenu(
    actor: { username: string },
    id: string,
    input: {
      name?: string;
      icon?: string;
      orderNum?: number;
      isShow?: boolean;
      type?: number;
      perms?: string[];
      path?: string;
      parentId?: string | null;
      viewPath?: string;
      keepAlive?: boolean;
    },
  ) {
    if (input.type !== undefined && ![0, 1, 2].includes(input.type))
      throw new BadRequestException('type 只允许 0 目录 / 1 菜单 / 2 按钮');
    const perms = this.validatePerms(input.perms);
    const updated = await this.db.$transaction(async (tx) => {
      await this.lockSuperGuard(tx);
      const menu = await tx.adminMenu.findUnique({ where: { id } });
      if (!menu) throw new BadRequestException('菜单节点不存在');
      const type = input.type ?? menu.type;
      this.validateView(
        type,
        input.path ?? menu.path,
        input.viewPath ?? menu.viewPath,
      );
      if (type === 2 && (await tx.adminMenu.count({ where: { parentId: id } })))
        throw new BadRequestException('含子节点的目录或菜单不能改为按钮');
      if (
        type === 1 &&
        (await tx.adminMenu.findFirst({
          where: {
            id: { not: id },
            type: 1,
            path: input.path ?? menu.path,
          },
        }))
      )
        throw new BadRequestException('该菜单路由已存在');
      let parentId: string | null | undefined;
      if (input.parentId !== undefined) {
        if (!input.parentId) {
          parentId = null;
        } else {
          const parent = await tx.adminMenu.findUnique({
            where: { id: input.parentId },
          });
          if (!parent) throw new BadRequestException('父节点不存在');
          if (parent.type === 2)
            throw new BadRequestException('按钮节点下不可再挂子节点');
          if (parent.id === id)
            throw new BadRequestException('父节点不能是自身');
          // 防环：沿新父链上溯，撞到自身即拒绝
          let cur: string | null = parent.parentId;
          while (cur) {
            if (cur === id)
              throw new BadRequestException('不可将节点挂到自己的子孙节点下');
            cur =
              (await tx.adminMenu.findUnique({ where: { id: cur } }))
                ?.parentId ?? null;
          }
          parentId = parent.id;
        }
      }
      const row = await tx.adminMenu.update({
        where: { id },
        data: {
          ...(input.viewPath !== undefined ? { viewPath: input.viewPath } : {}),
          ...(input.keepAlive !== undefined
            ? { keepAlive: input.keepAlive }
            : {}),
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.icon !== undefined ? { icon: input.icon } : {}),
          ...(input.orderNum !== undefined ? { orderNum: input.orderNum } : {}),
          ...(input.isShow !== undefined ? { isShow: input.isShow } : {}),
          ...(input.type !== undefined ? { type: input.type } : {}),
          ...(perms !== undefined ? { perms } : {}),
          ...(input.path !== undefined ? { path: input.path } : {}),
          ...(parentId !== undefined ? { parentId } : {}),
        },
      });
      await this.bumpVersion(tx);
      await this.audit(tx, {
        operator: actor.username,
        action: 'rbac.menu.update',
        entityType: 'admin-menu',
        entityId: id,
        campusId: '',
        before: {
          name: menu.name,
          icon: menu.icon,
          orderNum: menu.orderNum,
          isShow: menu.isShow,
          type: menu.type,
          perms: menu.perms,
          path: menu.path,
          parentId: menu.parentId,
        },
        after: input,
      });
      return row;
    });
    this.cache.clear();
    return updated;
  }

  /** 删除菜单节点：递归删除整棵子树；role_menu 引用由级联清理。 */
  async deleteMenu(actor: { username: string }, id: string) {
    const result = await this.db.$transaction(async (tx) => {
      const menu = await tx.adminMenu.findUnique({ where: { id } });
      if (!menu) throw new BadRequestException('菜单节点不存在');
      // 递归收集整棵子树。
      const subtree = [menu];
      for (let i = 0; i < subtree.length; i++) {
        const children = await tx.adminMenu.findMany({
          where: { parentId: subtree[i].id },
        });
        for (const c of children) {
          if (!subtree.some((s) => s.id === c.id)) subtree.push(c);
        }
      }
      const ids = subtree.map((m) => m.id);
      await tx.adminMenu.deleteMany({ where: { id: { in: ids } } });
      await this.bumpVersion(tx);
      await this.audit(tx, {
        operator: actor.username,
        action: 'rbac.menu.delete',
        entityType: 'admin-menu',
        entityId: id,
        campusId: '',
        before: { codes: subtree.map((m) => m.code) },
      });
      return { id, deleted: ids.length, codes: subtree.map((m) => m.code) };
    });
    this.cache.clear();
    return result;
  }

  private async assertMenuCodes(tx: Prisma.TransactionClient, codes: string[]) {
    const rows = await tx.adminMenu.findMany({
      where: { code: { in: codes }, status: 'active' },
      select: { code: true },
    });
    const valid = new Set(rows.map((r) => r.code));
    const bad = codes.filter((c) => !valid.has(c));
    if (bad.length)
      throw new BadRequestException(`未登记的菜单节点: ${bad.join(',')}`);
    return rows;
  }

  async createRole(
    actor: { username: string },
    input: { code: string; name: string; remark?: string; menuCodes: string[] },
  ) {
    const code = input.code.trim();
    if (!/^[a-z0-9-]{2,40}$/.test(code))
      throw new BadRequestException(
        '角色编码仅限小写字母/数字/连字符，2-40 位',
      );
    if (ROLE_TEMPLATES.some((t) => t.code === code) || code === SUPER_ROLE_CODE)
      throw new BadRequestException('该角色编码为内置保留');
    const created = await this.db.$transaction(async (tx) => {
      const exists = await tx.adminRole.findUnique({ where: { code } });
      if (exists) throw new BadRequestException('角色编码已存在');
      const menus = await this.assertMenuCodes(tx, [
        ...new Set(input.menuCodes),
      ]);
      const role = await tx.adminRole.create({
        data: {
          code,
          name: input.name.trim(),
          remark: input.remark ?? '',
          seeded: true,
          menusMigrated: true,
        },
      });
      if (menus.length) {
        const ids = (
          await tx.adminMenu.findMany({
            where: { code: { in: menus.map((m) => m.code) } },
            select: { id: true },
          })
        ).map((m) => m.id);
        await tx.adminRoleMenu.createMany({
          data: ids.map((menuId) => ({ roleId: role.id, menuId })),
        });
      }
      await this.bumpVersion(tx);
      await this.audit(tx, {
        operator: actor.username,
        action: 'rbac.role.create',
        entityType: 'admin-role',
        entityId: role.id,
        after: { code, name: input.name, menuCodes: input.menuCodes },
      });
      return role;
    });
    this.cache.clear();
    return created;
  }

  async updateRole(
    actor: { username: string },
    roleId: string,
    input: {
      name?: string;
      remark?: string;
      status?: 'active' | 'disabled';
      menuCodes?: string[];
    },
  ) {
    const before = await this.db.adminRole.findUnique({
      where: { id: roleId },
    });
    if (!before) throw new BadRequestException('角色不存在');
    if (before.builtin) throw new ForbiddenException('内置超级管理员不可编辑');
    await this.db.$transaction(async (tx) => {
      await this.lockSuperGuard(tx);
      let menuCodesBefore: string[] | undefined;
      if (input.menuCodes) {
        await this.assertMenuCodes(tx, [...new Set(input.menuCodes)]);
        const oldRows = await tx.adminRoleMenu.findMany({
          where: { roleId },
          include: { menu: { select: { code: true } } },
        });
        menuCodesBefore = oldRows.map((r) => r.menu.code);
      }
      await tx.adminRole.update({
        where: { id: roleId },
        data: {
          menusMigrated: true,
          ...(input.name ? { name: input.name.trim() } : {}),
          ...(input.remark !== undefined ? { remark: input.remark } : {}),
          ...(input.status ? { status: input.status } : {}),
        },
      });
      if (input.menuCodes) {
        const menus = await tx.adminMenu.findMany({
          where: { code: { in: [...new Set(input.menuCodes)] } },
          select: { id: true },
        });
        await tx.adminRoleMenu.deleteMany({ where: { roleId } });
        if (menus.length)
          await tx.adminRoleMenu.createMany({
            data: menus.map((m) => ({ roleId, menuId: m.id })),
          });
      }
      await this.bumpVersion(tx);
      await this.audit(tx, {
        operator: actor.username,
        action: 'rbac.role.update',
        entityType: 'admin-role',
        entityId: roleId,
        before: {
          name: before.name,
          status: before.status,
          menuCodes: menuCodesBefore,
        },
        after: input,
      });
    });
    this.cache.clear();
  }

  async deleteRole(actor: { username: string }, roleId: string) {
    await this.db.$transaction(async (tx) => {
      await this.lockSuperGuard(tx);
      const role = await tx.adminRole.findUnique({
        where: { id: roleId },
        include: { _count: { select: { accounts: true } } },
      });
      if (!role) throw new BadRequestException('角色不存在');
      if (role.builtin) throw new ForbiddenException('内置超级管理员不可删除');
      if (role._count.accounts > 0)
        throw new BadRequestException(
          `仍有 ${role._count.accounts} 条账号授权引用该角色，先撤权再删除`,
        );
      await tx.adminRoleMenu.deleteMany({ where: { roleId } });
      await tx.adminRole.delete({ where: { id: roleId } });
      await this.bumpVersion(tx);
      await this.audit(tx, {
        operator: actor.username,
        action: 'rbac.role.delete',
        entityType: 'admin-role',
        entityId: roleId,
        before: { code: role.code, name: role.name },
      });
    });
    this.cache.clear();
  }

  /** 权限目录（type=2 按钮行，只读展示） */
  listPermissions() {
    return this.db.adminMenu.findMany({
      where: { type: 2, status: 'active' },
      orderBy: [{ orderNum: 'asc' }],
    });
  }

  /** 授权审计 */
  listRbacAudit(page = 1, pageSize = 50) {
    return this.db.auditLog.findMany({
      where: {
        OR: [
          { action: { startsWith: 'rbac.' } },
          { entityType: 'sensitive-access' },
        ],
      },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
  }

  /** 指定账号的有效权限预览 */
  async previewAccount(accountId: string) {
    const account = await this.db.adminAccount.findUnique({
      where: { id: accountId },
    });
    if (!account) throw new BadRequestException('账号不存在');
    return this.buildMeResponse(account);
  }
}
