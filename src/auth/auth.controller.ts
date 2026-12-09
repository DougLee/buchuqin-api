import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  Patch,
  Post,
  Req,
  Query,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtService } from '@nestjs/jwt';
import { NotificationsService } from '../notifications/notifications.service';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import {
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Optional, SetMetadata } from '@nestjs/common';
import { compare, hash } from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { ok } from '../common/api-response';
import { ADMIN_CAMPUS_ID } from '../common/campus';
import {
  campusOrganizationId,
  resolveMiniProgramOrganization,
  type MiniProgramKind,
} from '../common/organization';
import { PrismaService } from '../database/prisma.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { USER_ROLES_KEY, UserRoleGuard } from './user-role.guard';
import type { AuthRequest, AuthUser } from './jwt-auth.guard';
import { BusinessService } from '../business/business.service';
import { RbacService } from '../admin/rbac/rbac.service';

class AdminLoginDto {
  @IsString()
  username!: string;
  @IsString()
  @MinLength(1)
  password!: string;
}

class ChangePasswordDto {
  @IsString()
  oldPassword!: string;
  @IsString()
  @MinLength(8, { message: '新密码至少 8 位' })
  newPassword!: string;
}

class WechatLoginDto {
  // wx.login 返回的临时登录凭证 code。
  @IsString()
  code!: string;
  // 发起登录的小程序 appid（双小程序各自一对凭证，后端按 appid 路由 secret）。
  @IsString()
  @IsOptional()
  appid?: string;
  // IKGZSU 跨校区分享：分享链路落地校区——新用户首登优先采用（须为开放中
  // 真实运营校区，非法值静默忽略走 fallback）；老用户忽略（不改已绑定校区）。
  @IsString()
  @IsOptional()
  campusId?: string;
}

/** IKSN19 会员预检（删小程序重装后已注册用户免弹校区确认页）：code 一次性，
 *  预检与登录各用各的 code（wx.login 可重复调用）。 */
class MemberCheckDto {
  @IsString()
  code!: string;
  @IsString()
  @IsOptional()
  appid?: string;
}

class PhoneDto {
  // IK9SO4：button open-type="getPhoneNumber" 下发的动态令牌，
  // 后端调微信 getuserphonenumber 换真实号码（优先通道）。
  @IsOptional()
  @IsString()
  code?: string;
  // 直传号码为兼容通道（演示/回调失败兜底），二选一。
  @IsOptional()
  @Matches(/^1\d{10}$/, { message: '手机号格式不正确' })
  phone?: string;
}

/** 用户资料自助修改（IK9ROG）：昵称/头像落库。 */
class UpdateProfileDto {
  @IsOptional()
  @IsString()
  @Matches(/^.{1,12}$/, { message: '昵称为 1-12 个字符' })
  nickname?: string;

  @IsOptional()
  @IsString()
  @Matches(/^https?:\/\//, { message: '头像须为 http(s) 地址' })
  @MaxLength(500)
  avatar?: string;
}

/** 员工微信绑定（IK8W5Q）：首次登录用工号+姓名换绑 openid。
 *  姓名双因子是 MVP 折衷（无短信/邮箱校验通道），防纯工号枚举绑定。 */
class StaffBindDto {
  @IsString()
  code!: string;
  @IsString()
  staffNo!: string;
  @IsString()
  name!: string;
  @IsString()
  @IsOptional()
  appid?: string;
}

/** 切换校区（IKAJT2）：目标校区 id；服务层校验开放状态并清跨校区数据。 */
class SelectCampusDto {
  @IsString()
  campusId!: string;
}

interface WechatCredentials {
  appid: string;
  secret: string;
  kind: MiniProgramKind;
}

@ApiTags('认证')
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly jwt: JwtService,
    private readonly db: PrismaService,
    private readonly business: BusinessService,
    private readonly rbac: RbacService,
    // IKI3ZP：登录补录 unionId 后触发服务号绑定对账（Optional 兼容既有测试构造）
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  /**
   * 后台账号密码登录（ADR-0004 / IK9JHP）：AdminAccount 表 + bcrypt 校验，
   * 取代 test-login 角色卡直通。统一 401 文案防账号枚举；按 IP 限流防爆破。
   */
  @Post('admin-login')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '管理后台账号密码登录（AdminAccount + bcrypt）' })
  async adminLogin(@Body() body: AdminLoginDto) {
    let account = await this.db.adminAccount.findUnique({
      where: { username: body.username?.trim() ?? '' },
    });
    // 账号不存在与密码错误同文案同状态码，防枚举。
    const passwordOk = account
      ? await compare(body.password ?? '', account.passwordHash)
      : false;
    if (!account || !passwordOk)
      throw new UnauthorizedException('账号或密码不正确');
    // RBAC V1：停用账号登录双拒（旧 token 也会被 Guard 拦）
    if (account.status === 'disabled')
      throw new UnauthorizedException('账号已停用，请联系超级管理员');
    // Optional single-session policy: a successful login revokes older sessions.
    // Match the verified hash and active status again so a concurrent reset/disable cannot be bypassed.
    if (process.env.ADMIN_SINGLE_SESSION === 'true') {
      try {
        account = await this.db.adminAccount.update({
          where: {
            id: account.id,
            passwordHash: account.passwordHash,
            status: 'active',
          },
          data: { sessionVersion: { increment: 1 } },
        });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2025'
        )
          throw new UnauthorizedException('账号状态已改变，请重新登录');
        throw error;
      }
    }
    // 默认校区兜底（IKHMKR2 道 2026-09-22）：RBAC 账号的所属校区必须落在
    // campus 级授权集合内——历史脏数据失配时自动落首个授权校区并回写，
    // 防止登录上下文无任何权限（空白侧栏/页面不可访问，lidaomin 案例）
    let loginCampusId = account.campusId;
    if (account.role === 'rbac') {
      const campusGrants = await this.db.adminAccountRole.findMany({
        where: {
          accountId: account.id,
          scope: 'campus',
          campusId: { not: null },
        },
        orderBy: { createdAt: 'asc' },
        select: { campusId: true },
      });
      const grantIds = campusGrants.map((g) => g.campusId!);
      if (grantIds.length && !grantIds.includes(account.campusId)) {
        loginCampusId = grantIds[0];
        await this.db.adminAccount.update({
          where: { id: account.id },
          data: { campusId: loginCampusId },
        });
      }
    }
    const claims: AuthUser = {
      id: account.id,
      campusId: loginCampusId,
      role: account.role as AuthUser['role'],
      sv: account.sessionVersion,
    };
    return ok({
      token: this.jwt.sign(claims),
      user: {
        ...claims,
        nickname: account.nickname || account.username,
        phone: '',
        avatar: '',
      },
    });
  }

  /**
   * 后台账号自助改密（IK9KWO）：验旧密码 → 更新 hash。
   * 仅 AdminAccount 持有者可用（小程序用户/员工无密码体系）。
   */
  @Post('change-password')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '自助修改密码（需旧密码，仅后台账号）' })
  async changePassword(
    @Req() req: AuthRequest,
    @Body() body: ChangePasswordDto,
  ) {
    const account = await this.db.adminAccount.findUnique({
      where: { id: req.user.id },
    });
    if (!account) throw new BadRequestException('该账号类型不支持修改密码');
    this.rbac.assertSession(account, req.user.sv);
    if (!(await compare(body.oldPassword ?? '', account.passwordHash)))
      throw new UnauthorizedException('原密码不正确');
    // RBAC V1：改密即 bump 会话版本——本账号全部旧 token（含当前）即刻失效，需重新登录
    await this.db.adminAccount.update({
      where: { id: account.id },
      data: {
        passwordHash: await hash(body.newPassword, 10),
        sessionVersion: { increment: 1 },
      },
    });
    return ok({ id: account.id }, '密码已更新，请重新登录');
  }

  /** 用户资料自助修改（IK9ROG）：昵称/头像落库，DB 为准（前端本地 storage 仅展示加速）。 */
  @Patch('profile')
  @UseGuards(JwtAuthGuard, UserRoleGuard)
  @SetMetadata(USER_ROLES_KEY, ['user'])
  @ApiBearerAuth()
  async updateProfile(@Req() req: AuthRequest, @Body() body: UpdateProfileDto) {
    const data: { nickname?: string; avatar?: string } = {};
    if (body.nickname?.trim()) data.nickname = body.nickname.trim();
    if (body.avatar) data.avatar = body.avatar;
    if (!Object.keys(data).length)
      throw new BadRequestException('没有可更新的资料字段');
    const user = await this.db.user.update({
      where: { id: req.user.id },
      data,
    });
    return ok({ nickname: user.nickname, avatar: user.avatar }, '资料已更新');
  }

  @Get('profile')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  async profile(@Req() req: AuthRequest) {
    if (req.user.role === 'user') {
      // 陈旧/无效 token（用户已删）给 401 而非 500（线上曾因旧 token 刷屏 P2025）
      const user = await this.db.user.findUnique({
        where: { id: req.user.id },
        include: { addresses: true },
      });
      if (!user) throw new UnauthorizedException('登录已失效，请重新登录');
      return ok({
        ...req.user,
        nickname: user.nickname,
        phone: user.phone,
        avatar: user.avatar,
        defaultAddressId: user.addresses.find((a) => a.isDefault)?.id ?? null,
      });
    }
    // 后台账号（旧五角色 + V1 'rbac' 标记账号）一律来自 AdminAccount 表。
    const adminAccount = await this.db.adminAccount.findUnique({
      where: { id: req.user.id },
    });
    if (adminAccount) {
      return ok({
        ...req.user,
        nickname:
          adminAccount.nickname || adminAccount.username || '平台管理员',
        phone: '',
      });
    }
    if (
      ['hq', 'admin', 'operations', 'warehouse', 'finance'].includes(
        req.user.role,
      )
    ) {
      return ok({ ...req.user, nickname: '平台管理员', phone: '' });
    }
    const staff = await this.db.staff.findUnique({
      where: { id: req.user.id },
    });
    return ok(
      staff
        ? { ...req.user, nickname: staff.name, phone: '' }
        : { ...req.user, nickname: '平台管理员', phone: '' },
    );
  }

  /**
   * 双小程序凭证路由（IK8W5Q）：用户端/履约端各一对 appid+secret，
   * 客户端登录时带 appid 挑选对应凭证；未传 appid 用第一对配好的（兼容旧单对部署）。
   */
  private envWechatCredentials(appid?: string): WechatCredentials | undefined {
    const pairs = [
      {
        appid: process.env.WX_APPID_USER,
        secret: process.env.WX_SECRET_USER,
        kind: 'user' as const,
      },
      {
        appid: process.env.WX_APPID_DELIVERY,
        secret: process.env.WX_SECRET_DELIVERY,
        kind: 'delivery' as const,
      },
      {
        appid: process.env.WX_APPID,
        secret: process.env.WX_SECRET,
        kind: 'user' as const,
      }, // 旧单对配置
    ].filter((p): p is WechatCredentials => Boolean(p.appid && p.secret));
    return appid ? pairs.find((p) => p.appid === appid) : pairs[0];
  }

  /**
   * 多租户凭证：env 保留组织 A 兼容；其他组织分别从用户端/履约端配置读取。
   * 返回 kind 作为登录分流唯一依据，不能再用“是否等于全局履约 AppID”判断。
   */
  private async wechatCredentials(
    appid?: string,
    expectedKind?: MiniProgramKind,
  ): Promise<WechatCredentials | undefined> {
    const env = this.envWechatCredentials(appid);
    if (env || !appid)
      return env && (!expectedKind || env.kind === expectedKind)
        ? env
        : undefined;
    const organization = await this.db.organization.findFirst({
      where: {
        OR: [
          { wxAppId: appid, wxSecret: { not: null } },
          { deliveryWxAppId: appid, deliveryWxSecret: { not: null } },
        ],
      },
      select: {
        wxAppId: true,
        wxSecret: true,
        deliveryWxAppId: true,
        deliveryWxSecret: true,
      },
    });
    const delivery =
      organization?.deliveryWxAppId?.trim() === appid &&
      organization.deliveryWxSecret?.trim()
        ? {
            appid,
            secret: organization.deliveryWxSecret.trim(),
            kind: 'delivery' as const,
          }
        : undefined;
    const user =
      organization?.wxAppId?.trim() === appid && organization.wxSecret?.trim()
        ? {
            appid,
            secret: organization.wxSecret.trim(),
            kind: 'user' as const,
          }
        : undefined;
    const resolved = delivery ?? user;
    return resolved && (!expectedKind || resolved.kind === expectedKind)
      ? resolved
      : undefined;
  }

  /** 微信登录环境是否已配置（任一对 WX_*_APPID/WX_*_SECRET 齐备）。 */
  private async wechatConfigured() {
    if (this.envWechatCredentials()) return true;
    return Boolean(
      await this.db.organization.findFirst({
        where: {
          OR: [
            { wxAppId: { not: null }, wxSecret: { not: null } },
            {
              deliveryWxAppId: { not: null },
              deliveryWxSecret: { not: null },
            },
          ],
        },
        select: { id: true },
      }),
    );
  }

  /** wx.code2session 换 openid（双小程序共用，凭证由 appid 路由） */
  private async code2Session(
    credentials: Pick<WechatCredentials, 'appid' | 'secret'>,
    code: string,
  ) {
    let session: {
      openid?: string;
      unionid?: string;
      errcode?: number;
      errmsg?: string;
    };
    try {
      const response = await fetch(
        `https://api.weixin.qq.com/sns/jscode2session?appid=${encodeURIComponent(
          credentials.appid,
        )}&secret=${encodeURIComponent(
          credentials.secret,
        )}&js_code=${encodeURIComponent(code)}&grant_type=authorization_code`,
        { signal: AbortSignal.timeout(5000) },
      );
      session = (await response.json()) as typeof session;
    } catch {
      throw new HttpException('微信登录服务暂不可用', HttpStatus.BAD_GATEWAY);
    }
    if (!session.openid || session.errcode)
      throw new BadRequestException(
        `微信登录失败：${session.errmsg ?? '未返回 openid'}`,
      );
    return session;
  }

  @Post('wechat-login')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  // 道哥 2026-10-16：10→30/分——多品牌测试期同 IP 多设备反复冷启动误伤限流
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: '微信小程序登录（wx.code2Session，未配置 WX_* 时返回 501）',
  })
  async wechatLogin(@Body() body: WechatLoginDto) {
    // env 门控：未配置微信凭证直接 501，不回退 test-login 演示通道。
    if (!body.code?.trim())
      throw new BadRequestException('缺少微信登录凭证 code');
    const credentials = await this.wechatCredentials(body.appid?.trim());
    if (!credentials && !(await this.wechatConfigured()))
      throw new HttpException('微信登录未配置', HttpStatus.NOT_IMPLEMENTED);
    if (!credentials)
      throw new BadRequestException('该小程序未配置微信登录凭证');
    const session = await this.code2Session(credentials, body.code.trim());
    // IKKRMO（ADR-0001）：按本次登录实际使用的 AppID 解析组织身份（用户端/
    // 履约端共用）。命中 → 用户/员工限定该组织校区集合；未命中（组织 A 未
    // 登记 wxAppId 的现状）→ null，走 env 单组织兼容路径，现有行为一字不变。
    // 安全铁律：组织身份只认服务端凭证路由后的 credentials.appid，不接受
    // 客户端传 organizationId 等组织参数。
    const organization = await resolveMiniProgramOrganization(
      this.db,
      credentials.appid,
      credentials.kind,
    );
    // 履约端小程序 → 员工通道：openid 必须已绑定 Staff，未绑定引导走 staff-bind
    if (credentials.kind === 'delivery') {
      const staff = await this.db.staff.findUnique({
        where: { openid: session.openid },
      });
      if (!staff || staff.status === 'deleted')
        throw new NotFoundException('该微信未绑定员工账号，请用工号绑定后登录');
      // IKKRMO 跨组织员工：登录小程序解析到组织而员工校区不属该组织 →
      // 拒绝（openid per-app 隔离，正常不会发生，防运营迁移校区后的串号）。
      // 组织未登记 wxAppId 现状解析 null 不校验，行为不变。
      const staffOrganizationId = await campusOrganizationId(
        this.db,
        staff.campusId,
      );
      const expectedOrganizationId =
        organization?.id ??
        (credentials.appid === process.env.WX_APPID_DELIVERY ? 'org-a' : null);
      if (
        (organization && staffOrganizationId !== expectedOrganizationId) ||
        (!organization &&
          expectedOrganizationId &&
          staffOrganizationId &&
          staffOrganizationId !== expectedOrganizationId)
      )
        throw new ForbiddenException('该账号不属于当前小程序所在组织');
      // IKI3ZP：登录侧写补录 unionId（服务号关注事件按 unionid 自动绑定派单
      // 通道）。IKXLV5：unionId 唯一约束已放开——同一微信可在多个组织做员工
      // 并各自落同一 unionid，此前"唯一冲突静默跳过"导致的跨组织绑不上问题
      // 不复存在；catch 仅防库异常阻塞登录主流程
      this.logger.log(
        `骑手静默登录诊断：staff=${staff.staffNo} code2session unionid=${session.unionid ?? '未返回（用户未关注同平台服务号或绑定不一致）'}`,
      );
      if (session.unionid && staff.unionId !== session.unionid) {
        await this.db.staff
          .update({
            where: { id: staff.id },
            data: { unionId: session.unionid },
          })
          .catch(() => undefined);
        // 时序缝隙兜底：先绑定后关注的骑手会错过关注事件——补录 unionId 后
        // 全量对账各组织服务号关注者，把漏绑的补上（fire-and-forget，IKXLV5）
        void this.notifications?.syncGzhBindings().catch(() => undefined);
      }
      const claims: AuthUser = {
        id: staff.id,
        campusId: staff.campusId,
        role: staff.role as AuthUser['role'],
        organizationId:
          expectedOrganizationId ?? staffOrganizationId ?? undefined,
        appKind: 'delivery',
      };
      return ok({
        token: this.jwt.sign(claims),
        user: { ...claims, nickname: staff.name, phone: '', avatar: '' },
      });
    }
    // 用户端小程序 → 买家通道：首次登录创建用户（昵称"微信用户"、手机号空，
    // 后续 POST /auth/phone 绑定），campusId 取默认校园（第一个 campus）。
    // IKDETO 迎新礼包：首建档标记（函数级，响应透出 isNewUser）
    this.logger.log(
      `用户端登录诊断（IKI3ZP 排查）：appid=${credentials.appid} unionid=${session.unionid ?? '未返回'}`,
    );
    let created = false;
    let user = await this.db.user.findUnique({
      where: { openid: session.openid },
    });
    // IKKRMO 老用户防御校验：openid per-app 唯一，正常不会跨组织；但运营把
    // 校区迁到其他组织等脏数据会让用户校区与登录组织不符——拒绝登录防串号
    //（组织未登记 wxAppId 现状解析 null 不校验，行为不变）。
    if (
      user &&
      organization &&
      (await campusOrganizationId(this.db, user.campusId)) !== organization.id
    )
      throw new ForbiddenException('该账号不属于当前小程序所在组织');
    if (!user) {
      // IKGZSU 跨校区分享：新用户首登优先采用分享链路带来的校区（body.campusId），
      // 须为开放中真实运营校区（type=campus + status=active，排除官方库/总部仓
      // 伪校区），非法值静默忽略；自然流量 fallback 同口径取最早真实运营校区
      //（修复原「最早校区」会把新用户落进官方商品库伪校区的隐患）。
      // IKKRMO 多租户：解析到组织时，分享校区与 fallback 校区都限定在该组织
      // 开放校区集合内；分享的是它组织校区 → 明确 400 拒绝（防跨组织导流），
      // 不存在/伪校区仍静默忽略（兼容现状）。组织=null 时两处查询均不加组织
      // 限定，与现状完全一致。
      const realCampus = { type: 'campus', status: 'active' } as const;
      const orgScope = organization ? { organizationId: organization.id } : {};
      const shared = body.campusId?.trim();
      let campus = shared
        ? await this.db.campus.findFirst({
            where: { id: shared, ...realCampus, ...orgScope },
          })
        : null;
      if (!campus && shared && organization) {
        const crossOrg = await this.db.campus.findFirst({
          where: { id: shared, ...realCampus },
        });
        if (crossOrg)
          throw new BadRequestException('分享校区不属于当前小程序所在组织');
      }
      campus =
        campus ??
        (await this.db.campus.findFirst({
          where: { ...realCampus, ...orgScope },
          orderBy: { createdAt: 'asc' },
        })) ??
        null;
      // 已识别组织的小程序绝不能回落到平台默认校区，否则会先创建跨组织
      // 脏账号，并在下一次登录时被上方组织隔离校验永久拒绝。
      if (organization && !campus)
        throw new BadRequestException('当前小程序所属组织暂无开放校区');
      try {
        user = await this.db.user.create({
          data: {
            campusId: campus?.id ?? ADMIN_CAMPUS_ID,
            nickname: '微信用户',
            phone: '',
            role: 'user',
            openid: session.openid,
            ...(session.unionid ? { unionId: session.unionid } : {}),
          },
        });
        created = true;
      } catch (e) {
        // IKC7WB 并发首登竞态：另一请求已建同 openid 用户，读取返回（败者复用胜者）
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === 'P2002'
        ) {
          user = await this.db.user.findUnique({
            where: { openid: session.openid },
          });
        }
        if (!user) throw e;
      }
      if (created) {
        // IKDCVO 新人注册券：仅首建档发放（败者复用胜者不发）；
        // 发券失败不阻塞登录，吞错留痕。
        try {
          await this.business.grantSignupCoupons(user.id, user.campusId);
        } catch (err) {
          this.logger.warn(
            `signup coupon grant failed userId=${user.id}: ${String(err)}`,
          );
        }
      }
    }
    if (session.unionid && user.unionId !== session.unionid) {
      await this.db.user
        .update({ where: { id: user.id }, data: { unionId: session.unionid } })
        .catch(() => undefined);
      user = { ...user, unionId: session.unionid };
      void this.notifications?.syncGzhBindings().catch(() => undefined);
    }
    const claims: AuthUser = {
      id: user.id,
      campusId: user.campusId,
      role: 'user',
      organizationId:
        organization?.id ??
        (await campusOrganizationId(this.db, user.campusId)) ??
        undefined,
      appKind: 'user',
    };
    return ok({
      token: this.jwt.sign(claims),
      // IKDETO 迎新礼包：当次注册（首建档）标记，C 端据此弹一次新人礼包
      isNewUser: created,
      user: {
        ...claims,
        nickname: user.nickname,
        phone: user.phone,
        avatar: user.avatar,
      },
    });
  }

  /**
   * IKSN19 校区确认页数据源：登录前可调的本组织开放校区列表。
   * 按 appid 解析组织（与 wechat-login 同一入口 resolveMiniProgramOrganization，
   * env 兼容路径解析 null → 不加组织限定，与 login fallback 同口径）；
   * 仅暴露展示字段。小程序端据此渲染校区确认页：多校区弹确认页（分享链路
   * 预选分享校区），单校区静默带唯一 campusId 登录。
   */
  @Get('mini-program-campuses')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({
    summary: '小程序开放校区列表（登录前可调，按 appid 识别组织）',
  })
  async miniProgramCampuses(@Query('appid') appid?: string) {
    const trimmed = appid?.trim();
    if (!trimmed) throw new BadRequestException('缺少小程序 appid');
    const organization = await resolveMiniProgramOrganization(
      this.db,
      trimmed,
      'user',
    );
    return ok(
      await this.db.campus.findMany({
        where: {
          type: 'campus',
          status: 'active',
          ...(organization ? { organizationId: organization.id } : {}),
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, shortName: true },
      }),
    );
  }

  /**
   * IKSN19 会员预检：删小程序重装（storage 清空）后，已注册用户前端无从
   * 判断是否弹过校区确认页——冷启动先以 code 换 openid 查询注册态。
   * 已注册返回既有校区（前端据此显式登录不弹框）；未注册 registered=false
   * 走校区确认页。code 一次性：预检与登录各用各的 code。查询失败由前端
   * 兜底走确认页（退化现状，不会更差）。
   */
  @Post('member-check')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: '会员预检（匿名，code 换 openid 查注册态与既有校区）',
  })
  async memberCheck(@Body() body: MemberCheckDto) {
    if (!body.code?.trim())
      throw new BadRequestException('缺少微信登录凭证 code');
    const credentials = await this.wechatCredentials(body.appid?.trim());
    if (!credentials && !(await this.wechatConfigured()))
      throw new HttpException('微信登录未配置', HttpStatus.NOT_IMPLEMENTED);
    if (!credentials)
      throw new BadRequestException('该小程序未配置微信登录凭证');
    const session = await this.code2Session(credentials, body.code.trim());
    const user = await this.db.user.findUnique({
      where: { openid: session.openid },
      select: { campusId: true },
    });
    return ok({
      registered: !!user,
      campusId: user?.campusId ?? '',
    });
  }

  /**
   * 切换校区（IKAJT2 选校区/切换流程）：JWT 带 campusId claim，切换必须换发
   * token——返回体与登录一致，前端按登录同款落新会话。旧校区购物车清除、
   * 旧校区地址取消默认（行保留），商品/价格/门槛随新校区生效。
   */
  @Post('campuses/select')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: '切换我的校区（用户端，返回换发 token）' })
  async selectCampus(@Req() req: AuthRequest, @Body() body: SelectCampusDto) {
    if (req.user.role !== 'user')
      throw new ForbiddenException('仅用户端账号可切换校区');
    const user = await this.business.switchUserCampus(
      req.user.id,
      body.campusId.trim(),
    );
    const claims: AuthUser = {
      id: user.id,
      campusId: user.campusId,
      role: 'user',
      organizationId:
        (await campusOrganizationId(this.db, user.campusId)) ?? undefined,
      appKind: 'user',
    };
    return ok(
      {
        token: this.jwt.sign(claims),
        user: {
          ...claims,
          nickname: user.nickname,
          phone: user.phone,
          avatar: user.avatar,
        },
      },
      '校区已切换',
    );
  }

  /* ---------- 后台账号校区上下文切换：
     数据范围是唯一边界：平台账号可切全部校区，组织账号可切所属组织校区，
     校区账号只能切账号明确授权的校区。角色只决定功能，不能放大数据范围。 ---------- */
  /** 我的可运营校区（按账号数据范围返回；purpose=filter 同口径）。 */
  @Get('admin/campuses')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '我的可运营校区列表（后台账号，RBAC 授权集）' })
  async adminCampuses(
    @Req() req: AuthRequest,
    @Query('purpose') purpose?: string,
  ) {
    const account = await this.db.adminAccount.findUnique({
      where: { id: req.user.id },
    });
    if (!account) return ok([]);
    this.rbac.assertSession(account, req.user.sv);
    const ctx = await this.rbac.getEffective(account);
    // Filter options expose only campus labels, not management counts/configuration.
    // Platform accounts can filter all campuses without becoming campus-switch accounts.
    const orgBounded = ctx.orgLevel === 'org' && !!ctx.organizationId;
    const platformBounded = ctx.orgLevel === 'platform';
    const allCampuses =
      !orgBounded &&
      (ctx.super || platformBounded || (purpose === 'filter' && ctx.platform));
    if (!allCampuses && !orgBounded && !ctx.campuses.length) return ok([]);
    const ids = allCampuses || orgBounded ? undefined : { in: ctx.campuses };
    const campuses = await this.db.campus.findMany({
      where: {
        ...(orgBounded ? { organizationId: ctx.organizationId } : {}),
        ...(ids ? { id: ids } : {}),
        status: 'active',
      },
      orderBy: { createdAt: 'asc' },
      // organizationId 供后台账号授权器按组织分组校区；新增只读字段对既有
      // 后台与小程序调用保持向后兼容。
      select: { id: true, name: true, shortName: true, organizationId: true },
    });
    return ok(
      campuses.map((c) => ({ ...c, current: c.id === account.campusId })),
    );
  }

  /** 切换运营校区：RBAC 授权校验 → 持久化 campusId 上下文 → 换发 token（带 sv）。 */
  @Post('admin/campuses/select')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '切换后台账号运营校区（RBAC 授权校验，换发 token）',
  })
  async selectAdminCampus(
    @Req() req: AuthRequest,
    @Body() body: SelectCampusDto,
  ) {
    const account = await this.db.adminAccount.findUnique({
      where: { id: req.user.id },
    });
    if (!account) throw new ForbiddenException('该账号不支持切换校区');
    this.rbac.assertSession(account, req.user.sv);
    const ctx = await this.rbac.getEffective(account);
    const campusId = body.campusId.trim();
    const campus = await this.db.campus.findFirst({
      where: { id: campusId, status: 'active' },
    });
    if (!campus) throw new BadRequestException('目标校区不存在或未开放');
    const allowed =
      ctx.super ||
      ctx.orgLevel === 'platform' ||
      ctx.campuses.includes(campusId) ||
      (ctx.orgLevel === 'org' &&
        !!ctx.organizationId &&
        campus.organizationId === ctx.organizationId);
    if (!allowed)
      throw new ForbiddenException('未授权运营该校区，请联系超级管理员');
    if (campusId !== account.campusId) {
      await this.db.adminAccount.update({
        where: { id: account.id },
        data: { campusId },
      });
    }
    const claims: AuthUser = {
      id: account.id,
      campusId,
      role: account.role as AuthUser['role'],
      sv: account.sessionVersion,
    };
    return ok(
      {
        token: this.jwt.sign(claims),
        user: {
          ...claims,
          nickname: account.nickname || account.username,
          phone: '',
          avatar: '',
        },
      },
      '校区已切换',
    );
  }

  /** 员工微信绑定（IK8W5Q）：履约端小程序首次登录，工号+姓名换绑 openid 后直接下发 token */
  @Post('staff-bind')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: '员工绑定微信（工号+姓名换绑 openid，绑定即登录）' })
  async staffBind(@Body() body: StaffBindDto) {
    const credentials = await this.wechatCredentials(
      body.appid?.trim() || process.env.WX_APPID_DELIVERY,
      'delivery',
    );
    if (!credentials)
      throw new HttpException('员工微信登录未配置', HttpStatus.NOT_IMPLEMENTED);
    if (!body.code?.trim() || !body.staffNo?.trim() || !body.name?.trim())
      throw new BadRequestException('缺少微信凭证/工号/姓名');
    const session = await this.code2Session(credentials, body.code.trim());
    // IKKRMO（ADR-0001）：按履约端 AppID 解析组织——组织小程序只能绑定本
    // 组织校区的员工；组织身份只认服务端 AppID，不接受客户端组织参数。
    // 未命中（组织 A 未登记 wxAppId 现状）→ null 不校验，行为不变。
    const organization = await resolveMiniProgramOrganization(
      this.db,
      credentials.appid,
      'delivery',
    );
    const staff = await this.db.staff.findUnique({
      where: { staffNo: body.staffNo.trim() },
    });
    if (!staff || staff.status === 'deleted')
      throw new NotFoundException('工号不存在');
    // 姓名双因子：防纯工号枚举绑定他人账号（换绑即覆盖旧 openid）
    if (staff.name !== body.name.trim())
      throw new BadRequestException('工号与姓名不匹配');
    // IKKRMO：工号属于它组织校区 → 拒绝绑定（工号+姓名双因子在前，防枚举）
    const staffOrganizationId = await campusOrganizationId(
      this.db,
      staff.campusId,
    );
    const expectedOrganizationId =
      organization?.id ??
      (credentials.appid === process.env.WX_APPID_DELIVERY ? 'org-a' : null);
    if (
      (organization && staffOrganizationId !== expectedOrganizationId) ||
      (!organization &&
        expectedOrganizationId &&
        staffOrganizationId &&
        staffOrganizationId !== expectedOrganizationId)
    )
      throw new BadRequestException('该工号不属于当前小程序所在组织');
    // IKJ9LR：openid 自动换绑迁移——同微信换绑工号时，先摘旧员工上的 openid
    // （唯一约束）。否则 update 直接 P2002（冲突在 openid 而非 unionId）→
    // 重试仍写 openid 再撞 → 500「服务端暂不可用」，正式版换绑设备全部登录失败。
    await this.db.staff.updateMany({
      where: { openid: session.openid, id: { not: staff.id } },
      data: { openid: null },
    });
    const after = await this.db.staff
      .update({
        where: { id: staff.id },
        // IKI3ZP：绑定时一并落 unionId（服务号关注自动绑定派单通道的匹配键）
        data: {
          openid: session.openid,
          unionId: session.unionid ?? undefined,
        },
      })
      .catch((e) => {
        // unionId 唯一冲突：unionId 落不了不阻塞绑定主流程（openid 必落）
        if ((e as { code?: string })?.code === 'P2002')
          return this.db.staff.update({
            where: { id: staff.id },
            data: { openid: session.openid },
          });
        throw e;
      });
    const claims: AuthUser = {
      id: after.id,
      campusId: after.campusId,
      role: after.role as AuthUser['role'],
      organizationId:
        expectedOrganizationId ?? staffOrganizationId ?? undefined,
      appKind: 'delivery',
    };
    return ok(
      {
        token: this.jwt.sign(claims),
        user: { ...claims, nickname: after.name, phone: '', avatar: '' },
      },
      '绑定成功',
    );
  }

  /** 员工微信解绑（IKC4IN 追加）：「退出登录」的真语义——清 Staff.openid。
   *  只清前端 token 是假退出：openid 仍绑定时静默 wx.login 会立刻自动
   *  登回原账号。解绑后静默登录 404 → 走游客态/重新工号绑定。 */
  @Post('wechat-unbind')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: '员工解绑微信（退出登录：清 openid，再登录需重新绑定）',
  })
  async wechatUnbind(@Req() req: AuthRequest) {
    const staff = await this.db.staff.findFirst({
      where: { id: req.user.id, status: { not: 'deleted' } },
    });
    if (!staff) throw new NotFoundException('员工不存在');
    await this.db.staff.update({
      where: { id: staff.id },
      data: { openid: null },
    });
    return ok({ unbound: true }, '已退出登录');
  }

  /** 用户端小程序 access_token 内存缓存（IK9SO4）：7200s 失效，提前 5 分钟刷新 */
  private readonly userAccessTokens = new Map<
    string,
    { token: string; expiresAt: number }
  >();

  private async getUserAccessToken(credentials: {
    appid: string;
    secret: string;
  }) {
    const cached = this.userAccessTokens.get(credentials.appid);
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    let data: {
      access_token?: string;
      expires_in?: number;
      errcode?: number;
      errmsg?: string;
    };
    try {
      // IKG9J2：cgi-bin/token 是独占型（新票作废旧票）——测试/生产同 appid
      // 各自缓存会互踩致 40001。stable_token 有效期内重复获取返回同一张票，
      // 多环境共享同一凭证互不干扰（force_refresh 恒 false）。
      const response = await fetch(
        'https://api.weixin.qq.com/cgi-bin/stable_token',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'client_credential',
            appid: credentials.appid,
            secret: credentials.secret,
            force_refresh: false,
          }),
          signal: AbortSignal.timeout(5000),
        },
      );
      data = (await response.json()) as typeof data;
    } catch {
      throw new HttpException('微信服务暂不可用', HttpStatus.BAD_GATEWAY);
    }
    if (!data.access_token || data.errcode)
      throw new BadRequestException(
        `获取 access_token 失败：${data.errmsg ?? '微信未返回凭证'}`,
      );
    this.userAccessTokens.set(credentials.appid, {
      token: data.access_token,
      expiresAt: Date.now() + ((data.expires_in ?? 7200) - 300) * 1000,
    });
    return data.access_token;
  }

  /** getPhoneNumber 动态令牌换手机号（IK9SO4），取纯号码（无区号）。 */
  private async phoneFromWechatCode(
    code: string,
    credentials: { appid: string; secret: string },
  ) {
    const accessToken = await this.getUserAccessToken(credentials);
    let data: {
      phone_info?: { purePhoneNumber?: string; phoneNumber?: string };
      errcode?: number;
      errmsg?: string;
    };
    try {
      const response = await fetch(
        `https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=${encodeURIComponent(
          accessToken,
        )}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code }),
          signal: AbortSignal.timeout(5000),
        },
      );
      data = (await response.json()) as typeof data;
    } catch {
      throw new HttpException('微信服务暂不可用', HttpStatus.BAD_GATEWAY);
    }
    const phone =
      data.phone_info?.purePhoneNumber ?? data.phone_info?.phoneNumber;
    if (!phone || data.errcode)
      throw new BadRequestException(
        `手机号授权失败：${data.errmsg ?? '微信未返回手机号'}`,
      );
    return phone;
  }

  @Post('phone')
  @UseGuards(JwtAuthGuard, UserRoleGuard)
  @SetMetadata(USER_ROLES_KEY, ['user'])
  @ApiBearerAuth()
  @ApiOperation({
    summary: '绑定手机号（IK9SO4：优先微信授权码换号，直传号码兼容）',
  })
  async bindPhone(@Req() req: AuthRequest, @Body() body: PhoneDto) {
    const user = await this.db.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, campusId: true },
    });
    if (!user) throw new NotFoundException('用户不存在');
    const campus = await this.db.campus.findUnique({
      where: { id: user.campusId },
      select: { organizationId: true },
    });
    const organization = campus?.organizationId
      ? await this.db.organization.findUnique({
          where: { id: campus.organizationId },
          select: { wxAppId: true, wxSecret: true },
        })
      : null;
    const orgAppId = organization?.wxAppId?.trim();
    const orgSecret = organization?.wxSecret?.trim();
    const credentials =
      orgAppId && orgSecret
        ? { appid: orgAppId, secret: orgSecret }
        : await this.wechatCredentials(process.env.WX_APPID_USER);
    // IK9SO4：授权码优先——号码由微信侧解析，不可伪造；
    // 无 code 时回退直传（演示通道），仍走格式复核。
    const phone = body.code?.trim()
      ? credentials
        ? await this.phoneFromWechatCode(body.code.trim(), credentials)
        : (() => {
            throw new HttpException(
              '微信手机号服务未配置',
              HttpStatus.NOT_IMPLEMENTED,
            );
          })()
      : body.phone;
    // service 层防御性复核：绕过管道的调用也不允许脏号落库。
    if (!/^1\d{10}$/.test(phone ?? ''))
      throw new BadRequestException('手机号格式不正确');
    const after = await this.db.user.update({
      where: { id: req.user.id },
      // IKA090：落库用解析后的号码——授权码路径 body.phone 为 undefined，
      // 旧写法 data:{phone: body.phone} 被 Prisma 当「不更新」静默跳过，
      // 接口 201 成功但手机号永远存不上
      data: {
        phone,
        verifiedPhone: body.code?.trim() ? phone : null,
        phoneVerificationSource: body.code?.trim() ? 'wechat' : null,
        phoneVerifiedAt: body.code?.trim() ? new Date() : null,
      },
    });
    return ok({ id: after.id, phone: after.phone }, '手机号已绑定');
  }
}
