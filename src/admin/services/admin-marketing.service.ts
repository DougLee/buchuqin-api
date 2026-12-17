import { nightAccess, assertNightEnabled } from '../../common/night-access';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  CreateBannerDto,
  CreateCategoryDto,
  CreateCouponDto,
  CreatePromotionDto,
  UpdatePromotionDto,
  IssueCouponDto,
  UpdateBannerDto,
  UpdateCategoryDto,
  UpdateCouponDto,
} from '../dto';
import { parseBeijingDateEnd, parseBeijingDateStart } from '../../common/time';
import { assertMarketingEnabled } from '../../common/capability';
import { AdminSharedContext } from './admin-shared';

export class AdminMarketingService {
  constructor(private readonly shared: AdminSharedContext) {}

  private get db() {
    return this.shared.db;
  }

  private num(x: unknown) {
    return this.shared.num(x);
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

  /** 类别列表（IKKA1S 校区隔离）：campusId 非空按校区过滤（商品数同口径）；
   *  空（平台缺省）=全量，商品数为全校区合计。 */
  async categories(campusId?: string) {
    const rows = await this.db.category.findMany({
      where: campusId ? { campusId } : {},
      orderBy: [{ sort: 'asc' }, { name: 'asc' }],
      include: {
        _count: {
          select: { products: campusId ? { where: { campusId } } : true },
        },
      },
    });
    return rows.map(({ _count, ...row }) => ({
      ...row,
      productCount: _count.products,
    }));
  }

  /** 新建类别（IKKA1S）：落上下文校区，名称校区内唯一。 */
  async createCategory(
    body: CreateCategoryDto,
    operator: string,
    campusId: string,
  ) {
    const duplicate = await this.db.category.findFirst({
      where: { name: body.name, campusId },
    });
    if (duplicate) throw new BadRequestException('类别名称已存在');
    const category = await this.db.category.create({
      data: {
        campusId,
        name: body.name,
        sort: body.sort ?? 0,
        image: body.image ?? '',
        hidden: body.hidden ?? false,
      },
    });
    await this.audit(
      operator,
      'category.create',
      'category',
      category.id,
      null,
      { name: category.name, sort: category.sort, image: category.image },
      campusId,
    );
    return category;
  }

  /** 修改类别（IKKA1S）：仅本校区类别可改；名称查重限本校区。 */
  async updateCategory(
    id: string,
    body: UpdateCategoryDto,
    operator: string,
    campusId: string,
  ) {
    const found = await this.db.category.findUnique({ where: { id } });
    if (!found || found.campusId !== campusId)
      throw new NotFoundException('类别不存在');
    if (body.name && body.name !== found.name) {
      const duplicate = await this.db.category.findFirst({
        where: { name: body.name, campusId, id: { not: id } },
      });
      if (duplicate) throw new BadRequestException('类别名称已存在');
    }
    const category = await this.db.category.update({
      where: { id },
      // Prisma 惯例：undefined 字段跳过更新（hidden 为类目可见性开关，校区级 IKKA1S）
      data: {
        name: body.name,
        sort: body.sort,
        image: body.image,
        hidden: body.hidden,
      },
    });
    await this.audit(
      operator,
      'category.update',
      'category',
      id,
      { name: found.name, sort: found.sort, image: found.image },
      { name: category.name, sort: category.sort, image: category.image },
      campusId,
    );
    return category;
  }

  /** 删除类别（IKKA1S）：仅本校区类别可删；商品数按本校区统计。 */
  async deleteCategory(id: string, operator: string, campusId: string) {
    const found = await this.db.category.findUnique({
      where: { id },
      include: {
        _count: { select: { products: { where: { campusId } } } },
      },
    });
    if (!found || found.campusId !== campusId)
      throw new NotFoundException('类别不存在');
    if (found._count.products)
      throw new BadRequestException(
        `本校区该类别下还有 ${found._count.products} 个商品，请先在商品管理中转移到其他类别`,
      );
    await this.db.category.delete({ where: { id } });
    await this.audit(
      operator,
      'category.delete',
      'category',
      id,
      { name: found.name, sort: found.sort },
      null,
      campusId,
    );
  }

  /** 首页 Banner 管理（IK9RX2）：校园维度，sort 升序；删除为物理删。 */
  /** Banner 列表（IKAJSL）：campusId 空 = 总部视角查全部并附 campusName。
   *  IKB5PB：placement 可选过滤（支付广告位独立菜单只看 pay-success）。 */
  async banners(
    campusId: string,
    placement?: string,
    status?: string,
    businessType = 'day',
  ) {
    if (!['day', 'night'].includes(businessType))
      throw new BadRequestException('业务类型不正确');
    const xs = await this.db.banner.findMany({
      where: {
        ...(campusId ? { campusId } : {}),
        businessType,
        ...(placement ? { placement } : {}),
        ...(status ? { status } : {}),
      },
      orderBy: [{ sort: 'asc' }, { id: 'asc' }],
    });
    if (campusId) return xs;
    const campuses = await this.db.campus.findMany({
      where: { status: { not: 'official' } },
      select: { id: true, name: true, shortName: true },
    });
    const nameById = new Map(
      campuses.map((c) => [c.id, c.shortName || c.name]),
    );
    return xs.map((x) => ({
      ...x,
      campusName: x.campusId ? (nameById.get(x.campusId) ?? '') : '全部校区',
    }));
  }

  async createBanner(
    body: CreateBannerDto,
    operator: string,
    campusId: string,
  ) {
    // IKAJSL→IKBW0A：Banner 校区自管——投放范围固定为操作者本校区（多校区
    // 账号经切换校区换 token），不再接受 body.campusId 指定投放面；
    // hq 投放通道已随权限矩阵移除。
    if (!campusId) throw new BadRequestException('仅校区账号可创建 Banner');
    const campus = await this.db.campus.findUnique({ where: { id: campusId } });
    if (!campus || campus.status === 'official')
      throw new BadRequestException('投放校区不存在');
    // IKE9YC：page 跳转必须带路径（400 拦住后台漏填）
    if (body.linkType === 'page' && !body.linkUrl?.trim())
      throw new BadRequestException('配置了站内跳转，需填写页面路径');
    const banner = await this.db.banner.create({
      data: {
        campusId,
        businessType: body.businessType ?? 'day',
        title: body.title,
        subtitle: body.subtitle ?? '',
        badge: body.badge ?? '',
        color: body.color,
        image: body.image || null,
        // IK9SNN：图文详情，空 = 不可点；IKC1AD：详情长图为主口径
        content: body.content || null,
        detailImage: body.detailImage || null,
        // IKA57F：展示位置，缺省首页轮播
        placement: body.placement ?? 'home',
        // IKE9YC：点击跳转，none=不跳（存量行为）；跳转优先于图文详情
        linkType: body.linkType ?? 'none',
        linkUrl: body.linkUrl?.trim() ?? '',
        sort: body.sort ?? 0,
      },
    });
    await this.audit(
      operator,
      'banner.create',
      'banner',
      banner.id,
      null,
      { title: banner.title, sort: banner.sort, campusId },
      campusId,
    );
    return banner;
  }

  async updateBanner(
    id: string,
    body: UpdateBannerDto,
    operator: string,
    campusId: string,
  ) {
    // hq（campusId 空）不受校区范围限制；校区视角仍限定本校区
    const found = campusId
      ? await this.db.banner.findFirst({ where: { id, campusId } })
      : await this.db.banner.findUnique({ where: { id } });
    if (!found) throw new NotFoundException('Banner 不存在');
    // IKE9YC：page 跳转必须带路径（undefined 跳过校验，仅显式提交时拦）
    if (body.linkType === 'page' && !body.linkUrl?.trim())
      throw new BadRequestException('配置了站内跳转，需填写页面路径');
    const banner = await this.db.banner.update({
      where: { id },
      // Prisma 惯例：undefined 跳过更新；image 用空串语义清空（DTO 已限制非空 URL）
      data: {
        title: body.title,
        subtitle: body.subtitle,
        badge: body.badge,
        color: body.color,
        image: body.image,
        // IK9SNN：undefined 跳过；空串语义清空（存 null）。
        // IKC1AD：detailImage 与 image 同款——undefined 跳过，空串清空
        content: body.content === undefined ? undefined : body.content || null,
        detailImage:
          body.detailImage === undefined ? undefined : body.detailImage || null,
        // IKA57F：undefined 跳过
        placement: body.placement,
        // IKE9YC：undefined 跳过；linkType 显式 none 或 linkUrl 空串即清空跳转
        linkType: body.linkType,
        linkUrl: body.linkUrl === undefined ? undefined : body.linkUrl.trim(),
        sort: body.sort,
        status: body.status,
      },
    });
    await this.audit(
      operator,
      'banner.update',
      'banner',
      id,
      { title: found.title, sort: found.sort, status: found.status },
      { title: banner.title, sort: banner.sort, status: banner.status },
      campusId,
    );
    return banner;
  }

  async deleteBanner(id: string, operator: string, campusId: string) {
    const found = campusId
      ? await this.db.banner.findFirst({ where: { id, campusId } })
      : await this.db.banner.findUnique({ where: { id } });
    if (!found) throw new NotFoundException('Banner 不存在');
    await this.db.banner.delete({ where: { id } });
    await this.audit(
      operator,
      'banner.delete',
      'banner',
      id,
      { title: found.title },
      null,
      campusId,
    );
  }

  /** 促销活动管理（ADR-0006 / IKAHFF）：无 campusId，校园维度经 product 过滤；
   *  无删除（留审计），已结束不可改。 */
  /** IKB5PA：state 过滤（live/upcoming/ended/disabled，按时间窗读时判定），
   *  不传 = 全部。口径与前台 promoState 一致。 */
  async promotions(
    campusId: string,
    state?: string,
    categoryId?: string,
    businessType = 'day',
  ) {
    if (!['day', 'night'].includes(businessType))
      throw new BadRequestException('业务类型不正确');
    const xs = await this.db.promotion.findMany({
      where: { product: { campusId, nightCatalog: businessType === 'night' } },
      orderBy: { createdAt: 'desc' },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            image: true,
            price: true,
            status: true,
            categoryId: true,
          },
        },
      },
    });
    // 搜索修复（2026-09-21 道哥反馈「秒杀搜索框搜不出」）：keywordHaystack 只
    // 展开第一层字段，商品名在 product.name 第二层恒不命中——平铺 productName
    // 进第一层（精准修，不动全局搜索深度）
    let rows = xs.map((x) => ({
      ...x,
      productName: x.product?.name ?? '',
      // 类别筛选（2026-09-21 道哥）：与商品库分类筛选同款 categoryId 参数，
      // 平铺进第一层供 paginate keyword 与前端下拉消费
      categoryId: x.product?.categoryId ?? '',
    }));
    if (categoryId) rows = rows.filter((x) => x.categoryId === categoryId);
    if (!state) return rows;
    const now = Date.now();
    return rows.filter((x) => {
      if (x.status === 'disabled') return state === 'disabled';
      if (new Date(x.startsAt).getTime() > now) return state === 'upcoming';
      if (new Date(x.endsAt).getTime() <= now) return state === 'ended';
      return state === 'live';
    });
  }

  /** 同商品同期唯一（ADR-0006）：active 且窗口相交即拒（运行时兜底取 endsAt 最近）。 */
  private async assertPromotionWindowFree(
    productId: string,
    startsAt: Date,
    endsAt: Date,
    selfId?: string,
  ) {
    const clash = await this.db.promotion.findFirst({
      where: {
        productId,
        status: 'active',
        ...(selfId ? { id: { not: selfId } } : {}),
        startsAt: { lt: endsAt },
        endsAt: { gt: startsAt },
      },
    });
    if (clash)
      throw new BadRequestException(
        '该商品已有时间窗重叠的生效活动，同商品同期仅允许一个',
      );
  }

  async createPromotion(
    body: CreatePromotionDto,
    operator: string,
    campusId: string,
  ) {
    const product = await this.db.product.findFirst({
      where: { id: body.productId, campusId },
    });
    if (!product || product.status !== 'on-sale')
      throw new BadRequestException('商品不存在或未上架');
    const startsAt = new Date(body.startsAt);
    const endsAt = new Date(body.endsAt);
    if (!(endsAt > startsAt))
      throw new BadRequestException('结束时间必须晚于开始时间');
    if (endsAt.getTime() <= Date.now())
      throw new BadRequestException('结束时间必须晚于当前时间');
    if (body.price >= product.price)
      throw new BadRequestException('促销价必须低于商品现价');
    await this.assertPromotionWindowFree(body.productId, startsAt, endsAt);
    const promo = await this.db.promotion.create({
      data: {
        productId: body.productId,
        type: body.type,
        price: body.price,
        startsAt,
        endsAt,
      },
    });
    await this.audit(
      operator,
      'promotion.create',
      'promotion',
      promo.id,
      null,
      { product: product.name, type: promo.type, price: promo.price },
      campusId,
    );
    return promo;
  }

  async updatePromotion(
    id: string,
    body: UpdatePromotionDto,
    operator: string,
    campusId: string,
  ) {
    const found = await this.db.promotion.findFirst({
      where: { id, product: { campusId } },
      include: { product: true },
    });
    if (!found) throw new NotFoundException('活动不存在');
    if (found.endsAt.getTime() <= Date.now())
      throw new BadRequestException('已结束的活动不可修改');
    const startsAt = body.startsAt ? new Date(body.startsAt) : found.startsAt;
    const endsAt = body.endsAt ? new Date(body.endsAt) : found.endsAt;
    if (body.startsAt || body.endsAt) {
      if (!(endsAt > startsAt))
        throw new BadRequestException('结束时间必须晚于开始时间');
      // 改窗后必须仍未结束
      if (endsAt.getTime() <= Date.now())
        throw new BadRequestException('结束时间必须晚于当前时间');
    }
    const price = body.price ?? found.price;
    if (body.price !== undefined && price >= found.product.price)
      throw new BadRequestException('促销价必须低于商品现价');
    // 重新启用或改窗都需保证窗口独占
    if (body.status === 'active' || body.startsAt || body.endsAt)
      await this.assertPromotionWindowFree(
        found.productId,
        startsAt,
        endsAt,
        id,
      );
    const promo = await this.db.promotion.update({
      where: { id },
      data: {
        price: body.price,
        startsAt: body.startsAt ? startsAt : undefined,
        endsAt: body.endsAt ? endsAt : undefined,
        status: body.status,
      },
    });
    await this.audit(
      operator,
      'promotion.update',
      'promotion',
      id,
      { price: found.price, status: found.status },
      { price: promo.price, status: promo.status },
      campusId,
    );
    return promo;
  }

  /** IKB5PA：status 过滤（active/paused），不传 = 全部。 */
  async coupons(campusId: string, status?: string, businessType?: string) {
    const night = (await nightAccess(this.db, campusId)).enabled;
    if (businessType === 'night') await assertNightEnabled(this.db, campusId);
    if (!night) businessType = 'day';
    const xs = await this.db.coupon.findMany({
      where: {
        campusId,
        ...(status ? { status } : {}),
        // IKSW1F 夜宵券 Tab 过滤：day/night 显式过滤，缺省不过滤（零变化）
        ...(businessType === 'day' || businessType === 'night'
          ? { businessType }
          : {}),
      },
    });
    return xs.map((x) => ({
      ...x,
      amount: this.num(x.amount),
      threshold: this.num(x.threshold),
      // IKDEN2：不限量券 remain=null（后台显示「不限量」）
      remain: x.total === null ? null : Math.max(0, x.total - x.claimed),
    }));
  }

  /**
   * 优惠券领取/核销明细（IKRSIX #99/#184，道哥 2026-10-30）：UserCoupon 行级
   * 视图 join 用户/券模板/核销订单。UserCoupon 无 usedAt/usedOrderId——核销
   * 语义是「Order.couponId 直接存 UserCoupon.id（下单锁定，支付 locked→used）」，
   * usedAt 取核销订单 paidAt、orderNo 回查该订单。start/end 过滤 claimedAt
   * （北京时间自然日）；keyword 匹配昵称/手机号（命中明文，返回恒脱敏）。
   */
  async couponRecords(
    campusId: string,
    opts: {
      couponId?: string;
      status?: string;
      keyword?: string;
      start?: string;
      end?: string;
    },
  ) {
    // 状态过滤按 UserCoupon.status 实际值（claimed 领取|locked 下单锁定|
    // used 已核销|released 已释放），不是字面的 active/expired
    const status = opts.status?.trim();
    if (status && !['claimed', 'locked', 'used', 'released'].includes(status))
      throw new BadRequestException(
        '状态取值须为 claimed/locked/used/released',
      );
    let claimedFrom: Date | undefined;
    let claimedTo: Date | undefined;
    if (opts.start?.trim()) {
      claimedFrom = parseBeijingDateStart(opts.start);
      if (Number.isNaN(claimedFrom.getTime()))
        throw new BadRequestException('开始日期不合法');
    }
    if (opts.end?.trim()) {
      claimedTo = parseBeijingDateEnd(opts.end);
      if (Number.isNaN(claimedTo.getTime()))
        throw new BadRequestException('结束日期不合法');
    }
    if (claimedFrom && claimedTo && claimedFrom > claimedTo)
      throw new BadRequestException('日期范围不合法');
    const keyword = opts.keyword?.trim();
    const rows = await this.db.userCoupon.findMany({
      where: {
        coupon: { campusId },
        ...(opts.couponId?.trim() ? { couponId: opts.couponId.trim() } : {}),
        ...(status ? { status } : {}),
        ...(claimedFrom || claimedTo
          ? {
              claimedAt: {
                ...(claimedFrom ? { gte: claimedFrom } : {}),
                ...(claimedTo ? { lte: claimedTo } : {}),
              },
            }
          : {}),
        ...(keyword
          ? {
              user: {
                OR: [
                  { nickname: { contains: keyword } },
                  { phone: { contains: keyword } },
                ],
              },
            }
          : {}),
      },
      include: {
        user: { select: { id: true, nickname: true, phone: true } },
        coupon: { select: { id: true, name: true } },
      },
      orderBy: { claimedAt: 'desc' },
    });
    // 核销单号：Order.couponId=UserCoupon.id，一券至多一单（@@unique 语义）
    const usedIds = rows.filter((r) => r.status === 'used').map((r) => r.id);
    const usedOrders = usedIds.length
      ? await this.db.order.findMany({
          where: { couponId: { in: usedIds } },
          select: { couponId: true, orderNo: true, paidAt: true },
          orderBy: { paidAt: 'desc' },
        })
      : [];
    const nightUsedOrders = usedIds.length
      ? await this.db.nightOrder.findMany({
          where: { couponId: { in: usedIds } },
          select: { couponId: true, orderNo: true, paidAt: true },
          orderBy: { paidAt: 'desc' },
        })
      : [];
    const usedBy = new Map(
      [...usedOrders, ...nightUsedOrders].map((o) => [o.couponId, o]),
    );
    return rows.map((r) => {
      const used = usedBy.get(r.id);
      return {
        id: r.id,
        userId: r.user.id,
        userNickname: r.user.nickname,
        // 手机号明文（道哥 2026-11-01：后台不脱敏）
        userPhone: r.user.phone ?? '',
        couponId: r.coupon.id,
        couponName: r.coupon.name,
        status: r.status,
        claimedAt: r.claimedAt.toISOString(),
        usedAt: used?.paidAt ? used.paidAt.toISOString() : null,
        orderNo: used?.orderNo ?? null,
      };
    });
  }

  async createCoupon(
    body: CreateCouponDto,
    operator: string,
    campusId: string,
  ) {
    const nightProductIds = [...new Set(body.nightProductIds ?? [])];
    if (
      nightProductIds.length &&
      (body.businessType !== 'night' ||
        body.kind === 'partner' ||
        (await this.db.product.count({
          where: { id: { in: nightProductIds }, campusId, nightCatalog: true },
        })) !== nightProductIds.length)
    )
      throw new BadRequestException('适用商品必须来自本校区夜宵商品库');
    // IKDCVO：长期券不传 expiresAt（null=长期有效）；传了则须合法且晚于当前。
    let expiresAt: Date | null = null;
    if (body.expiresAt) {
      expiresAt = new Date(body.expiresAt);
      if (Number.isNaN(expiresAt.getTime()))
        throw new BadRequestException('过期时间格式不正确');
      if (expiresAt.getTime() <= Date.now())
        throw new BadRequestException('过期时间必须晚于当前时间');
    }
    const kind = body.kind === 'partner' ? 'partner' : 'platform';
    const trigger = ['manual', 'lottery', 'signup'].includes(body.trigger ?? '')
      ? body.trigger!
      : 'manual';
    if (kind === 'partner' && (body.amount !== 0 || body.threshold !== 0))
      throw new BadRequestException('异业券不参与下单抵扣，金额/门槛请填 0');
    if (kind === 'platform' && !(body.amount > 0))
      throw new BadRequestException('金额券面额必须大于 0');
    const coupon = await this.db.coupon.create({
      data: {
        campusId,
        name: body.name,
        kind,
        trigger,
        // IKSW1F 券双向隔离（T52）：businessType 缺省 day=存量行为零变化
        businessType: body.businessType === 'night' ? 'night' : 'day',
        nightProductIds,
        remark: body.remark?.trim() ?? '',
        amount: kind === 'partner' ? 0 : body.amount,
        threshold: kind === 'partner' ? 0 : body.threshold,
        // IKDEN2：不传 total = 不限量（null）
        total: body.total ?? null,
        status: 'active',
        // 支付后推荐（道哥 2026-09-08）：支付成功页领券卡
        featuredAfterPay: body.featuredAfterPay ?? false,
        // IKKEWS：每人限领（0=不限，缺省 1）与定向券标记
        perUserLimit: body.perUserLimit ?? 1,
        targetedOnly: body.targetedOnly ?? false,
        expiresAt,
        issued: 0,
        claimed: 0,
        used: 0,
      },
    });
    await this.audit(
      operator,
      'coupon.create',
      'coupon',
      coupon.id,
      null,
      {
        name: coupon.name,
        total: coupon.total,
      },
      campusId,
    );
    return coupon;
  }

  /**
   * 优惠券删除（IKDES1）：仅限从未发放（issued=0 且 claimed=0）——无
   * UserCoupon 引用，物理删除无资产影响；有发放记录拒绝（用户资产与
   * 流水依赖，请用暂停发放）。转盘奖位 JSON 引用无外键，抽中自动降级。
   */
  async deleteCoupon(id: string, operator: string, campusId: string) {
    const coupon = await this.db.coupon.findFirst({ where: { id, campusId } });
    if (!coupon) throw new NotFoundException('优惠券不存在');
    if (coupon.issued > 0 || coupon.claimed > 0)
      throw new BadRequestException(
        `该券已有发放记录（发放 ${coupon.issued} 张），删除会影响用户资产，请使用「暂停发放」下线`,
      );
    await this.db.coupon.delete({ where: { id } });
    await this.audit(
      operator,
      'coupon.delete',
      'coupon',
      id,
      coupon,
      null,
      campusId,
    );
    return { id, deleted: true };
  }

  /**
   * 优惠券编辑（IKDERC）：全字段可选 PATCH。
   * 管控：已发放（claimed>0）锁面额/门槛（资金口径）；partner 券面额/门槛
   * 恒 0 不可改；total 不得小于已发数（null=转不限量）；expiresAt null=转长期。
   */
  async updateCoupon(
    id: string,
    body: UpdateCouponDto,
    operator: string,
    campusId: string,
  ) {
    const before = await this.db.coupon.findFirst({
      where: { id, campusId },
    });
    if (!before) throw new NotFoundException('优惠券不存在');
    const nightProductIds = body.nightProductIds
      ? [...new Set(body.nightProductIds)]
      : undefined;
    if (
      nightProductIds?.length &&
      (before.businessType !== 'night' ||
        before.kind === 'partner' ||
        (await this.db.product.count({
          where: { id: { in: nightProductIds }, campusId, nightCatalog: true },
        })) !== nightProductIds.length)
    )
      throw new BadRequestException('适用商品必须来自本校区夜宵商品库');
    if (
      nightProductIds &&
      before.claimed > 0 &&
      JSON.stringify([...before.nightProductIds].sort()) !==
        JSON.stringify([...nightProductIds].sort())
    )
      throw new BadRequestException('已发放优惠券的适用商品不可修改');
    // 编辑语义：amount/threshold 不存在「清空」，null 一律视为未传
    const amount = body.amount ?? undefined;
    const threshold = body.threshold ?? undefined;
    const locked = before.claimed > 0;
    if ((amount !== undefined || threshold !== undefined) && locked)
      throw new BadRequestException(
        `该券已发放 ${before.claimed} 张，面额与使用门槛锁定不可修改（可调名称/总量/有效期或暂停）`,
      );
    if (
      before.kind === 'partner' &&
      (amount !== undefined || threshold !== undefined)
    )
      throw new BadRequestException('异业券不参与下单，面额/门槛固定为 0');
    if (
      body.total !== undefined &&
      body.total !== null &&
      body.total < before.claimed
    )
      throw new BadRequestException(
        `发放总量不能小于已发放数（已发 ${before.claimed} 张）`,
      );
    if (amount !== undefined && before.kind === 'platform' && amount <= 0)
      throw new BadRequestException('金额券面额必须大于 0');
    const data: Prisma.CouponUpdateInput = {};
    if (nightProductIds) data.nightProductIds = nightProductIds;
    if (body.status !== undefined) data.status = body.status;
    if (body.name !== undefined) data.name = body.name;
    if (body.remark !== undefined) data.remark = body.remark;
    // 支付后推荐（道哥 2026-09-08）：undefined 不动
    if (body.featuredAfterPay !== undefined)
      data.featuredAfterPay = body.featuredAfterPay;
    // IKKEWS：每人限领与定向券标记
    if (body.perUserLimit !== undefined) data.perUserLimit = body.perUserLimit;
    if (body.targetedOnly !== undefined) data.targetedOnly = body.targetedOnly;
    if (amount !== undefined) data.amount = amount;
    if (threshold !== undefined) data.threshold = threshold;
    // total/expiresAt：undefined 不动；null 显式转不限量/长期
    if (body.total !== undefined) data.total = body.total;
    if (body.expiresAt !== undefined)
      data.expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
    if (!Object.keys(data).length)
      throw new BadRequestException('没有要修改的字段');
    const after = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Coupon" WHERE id = ${id} FOR UPDATE`;
      const fresh = await tx.coupon.findUniqueOrThrow({ where: { id } });
      if (
        fresh.claimed > 0 &&
        (amount !== undefined ||
          threshold !== undefined ||
          (nightProductIds &&
            JSON.stringify([...fresh.nightProductIds].sort()) !==
              JSON.stringify([...nightProductIds].sort())))
      )
        throw new BadRequestException(
          '该券已发放，面额、门槛和适用商品不可修改',
        );
      if (body.total != null && body.total < fresh.claimed)
        throw new BadRequestException('发放总量不能小于已发放数');
      return tx.coupon.update({ where: { id }, data });
    });
    await this.audit(
      operator,
      'coupon.update',
      'coupon',
      id,
      before,
      after,
      campusId,
    );
    return after;
  }

  async issueCoupon(
    id: string,
    body: IssueCouponDto,
    operator: string,
    campusId: string,
  ) {
    const coupon = await this.db.coupon.findFirst({
      where: { id, campusId },
    });
    if (!coupon) throw new NotFoundException('优惠券不存在');
    if (coupon.status !== 'active')
      throw new BadRequestException('已下架的优惠券不能发放');
    if (coupon.expiresAt && coupon.expiresAt.getTime() <= Date.now())
      throw new BadRequestException('已过期的优惠券不能发放');
    // IKD6FI 定向发券：显式 userIds 与定向条件（手机号/楼栋/楼层/寝室）并集去重
    const targeted = await this.resolveCouponTargets(body, campusId);
    const explicit = body.userIds ?? [];
    if (explicit.length) {
      // 券跨校园：显式指定的用户只能给本校用户发放（定向解析结果天然本校）。
      const users = await this.db.user.findMany({
        where: { id: { in: explicit }, campusId },
        select: { id: true },
      });
      if (users.length !== explicit.length)
        throw new BadRequestException('部分用户不存在或不在当前校园');
    }
    const userIds = [...new Set([...explicit, ...targeted])];
    if (!userIds.length)
      throw new BadRequestException(
        body.phones?.length || body.buildingId
          ? '定向条件未匹配到任何用户，请检查手机号/寝室范围'
          : '请选择发放对象',
      );
    // IKKEWS 多张发放：每人可补发张数 = perUserLimit − 未使用持有数
    // （0=不限——只受券总量约束）；已达限领的用户跳过。
    const limit = coupon.perUserLimit ?? 1; // 0=不限
    const wantCount =
      limit === 0 ? (body.count ?? 1) : Math.min(body.count ?? 1, limit);
    const holdings = await this.db.userCoupon.findMany({
      where: { couponId: id, userId: { in: userIds }, status: { not: 'used' } },
      select: { userId: true },
    });
    const heldCount = new Map<string, number>();
    for (const h of holdings)
      heldCount.set(h.userId, (heldCount.get(h.userId) ?? 0) + 1);
    const grants = userIds
      .map((userId) => ({
        userId,
        count:
          limit === 0
            ? wantCount // 不限领：按 wantCount 直发
            : Math.min(
                wantCount,
                Math.max(0, limit - (heldCount.get(userId) ?? 0)),
              ),
      }))
      .filter((g) => g.count > 0);
    if (!grants.length)
      throw new BadRequestException(
        body.phones?.length || body.buildingId
          ? '定向条件未匹配到可发放的用户（命中用户均已达到每人限领张数）'
          : '所选用户均已达到每人限领张数',
      );
    const totalGrant = grants.reduce((sum, g) => sum + g.count, 0);
    const result = await this.db.$transaction(async (tx) => {
      // 条件更新兜底并发：已领取数加上本次发放总数不能超过总量。
      // IKDEN2：不限量券（total=null）跳过额度条件。
      const won = await tx.coupon.updateMany({
        where: {
          id,
          ...(coupon.total === null
            ? {}
            : { claimed: { lte: coupon.total - totalGrant } }),
        },
        data: {
          claimed: { increment: totalGrant },
          issued: { increment: totalGrant },
        },
      });
      if (!won.count)
        throw new BadRequestException('发放数量超过优惠券剩余额度');
      return tx.userCoupon.createMany({
        data: grants.flatMap((g) =>
          Array.from({ length: g.count }, () => ({
            userId: g.userId,
            couponId: id,
            status: 'claimed',
          })),
        ),
      });
    });
    await this.audit(
      operator,
      'coupon.issue',
      'coupon',
      id,
      coupon,
      {
        grants,
        skipped: userIds.filter(
          (userId) => !grants.some((g) => g.userId === userId),
        ),
      },
      campusId,
    );
    return {
      issued: result.count,
      targets: grants.map((g) => g.userId),
      couponId: id,
    };
  }

  /**
   * 定向发券目标解析（IKD6FI）：手机号（绑定手机号口径，非微信昵称）→
   * 本校区 User；寝室条件 → 本校区 Address（楼栋必填，楼层/寝室号可选收窄）
   * 反查用户。用户没填过地址则只能按手机号触达。
   */
  private async resolveCouponTargets(body: IssueCouponDto, campusId: string) {
    const ids: string[] = [];
    if (body.phones?.length) {
      const users = await this.db.user.findMany({
        where: { campusId, phone: { in: body.phones } },
        select: { id: true },
      });
      ids.push(...users.map((u) => u.id));
    }
    if (body.buildingId) {
      const users = await this.db.user.findMany({
        where: {
          campusId,
          addresses: {
            some: {
              buildingId: body.buildingId,
              ...(body.floor ? { floor: body.floor } : {}),
              ...(body.roomNos?.length ? { room: { in: body.roomNos } } : {}),
            },
          },
        },
        select: { id: true },
      });
      ids.push(...users.map((u) => u.id));
    }
    return ids;
  }

  /* ---------- 微信群二维码（IKAJSY）：楼栋群 + 校级大群，轻量 upsert ---------- */
  /** 群码列表：校级大群排最前，其余按楼栋名；buildingName 供前端直接展示。 */
  async wechatGroups(campusId: string) {
    const [groups, buildings] = await Promise.all([
      this.db.wechatGroup.findMany({
        where: { campusId },
        orderBy: { buildingId: 'asc' },
      }),
      this.db.building.findMany({
        where: { campusId },
        select: { id: true, name: true },
      }),
    ]);
    const nameById = new Map(buildings.map((b) => [b.id, b.name]));
    return groups.map((g) => ({
      ...g,
      // buildingId 空串 = 校级大群
      buildingName: g.buildingId
        ? (nameById.get(g.buildingId) ?? '未知楼栋')
        : '校级大群',
    }));
  }

  /** 新增/替换群码：每楼栋至多一群 + 每校至多一大群（唯一约束兜底）。 */
  async upsertWechatGroup(
    body: { buildingId?: string; image: string },
    operator: string,
    campusId: string,
  ) {
    if (!body.image) throw new BadRequestException('请上传群二维码图片');
    const buildingId = body.buildingId ?? '';
    if (buildingId) {
      const building = await this.db.building.findFirst({
        where: { id: buildingId, campusId },
      });
      if (!building) throw new BadRequestException('楼栋不存在');
    }
    const group = await this.db.wechatGroup.upsert({
      where: { campusId_buildingId: { campusId, buildingId } },
      create: { campusId, buildingId, image: body.image },
      update: { image: body.image },
    });
    await this.audit(
      operator,
      'wechat-group.upsert',
      'wechat-group',
      group.id,
      null,
      { buildingId, image: body.image },
      campusId,
    );
    return group;
  }

  async deleteWechatGroup(id: string, operator: string, campusId: string) {
    const before = await this.db.wechatGroup.findFirst({
      where: { id, campusId },
    });
    if (!before) throw new NotFoundException('群码不存在');
    await this.db.wechatGroup.delete({ where: { id } });
    await this.audit(
      operator,
      'wechat-group.delete',
      'wechat-group',
      id,
      { buildingId: before.buildingId },
      null,
      campusId,
    );
    return { id, deleted: true };
  }

  /* ---------- 抽奖大转盘（IKD6FC）：单校区单配置 ---------- */

  /**
   * IKKRMU 营销能力写端点前置校验（优惠券/Banner/秒杀促销/转盘/推荐位写
   * 入共用）：校区所属组织关营销或校区显式关 → 403「营销能力未开通」。
   * 组织 A 现状（capabilities=null）恒放行，行为零变化。
   */
  async guardMarketingEnabled(campusId?: string | null): Promise<void> {
    await assertMarketingEnabled(this.db, campusId);
  }

  /** 奖位读视图：coupon 附带券名/余量（前端下拉回显与发完预警）。 */
  async wheel(campusId: string) {
    type WheelPrize = {
      type: string;
      label?: string;
      weight: number;
      couponId?: string;
      bizTitle?: string;
      bizImage?: string;
      bizNote?: string;
    };
    const row = await this.db.lotteryWheel.findUnique({
      where: { campusId },
    });
    const prizes = row ? (JSON.parse(row.prizes) as WheelPrize[]) : [];
    // IKDCVO：partner 行配异业券后同样带券名/余量（编辑抽屉与奖池行展示）
    const couponIds = prizes
      .map((p) => p.couponId)
      .filter((id): id is string => Boolean(id));
    const coupons = couponIds.length
      ? await this.db.coupon.findMany({
          where: { id: { in: couponIds } },
          select: { id: true, name: true, total: true, claimed: true },
        })
      : [];
    const couponById = new Map(coupons.map((c) => [c.id, c]));
    const weightTotal = prizes.reduce((s, p) => s + (p.weight || 0), 0);
    return {
      active: row?.active ?? false,
      prizes: prizes.map((p) => {
        const c = p.couponId ? couponById.get(p.couponId) : null;
        return {
          ...p,
          couponName: c?.name ?? '',
          // IKDEN2：不限量券余量显示 null（后台转盘抽屉显示「不限量」）
          couponLeft: c
            ? c.total === null
              ? null
              : c.total - c.claimed
            : null,
          weightPct:
            weightTotal > 0
              ? Math.round(((p.weight || 0) / weightTotal) * 1000) / 10
              : 0,
        };
      }),
    };
  }

  /** 保存配置：8 位逐项校验（券归属本校区/类型字段齐备），upsert 单行。 */
  async upsertWheel(
    body: {
      active: boolean;
      prizes: Array<{
        type: string;
        label?: string;
        weight: number;
        couponId?: string;
        bizTitle?: string;
        bizImage?: string;
        bizNote?: string;
      }>;
    },
    operator: string,
    campusId: string,
  ) {
    const prizes = body.prizes ?? [];
    if (prizes.length !== 8) throw new BadRequestException('奖位必须为 8 个');
    if (body.active && prizes.every((p) => !(p.weight > 0)))
      throw new BadRequestException('至少一个奖位的权重大于 0');
    for (const [i, p] of prizes.entries()) {
      if (!['coupon', 'partner', 'none'].includes(p.type))
        throw new BadRequestException(`奖位 ${i + 1}：类型不合法`);
      if (!p.label || !String(p.label).trim())
        throw new BadRequestException(`奖位 ${i + 1}：请填写扇区文案`);
      if (p.type === 'coupon') {
        if (!p.couponId)
          throw new BadRequestException(`奖位 ${i + 1}：请选择优惠券`);
        const coupon = await this.db.coupon.findFirst({
          where: { id: p.couponId, campusId, kind: 'platform' },
        });
        if (!coupon)
          throw new BadRequestException(
            `奖位 ${i + 1}：优惠券不存在或不属于本校区`,
          );
      }
      if (p.type === 'partner') {
        // IKDCVO：partner 行配异业券 → 抽中发券入账（发不出回落图文）；
        // bizImage 随之可选——存量纯图文（无 couponId）仍要求图片。
        if (p.couponId) {
          const coupon = await this.db.coupon.findFirst({
            where: { id: p.couponId, campusId, kind: 'partner' },
          });
          if (!coupon)
            throw new BadRequestException(
              `奖位 ${i + 1}：异业券不存在或不属于本校区（请选异业类型的券）`,
            );
        } else if (!p.bizImage) {
          throw new BadRequestException(
            `奖位 ${i + 1}：请上传异业图文图片或选择异业券`,
          );
        }
      }
    }
    const data = JSON.stringify(
      prizes.map((p) => ({
        type: p.type,
        label: String(p.label).trim(),
        ...(p.type === 'coupon' ? { couponId: p.couponId } : {}),
        ...(p.type === 'partner'
          ? {
              ...(p.couponId ? { couponId: p.couponId } : {}),
              bizTitle: p.bizTitle ?? '',
              bizImage: p.bizImage ?? '',
              bizNote: p.bizNote ?? '',
            }
          : {}),
        weight: p.weight,
      })),
    );
    const row = await this.db.lotteryWheel.upsert({
      where: { campusId },
      create: { campusId, active: body.active, prizes: data },
      update: { active: body.active, prizes: data },
    });
    await this.audit(
      operator,
      'wheel.upsert',
      'wheel',
      row.id,
      null,
      { active: body.active },
      campusId,
    );
    return row;
  }
}
