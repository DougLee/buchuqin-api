import {
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { marketingEnabled } from '../../common/capability';
import { formatYuan } from '../../common/money';
import { beijingDate } from '../../common/time';
import type { CreateOrderDto } from '../dto';

/* ---------- 抽奖大转盘（IKD6FA/FB/FC） ---------- */

/** 8 奖位单项（LotteryWheel.prizes JSON 数组元素）。 */
export interface WheelPrize {
  /** coupon=平台券（自动入账）；partner=异业券（弹图文）；none=谢谢参与。 */
  type: 'coupon' | 'partner' | 'none';
  /** 转盘扇区主文案（如「5元券」「谢谢参与」）。 */
  label: string;
  /** type=coupon：Coupon.id，抽中自动入账；发完/过期自动降级谢谢参与。 */
  couponId?: string;
  /** type=partner：图文配置（图片必填，可带商家二维码供长按识别）。 */
  bizTitle?: string;
  bizImage?: string;
  bizNote?: string;
  /** 权重正整数（0=该位永不命中），不必凑 100。 */
  weight: number;
}

const WHEEL_SLOTS = 8;

function parsePrizes(raw: string): WheelPrize[] {
  try {
    const xs = JSON.parse(raw) as WheelPrize[];
    return Array.isArray(xs) ? xs : [];
  } catch {
    return [];
  }
}

export interface BusinessMarketingDeps {
  validateQuote: (
    userId: string,
    campusId: string,
    dto: CreateOrderDto,
  ) => Promise<{ cart: { productAmount: number } }>;
  deliveryFeeFor: (campusId: string, mode: string) => Promise<number>;
}

export class BusinessMarketingService {
  /** IKA0BI：赠券额度/模板异常只记日志，不阻断支付主流程 */
  private static readonly logger = new Logger(BusinessMarketingService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly deps: BusinessMarketingDeps,
  ) {}

  private couponView(coupon: {
    id: string;
    name: string;
    // IKDCVO：kind/trigger/remark 见 schema 注释；expiresAt 可空=长期有效。
    kind: string;
    trigger: string;
    remark: string;
    amount: number;
    threshold: number;
    /** IKDEN2：null = 不限量 */
    total: number | null;
    claimed: number;
    status: string;
    expiresAt: Date | null;
    /** 支付后推荐（道哥 2026-09-08）：支付成功页领券卡筛选用 */
    featuredAfterPay: boolean;
  }) {
    return {
      id: coupon.id,
      name: coupon.name,
      kind: coupon.kind,
      trigger: coupon.trigger,
      remark: coupon.remark,
      amount: coupon.amount,
      threshold: coupon.threshold,
      total: coupon.total,
      // IKDEN2：不限量券 remain=null（C 端/后台据此显示「不限量/充足」）
      remain:
        coupon.total === null
          ? null
          : Math.max(0, coupon.total - coupon.claimed),
      status: coupon.status,
      expiresAt: coupon.expiresAt ? coupon.expiresAt.toISOString() : null,
      featuredAfterPay: coupon.featuredAfterPay,
    };
  }

  async coupons(userId: string, campusId: string) {
    // IKKRMU：营销关闭 → 领券中心可领列表置空（已持有券不受影响，静默降级）
    const marketing = await marketingEnabled(this.db, campusId);
    const [items, mine] = await Promise.all([
      this.db.coupon.findMany({
        // IKSW1F 券双向隔离（T52）：白天领券中心不下发夜宵券
        where: { campusId, businessType: 'day' },
        orderBy: { expiresAt: 'asc' },
      }),
      // IKRSIX #77：跨校区券直接不显示（此前仅下单时拦截，列表照显置灰误导）
      this.db.userCoupon.findMany({
        where: { userId, coupon: { campusId, businessType: 'day' } },
        include: { coupon: true },
        orderBy: { claimedAt: 'desc' },
      }),
    ]);
    const now = new Date();
    return {
      // IKDCVO：公开可领列表只出 manual 券（lottery/signup 券靠发放入账）。
      // IKKEWS：定向券不进公开列表；perUserLimit>1 时按「限领−已持有」允许多领。
      claimable: marketing
        ? items
            .filter(
              (c) =>
                c.trigger === 'manual' &&
                !c.targetedOnly &&
                c.status === 'active' &&
                (!c.expiresAt || c.expiresAt > now) &&
                // IKDEN2：不限量券恒可领
                (c.total === null || c.claimed < c.total) &&
                // IKKEWS：0=不限领恒可领；>0 时按「限领−未使用持有」
                ((c.perUserLimit ?? 1) === 0 ||
                  mine.filter((x) => x.couponId === c.id && x.status !== 'used')
                    .length < (c.perUserLimit ?? 1)),
            )
            .map((c) => this.couponView(c))
        : [],
      mine: mine.map((x) => ({
        id: x.id,
        couponId: x.couponId,
        status: x.status,
        claimedAt: x.claimedAt.toISOString(),
        coupon: this.couponView(x.coupon),
      })),
    };
  }

  async claimCoupon(userId: string, couponId: string, campusId: string) {
    // IKKRMU：营销关闭校区不开放手动领券（写侧拒绝；列表侧已置空）
    if (!(await marketingEnabled(this.db, campusId)))
      throw new ForbiddenException('营销能力未开通');
    return this.db.$transaction(async (tx) => {
      const coupon = await tx.coupon.findUnique({ where: { id: couponId } });
      if (!coupon) throw new NotFoundException('优惠券不存在');
      // 券跨校园隔离：只能领取本校发放的券。
      if (coupon.campusId !== campusId)
        throw new BadRequestException('该优惠券不属于当前校园');
      // IKSW1F 券双向隔离（T52）：夜宵券只能走夜宵店领券入口
      if (coupon.businessType === 'night')
        throw new BadRequestException('该券仅限夜宵店使用，请在夜宵店领取');
      if (coupon.status !== 'active')
        throw new BadRequestException('优惠券暂不可领取');
      // IKDCVO：lottery/signup/定向 券只走发放通道，不开放手动领取。
      if (coupon.trigger !== 'manual' || coupon.targetedOnly)
        throw new BadRequestException('该优惠券不支持手动领取');
      if (coupon.expiresAt && coupon.expiresAt.getTime() <= Date.now())
        throw new BadRequestException('优惠券已过期');
      // IKKEWS：perUserLimit 限领（0=不限；1=默认同券一张；>1 多张）
      const limit = coupon.perUserLimit ?? 1;
      if (limit === 0) {
        // 不限领：不受持有数约束（总量条件更新兜底并发）
      } else {
        const holdings = await tx.userCoupon.findMany({
          where: { userId, couponId },
        });
        const holding = holdings.find((x) => x.status !== 'used');
        if (holdings.length >= limit) {
          // 达到限领：幂等返回已有记录（used 单独提示）。
          if (holding) return holding;
          throw new BadRequestException('该优惠券已使用');
        }
        if (holding) {
          // 未达限领：幂等返回已有未使用记录（重复点击不重复入账）。
          return holding;
        }
      }
      // 并发不超发：条件更新占用名额，抢不到名额即已领完。
      // IKDEN2：不限量券（total=null）不设 claimed 上限条件。
      const won = await tx.coupon.updateMany({
        where: {
          id: couponId,
          ...(coupon.total === null ? {} : { claimed: { lt: coupon.total } }),
        },
        data: { claimed: { increment: 1 }, issued: { increment: 1 } },
      });
      if (!won.count) throw new BadRequestException('优惠券已被领完');
      return tx.userCoupon.create({
        data: { userId, couponId, status: 'claimed' },
      });
    });
  }

  /** 校验用于下单的 UserCoupon（couponId 语义为 UserCoupon id）。 */
  async validateUserCoupon(
    userId: string,
    userCouponId: string,
    campusId: string,
  ) {
    const record = await this.db.userCoupon.findUnique({
      where: { id: userCouponId },
      include: { coupon: true },
    });
    if (!record || record.userId !== userId)
      throw new BadRequestException('优惠券不存在或无权使用');
    // 券跨校园隔离：只能使用本校发放的券。
    if (record.coupon.campusId !== campusId)
      throw new BadRequestException('该优惠券不属于当前校园');
    // IKSW1F 券双向隔离（T52）：白天订单不可使用夜宵券
    if (record.coupon.businessType === 'night')
      throw new BadRequestException('夜宵券仅限夜宵店订单使用');
    if (!['claimed', 'released'].includes(record.status))
      throw new BadRequestException('优惠券当前状态不可使用');
    // IKA0BI：bonus 为 2 小时送达专属赠券模板状态——不进公开可领列表、
    // 领取接口拒收，但已发放到账的券正常可用（active=常规券）。
    // IKKEWS：券关闭（disabled）只停发放/领取，已领未到期的券继续可用（过期独立拦截）。
    // IKDCVO：异业券只做到店展示，不参与下单抵扣。
    if (record.coupon.kind === 'partner')
      throw new BadRequestException('异业券请在到店时出示，不参与下单抵扣');
    if (
      record.coupon.expiresAt &&
      record.coupon.expiresAt.getTime() <= Date.now()
    )
      throw new BadRequestException('优惠券已过期');
    return record;
  }

  async availableCoupons(
    userId: string,
    campusId: string,
    dto: CreateOrderDto,
  ) {
    const { cart } = await this.deps.validateQuote(userId, campusId, {
      ...dto,
      couponId: undefined,
    });
    // IKB3K1：券列表就标出「抵扣超过订单金额」的不可用券（口径同 checkout）
    const fee = await this.deps.deliveryFeeFor(campusId, dto.deliveryMode);
    const rows = await this.db.userCoupon.findMany({
      // 只看本校发放的金额券（跨校园券/异业券不参与下单，IKDCVO）。
      where: {
        userId,
        status: { in: ['claimed', 'released'] },
        coupon: { campusId, kind: 'platform', businessType: 'day' },
      },
      include: { coupon: true },
      orderBy: { claimedAt: 'desc' },
    });
    const now = new Date();
    return rows.map((row) => {
      const amount = row.coupon.amount,
        threshold = row.coupon.threshold;
      let reason: string | undefined;
      // IKKEWS：券关闭不再拦已领券使用，过期仍拦
      if (row.coupon.expiresAt && row.coupon.expiresAt <= now)
        reason = '优惠券已过期';
      else if (cart.productAmount < threshold)
        reason = `还差${formatYuan(threshold - cart.productAmount)}元可用`;
      else if (amount > cart.productAmount + fee)
        reason = '该单无法使用此优惠券';
      return {
        id: row.id,
        couponId: row.couponId,
        name: row.coupon.name,
        remark: row.coupon.remark,
        amount,
        threshold,
        status: row.status,
        expiresAt: row.coupon.expiresAt
          ? row.coupon.expiresAt.toISOString()
          : null,
        available: !reason,
        unavailableReason: reason,
      };
    });
  }

  /**
   * 进群二维码（IKAJSZ）：三级回落——默认地址的楼栋群 → 校级大群 → null。
   * Address 无 createdAt，默认地址按 isDefault 优先取。
   */
  async wechatGroup(userId: string, buildingIdOverride?: string) {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { campusId: true },
    });
    if (!user) return null;
    // 道哥 2026-09-09：群码跟随「当前收货地址」——前端显式传 buildingId
    // （selectedAddressId 对应地址）优先；缺省回退默认地址原逻辑。
    const address = buildingIdOverride
      ? { buildingId: buildingIdOverride }
      : await this.db.address.findFirst({
          where: { userId },
          orderBy: { isDefault: 'desc' },
        });
    const group = address
      ? await this.db.wechatGroup.findUnique({
          where: {
            campusId_buildingId: {
              campusId: user.campusId,
              buildingId: address.buildingId,
            },
          },
        })
      : null;
    const resolved =
      group ??
      (await this.db.wechatGroup.findUnique({
        where: {
          campusId_buildingId: { campusId: user.campusId, buildingId: '' },
        },
      }));
    if (!resolved) return null;
    return {
      image: resolved.image,
      // scope 供前端展示「楼栋群/校园群」标签
      scope: resolved.buildingId ? 'building' : 'campus',
    };
  }

  /**
   * 转盘信息（IKD6FB）：首页入口与转盘页共用。
   * 未配置/未开启 → active=false（前端隐藏入口）；奖位不下发权重，
   * 概率只存在于服务端。drawnToday 供转盘页置灰中心钮。
   */
  async wheel(userId: string, campusId: string) {
    // IKKRMU：营销关闭 → 转盘整体关闭（active=false 前端隐藏入口，静默降级）
    if (!(await marketingEnabled(this.db, campusId)))
      return { active: false, prizes: [], drawnToday: false };
    const row = await this.db.lotteryWheel.findUnique({
      where: { campusId },
    });
    const prizes = row?.active ? parsePrizes(row.prizes) : [];
    const today = beijingDate();
    const drawn = await this.db.lotteryDraw.findUnique({
      where: { userId_drawDate: { userId, drawDate: today } },
    });
    return {
      active: prizes.length === WHEEL_SLOTS,
      prizes: prizes.map((p) => ({
        type: p.type,
        label: p.label,
        bizTitle: p.bizTitle ?? '',
        bizImage: p.bizImage ?? '',
        bizNote: p.bizNote ?? '',
      })),
      drawnToday: Boolean(drawn),
    };
  }

  /**
   * 抽奖（IKD6FB）：权重随机（与历史无关），事务内「占限抽数 + 发券」。
   * 平台券发完/过期/停用 → 该次自动降级谢谢参与（grilling 拍板：绝不超发）。
   * 并发双击靠 LotteryDraw(userId, drawDate) 唯一键兜底。
   */
  async drawWheel(userId: string, campusId: string) {
    // IKKRMU：营销关闭 → 抽奖入口拒绝（读侧 wheel 已隐藏，防直调）
    if (!(await marketingEnabled(this.db, campusId)))
      throw new BadRequestException('抽奖活动未开启');
    const wheel = await this.db.lotteryWheel.findUnique({
      where: { campusId },
    });
    if (!wheel || !wheel.active)
      throw new BadRequestException('抽奖活动未开启');
    const prizes = parsePrizes(wheel.prizes);
    if (prizes.length !== WHEEL_SLOTS)
      throw new BadRequestException('转盘配置不完整');

    const today = beijingDate();
    const hit = this.pickPrize(prizes);
    if (!hit) throw new BadRequestException('转盘配置不完整');
    try {
      return await this.db.$transaction(async (tx) => {
        // 先占限抽数：并发第二笔在此撞唯一键 → 视为今日已抽。
        const draw = await tx.lotteryDraw.create({
          data: {
            userId,
            wheelId: wheel.id,
            drawDate: today,
            prizeIndex: hit.index,
            prizeType: hit.prize.type,
          },
        });
        let userCouponId: string | null = null;
        let prizeType = hit.prize.type;
        let couponLabel = '';
        let couponRemark = '';
        if (hit.prize.type === 'coupon') {
          const issued = await this.issueWheelCoupon(
            tx,
            userId,
            campusId,
            hit.prize.couponId,
          );
          if (issued) {
            userCouponId = issued.id;
            couponRemark = issued.remark;
          } else {
            // 券发完/过期/停用：降级谢谢参与并落库真实结果。
            prizeType = 'none';
            await tx.lotteryDraw.update({
              where: { id: draw.id },
              data: { prizeType },
            });
          }
        } else if (hit.prize.type === 'partner' && hit.prize.couponId) {
          // IKDCVO：partner 行配了异业券 → 抽中发券入账（我的优惠券可见，
          // 暂不核销）；发不出去回落旧图文展示——异业券无资金成本不降谢谢参与。
          const issued = await this.issueWheelCoupon(
            tx,
            userId,
            campusId,
            hit.prize.couponId,
          );
          if (issued) {
            userCouponId = issued.id;
            couponLabel = issued.name;
            couponRemark = issued.remark;
          }
        }
        return {
          index: hit.index,
          type: prizeType,
          userCouponId,
          prize: {
            type: prizeType,
            label: prizeType === 'none' ? '谢谢参与' : hit.prize.label,
            // 发成异业券时优先展示券信息；存量无 couponId 保留旧图文。
            bizTitle:
              prizeType === 'partner'
                ? couponLabel || (hit.prize.bizTitle ?? '')
                : '',
            bizImage:
              prizeType === 'partner' && !userCouponId
                ? (hit.prize.bizImage ?? '')
                : '',
            bizNote:
              prizeType === 'partner'
                ? couponRemark || (hit.prize.bizNote ?? '')
                : '',
          },
        };
      });
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      )
        throw new BadRequestException('今日已抽过，明天再来');
      throw e;
    }
  }

  /** 权重随机：weight=0 的奖位不参与；全 0 兜底返回 null → 外层报配置错误。 */
  private pickPrize(
    prizes: WheelPrize[],
  ): { index: number; prize: WheelPrize } | null {
    const pool = prizes
      .map((prize, index) => ({ prize, index }))
      .filter((x) => x.prize.weight > 0);
    const total = pool.reduce((s, x) => s + x.prize.weight, 0);
    if (!total) return null;
    let roll = Math.random() * total;
    for (const x of pool) {
      roll -= x.prize.weight;
      if (roll < 0) return x;
    }
    return pool[pool.length - 1];
  }

  /**
   * IKDCVO 统一发券内核（事务内调用）：占名额条件更新防超发 +
   * 幂等查重（status≠used 持有中不重发不占名额；opts.repeat=true 跳过——
   * 转盘每日可重复中同款）。券不存在/停用/过期/已领完返回 null 不抛错，
   * 调用方自行降级。campusId 校验留给调用方（报错文案各不相同）。
   */
  private async grantCouponInner(
    tx: Prisma.TransactionClient,
    userId: string,
    couponId: string,
    opts?: { repeat?: boolean },
  ): Promise<{
    id: string;
    name: string;
    remark: string;
    existing?: boolean;
  } | null> {
    const coupon = await tx.coupon.findUnique({ where: { id: couponId } });
    if (!coupon || coupon.status !== 'active') return null;
    if (coupon.expiresAt && coupon.expiresAt.getTime() <= Date.now())
      return null;
    if (!opts?.repeat) {
      // IKSN19（道哥 2026-11-03 定稿）：signup 券「同券终身一次」——历史
      // 持有含 used 也算数，堵「券用掉后切换往返重领」的薅口子（原幂等
      // 只查未使用防不住 used）；切换补发（switchUserCampus）与注册发放
      // 共用本规则。粒度按券不按校区：同校区多张 signup 券并存发放的
      // 运营能力保持不变。抽奖券走 repeat 模式、手动领取走 claimCoupon
      // 路径，均不受影响。
      const holding = await tx.userCoupon.findFirst({
        where: {
          userId,
          couponId,
          ...(coupon.trigger === 'signup' ? {} : { status: { not: 'used' } }),
        },
      });
      // 幂等命中：返回已有持有记录并带 existing 标记（不计新增发放）。
      if (holding)
        return {
          id: holding.id,
          name: coupon.name,
          remark: coupon.remark,
          existing: true,
        };
    }
    const won = await tx.coupon.updateMany({
      // IKDEN2：不限量券（total=null）不设 claimed 上限条件
      where: {
        id: couponId,
        ...(coupon.total === null ? {} : { claimed: { lt: coupon.total } }),
      },
      data: { claimed: { increment: 1 }, issued: { increment: 1 } },
    });
    if (!won.count) return null;
    const uc = await tx.userCoupon.create({
      data: { userId, couponId, status: 'claimed' },
    });
    return { id: uc.id, name: coupon.name, remark: coupon.remark };
  }

  /** 发券外壳版（注册 hook 等非事务场景用）。 */
  private grantCoupon(userId: string, couponId: string) {
    return this.db.$transaction((tx) =>
      this.grantCouponInner(tx, userId, couponId),
    );
  }

  /**
   * IKDCVO 注册发券：发本校区 trigger=signup 且在架/未过期的券（通常一张
   * 新人红包券）。幂等——已持有不重发；整批逐张尽力发，单张失败不影响其余。
   */
  async grantSignupCoupons(userId: string, campusId: string) {
    // IKKRMU：营销关闭校区注册不发新人券（静默降级 granted=0，登录不受阻）
    if (!(await marketingEnabled(this.db, campusId))) return { granted: 0 };
    const candidates = await this.db.coupon.findMany({
      where: {
        campusId,
        trigger: 'signup',
        status: 'active',
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    });
    let granted = 0;
    for (const c of candidates) {
      const issued = await this.grantCoupon(userId, c.id);
      if (issued && !issued.existing) granted += 1;
      else if (!issued)
        // IKSN19：额度发完（updateMany 不命中）此前同样静默，运营对
        // 「券配置着但发不出」无感知（2026-11-03 湖工大 1000 张发完实锤）
        BusinessMarketingService.logger.warn(
          `signup coupon grant skipped: coupon exhausted campus=${campusId} coupon=${c.id} userId=${userId}`,
        );
    }
    // IKRSIX #74：无候选券（未配置 signup 券/全部停用过期）此前完全静默，
    // 配置缺口长期无感知（2026-10-30 对账实锤：生物工程学院漏发即此因）——
    // 留 warn 便于从日志发现「校区忘了配新人券」
    if (!candidates.length)
      BusinessMarketingService.logger.warn(
        `signup coupon grant skipped: no active signup coupon for campus=${campusId} userId=${userId}`,
      );
    return { granted };
  }

  /**
   * 抽奖发券：走 grantCouponInner 的 repeat 模式（每日可重复中同款），
   * 外加跨校园校验；发不出一律返回 null → 调用方降级。
   */
  private async issueWheelCoupon(
    tx: Prisma.TransactionClient,
    userId: string,
    campusId: string,
    couponId?: string,
  ): Promise<{ id: string; name: string; remark: string } | null> {
    if (!couponId) return null;
    const coupon = await tx.coupon.findUnique({
      where: { id: couponId },
      select: { campusId: true },
    });
    if (!coupon || coupon.campusId !== campusId) return null;
    return this.grantCouponInner(tx, userId, couponId, { repeat: true });
  }
}
