import { lockManagerAssignments } from '../night/night-store-assignment';
import { nightOpeningAllowed } from '../night/night-opening.service';
import { nightAccess } from '../common/night-access';
import { getCampusContext } from '../common/campus-context';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { purchaseWindowStart } from '../common/purchase-window';
import type { Banner, Order, Product, Promotion } from '@prisma/client';
import { jsonRecord, jsonStr } from '../common/order-types';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { parsePagination } from '../common/pagination';
import { perRetailUnitCostFen } from '../common/product-units';
import {
  productImageView,
  type ProductImageSize,
} from '../common/product-image';
import { campusOrganizationId } from '../common/organization';
import type { OrderPayHooks } from './order-pay-hooks';
import { marketingEnabled } from '../common/capability';
import { NotificationsService } from '../notifications/notifications.service';
import {
  PrinterService,
  ReceiptOrderContext,
} from '../printer/printer.service';
import {
  buildOrderTimeline,
  DELIVERING_STATUSES,
  markTimelineStep,
  statusPhase,
} from '../common/order-state';

/** @deprecated Seed/test compatibility only; production services use Prisma. */
import {
  CreateAddressDto,
  CreateAfterSalesDto,
  ApplyPreDeliveryRefundDto,
  CreateOrderDto,
  UpdateAddressDto,
  UpdateCartDto,
} from './dto';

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
/** 北京时间自然日（IKD6FB）：每日限抽的唯一键口径。 */
const beijingDate = (now = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(now);

function parsePrizes(raw: string): WheelPrize[] {
  try {
    const xs = JSON.parse(raw) as WheelPrize[];
    return Array.isArray(xs) ? xs : [];
  } catch {
    return [];
  }
}

export interface ProductSnapshot {
  id: string;
  name: string;
  subtitle: string;
  price: number;
  originalPrice: number;
  image: string;
  stock: number;
  sales: number;
  tag: string;
  weight: number;
  categoryId: string;
  /** 双成本快照（IKFOPQ）：支付事务写入，每零售单位成本（分，floor）。
   *  校区行内毛利 = price − unitWholesaleCost；总部账（IKFOPR）用 Purchase。
   *  C 端出口 orderView 必须剥离（进货价属内部数据，绝不进 C 端响应）。 */
  unitWholesaleCost?: number;
  unitPurchaseCost?: number;
  /** 校区毛利统一成本快照及其来源；仅内部/管理端可见。 */
  unitGrossCost?: number;
  costSource?: 'HQ' | 'LOCAL' | 'LEGACY';
  /** 快照时的每件含量：成本换算的审计依据。 */
  unitsPerCase?: number;
}
/** 快照字段名（IKFOPQ）：C 端出口剥离用，与 ProductSnapshot 保持同源。 */
const COST_SNAPSHOT_KEYS = [
  'unitWholesaleCost',
  'unitPurchaseCost',
  'unitGrossCost',
  'costSource',
  'unitsPerCase',
] as const;
export interface OrderLine {
  product: ProductSnapshot;
  quantity: number;
  asSeckill?: boolean;
}
export interface TimelineStep {
  key: string;
  title: string;
  description: string;
  time?: string;
  done: boolean;
}
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const number = (value: Prisma.Decimal | number) => Number(value);
/** 金额展示：分 → 元字符串（仅错误文案/通知文本用，接口一律返回分）。 */
const yuan = (cents: number) => (cents / 100).toFixed(2);

/** Refund 状态中文文案（IKHZKA；cancelled=用户撤销、failed=微信退款失败可重试）。 */
export const REFUND_STATUS_TEXT: Record<string, string> = {
  pending: '待审核',
  approved: '已批准，退款中',
  refunding: '退款处理中',
  refunded: '已退款',
  rejected: '已拒绝',
  failed: '退款失败，可重试',
  cancelled: '已撤销',
};

@Injectable()
export class BusinessService {
  /** IKA0BI：赠券额度/模板异常只记日志，不阻断支付主流程 */
  private static readonly logger = new Logger(BusinessService.name);
  constructor(
    private readonly db: PrismaService,
    // 渠道推送（IK8W5M）：可选注入——测试直接 new BusinessService(db) 时不传，跳过推送。
    @Optional() private readonly push?: NotificationsService,
    // 小票打印（IKBT6N）：可选注入——出库自动出票，未注入/未配置时静默跳过。
    @Optional() private readonly printer?: PrinterService,
  ) {}
  /** 金额单位:分（IK8W5K）。IK9SO6：生效值存 Campus 表（后台可配置），
   *  以下常量仅在 Campus 行缺失/字段为空时的兜底默认。 */
  static readonly DELIVERY_THRESHOLD_CENTS = 1000;
  static readonly DELIVERY_FEE_CENTS = {
    instant: 400,
    scheduled: 200,
  } as const;
  /* ---------- IKQZY7 商品周期限购：once/weekly/monthly ---------- */

  /** 周期窗口起点：once=epoch（终身）、weekly=本周一、monthly=本月 1 号（中国习惯）。 */
  private static limitWindowStart(kind: string, now = new Date()): Date {
    return purchaseWindowStart(kind, now);
  }

  /**
   * 限购已购计数（IKQZY7）：窗口内「已支付且未退款/未取消」订单的 items 快照
   * 含该商品即计 1 次（每件数累计件数，qty 并入）。返回 productId → 已购件数。
   * 不分价格身份（原价/秒杀/清仓都计），退款落出窗口自然释放。
   * IKY6QE：**在途待支付单同样占用名额**（否则双设备先各下一单、再分别支付
   * 即可绕过限购）；待支付单按下单时刻归属周期。取消/超时关单后名额自动释放。
   */
  private async purchaseLimitBought(
    userId: string,
    productIds: string[],
  ): Promise<Map<string, number>> {
    const kinds = await this.db.product.findMany({
      where: { id: { in: productIds }, purchaseLimit: { not: 'none' } },
      select: { id: true, purchaseLimit: true },
    });
    const byStart = new Map<string, Date>();
    for (const k of kinds)
      byStart.set(k.id, BusinessService.limitWindowStart(k.purchaseLimit));
    const bought = new Map<string, number>();
    if (!byStart.size) return bought;
    const earliest = new Date(
      Math.min(...[...byStart.values()].map((x) => x.getTime())),
    );
    const orders = await this.db.order.findMany({
      where: {
        userId,
        status: { notIn: ['refunded', 'cancelled'] },
        OR: [{ paidAt: { gte: earliest } }, { status: 'pending-payment' }],
      },
      select: { items: true, paidAt: true, createdAt: true, status: true },
    });
    for (const o of orders) {
      const at = o.paidAt
        ? new Date(o.paidAt)
        : o.status === 'pending-payment'
          ? new Date(o.createdAt)
          : null;
      for (const line of o.items as Array<{
        product?: { id?: string };
        quantity?: number;
      }>) {
        const pid = line.product?.id;
        if (!pid || !byStart.has(pid)) continue;
        if (at && at >= byStart.get(pid)!)
          bought.set(pid, (bought.get(pid) ?? 0) + (line.quantity ?? 1));
      }
    }
    return bought;
  }

  /** 限购违规商品名列表（加购/结算共用）：bought ≥ qty 即达限。 */
  private async assertPurchaseLimit(
    userId: string,
    productIds: string[],
    quantities?: Map<string, number>,
  ) {
    const rows = await this.db.product.findMany({
      where: { id: { in: productIds }, purchaseLimit: { not: 'none' } },
      select: {
        id: true,
        name: true,
        purchaseLimit: true,
        purchaseLimitQty: true,
      },
    });
    if (!rows.length) return;
    const bought = await this.purchaseLimitBought(
      userId,
      rows.map((r) => r.id),
    );
    const label: Record<string, string> = {
      once: '每人限购一次，已购过',
      weekly: '每周限购一次，本周已购',
      monthly: '每月限购一次，本月已购',
    };
    for (const r of rows)
      if (
        (bought.get(r.id) ?? 0) + (quantities?.get(r.id) ?? 1) >
        (r.purchaseLimitQty || 1)
      )
        throw new BadRequestException(
          `「${r.name}」${label[r.purchaseLimit] ?? '已达限购'}，周期内限购 ${r.purchaseLimitQty || 1} 件`,
        );
  }

  /**
   * 限时特价解析（ADR-0006）：窗口内 active 活动按 productId 取生效促销。
   * 同商品多活动兜底取 endsAt 最近者（确定性，清仓优先）；建/改时的重叠
   * 拒绝在 admin 侧把关。读时判窗，无 cron 回落。
   */
  private async promotionMap(
    productIds: string[],
    now = new Date(),
    // IKHL6Y 秒杀双渠道：正常渠道（目录/搜索/首页热销/详情/购物车原价行）
    // 不吃秒杀价——排除后仅 clearance 特惠生效；秒杀价只在秒杀专区与秒杀行
    excludeSeckill = false,
  ): Promise<Map<string, Promotion>> {
    if (!productIds.length) return new Map<string, Promotion>();
    const rows = await this.db.promotion.findMany({
      where: {
        productId: { in: productIds },
        ...(excludeSeckill ? { type: { not: 'seckill' } } : {}),
        status: 'active',
        startsAt: { lte: now },
        endsAt: { gt: now },
      },
      orderBy: [{ endsAt: 'asc' }, { createdAt: 'asc' }],
    });
    const map = new Map<string, Promotion>();
    for (const r of rows) if (!map.has(r.productId)) map.set(r.productId, r);
    return map;
  }
  /**
   * 当前生效 seckill 活动映射（IKG8FF）：仅秒杀类型（clearance 不限购，
   * 道 2026-09-16 拍板），同商品多活动取 endsAt 最近者（与 promotionMap 同口径）。
   */
  private async activeSeckillMap(
    productIds: string[],
    now = new Date(),
  ): Promise<Map<string, Promotion>> {
    if (!productIds.length) return new Map<string, Promotion>();
    const rows = await this.db.promotion.findMany({
      where: {
        productId: { in: productIds },
        type: 'seckill',
        status: 'active',
        startsAt: { lte: now },
        endsAt: { gt: now },
      },
      orderBy: [{ endsAt: 'asc' }, { createdAt: 'asc' }],
    });
    const map = new Map<string, Promotion>();
    for (const r of rows) if (!map.has(r.productId)) map.set(r.productId, r);
    return map;
  }

  /**
   * 商品视图（ADR-0006）：活动期 price=促销价（生效价单一事实，所有金额出口
   * 读 .price 即正确），划线位 originalPrice 让给 product.price；promotion 块
   * 供 C 端角标/倒计时与订单快照审计（含 promotionId，下单锁价）。
   */
  private productView(
    product: Product,
    withDescription = false,
    promotion?: Promotion,
    imageSize: ProductImageSize | null = withDescription ? 800 : 240,
  ) {
    // IKQZY7：限购元信息（none 不挂字段，响应结构不变）——C 端商品卡/详情
    // 据此显示「每人限购一次/每周一次/每月一次」标签；reached 由详情单独判
    const _limitMeta =
      product.purchaseLimit && product.purchaseLimit !== 'none'
        ? { kind: product.purchaseLimit, qty: product.purchaseLimitQty ?? 1 }
        : undefined;
    // IKC1AC：进货价/批发价是内部价格，绝不进 C 端响应；
    // IKKRMY：supplyMode（IKKRMX 新列，组织目录采购来源）同口径剔除——
    // 校区行恒 null 但列随 rest 展开，采购来源不进 C 端
    const {
      description,
      costPrice,
      wholesalePrice,
      localPurchasePrice,
      procurementMode,
      supplyMode,
      ...rest
    } = product;
    void [
      costPrice,
      wholesalePrice,
      localPurchasePrice,
      procurementMode,
      supplyMode,
    ];
    return {
      ...(imageSize === null ? rest : productImageView(rest, imageSize)),
      // 列表不回介绍（IKAHAU）：≤2000 字 × 全量商品会把首页/列表 payload 撑爆；
      // 详情页 withDescription 才带。
      ...(withDescription ? { description: description ?? '' } : {}),
      price: number(promotion ? promotion.price : product.price),
      originalPrice: number(promotion ? product.price : product.originalPrice),
      ...(promotion
        ? {
            promotion: {
              id: promotion.id,
              type: promotion.type,
              price: number(promotion.price),
              endsAt: promotion.endsAt.toISOString(),
            },
          }
        : {}),
      // IKQZY7：限购元信息透出（none 不挂）
      ...(_limitMeta ? { purchaseLimitMeta: _limitMeta } : {}),
      weight: number(product.weight),
    };
  }
  /** C 端订单行脱敏（IKFOPQ）：剔除双成本快照字段，浅拷贝行与 product。 */
  private stripCostSnapshot(items: OrderLine[]): OrderLine[] {
    return (items ?? []).map((line) => {
      const product = line.product as unknown as Record<string, unknown>;
      if (!COST_SNAPSHOT_KEYS.some((k) => k in product)) return line;
      const rest = { ...product };
      for (const k of COST_SNAPSHOT_KEYS) delete rest[k];
      return { ...line, product: rest } as unknown as OrderLine;
    });
  }
  private orderView(order: Order) {
    return {
      ...order,
      // 用户端异常单统一话术（履约侧细分原因由后台/履约端展示）。
      statusText:
        order.status === 'exception'
          ? '履约异常，客服处理中'
          : order.statusText,
      statusPhase: statusPhase(order.status),
      productAmount: number(order.productAmount),
      deliveryThreshold: number(order.deliveryThreshold),
      deliveryFee: number(order.deliveryFee),
      discount: number(order.discount),
      payableAmount: number(order.payableAmount),
      createdAt: order.createdAt.toISOString(),
      paidAt: order.paidAt?.toISOString(),
      // IKFOPQ：C 端出口剥离双成本快照（进货价/批发成本属内部数据，
      // 绝不进 C 端响应）；admin/履约端不经此视图，快照原样可用
      items: this.stripCostSnapshot(order.items as unknown as OrderLine[]).map(
        (line) => ({
          ...line,
          product: productImageView(line.product, 160),
        }),
      ),
      timeline: order.timeline as unknown as TimelineStep[],
    };
  }
  /**
   * 用户订单详情组装（IKRSIY #107 后端口子）：campus.showDeliveryContacts=
   * true 时附带 deliveryChain（骑手+楼长姓名/电话/工号，组装口径与后台
   * IKP0AP 同款）；开关关/未配置时不下发该键——前端据 /campus/current 的
   * showDeliveryContacts 决定渲染，后端闸门保证未开启时抓包也拿不到真实
   * 号码。仅订单详情端点走此组装；列表（orders）不带，避免 N 次查询。
   */
  private async orderDetail(order: Order) {
    const campus = await this.db.campus.findUnique({
      where: { id: order.campusId },
      select: {
        showDeliveryContacts: true,
        servicePhone: true,
        serviceQrcode: true,
        serviceKfUrl: true,
        serviceKfCorpId: true,
        afterSalesGroupQrcode: true,
        groupQrcodeTip: true,
      },
    });
    const view = {
      ...this.orderView(order),
      support: {
        phone: campus?.servicePhone || '',
        qrcode: campus?.serviceQrcode || '',
        kfUrl: campus?.serviceKfUrl || '',
        corpId: campus?.serviceKfCorpId || '',
        groupQrcode: campus?.afterSalesGroupQrcode || '',
        groupTip: campus?.groupQrcodeTip || '',
      },
    };
    if (!campus?.showDeliveryContacts) return view;
    return {
      ...view,
      deliveryChain: await this.deliveryChainForOrder(order.id, order.riderId),
    };
  }
  /**
   * 配送链（IKRSIY #107）：rider=order.riderId → Staff（未接单为 null）；
   * manager=Commission 按 orderId 反查最近一条楼长角色（building-manager/
   * intern-building-manager）——订单送达时落库的提成快照是「本单楼长」
   * 唯一可靠凭证；customer-pickup/员工配送组织无楼长链路时为 null。
   */
  private async deliveryChainForOrder(orderId: string, riderId: string | null) {
    const [rider, managerRows] = await Promise.all([
      riderId
        ? this.db.staff.findUnique({
            where: { id: riderId },
            select: { name: true, phone: true, staffNo: true },
          })
        : Promise.resolve(null),
      this.db.commission.findMany({
        where: {
          orderId,
          staff: {
            role: { in: ['building-manager', 'intern-building-manager'] },
          },
        },
        select: {
          staff: { select: { name: true, phone: true, staffNo: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 1,
      }),
    ]);
    const manager = managerRows[0]?.staff ?? null;
    return {
      rider: rider
        ? { name: rider.name, phone: rider.phone, staffNo: rider.staffNo }
        : null,
      manager: manager
        ? {
            name: manager.name,
            phone: manager.phone,
            staffNo: manager.staffNo,
          }
        : null,
    };
  }
  private async notify(
    userId: string,
    type: string,
    title: string,
    content: string,
    orderId?: string,
  ) {
    return this.db.notification.create({
      data: { userId, type, title, content, orderId, businessType: 'day' },
    });
  }
  /** 北京时间当前时刻 → 当日分钟数（IKGI1C：判定一律用服务端上海时区，
   *  不依赖部署机本地时区）。 */
  private beijingMinutes(now = new Date()): number {
    const hm = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now);
    const [h, m] = hm.split(':').map(Number);
    return (h % 24) * 60 + m;
  }

  /** 打烊停单判定（IKGI1C，2026-09-17 道哥定版）：手动开关优先；时间窗按
   *  请求时刻判定（不看送达时刻）。closeStart === closeEnd = 不打烊；
   *  closeStart < closeEnd 命中 = start <= now < end；closeStart > closeEnd
   *  （跨零点）命中 = now >= start || now < end。 */
  private isClosedNow(campus: {
    closeStart?: string | null;
    closeEnd?: string | null;
    manualClosed?: boolean | null;
  }): { closed: boolean; reason: 'manual' | 'window' | null } {
    if (campus.manualClosed) return { closed: true, reason: 'manual' };
    const { closeStart: start, closeEnd: end } = campus;
    if (!start || !end || start === end) return { closed: false, reason: null };
    const toMin = (s: string) => {
      const [h, m] = s.split(':').map(Number);
      return (h || 0) * 60 + (m || 0);
    };
    const now = this.beijingMinutes();
    const s = toMin(start);
    const e = toMin(end);
    const hit = s < e ? now >= s && now < e : now >= s || now < e;
    return { closed: hit, reason: hit ? 'window' : null };
  }

  /** 命中打烊即抛（IKGI1C）：window → 恢复时间文案；manual → 商家休息。 */
  private throwIfClosed(campus: {
    closeStart?: string | null;
    closeEnd?: string | null;
    manualClosed?: boolean | null;
  }) {
    const { closed, reason } = this.isClosedNow(campus);
    if (closed)
      throw new BadRequestException(
        reason === 'manual'
          ? '商家已休息，暂停接单'
          : `已打烊，${campus.closeEnd} 恢复接单`,
      );
  }

  /** 按校区 ID 查打烊三字段并判定（IKGI1C）：加购/结算各链路共用。 */
  private async throwIfCampusClosed(campusId: string) {
    const campus = await this.db.campus.findUnique({
      where: { id: campusId },
      select: { closeStart: true, closeEnd: true, manualClosed: true },
    });
    if (campus) this.throwIfClosed(campus);
  }

  async campus(campusId: string, nightEnabledOverride?: boolean) {
    const [item, nightEnabled] = await Promise.all([
      this.db.campus.findFirst({ where: { id: campusId } }),
      nightEnabledOverride !== undefined
        ? Promise.resolve(nightEnabledOverride)
        : nightAccess(this.db, campusId).then((r) => r.enabled),
    ]);
    if (!item) throw new NotFoundException('校园不存在');
    // IKG1C（IKGI1C 打烊停单）：C 端闭店态一次拿全（weapp 横幅/置灰与下单拦截同口径）
    const { closed, reason } = this.isClosedNow(item);
    // 下发口径：整行展开——serviceKfUrl（IKRSIY #195 企微客服链接）、
    // showDeliveryContacts（IKRSIY #107）、groupQrcodeTip（IKRSJ3 #114）、
    // afterSalesGroupQrcode（IKQXSD）等校区自定义字段随行自动透出，
    // /campus/current 与 /home 的 campus 组共用本方法，新增字段无需改这里
    return {
      ...item,
      nightEnabled,
      closedNow: closed,
      closedReason: reason,
    };
  }
  /** 分类字典（IKKA1S 校区隔离）：只下发本校区类别（hidden 不下发，IKC9M4）。 */
  async categories(campusId: string) {
    return this.db.category.findMany({
      where: { campusId, hidden: false },
      orderBy: { sort: 'asc' },
    });
  }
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
  private async validateUserCoupon(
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
  /** 校区选项（IKAJT2 选校区流程）：仅开放中的普通校区，官方库伪校区
   *  （status=official）与总部仓（type=hq，IKFOPY）均排除。
   *  IKKRMO（ADR-0001）多租户：按用户当前校区推导组织归属（campusOrganizationId
   *  唯一入口，不接受客户端传组织参数），限定本组织校区集合——组织 A 现状
   *  全部真实校区已回填 org-a，返回集合等价；用户校区无组织归属（兼容
   *  脏数据）则不加限定，行为不变。 */
  async campusOptions(userCampusId?: string) {
    const organizationId = await campusOrganizationId(this.db, userCampusId);
    return this.db.campus.findMany({
      where: {
        status: 'active',
        type: 'campus',
        ...(organizationId ? { organizationId } : {}),
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, shortName: true },
    });
  }
  /**
   * 切换用户校区（IKAJT2）：价格/库存/门槛按校区生效，切换即换数据口径——
   * 旧校区购物车跨校区不可结算（清掉）；旧校区地址保留但取消默认，
   * 切回原校区可重新设默认。幂等：切到当前校区直接返回。
   */
  async switchUserCampus(userId: string, campusId: string) {
    // IKFOPY：总部仓（type=hq）不对用户开放，切不进也选不到
    const campus = await this.db.campus.findFirst({
      where: { id: campusId, status: 'active', type: 'campus' },
    });
    if (!campus) throw new BadRequestException('校区不存在或暂未开放');
    const user = await this.db.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('用户不存在');
    if (user.campusId === campusId) return user;
    // IKKRMO（ADR-0001）：跨组织校区禁止切换——组织身份从用户当前校区推导
    // （campusOrganizationId，不接受客户端传组织参数），目标校区必须同组织；
    // 用户校区无组织归属（兼容脏数据）不加限定，行为不变。
    const fromOrgId = await campusOrganizationId(this.db, user.campusId);
    if (fromOrgId && campus.organizationId !== fromOrgId)
      throw new BadRequestException('该校区不属于当前小程序所在组织');
    const updated = await this.db.$transaction(async (tx) => {
      await this.lockCart(tx, userId);
      const updated = await tx.user.update({
        where: { id: userId },
        data: { campusId },
      });
      await tx.cartItem.deleteMany({
        where: { userId, product: { campusId: { not: campusId } } },
      });
      await tx.address.updateMany({
        where: { userId, campusId: { not: campusId }, isDefault: true },
        data: { isDefault: false },
      });
      return updated;
    });
    // IKSN19（道哥 2026-11-03 定稿）：切换校区补发目标校区 signup 新人券——
    // 覆盖「确认页选错注册后马上纠正」的新用户（手里的旧校区券跨校区不可用）。
    // 「每校区终身一次」由 grantCouponInner 幂等保证（含 used 历史持有），
    // 往返切换薅不动。尽力而为：发券失败不阻塞切换（warn 留痕，口径同
    // 注册发券失败不阻塞登录）。
    void this.grantSignupCoupons(userId, campusId).catch((err) =>
      BusinessService.logger.warn(
        `campus-switch coupon grant failed userId=${userId} campus=${campusId}: ${String(err)}`,
      ),
    );
    return updated;
  }
  async buildings(campusId: string) {
    const xs = await this.db.building.findMany({
      where: { campusId, status: 'active' },
      orderBy: { createdAt: 'asc' },
    });
    return xs.map((x) => ({
      id: x.id,
      name: x.name,
      minFloor: 1,
      maxFloor: x.floors,
      hasElevator: x.hasElevator,
      gender: x.gender,
      available: true,
    }));
  }
  /**
   * 楼栋寝室列表（IKD6FH 地址四级选择）：某楼全部/某层寝室。
   * 用户端选完楼栋+楼层后拉寝室号列表做 picker；楼栋须为本校区在营。
   */
  async buildingRooms(campusId: string, buildingId: string, floor?: number) {
    const building = await this.db.building.findFirst({
      where: { id: buildingId, campusId, status: 'active' },
    });
    if (!building) throw new NotFoundException('楼栋不存在');
    return this.db.room.findMany({
      where: { buildingId, ...(floor ? { floor } : {}) },
      select: { id: true, floor: true, roomNo: true },
      orderBy: [{ floor: 'asc' }, { roomNo: 'asc' }],
    });
  }
  async slots(campusId: string) {
    const rows = await this.db.deliverySlot.findMany({
      where: { campusId },
      orderBy: { label: 'asc' },
    });
    // IKI7LZ：按时段标记今日是否已过（前端置灰，服务端下单校验兜底）
    return rows.map((s) => ({
      ...s,
      expired: this.slotExpiredToday(s.label),
    }));
  }

  /** 'HH:mm-HH:mm' → 分钟数；end<=start 视为跨零点时段（如 22:00-06:00）。 */
  private parseSlotLabel(label: string): { start: number; end: number } | null {
    const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(label.trim());
    if (!m) return null;
    const start = Number(m[1]) * 60 + Number(m[2]);
    const end = Number(m[3]) * 60 + Number(m[4]);
    return { start, end };
  }

  /**
   * 时段今日可用性（IKI7LZ）：
   * - 结束前 30 分钟缓冲即禁选（仓配需拣货出库时间，杜绝「17:00 截止 16:55 下单」必超时单）；
   * - 跨零点时段（end<=start）：当晚已开始（now>=start）或凌晨跨夜段进行中
   *   （now<end）都算已过——凌晨不提供「今晚 22:00」的歧义可选；
   * - 非 HH:mm-HH:mm 结构的自定义 label 不拦（兼容）。
   */
  slotExpiredToday(label: string, now = new Date()): boolean {
    const s = this.parseSlotLabel(label);
    if (!s) return false;
    const nowMin = this.beijingMinutes(now);
    if (s.end <= s.start)
      return nowMin >= s.start || nowMin < s.end || s.start <= nowMin + 30;
    return s.start <= nowMin + 30;
  }

  /** 时效日期前缀（IKI7LZ）：过滤后可选时段必在未来，正常都落在今天；
   *  兜底「明天 (MM-DD)」防旧前端绕过传过期时段。 */
  private slotDayPrefix(label: string, now = new Date()): string {
    const s = this.parseSlotLabel(label);
    if (!s) return '';
    const nowMin = this.beijingMinutes(now);
    const isTomorrow = s.end <= s.start ? nowMin >= s.end : s.start <= nowMin;
    if (!isTomorrow) return '今天 ';
    const d = new Date(now.getTime() + 8 * 3600_000 + 24 * 3600_000);
    return `明天 (${d.toISOString().slice(5, 10).replace('-', '.')}) `;
  }
  async home(campusId: string, businessType = 'day') {
    if (!['day', 'night'].includes(businessType))
      throw new BadRequestException('业务类型不正确');
    // 单次获取校区+组织能力开关（缓存 15s），避免重复查询 Campus/Organization
    const ctx = await getCampusContext(this.db, campusId);
    if (businessType === 'night' && !ctx.nightAccess.enabled)
      throw new ForbiddenException('本校区未开通夜宵服务');
    // IKTZ7J 道哥 2026-11-09：首页日夜同构——夜渠道返回真实推荐/促销
    // （此前夜渠道在出口掏空为 []，C 端夜场首页只能走简化组件）。
    const isNight = businessType === 'night';
    // IKKRMU 营销能力开关：组织/校区关闭营销 → 首页 Banner 与推荐位下发空
    // （读侧静默降级，不报错；分类/公告/促销模块非营销切片，不受控）。
    const marketing = ctx.marketingEnabled;
    // IKH0EK 推荐位（2026-09-19 道哥定版）：运营勾选的 featured 商品按
    // featuredSort 优先展示，剩余位置按销量补满 18（去重）；未配置即纯销量。
    // IKQYMF：售罄隐藏（stock>0 并入 C 端口径）。
    // IKSW1F 夜宵隔离：白天首页只见日商品、夜首页只见夜主档行（各看各的）。
    const onSale = {
      campusId,
      status: 'on-sale',
      stock: { gt: 0 },
      category: { hidden: false },
      nightCatalog: isNight,
    };
    const now = new Date();
    const [campus, banners, categories, featured, rest, promoRows, noticeRows] =
      await Promise.all([
        this.campus(campusId, ctx.nightAccess.enabled),
        marketing
          ? this.db.banner.findMany({
              // IKA57F：placement 区分首页轮播 / 支付成功页广告位；
              // IKAJSL：campusId 空串 = 总部全校区投放，与本校区 Banner 一起命中
              where: {
                campusId: { in: [campusId, ''] },
                status: 'active',
                placement: 'home',
                businessType,
              },
              orderBy: { sort: 'asc' },
            })
          : Promise.resolve([] as Banner[]),
        isNight ? Promise.resolve([]) : this.categories(campusId),
        marketing
          ? this.db.product.findMany({
              where: { ...onSale, featured: true },
              orderBy: { featuredSort: 'asc' },
            })
          : Promise.resolve([] as Product[]),
        marketing
          ? this.db.product.findMany({
              where: onSale,
              // IKTZ7J：夜主档销量恒为 0（夜订单不计白天销量），sales 排序退化为
              // 不稳定序——夜渠道补满段改按 id（cuid 近似创建序）稳定输出
              //（featured 已单独前置）
              orderBy: isNight ? [{ id: 'asc' }] : [{ sales: 'desc' }],
              take: 36,
            })
          : Promise.resolve([] as Product[]),
        this.db.promotion.findMany({
          // 首页促销模块（ADR-0006）：进行中活动带商品视图，type 分组由前端渲染
          where: {
            status: 'active',
            startsAt: { lte: now },
            endsAt: { gt: now },
            product: {
              campusId,
              status: 'on-sale',
              stock: { gt: 0 },
              nightCatalog: isNight,
            },
          },
          orderBy: { endsAt: 'asc' },
          take: 20,
          include: { product: true },
        }),
        // IKHM1P 公告：生效窗内+启用的按创建时间正序拼接「｜」，
        // 无公告返回空串（C 端整条隐藏）
        this.db.notice.findMany({
          where: {
            campusId,
            businessType,
            status: 'active',
            startsAt: { lte: now },
            endsAt: { gt: now },
          },
          orderBy: { createdAt: 'asc' },
          select: { content: true },
        }),
      ]);
    const seen = new Set(featured.map((p) => p.id));
    const products = [
      ...featured,
      ...rest.filter((p) => !seen.has(p.id)),
    ].slice(0, 18);
    // IKTZ7J 道哥 2026-11-09：夜渠道未配首页 banner 时回落白天 banner；
    // IKHL6Y 秒杀双渠道：热销位为正常渠道，秒杀价不替换（clearance 保留）
    const [fallbackBanners, promoMap] = await Promise.all([
      isNight && marketing && !banners.length
        ? this.db.banner.findMany({
            where: {
              campusId: { in: [campusId, ''] },
              status: 'active',
              placement: 'home',
              businessType: 'day',
            },
            orderBy: { sort: 'asc' },
          })
        : Promise.resolve([] as Banner[]),
      products.length
        ? this.promotionMap(
            products.map((p) => p.id),
            now,
            true,
          )
        : Promise.resolve(new Map<string, Promotion>()),
    ]);
    if (fallbackBanners.length) banners.push(...fallbackBanners);
    return {
      campus,
      banners,
      // 首页分类横滑条已下线（IKDBFT），categories 字段仅留存兼容，夜渠道恒空
      categories: isNight ? [] : categories,
      notice: noticeRows.map((x) => x.content).join('｜'),
      hotProducts: products.map((p) =>
        this.productView(p, false, promoMap.get(p.id)),
      ),
      promotions: promoRows.map((x) => ({
        id: x.id,
        type: x.type,
        price: number(x.price),
        endsAt: x.endsAt.toISOString(),
        product: this.productView(x.product, false, x),
      })),
    };
  }
  /**
   * 按展示位取一条 Banner（IKA57F）：支付成功页广告位。取 sort 最小的一条，
   * 未配置返回 null（用户端该区域不渲染、不占位）。
   * IKKRMU：营销关闭 → 空数组（支付后推荐不下发，静默降级）。
   */
  async bannerByPlacement(
    campusId: string,
    placement: string,
    businessType = 'day',
  ) {
    if (!['day', 'night'].includes(businessType))
      throw new BadRequestException('业务类型不正确');
    if (!(await marketingEnabled(this.db, campusId))) return [];
    return this.db.banner.findMany({
      // IKAJSL：campusId 空串 = 总部全校区投放
      where: {
        campusId: { in: [campusId, ''] },
        status: 'active',
        placement,
        businessType,
      },
      orderBy: [{ sort: 'asc' }, { id: 'asc' }],
      // IKB87P：支付成功页广告大卡最多 2 条（sort 升序取前 2）
      take: 2,
    });
  }
  async listProducts(
    campusId: string,
    categoryId?: string,
    keyword?: string,
    userId?: string,
  ) {
    void userId;
    const search = keyword?.trim();
    const products = await this.db.product.findMany({
      where: {
        campusId,
        status: 'on-sale',
        // IKQYMF：售罄商品列表不出现（补货自动恢复）
        stock: { gt: 0 },
        // IKC9M4：hidden 分类的商品全链路不露出（全部/分类/搜索）
        category: { hidden: false },
        // IKSW1F 夜宵隔离：夜主档行（隐藏分类）不进白天目录/搜索
        nightCatalog: false,
        ...(categoryId && categoryId !== 'all' ? { categoryId } : {}),
        ...(search
          ? {
              OR: [
                { name: { contains: search, mode: 'insensitive' as const } },
                { barcode: { contains: search, mode: 'insensitive' as const } },
              ],
            }
          : {}),
      },
      orderBy: { sales: 'desc' },
    });
    // IKHL6Y 秒杀双渠道：正常目录恢复原价（clearance 特惠保留），秒杀商品
    // 不再被替换价格/挂限购——秒杀价+限购只在秒杀专区（listSeckill）
    const promoMap = await this.promotionMap(
      products.map((p) => p.id),
      new Date(),
      true,
    );
    return products.map((p) => this.productView(p, false, promoMap.get(p.id)));
  }
  /**
   * 限时秒杀商品列表（IKBW0K）：进行中的 seckill 活动带促销价，供分类页
   * 「限时秒杀」特殊分类。结构同 listProducts（productView 出品，带 promotion
   * 块），不受 home 版块 take 20/混入临期 的限制。
   */
  async listSeckill(campusId: string, userId?: string) {
    void userId;
    const now = new Date();
    const rows = await this.db.promotion.findMany({
      where: {
        type: 'seckill',
        status: 'active',
        startsAt: { lte: now },
        endsAt: { gt: now },
        product: {
          campusId,
          status: 'on-sale',
          stock: { gt: 0 },
          category: { hidden: false },
          nightCatalog: false,
        },
      },
      orderBy: [{ endsAt: 'asc' }, { createdAt: 'asc' }],
      include: { product: true },
    });
    // IKQZOB：人均限购已拆（跨订单可重复购买）——不再挂 seckillLimit
    return rows.map((x) => this.productView(x.product, false, x));
  }
  /**
   * 推荐专区商品（道哥 2026-09-24）：仅运营勾选的 featured 商品（featuredSort
   * 手动排序），分类页「推荐」特殊分类用。秒杀价不进推荐区（IKHL6Y 双渠道），
   * clearance 等正常活动价照常生效。空列表时分类页不插段（同秒杀模式）。
   */
  async listFeatured(campusId: string) {
    // IKKRMU：营销关闭 → 推荐专区下发空（分类页不插段，静默降级）
    if (!(await marketingEnabled(this.db, campusId))) return [];
    const now = new Date();
    const rows = await this.db.product.findMany({
      where: {
        campusId,
        status: 'on-sale',
        stock: { gt: 0 },
        featured: true,
        category: { hidden: false },
        nightCatalog: false,
      },
      orderBy: { featuredSort: 'asc' },
    });
    const promoMap = await this.promotionMap(
      rows.map((p) => p.id),
      now,
      true,
    );
    return rows.map((p) => this.productView(p, false, promoMap.get(p.id)));
  }
  async product(id: string, campusId: string, userId?: string) {
    void userId;
    const item = await this.db.product.findFirst({
      where: { id, campusId, status: 'on-sale', nightCatalog: false },
    });
    if (!item) throw new NotFoundException('商品不存在');
    // IKHL6Y 秒杀双渠道：详情页为正常渠道——原价展示/原价加购（clearance
    // 保留），不挂秒杀价与限购；想按秒杀价买走分类页「限时秒杀」专区
    const promo = (await this.promotionMap([item.id], new Date(), true)).get(
      item.id,
    );
    return this.productView(item, true, promo);
  }
  /**
   * 同款匹配（IKGZSU 跨校区分享）：外校区商品按条码找本校区在售同款。
   * 源商品不限校区/状态（外校区分享链接的商品对本校区用户即「查无此货」）；
   * 本校区命中条件与 C 端目录口径一致（on-sale + 非 hidden 分类）。
   */
  async localMatchProduct(id: string, campusId: string, userId?: string) {
    void userId;
    const src = await this.db.product.findFirst({
      where: { id },
      include: { campus: { select: { name: true } } },
    });
    if (!src) return { product: null, sourceName: '', sourceCampusName: '' };
    const sourceCampusName = (src.campus as { name?: string })?.name ?? '';
    const local = src.barcode
      ? await this.db.product.findFirst({
          where: {
            campusId,
            barcode: src.barcode,
            status: 'on-sale',
            category: { hidden: false },
            nightCatalog: false,
          },
        })
      : null;
    if (!local)
      return { product: null, sourceName: src.name, sourceCampusName };
    // IKHL6Y：同款匹配页同样属正常渠道（原价，clearance 保留，不挂限购）
    const promo = (await this.promotionMap([local.id], new Date(), true)).get(
      local.id,
    );
    const product = this.productView(local, true, promo);
    return { product, sourceName: src.name, sourceCampusName };
  }
  private cartVersion(
    userId: string,
    campusId: string | undefined,
    rows: Array<{
      id: string;
      productId: string;
      quantity: number;
      asSeckill: boolean;
    }>,
  ) {
    return createHash('sha256')
      .update(
        JSON.stringify([
          userId,
          campusId,
          rows
            .map((row) => [row.id, row.productId, row.quantity, row.asSeckill])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        ]),
      )
      .digest('hex');
  }
  private async lockCart(tx: Prisma.TransactionClient, userId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`day-cart:${userId}`}, 0))`;
  }
  async cart(userId: string) {
    const cart = await this.cartData(userId);
    return {
      ...cart,
      items: cart.items.map((line) => ({
        ...line,
        product: productImageView(line.product, 160),
      })),
    };
  }
  /** 内部报价和订单快照保持原图；只在用户响应出口缩放。 */
  private async cartData(userId: string) {
    const [rows, user] = await Promise.all([
      this.db.cartItem.findMany({
        where: { userId, quantity: { gt: 0 } },
        include: { product: true },
      }),
      this.db.user.findUnique({
        where: { id: userId },
        select: { campusId: true },
      }),
    ]);
    const scopedRows = rows.filter(
      (row) =>
        user &&
        row.product.campusId === user.campusId &&
        !row.product.nightCatalog,
    );
    // IK9SO6：起送门槛读校园配置（后台可改），缺省回退常量
    const campus = user
      ? await this.db.campus.findUnique({
          where: { id: user.campusId },
          select: { deliveryThreshold: true },
        })
      : null;
    // 生效价（ADR-0006）+ 行身份（IKHL6Y 秒杀双渠道）：秒杀行窗内吃秒杀价，
    // 窗外/原价行走正常渠道价（clearance 生效、秒杀忽略）。productAmount/
    // 券门槛/下单快照全部随 cart 单一来源走，下游零特判。
    const seckillMap = await this.activeSeckillMap(
      scopedRows.map((r) => r.productId),
    );
    const normalPromoMap = await this.promotionMap(
      scopedRows.map((r) => r.productId),
      new Date(),
      true,
    );
    // IKQZOB：人均限购已拆——不再查已购集合
    const items = scopedRows.map((row) => {
      // 秒杀行跟活动窗走：窗内秒杀价，窗外自动回落正常渠道价
      const seckill = row.asSeckill ? seckillMap.get(row.productId) : undefined;
      const promo = seckill ?? normalPromoMap.get(row.productId);
      const product = this.productView(row.product, false, promo, null);
      return { product, quantity: row.quantity, asSeckill: row.asSeckill };
    });
    // 金额单位:分——全整数运算，无浮点误差（IK8W5K）。
    const productAmount = items.reduce(
      (sum, i) => sum + i.product.price * i.quantity,
      0,
    );
    // IKGNMV：购物车里已有的秒杀身份行（≤1，由加购拦截保证）——weapp 端
    // 其他秒杀品加购钮置灰用；无秒杀行为 undefined
    const seckillIdInCart = scopedRows.find(
      (r) => r.asSeckill && seckillMap.has(r.productId),
    )?.productId;
    return {
      version: this.cartVersion(userId, user?.campusId, rows),
      items,
      productAmount,
      totalQuantity: items.reduce((sum, i) => sum + i.quantity, 0),
      deliveryThreshold:
        campus?.deliveryThreshold ?? BusinessService.DELIVERY_THRESHOLD_CENTS,
      seckillIdInCart,
    };
  }
  async updateCart(userId: string, dto: UpdateCartDto) {
    // IKG1C（IKGI1C 打烊停单）：购物车整单保存同样拦——按用户当前校区判定，
    // 命中即整批拒绝（不做半保存）
    const cartOwner = await this.db.user.findUnique({
      where: { id: userId },
      select: { campusId: true },
    });
    if (!cartOwner) throw new NotFoundException('用户不存在');
    await this.throwIfCampusClosed(cartOwner.campusId);
    await this.db.$transaction(async (tx) => {
      await this.lockCart(tx, userId);
      const currentOwner = await tx.user.findUnique({
        where: { id: userId },
        select: { campusId: true },
      });
      if (currentOwner?.campusId !== cartOwner.campusId)
        throw new BadRequestException('校区已变化，请刷新购物车');
      const versionRows = await tx.cartItem.findMany({ where: { userId } });
      if (
        dto.expectedVersion &&
        dto.expectedVersion !==
          this.cartVersion(userId, currentOwner.campusId, versionRows)
      )
        throw new BadRequestException('购物车已变化，请刷新后重试');
      // IKDFZK：下架/不存在行直接剔除（全量替换语义下 = 自动移出购物车），
      // 不再整批抛错——旧行为会把售罄/下架商品变成"钉子户"（删不掉且
      // 连累其他商品保存失败）；在售行仅当数量上升时校验库存（同 setCartItem
      // 口径），减少/清零方向放行
      const existing = await tx.cartItem.findMany({
        where: { userId },
        select: { productId: true, quantity: true },
      });
      const oldQty = new Map(existing.map((e) => [e.productId, e.quantity]));
      // IKHL6Y 秒杀双渠道：只校验秒杀身份行（窗内有效）——数量上限 1 + 已购拒绝
      const seckillLines = dto.items.filter(
        (l) => l.quantity > 0 && l.asSeckill,
      );
      const seckillIds = new Set(
        (
          await this.activeSeckillMap(seckillLines.map((l) => l.productId))
        ).keys(),
      );
      // IKQZY7 周期限购：车行内达限商品整批拒绝
      await this.assertPurchaseLimit(
        userId,
        dto.items.filter((l) => l.quantity > 0).map((l) => l.productId),
        new Map(dto.items.map((line) => [line.productId, line.quantity])),
      );
      // IKQZOB：人均限购已拆——品种守卫照旧
      // IKGNMV（一单一秒杀）：全量替换语义下，保存后的秒杀身份行品种
      // >1 整批拒绝（保留哪个由用户回购物车调整）；原价行不受此限
      if (seckillLines.length > 1) {
        const names = await tx.product.findMany({
          where: { id: { in: seckillLines.map((l) => l.productId) } },
          select: { name: true },
        });
        throw new BadRequestException(
          `一个订单限一个秒杀商品，购物车里已有：${names.map((n) => n.name).join('、')}`,
        );
      }
      const reqProductIds = [
        ...new Set(
          dto.items.filter((l) => l.quantity > 0).map((l) => l.productId),
        ),
      ];
      const products = reqProductIds.length
        ? await tx.product.findMany({
            where: { id: { in: reqProductIds } },
          })
        : [];
      const productById = new Map(products.map((p) => [p.id, p]));
      const rows: {
        userId: string;
        productId: string;
        quantity: number;
        asSeckill: boolean;
      }[] = [];
      for (const line of dto.items) {
        if (line.quantity <= 0) continue;
        const p = productById.get(line.productId);
        if (!p || p.status !== 'on-sale') continue;
        if (p.nightCatalog)
          throw new BadRequestException('商品不属于白天店渠道');
        if (p.campusId !== cartOwner.campusId)
          throw new BadRequestException('商品不属于当前校区');
        // 秒杀身份行必须窗内有活动（防伪造）；窗外回落原价行不再拦
        if (line.asSeckill && !seckillIds.has(line.productId))
          throw new BadRequestException(`「${p.name}」秒杀活动未开始或已结束`);
        if (seckillIds.has(line.productId)) {
          // IKQZOB：数量锁保留；已购拦截已拆（跨订单可重复购买）
          if (line.quantity > 1)
            throw new BadRequestException(`秒杀商品「${p.name}」每单限购 1 件`);
        }
        if (
          line.quantity > (oldQty.get(line.productId) ?? 0) &&
          line.quantity > p.stock
        )
          throw new BadRequestException(`${p.name}库存不足`);
        rows.push({
          userId,
          productId: line.productId,
          quantity: line.quantity,
          asSeckill: Boolean(line.asSeckill),
        });
      }
      await tx.cartItem.deleteMany({ where: { userId } });
      if (rows.length) await tx.cartItem.createMany({ data: rows });
    });
    return this.cart(userId);
  }
  async setCartItem(
    userId: string,
    productId: string,
    quantity: number,
    // IKHL6Y 秒杀双渠道：加购入口身份——秒杀专区传 true（秒杀行），其余入口
    // 缺省 false（原价行）。原价行不限购、无秒杀校验
    asSeckill = false,
  ) {
    await this.db.$transaction(async (tx) => {
      await this.lockCart(tx, userId);
      const p = await tx.product.findFirst({
        // IKSW1F 夜宵隔离：夜主档行不可进白天购物车
        where: { id: productId, nightCatalog: false },
      });
      if (!p) throw new NotFoundException('商品不存在');
      const owner = await tx.user.findUnique({
        where: { id: userId },
        select: { campusId: true },
      });
      if (!owner) throw new NotFoundException('用户不存在');
      if (quantity > 0 && p.campusId !== owner.campusId)
        throw new BadRequestException('商品不属于当前校区');
      // IKG1C（IKGI1C 打烊停单）：加购方向硬拦，判定在秒杀等校验之前；
      // 减少/清零方向放行（同 IKDFZK 口径，别把购物车存量行变成删不掉的钉子户）
      if (quantity > 0) await this.throwIfCampusClosed(p.campusId);
      const existing = await tx.cartItem.findUnique({
        where: { userId_productId: { userId, productId } },
        select: { quantity: true, asSeckill: true },
      });
      // IKHL6Y：同一商品购物车单一身份——跨身份再加拒绝（先移除已有行再换入口）
      // IKQZY7 周期限购：达限商品拒加购（不分价格身份/不限秒杀行——挂在
      // 主体，任何加购都判；负数（移出购物车）不拦）
      if (quantity > 0)
        await this.assertPurchaseLimit(
          userId,
          [productId],
          new Map([[productId, quantity]]),
        );
      if (quantity > 0 && existing && Boolean(existing.asSeckill) !== asSeckill)
        throw new BadRequestException(
          asSeckill
            ? '该商品已在购物车（原价购买），如需秒杀价请先移除再加购'
            : '已按秒杀价加购，每人限购 1 件',
        );
      // IKG8FF：秒杀行限购——每人每活动 1 件（已购拒加购，未购上限 1 件）；
      // 必须存在进行中秒杀活动（防伪造身份绕过）
      if (quantity > 0 && asSeckill) {
        const seckill = (await this.activeSeckillMap([productId])).get(
          productId,
        );
        if (!seckill) throw new BadRequestException('秒杀活动未开始或已结束');
        // IKQZOB：数量锁保留（一单一品一件）；已购拦截已拆（可重复购买）
        if (quantity > 1)
          throw new BadRequestException('秒杀商品每单限购 1 件');
        // IKGNMV（一单一秒杀）：已有**其他**秒杀身份行时拒加（品种 ≤1/单）；
        // 原价行不受此限
        const others = await tx.cartItem.findMany({
          where: {
            userId,
            quantity: { gt: 0 },
            asSeckill: true,
            productId: { not: productId },
          },
          select: { productId: true },
        });
        if (others.length)
          throw new BadRequestException('购物车已有秒杀商品，一个订单限一个');
      }
      // IKDFZK：库存校验只拦「增加」方向（新数量 > 购物车已有数量才比库存），
      // 减少/清零放行——否则售罄商品的存量行永远删不掉
      if (quantity > (existing?.quantity ?? 0) && quantity > p.stock)
        throw new BadRequestException(`${p.name}库存不足`);
      if (quantity === 0)
        await tx.cartItem.deleteMany({ where: { userId, productId } });
      else
        await tx.cartItem.upsert({
          where: { userId_productId: { userId, productId } },
          create: { userId, productId, quantity, asSeckill },
          update: { quantity, asSeckill },
        });
    });
    return this.cart(userId);
  }
  async clearCart(userId: string) {
    await this.db.$transaction(async (tx) => {
      await this.lockCart(tx, userId);
      await tx.cartItem.deleteMany({ where: { userId } });
    });
    return this.cart(userId);
  }

  private async assertDayBuildingChannel(
    db: PrismaService | Prisma.TransactionClient,
    campusId: string,
    buildingId?: string | null,
    lock = false,
  ) {
    if (!buildingId) return;
    if (lock)
      await db.$queryRaw`SELECT id FROM "NightStore" WHERE "campusId" = ${campusId} AND "buildingId" = ${buildingId} FOR UPDATE`;
    const night = await db.nightStore.findFirst({
      where: { campusId, buildingId, status: 'open' },
      include: {
        campus: true,
        managerStaff: { select: { role: true, status: true } },
      },
    });
    if (
      night?.managerStaff?.role === 'building-manager' &&
      night.managerStaff.status !== 'deleted' &&
      (await nightOpeningAllowed(db, night, night.campus))
    )
      throw new BadRequestException('本楼夜宵店营业中，请刷新后进入夜宵店下单');
  }

  private async validateQuote(
    userId: string,
    campusId: string,
    dto: CreateOrderDto,
  ) {
    // IKG1C（IKGI1C 打烊停单）：结算/下单/可用券全走这里，闭店判定放最前
    // （quote/checkout/createOrder 全覆盖；已创建待支付单的支付不经此链路，
    // 按定版口径不受拦）
    await this.throwIfCampusClosed(campusId);
    const [cart, address] = await Promise.all([
      this.cartData(userId),
      this.db.address.findFirst({ where: { id: dto.addressId, userId } }),
    ]);
    if (!cart.items.length) throw new BadRequestException('购物车为空');
    if (cart.productAmount < cart.deliveryThreshold)
      throw new BadRequestException(
        `商品金额满${yuan(cart.deliveryThreshold)}元起送`,
      );
    if (!address) throw new BadRequestException('地址不存在或无权使用');
    // IKAJT2：地址必须属当前校区（切换校区后旧默认地址不再可结算）
    if (address.campusId !== campusId)
      throw new BadRequestException('请选择当前校区的收货地址');
    await this.assertDayBuildingChannel(this.db, campusId, address.buildingId);
    const quoteProductIds = [
      ...new Set(cart.items.map((line) => line.product.id)),
    ];
    const quoteProducts = quoteProductIds.length
      ? await this.db.product.findMany({
          where: { id: { in: quoteProductIds } },
          select: { id: true, campusId: true, nightCatalog: true, stock: true },
        })
      : [];
    const quoteProductById = new Map(quoteProducts.map((p) => [p.id, p]));
    for (const line of cart.items) {
      const p = quoteProductById.get(line.product.id);
      // IKSW1F 夜宵隔离兜底：夜主档行混入购物车（直调绕过加购拦截）一律拒
      if (p && p.campusId !== campusId)
        throw new BadRequestException('商品不属于当前校区');
      if (!p || p.nightCatalog || line.quantity > p.stock)
        throw new BadRequestException(`${line.product.name}库存不足`);
    }
    // IKQZY7 周期限购结算兜底（加购到结算间名额可能被占）
    await this.assertPurchaseLimit(
      userId,
      cart.items.filter((i) => i.quantity > 0).map((i) => i.product.id),
      new Map(cart.items.map((line) => [line.product.id, line.quantity])),
    );
    // IKQZOB：人均限购结算兜底已拆（跨订单可重复购买）
    const seckillRows = cart.items.filter((i) => i.asSeckill);
    // IKGNMV（一单一秒杀）结算兜底：绕过加购拦截的脏数据（并发/历史存量）
    // 在结算时把关——秒杀身份行品种 >1 拒单，引导回购物车调整
    const cartSeckillIds = new Set(
      (
        await this.activeSeckillMap(seckillRows.map((i) => i.product.id))
      ).keys(),
    );
    if (cartSeckillIds.size > 1)
      throw new BadRequestException(
        '一个订单只能包含一个秒杀商品，请调整购物车后再试',
      );
    if (dto.deliveryMode === 'scheduled') {
      if (!dto.deliverySlot) throw new BadRequestException('请选择送达时段');
      const slot = await this.db.deliverySlot.findFirst({
        where: {
          campusId: address.campusId,
          label: dto.deliverySlot,
          available: true,
          capacity: { gt: 0 },
        },
      });
      if (!slot) throw new BadRequestException('请选择可用的送达时段');
      // IKI7LZ：过期时段服务端兜底拒绝（前端置灰之外防绕过直调）
      if (this.slotExpiredToday(slot.label ?? ''))
        throw new BadRequestException('该时段今日已截止，请选择其他时段');
    }
    return { cart, address };
  }
  /** 运费（单位:分，IK9SO6）：读校园配置（后台可改），缺省回退常量。
   *  IKB3K1 抽出共用：checkout 与 availableCoupons 口径必须一致。 */
  private async deliveryFeeFor(campusId: string, mode: string) {
    const campus = await this.db.campus.findUnique({
      where: { id: campusId },
      select: { deliveryFeeInstant: true, deliveryFeeScheduled: true },
    });
    return mode === 'instant'
      ? (campus?.deliveryFeeInstant ??
          BusinessService.DELIVERY_FEE_CENTS.instant)
      : (campus?.deliveryFeeScheduled ??
          BusinessService.DELIVERY_FEE_CENTS.scheduled);
  }
  /** 楼长缺失提示（IKGN4W）：地址楼栋无任何在职楼长（正式/实习，未删除
   *  口径与楼栋管理页一致）时返回提示文案；结算预览与下单响应共用，
   *  纯预期管理，不影响履约/结算。 */
  /** IKHMKR：无楼长默认提示——校区自定义文案（noManagerTip）为空时的兜底 */
  static readonly DEFAULT_NO_MANAGER_TIP =
    '本楼栋正在招募楼长，暂时需要您到寝室楼下取货，感谢理解～';
  private async hasManagerFor(
    address: {
      buildingId?: string | null;
    },
    db: Pick<Prisma.TransactionClient, 'staff'> = this.db,
  ): Promise<boolean> {
    if (!address.buildingId) return false;
    return Boolean(
      await db.staff.findFirst({
        where: {
          buildingId: address.buildingId,
          dayDuty: true,
          role: { in: ['building-manager', 'intern-building-manager'] },
          status: { not: 'deleted' },
        },
        select: { id: true },
      }),
    );
  }
  private async managerTipFor(address: {
    buildingId?: string | null;
    campusId?: string | null;
  }): Promise<string | undefined> {
    if (!address.buildingId) return undefined;
    if (await this.hasManagerFor(address)) return undefined;
    // IKHMKR 校区自定义：空串回落默认文案（防误清空丢提示）
    const campus = address.campusId
      ? await this.db.campus.findUnique({
          where: { id: address.campusId },
          select: { noManagerTip: true },
        })
      : null;
    return campus?.noManagerTip || BusinessService.DEFAULT_NO_MANAGER_TIP;
  }
  async checkout(
    userId: string,
    campusId: string,
    dto: CreateOrderDto,
    forSnapshot = false,
  ) {
    const { cart, address } = await this.validateQuote(userId, campusId, dto);
    const deliveryFee = await this.deliveryFeeFor(campusId, dto.deliveryMode);
    const userCoupon = dto.couponId
      ? await this.validateUserCoupon(userId, dto.couponId, campusId)
      : null;
    const discount = userCoupon ? userCoupon.coupon.amount : 0;
    if (userCoupon && cart.productAmount < userCoupon.coupon.threshold)
      throw new BadRequestException('商品金额未达到优惠券使用门槛');
    // IKB3K1：抵扣超过订单金额（商品+运费）的券直接拒绝——无门槛大额券会算出负数单
    if (userCoupon && discount > cart.productAmount + deliveryFee)
      throw new BadRequestException('该单无法使用此优惠券');
    // IKGN4W：支付前提示（2026-09-17 道哥改版）——结算预览即返回楼长缺失
    // 文案，weapp 提交前弹窗确认，不再等支付成功后 toast
    const managerTip = await this.managerTipFor(address);
    return {
      ...cart,
      items: forSnapshot
        ? cart.items
        : cart.items.map((line) => ({
            ...line,
            product: productImageView(line.product, 160),
          })),
      deliveryFee,
      discount,
      // IKB3K1：应付金额下限 0 元，双保险（上游已拦截超抵扣券）
      payableAmount: Math.max(0, cart.productAmount + deliveryFee - discount),
      estimatedArrival:
        dto.deliveryMode === 'instant'
          ? '预计 30-60 分钟送达'
          : `${this.slotDayPrefix(dto.deliverySlot ?? '')}${dto.deliverySlot} 送达`,
      managerTip,
    };
  }
  async createOrder(userId: string, campusId: string, dto: CreateOrderDto) {
    const { address } = await this.validateQuote(userId, campusId, dto);
    const settlement = await this.checkout(userId, campusId, dto, true);
    const now = new Date();
    // 12 态状态机标准 timeline（IK93GQ）：含"楼下待交接"节点。
    const timeline: TimelineStep[] = buildOrderTimeline(
      `${address.buildingName} ${address.room}`,
    );
    const order = await this.db.$transaction(async (tx) => {
      await this.assertDayBuildingChannel(
        tx,
        campusId,
        address.buildingId,
        true,
      );
      if (dto.couponId) {
        // 下单锁定优惠券：claimed/released -> locked，条件更新防并发重复占用。
        const locked = await tx.userCoupon.updateMany({
          where: {
            id: dto.couponId,
            userId,
            status: { in: ['claimed', 'released'] },
          },
          data: { status: 'locked' },
        });
        if (!locked.count)
          throw new BadRequestException('优惠券不可用或已被锁定');
      }
      // IKY6QE（道哥 2026-11-26）：库存、限购、成本三项规则全部在**下单时**判定——
      // 支付落账阶段不再有任何可失败的规则（钱到账必然落账，见 pay）。
      const lines = settlement.items as unknown as OrderLine[];
      const productIds = [
        ...new Set(lines.map((line) => line.product.id).filter(Boolean)),
      ] as string[];
      // 限购：在途待支付单同样占用名额。先锁用户行再复核，双设备并发下单
      // 串行化，后到者必见先到者的待支付单（原支付时复核 IKLDHI/IKQZY7 前移至此）。
      if (
        await tx.product.count({
          where: { id: { in: productIds }, purchaseLimit: { not: 'none' } },
        })
      ) {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
        await this.assertPurchaseLimit(
          userId,
          productIds,
          new Map(lines.map((line) => [line.product.id, line.quantity])),
        );
      }
      // 库存：原子锁定（可售 → 锁定），失败即下单失败——发生在付款之前，不涉及资金。
      // 先批量查成本就绪校验所需列，再按 id 排序逐行原子锁库存（与支付兑现/取消释放同序，避免死锁）。
      const sortedLines = [...lines].sort((a, b) =>
        a.product.id.localeCompare(b.product.id),
      );
      const lockProductRows = await tx.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, procurementMode: true, localPurchasePrice: true },
      });
      const lockProductById = new Map(lockProductRows.map((p) => [p.id, p]));
      for (const line of sortedLines) {
        const product = lockProductById.get(line.product.id);
        // 成本就绪：本地采购商品必须有进货价（毛利口径），缺失则不让下单——
        // 此前是付款后才报错，钱已扣、单卡异常
        if (
          product?.procurementMode === 'LOCAL' &&
          product.localPurchasePrice == null
        ) {
          BusinessService.logger.warn(
            `商品未配置进货价，已拦截下单 product=${line.product.id}`,
          );
          throw new BadRequestException(
            `${line.product.name}暂时无法购买，请稍后再试`,
          );
        }
        const lockedRows = await tx.$executeRaw`
          UPDATE "Product"
          SET stock = stock - ${line.quantity},
              "lockedStock" = "lockedStock" + ${line.quantity}
          WHERE id = ${line.product.id}
            AND stock >= ${line.quantity}`;
        if (!lockedRows)
          throw new BadRequestException(`${line.product.name}库存不足`);
      }
      return tx.order.create({
        data: {
          // orderNo 唯一约束：时间戳 + 随机后缀防同毫秒并发冲突
          orderNo: `BCQ${Date.now()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
          userId,
          campusId: address.campusId,
          status: 'pending-payment',
          statusText: '等待支付',
          address: json(address),
          deliveryMode: dto.deliveryMode,
          deliverySlot: dto.deliverySlot,
          couponId: dto.couponId,
          remark: dto.remark ?? '',
          items: json(settlement.items),
          productAmount: settlement.productAmount,
          totalQuantity: settlement.totalQuantity,
          deliveryThreshold: settlement.deliveryThreshold,
          deliveryFee: settlement.deliveryFee,
          discount: settlement.discount,
          payableAmount: settlement.payableAmount,
          estimatedArrival: settlement.estimatedArrival,
          timeline: json(timeline),
          createdAt: now,
          // IKY6QE：本单持有库存锁（支付兑现 / 取消·超时释放）
          stockLocked: true,
        },
      });
    });
    const view = this.orderView(order);
    // 楼长缺失提示（IKGN4W）：与结算预览同源共用 managerTipFor——纯预期
    // 管理，不动履约；weapp 已提前在结算弹窗确认，此字段作响应级留档。
    const managerTip = await this.managerTipFor(address);
    return managerTip ? { ...view, managerTip } : view;
  }
  /** 待支付超时阈值：15 分钟。 */
  static readonly PAYMENT_TIMEOUT_MS = 15 * 60 * 1000;
  /**
   * 支付落账钩子（IKY6QE）：setter 注入 PaymentsService（payments → business 已有
   * 依赖，反向构造注入会成环）。单测直接 new 时不注册 → 无钩子路径。
   */
  private payHooks: OrderPayHooks | null = null;
  registerPayHooks(hooks: OrderPayHooks) {
    this.payHooks = hooks;
  }

  /**
   * IKY6QE：释放下单时锁定的库存（取消 / 超时关单）。仅持锁单（stockLocked）
   * 生效——功能上线前的存量待支付单未持锁，不能释放，否则会放掉别的订单的锁。
   * 调用方必须已赢得订单状态条件更新，保证每单只释放一次。多商品按 id 排序，
   * 与下单锁定/支付兑现同序。
   */
  private async releaseStockLock(
    tx: Prisma.TransactionClient,
    order: { items: unknown; stockLocked: boolean },
  ) {
    if (!order.stockLocked) return;
    const lines = (Array.isArray(order.items) ? order.items : []) as Array<{
      product?: { id?: string };
      quantity?: number;
    }>;
    for (const line of [...lines].sort((a, b) =>
      (a.product?.id ?? '').localeCompare(b.product?.id ?? ''),
    )) {
      const productId = line.product?.id;
      const quantity = line.quantity ?? 0;
      if (!productId || quantity <= 0) continue;
      await tx.$executeRaw`
        UPDATE "Product"
        SET stock = stock + ${quantity},
            "lockedStock" = GREATEST("lockedStock" - ${quantity}, 0)
        WHERE id = ${productId}`;
    }
  }

  /**
   * 条件关单一批超时待支付单（与并发 pay/cancel 互斥）。
   * 用户侧懒执行（expirePendingOrders）与支付超时 Cron（IK8W5I）共用。
   * IKY6QE：①关单前先查微信；②关单与释放库存锁同事务；③关单后通知微信关闭订单。
   */
  private async closeStalePendingOrders(
    stale: Array<{
      id: string;
      userId: string;
      orderNo: string;
      campusId: string;
      couponId: string | null;
      items: unknown;
      stockLocked: boolean;
    }>,
  ): Promise<number> {
    if (!stale.length) return 0;
    // ① 关单前先查微信——回调丢失/延迟时订单可能其实已支付。查到已支付即落账
    //    并跳过关单；查不清（微信异常/超时）本轮不关该单、下一轮重试。绝不误关已支付的单。
    const closable: typeof stale = [];
    for (const order of stale) {
      if (this.payHooks) {
        try {
          if (await this.payHooks.settleBeforeClose(order)) continue;
        } catch (error) {
          BusinessService.logger.warn(
            `关单前查单失败，本轮暂不关单 order=${order.orderNo}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          continue;
        }
      }
      closable.push(order);
    }
    const closed: typeof stale = [];
    // ② 逐单事务：条件关单成功才释放锁，保证每单只释放一次
    for (const order of closable) {
      const won = await this.db.$transaction(async (tx) => {
        const changed = await tx.order.updateMany({
          where: { id: order.id, status: 'pending-payment' },
          data: { status: 'cancelled', statusText: '支付超时已关闭' },
        });
        if (!changed.count) return false;
        if (order.couponId)
          await tx.userCoupon.updateMany({
            where: { id: order.couponId, status: 'locked' },
            data: { status: 'released' },
          });
        await this.releaseStockLock(tx, order);
        return true;
      });
      if (won) closed.push(order);
    }
    // ③ 通知微信关闭对应微信订单，阻止之后的付款（尽力而为；失败由对账与
    //    晚到支付自动退款兜底）
    for (const order of closed)
      void this.payHooks?.closeWechatOrder(order).catch(() => undefined);
    // 返回实际关单数（关单前查到已支付的单已落账，不计入）
    return closed.length;
  }
  /** 超时待支付单查询（懒执行 / Cron 共用同一字段集） */
  private async findStalePendingOrders(userId?: string) {
    const deadline = new Date(Date.now() - BusinessService.PAYMENT_TIMEOUT_MS);
    return this.db.order.findMany({
      where: {
        ...(userId ? { userId } : {}),
        status: 'pending-payment',
        createdAt: { lt: deadline },
      },
      select: {
        id: true,
        userId: true,
        orderNo: true,
        campusId: true,
        couponId: true,
        items: true,
        stockLocked: true,
      },
    });
  }
  private async expirePendingOrders(userId: string) {
    await this.closeStalePendingOrders(
      await this.findStalePendingOrders(userId),
    );
  }
  /** 全量超时待支付关单（支付超时 Cron 调用，见 IK8W5I）。返回实际关单数。 */
  async expireAllPendingOrders() {
    const stale = await this.findStalePendingOrders();
    return this.closeStalePendingOrders(stale);
  }

  /**
   * IKY6QE：库存锁定巡检（定时任务调用）。
   * 不变量：商品 lockedStock == 所有「持锁且待支付」订单该商品数量之和。
   * - 多锁（释放路径漏写会把库存永久锁死）→ 自动把多出部分退回可售；
   * - 少锁 → 只告警（多为人工改库，不自动加锁以免误伤）。
   * 回收前先锁商品行、再重算持锁总量：与下单/支付/取消对同一商品行的写入
   * 串行，不会覆盖并发事务刚提交的值。
   */
  async auditStockLocks(): Promise<{
    checked: number;
    repaired: number;
    underLocked: number;
  }> {
    const holdersWhere = {
      status: 'pending-payment',
      stockLocked: true,
    } as const;
    const sumOf = (
      orders: Array<{ items: unknown }>,
      productId: string,
    ): number =>
      orders.reduce(
        (sum, order) =>
          sum +
          (
            (Array.isArray(order.items) ? order.items : []) as Array<{
              product?: { id?: string };
              quantity?: number;
            }>
          ).reduce(
            (s, line) =>
              s + (line.product?.id === productId ? (line.quantity ?? 0) : 0),
            0,
          ),
        0,
      );
    /** 持锁待支付单逐商品汇总 */
    const holderSumsOf = (
      orders: Array<{ items: unknown }>,
    ): Map<string, number> => {
      const sums = new Map<string, number>();
      const productIds = new Set<string>();
      for (const order of orders)
        for (const line of (Array.isArray(order.items)
          ? order.items
          : []) as Array<{ product?: { id?: string } }>)
          if (line.product?.id) productIds.add(line.product.id);
      for (const productId of productIds)
        sums.set(productId, sumOf(orders, productId));
      return sums;
    };
    const holders = await this.db.order.findMany({
      where: holdersWhere,
      select: { items: true },
    });
    const holderSums = holderSumsOf(holders);
    // 候选 = 账面有锁定的商品 ∪ 有持锁单的商品
    const lockedProducts = await this.db.product.findMany({
      where: {
        OR: [
          { lockedStock: { gt: 0 } },
          { id: { in: [...holderSums.keys()] } },
        ],
      },
      select: { id: true, name: true, lockedStock: true },
    });
    let repaired = 0;
    let underLocked = 0;
    for (const product of lockedProducts) {
      const want = holderSums.get(product.id) ?? 0;
      if (product.lockedStock === want) continue;
      if (product.lockedStock < want) {
        underLocked++;
        BusinessService.logger.error(
          `库存锁定巡检：少锁 product=${product.id}（${product.name}）持锁待支付 ${want} 件，账面锁定 ${product.lockedStock}`,
        );
        continue;
      }
      const fixedTo = await this.db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${product.id} FOR UPDATE`;
        // 锁内重算：以拿到行锁之后已提交的订单状态为准
        const holdersNow = await tx.order.findMany({
          where: holdersWhere,
          select: { items: true },
        });
        const sum = holderSumsOf(holdersNow).get(product.id) ?? 0;
        const changed = await tx.$executeRaw`
          UPDATE "Product"
          SET stock = stock + ("lockedStock" - ${sum}),
              "lockedStock" = ${sum}
          WHERE id = ${product.id}
            AND "lockedStock" > ${sum}`;
        return changed ? sum : null;
      });
      if (fixedTo !== null) {
        repaired++;
        BusinessService.logger.error(
          `库存锁定巡检：回收多锁 product=${product.id}（${product.name}）锁定 ${product.lockedStock} → ${fixedTo}，差额已退回可售`,
        );
      }
    }
    return {
      checked: lockedProducts.length,
      repaired,
      underLocked,
    };
  }
  async orders(userId: string, status?: string) {
    await this.expirePendingOrders(userId);
    const delivering = DELIVERING_STATUSES;
    const rows = await this.db.order.findMany({
      where: {
        userId,
        ...(!status || status === 'all'
          ? {}
          : status === 'delivering'
            ? { status: { in: delivering } }
            : { status }),
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((o) => this.orderView(o));
  }
  /** DB 层分页订单列表（按 Order_userId_createdAt_idx 走索引分页）。 */
  async ordersPage(
    userId: string,
    status?: string,
    page?: string,
    pageSize?: string,
  ) {
    await this.expirePendingOrders(userId);
    const { page: p, pageSize: size } = parsePagination(page, pageSize);
    const where: Prisma.OrderWhereInput = {
      userId,
      ...(!status || status === 'all'
        ? {}
        : status === 'delivering'
          ? { status: { in: DELIVERING_STATUSES } }
          : { status }),
    };
    const [rows, total] = await Promise.all([
      this.db.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * size,
        take: size,
      }),
      this.db.order.count({ where }),
    ]);
    return {
      items: rows.map((o) => this.orderView(o)),
      page: p,
      pageSize: size,
      total,
    };
  }
  async sharedOrder(viewerCampusId: string, id: string) {
    const order =
      (await this.db.order.findUnique({ where: { id } })) ??
      (await this.db.order.findUnique({ where: { orderNo: id } }));
    if (!order) throw new NotFoundException('订单不存在');
    const [orderCampus, viewerCampus] = await Promise.all([
      this.db.campus.findUnique({
        where: { id: order.campusId },
        select: { id: true, name: true, organizationId: true },
      }),
      this.db.campus.findUnique({
        where: { id: viewerCampusId },
        select: { id: true, organizationId: true },
      }),
    ]);
    if (
      orderCampus?.organizationId &&
      viewerCampus?.organizationId &&
      orderCampus.organizationId !== viewerCampus.organizationId
    ) {
      throw new NotFoundException('订单不存在');
    }
    const lines = (Array.isArray(order.items)
      ? order.items
      : []) as unknown as OrderLine[];
    return {
      type: 'day' as const,
      id: order.id,
      orderNo: order.orderNo,
      campusId: order.campusId,
      campusName: orderCampus?.name || '',
      storeName: '零食超市',
      status: order.status,
      statusText: order.statusText,
      totalQuantity: order.totalQuantity,
      payableAmount: order.payableAmount,
      createdAt: order.createdAt.toISOString(),
      items: lines.map((l) => ({
        productId: l.product?.id || '',
        name: l.product?.name || '商品',
        image: l.product?.image || '',
        subtitle: l.product?.subtitle || '',
        price: l.product?.price ?? 0,
        quantity: l.quantity ?? 1,
      })),
    };
  }

  async order(userId: string, id: string) {
    await this.expirePendingOrders(userId);
    const item = await this.db.order.findFirst({ where: { id, userId } });
    if (item) return this.orderDetail(item);
    // 订单管理详情页回跳（2026-10-17 微信订单中心接入）：微信「小程序购物
    // 订单」只认支付时传的 out_trade_no（=orderNo，BCQ…），配置 path 的
    // ${商品订单号} 占位符回填的就是它——id 未命中时按 orderNo 兜底解析。
    // userId 约束保留：仍只能查到本人的单。
    const byNo = await this.db.order.findFirst({
      where: { orderNo: id, userId },
    });
    if (!byNo) throw new NotFoundException('订单不存在');
    return this.orderDetail(byNo);
  }
  /**
   * 支付落账（IKY6QE 重构，道哥 2026-11-26）：**落账不可失败**。
   * - 钱到账是既成事实，本事务只做「记录事实 + 兑现下单时已锁定的资源」，
   *   不再含任何可失败的规则：库存/限购/成本均在下单时判定（见 createOrder）；
   * - 超时关单不在此处理（微信侧 time_expire 把关；关单统一走超时任务，且关单前
   *   先查微信）——微信确认收款就必须落账；
   * - 唯一会抛的业务错误是状态拒绝（非待支付），由调用方区分「晚到支付」与异常。
   */
  async pay(userId: string, id: string, meta: { transactionId?: string } = {}) {
    return this.db.$transaction(async (tx) => {
      await this.lockCart(tx, userId);
      const raw = await tx.order.findFirst({ where: { id, userId } });
      if (!raw) throw new NotFoundException('订单不存在');
      // 顺序重复点击：已支付直接幂等返回。
      if (raw.status === 'paid') return this.orderView(raw);
      if (raw.status !== 'pending-payment')
        throw new BadRequestException('当前状态不可支付');
      const items = raw.items as unknown as OrderLine[];
      // IKY6QE：成本快照只写不拦——单次批量查全商品，替代逐行 findUnique N+1
      const payProductIds = [...new Set(items.map((l) => l.product.id))];
      const payProducts = payProductIds.length
        ? await tx.product.findMany({
            where: { id: { in: payProductIds } },
            select: {
              id: true,
              procurementMode: true,
              localPurchasePrice: true,
              wholesalePrice: true,
              costPrice: true,
              unitsPerCase: true,
            },
          })
        : [];
      const payProductById = new Map(payProducts.map((p) => [p.id, p]));
      for (const line of items) {
        const p = payProductById.get(line.product.id);
        if (!p) continue;
        // 双成本快照（IKFOPQ）：支付时把每零售单位成本写进行快照——
        // 商品批发价此后再改不影响历史订单毛利；除不尽 floor（毛利
        // 一律整单「金额−金额」计算，快照仅作行级展示基数，不累乘）
        // wholesalePrice/localPurchasePrice 均统一为“分/零售单位”，不可再按
        // unitsPerCase 二次折算。null 为历史待确认商品，保留旧算法兼容交易。
        line.product.unitGrossCost =
          p.procurementMode === 'LOCAL'
            ? (p.localPurchasePrice ?? undefined)
            : p.procurementMode === 'HQ'
              ? p.wholesalePrice
              : perRetailUnitCostFen(p.wholesalePrice, p.unitsPerCase);
        if (line.product.unitGrossCost == null) continue;
        line.product.costSource =
          p.procurementMode === 'HQ' || p.procurementMode === 'LOCAL'
            ? p.procurementMode
            : 'LEGACY';
        // 保留旧字段供尚未升级的后台代码读取；值改为同一事实，避免双口径。
        line.product.unitWholesaleCost = line.product.unitGrossCost;
        line.product.unitPurchaseCost = perRetailUnitCostFen(
          p.costPrice,
          p.unitsPerCase,
        );
        line.product.unitsPerCase = p.unitsPerCase;
      }
      const timeline = raw.timeline as unknown as TimelineStep[],
        paidAt = new Date();
      timeline[0] = { ...timeline[0], done: true, time: paidAt.toISOString() };
      // IKY6QE：秒杀/周期限购的支付时复核（IKLDHI/IKQZY7）已前移到下单——
      // 在途待支付单即占限购名额，双设备并发下单在下单事务内按用户行串行化，
      // 待支付单在名额上恒不超限，落账阶段无需也不再复核。
      // 条件更新抢占支付权：并发的第二笔支付 count=0 直接失败，
      // 库存兑现与后续副作用都移到抢占成功之后，防止双扣。
      const won = await tx.order.updateMany({
        where: { id, status: 'pending-payment' },
        data: {
          status: 'paid',
          statusText: '仓库正在接单',
          paidAt,
          // IKY6QE：微信支付交易单号随落账记录（追溯/对账）
          ...(meta.transactionId
            ? { wxTransactionId: meta.transactionId }
            : {}),
          // IKFOPQ：items 连同成本快照一并写回
          items: json(items),
          timeline: json(timeline),
          // 包裹码随支付生成（骑手取货扫码时须回传校验）
          package: json({
            id: `PKG-${randomUUID().slice(0, 8).toUpperCase()}`,
            status: 'waiting-pick',
          }),
        },
      });
      if (!won.count) throw new BadRequestException('订单状态已变化');
      // IKY6QE：库存兑现——**无条件**，不带任何库存判断（落账不可失败）。
      // - 持锁单（下单时已把数量从可售挪入锁定）：释放锁定 + 累计销量，可售不动；
      // - 存量单（功能上线前创建，未持锁）：直接扣可售 + 累计销量。
      // 盘点校准等后台操作把库存改低也不会让落账失败。多商品按 id 排序更新，
      // 与下单锁定/取消释放同序，避免并发事务互相等待。
      for (const line of [...items].sort((a, b) =>
        a.product.id.localeCompare(b.product.id),
      )) {
        await tx.$executeRaw(
          raw.stockLocked
            ? Prisma.sql`
                UPDATE "Product"
                SET "lockedStock" = GREATEST("lockedStock" - ${line.quantity}, 0),
                    sales = sales + ${line.quantity}
                WHERE id = ${line.product.id}`
            : Prisma.sql`
                UPDATE "Product"
                SET stock = stock - ${line.quantity},
                    sales = sales + ${line.quantity}
                WHERE id = ${line.product.id}`,
        );
      }
      const updated = await tx.order.findUniqueOrThrow({ where: { id } });
      if (raw.couponId) {
        // 支付成功：locked -> used，并累计券维度的已使用计数。
        const used = await tx.userCoupon.updateMany({
          where: { id: raw.couponId, status: 'locked' },
          data: { status: 'used' },
        });
        if (used.count) {
          const holding = await tx.userCoupon.findUniqueOrThrow({
            where: { id: raw.couponId },
            select: { couponId: true },
          });
          await tx.coupon.update({
            where: { id: holding.couponId },
            data: { used: { increment: 1 } },
          });
        }
      }
      // Only consume the purchased channel and quantity. Later additions survive payment.
      for (const line of items) {
        const current = await tx.cartItem.findUnique({
          where: { userId_productId: { userId, productId: line.product.id } },
        });
        if (!current || current.asSeckill !== Boolean(line.asSeckill)) continue;
        if (current.quantity <= line.quantity)
          await tx.cartItem.delete({ where: { id: current.id } });
        else
          await tx.cartItem.update({
            where: { id: current.id },
            data: { quantity: { decrement: line.quantity } },
          });
      }
      // IKA0BI：2 小时送达赠券（结算页对用户的承诺）——预约单支付成功随
      // 事务发放。券模板由运营在后台创建后切 status=paused（隐藏于公开
      // 可领列表，领取接口也拒非 active），再配 SCHEDULED_BONUS_COUPON_ID
      // 启用；额度不足/未配置只记日志，绝不影响支付主流程。
      // pay() 幂等（已支付早退）保证不重发。
      const bonusCouponId = process.env.SCHEDULED_BONUS_COUPON_ID;
      if (bonusCouponId && raw.deliveryMode === 'scheduled') {
        const bonus = await tx.coupon.findUnique({
          where: { id: bonusCouponId },
        });
        if (
          bonus &&
          (!bonus.expiresAt || bonus.expiresAt.getTime() > Date.now())
        ) {
          const wonBonus = await tx.coupon.updateMany({
            // IKDEN2：不限量券不设上限条件
            where: {
              id: bonus.id,
              ...(bonus.total === null ? {} : { claimed: { lt: bonus.total } }),
            },
            data: { claimed: { increment: 1 }, issued: { increment: 1 } },
          });
          if (wonBonus.count) {
            await tx.userCoupon.create({
              data: { userId, couponId: bonus.id },
            });
            await tx.notification.create({
              data: {
                userId,
                type: 'coupon',
                title: '赠券到账',
                content: `感谢选择 2 小时送达，${bonus.name} 已放入你的账户，下次下单可用。`,
              },
            });
          } else {
            BusinessService.logger.warn(
              `赠券额度不足：order=${raw.orderNo} coupon=${bonusCouponId}`,
            );
          }
        } else {
          BusinessService.logger.warn(
            `赠券模板未配置/停用/已过期：order=${raw.orderNo} coupon=${bonusCouponId ?? '未配置'}`,
          );
        }
      }
      await tx.notification.create({
        data: {
          userId,
          type: 'order',
          orderId: updated.id,
          businessType: 'day',
          title: '支付成功',
          content: '订单已进入校园仓，仓储人员即将开始拣货。',
        },
      });
      // 渠道推送（IK8W5M）：支付成功订阅消息。fire-and-forget，不进事务、不阻断。
      void this.push?.orderStatusPush({
        id: updated.id,
        userId,
        orderNo: updated.orderNo,
        status: 'paid',
        statusText: '支付成功',
        payableAmount: updated.payableAmount,
      });
      // 小票打印（IKBT6N，2026-08-28 道哥定版）：支付成功即出票，当仓库备货单。
      // 幂等早退（已支付直接 return）保证重复回调不会重复打；出库不再重复打。
      void this.printReceiptFor(updated);
      return this.orderView(updated);
    });
  }
  /**
   * 管理端推进履约（orderAction advance）：沿 12 态状态机单步前进。
   * 迁移表见 src/common/order-state.ts 注释（IK93GQ）。
   */
  private static readonly ADVANCE_MAP: Record<string, [string, string]> = {
    paid: ['picking', '仓库正在拣货'],
    picking: ['waiting-first-mile', '已出库，待配送员接单'],
    'waiting-first-mile': ['first-mile', '配送中，骑手送往楼下'],
    'first-mile': ['waiting-handover', '已到楼下，等待楼长交接'],
    'waiting-handover': ['last-mile', '楼长送往寝室'],
  };
  async advance(userId: string, id: string) {
    const raw = await this.db.order.findFirst({ where: { id, userId } });
    if (!raw) throw new NotFoundException('订单不存在');
    const next = BusinessService.ADVANCE_MAP[raw.status];
    if (!next) throw new BadRequestException('当前状态不可推进履约');
    const [status, statusText] = next;
    // 条件更新：并发推进（双人操作/与履约端同时改单）时仅一笔生效。
    const won = await this.db.order.updateMany({
      where: { id, status: raw.status },
      data: {
        status,
        statusText,
        timeline: markTimelineStep(raw.timeline, status),
      },
    });
    if (!won.count) throw new BadRequestException('订单状态已变化');
    const updated = await this.db.order.findUniqueOrThrow({ where: { id } });
    await this.notify(
      userId,
      'delivery',
      updated.statusText,
      `${updated.orderNo} 的履约状态已更新。`,
      updated.id,
    );
    // 渠道推送（IK8W5M）：出库/一级配送中/即将到楼/已送达 订阅消息（已送达带短信兜底）。
    void this.push?.orderStatusPush({
      id: updated.id,
      userId,
      orderNo: updated.orderNo,
      status: updated.status,
      statusText: updated.statusText,
      payableAmount: updated.payableAmount,
    });
    return this.orderView(updated);
  }
  /**
   * 仓库出库（IKA0UQ）：paid/picking 一步转 waiting-first-mile（已出库，待配送），
   * 跳过拣货中间态——v1 履约简化（IKA0UM 同批）后 picking 不在主链路上。
   * 库存不在此扣减：支付时已扣（pay 事务），此处仅记出库流水供「出入库流水」
   * 页对账，delta 记商品出库数量、reason 注明支付已扣，避免被当二次扣减。
   */
  async outbound(id: string, operator: string) {
    const raw = await this.db.order.findUnique({ where: { id } });
    if (!raw) throw new NotFoundException('订单不存在');
    if (!['paid', 'picking'].includes(raw.status))
      throw new BadRequestException(
        raw.status === 'waiting-first-mile'
          ? '该订单已出库，无需重复操作'
          : '当前状态不可出库',
      );
    const lines =
      (raw.items as Array<{
        product?: { id?: string };
        quantity: number;
      }>) ?? [];
    const address = raw.address as {
      buildingId?: string | null;
    };
    const updated = await this.db.$transaction(async (tx) => {
      await lockManagerAssignments(tx, 'read');
      // 出库时固化末端路线，后续楼长增删不自动改变在途订单。
      const lastMileMode = (await this.hasManagerFor(address, tx))
        ? 'building-manager'
        : 'customer-pickup';
      const packageSnapshot = {
        ...((raw.package as Record<string, unknown> | null) ?? {}),
        lastMileMode,
      };
      // 无楼长路线不经过交接/楼长配送，用户时间线只保留真实发生的节点。
      const timeline =
        lastMileMode === 'customer-pickup' && Array.isArray(raw.timeline)
          ? raw.timeline
              .filter(
                (step) =>
                  !['waiting-handover', 'ready-to-deliver'].includes(
                    jsonStr((step as Record<string, unknown>).key),
                  ),
              )
              .map((step) => {
                const copy = { ...(step as Record<string, unknown>) };
                if (copy.key === 'last-mile') {
                  copy.title = '楼下取货';
                  copy.description = '配送员送达楼下后，等待您确认收货';
                }
                return copy;
              })
          : raw.timeline;
      // 条件更新：与后台改状态/另一管理员同时出库并发时仅一笔生效。
      const won = await tx.order.updateMany({
        where: { id, status: raw.status },
        data: {
          status: 'waiting-first-mile',
          statusText: '已出库，待配送员接单',
          timeline: markTimelineStep(timeline, 'waiting-first-mile'),
          package: packageSnapshot,
        },
      });
      if (!won.count) throw new BadRequestException('订单状态已变化');
      // 出库流水（IKA0UQ 验收：库存正确扣减——支付时已扣，此处记账不重复扣）。
      // IKCLAC：items 是 JSON 快照，商品档案可能已被清理/删除——先过滤出
      // 仍存在的商品再记账，不存在的跳过（外键 P2003 会把整个出库事务卡死）。
      const productIds = [
        ...new Set(
          lines
            .map((line) => line.product?.id)
            .filter((pid): pid is string => Boolean(pid)),
        ),
      ];
      const existing = productIds.length
        ? await tx.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true },
          })
        : [];
      const existingIds = new Set(existing.map((p) => p.id));
      for (const line of lines) {
        const productId = line.product?.id;
        if (productId && existingIds.has(productId))
          await tx.inventoryTxn.create({
            data: {
              productId,
              type: 'out',
              delta: -line.quantity,
              reason: `订单出库 ${raw.orderNo}（库存已于支付时扣减）`,
              operator,
            },
          });
      }
      return tx.order.findUniqueOrThrow({ where: { id } });
    });
    await this.notify(
      updated.userId,
      'delivery',
      updated.statusText,
      `${updated.orderNo} 已从仓库发出，等待配送员接单。`,
      updated.id,
    );
    void this.push?.orderStatusPush({
      id: updated.id,
      userId: updated.userId,
      orderNo: updated.orderNo,
      status: updated.status,
      statusText: updated.statusText,
      payableAmount: updated.payableAmount,
    });
    // IKDQP9：出库待接单 → 订阅消息通知本校区全部骑手（fire-and-forget）
    void this.push?.notifyRidersOnFirstMile({
      id: updated.id,
      orderNo: updated.orderNo,
      campusId: updated.campusId,
      payableAmount: updated.payableAmount,
      deliveryMode: updated.deliveryMode,
      address: updated.address,
    });
    // IKPNZJ：微信小程序发货信息自动上报（资金解冻前置）。此时事务已固化
    // package.lastMileMode，fire-and-forget，失败/幂等冲突内部仅 warn 不阻断。
    void this.push?.uploadShippingInfo({
      id: updated.id,
      userId: updated.userId,
      orderNo: updated.orderNo,
      status: updated.status,
      statusText: updated.statusText,
      campusId: updated.campusId,
    });
    return this.orderView(updated);
  }

  /** 支付成功自动出票（IKBT6N）：组装打印上下文并推送芯烨云，失败仅 warn。 */
  private async printReceiptFor(order: {
    id: string;
    orderNo: string;
    campusId: string;
    /** IKHFDZ：支付时恒为 null（首打即取号）——类型对齐 Order 行 */
    dailySeq?: number | null;
    deliveryMode: string;
    deliverySlot?: string | null;
    estimatedArrival?: string | null;
    remark?: string | null;
    createdAt: Date;
    address?: unknown;
    items?: unknown;
    productAmount: unknown;
    deliveryFee: unknown;
    discount: unknown;
    payableAmount: unknown;
  }): Promise<void> {
    if (!this.printer) return;
    try {
      const campus = await this.db.campus.findUnique({
        where: { id: order.campusId },
        select: { warehouseName: true },
      });
      // IKBW0Q：校区绑定打印机优先，未绑定回落 env 试点单机；
      // IKCZOX：联数随绑定带出（默认 1=旧票面）；
      // IKFFHO：联间发送间隔随绑定带出（默认 0=单次 POST 拼联）
      const bound = await this.db.printer.findUnique({
        where: { campusId: order.campusId },
        select: {
          sn: true,
          status: true,
          copies: true,
          copiesGapSeconds: true,
        },
      });
      const activeBound = bound && bound.status === 'active' ? bound : null;
      const snOverride = activeBound?.sn;
      const copies = activeBound?.copies ?? 1;
      const gapSeconds = activeBound?.copiesGapSeconds ?? 0;
      const context: ReceiptOrderContext = {
        id: order.id,
        orderNo: order.orderNo,
        campusId: order.campusId,
        // IKHFDZ：带出已有序号→printOrderReceipt 复用（重打同单同号）
        dailySeq: order.dailySeq,
        warehouseName: campus?.warehouseName ?? '',
        deliveryMode: order.deliveryMode,
        deliverySlot: order.deliverySlot,
        estimatedArrival: order.estimatedArrival,
        remark: order.remark,
        createdAt: order.createdAt,
        address: order.address as ReceiptOrderContext['address'],
        items: order.items as ReceiptOrderContext['items'],
        productAmount: Number(order.productAmount),
        deliveryFee: Number(order.deliveryFee),
        discount: Number(order.discount),
        payableAmount: Number(order.payableAmount),
      };
      // IKD6H4：库位实时注入（分拣备货单要「现在放哪」）
      context.items = await this.printer.attachLocations(context.items);
      await this.printer.printOrderReceipt(
        context,
        snOverride,
        copies,
        gapSeconds,
      );
    } catch (error) {
      BusinessService.logger.warn(
        `订单 ${order.orderNo} 支付小票打印失败（不影响支付流程）: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
  async confirmReceipt(userId: string, id: string) {
    const raw = await this.db.order.findFirst({ where: { id, userId } });
    if (!raw) throw new NotFoundException('订单不存在');
    // delivered（楼长已送达）与 completed 分离：确认收货才进入终态 completed。
    if (!['delivered', 'completed'].includes(raw.status))
      throw new BadRequestException('当前状态不可确认收货');
    if (raw.status === 'completed') return this.orderView(raw);
    // 条件更新：与售后退款/异常标记并发时仅一笔生效。
    const won = await this.db.order.updateMany({
      where: { id, status: 'delivered' },
      data: {
        status: 'completed',
        statusText: '已确认收货',
        timeline: markTimelineStep(raw.timeline, 'completed'),
      },
    });
    if (!won.count) throw new BadRequestException('订单状态已变化');
    return this.orderView(
      await this.db.order.findUniqueOrThrow({ where: { id } }),
    );
  }
  async cancel(userId: string, id: string) {
    const result = await this.db.$transaction(async (tx) => {
      const raw = await tx.order.findFirst({ where: { id, userId } });
      if (!raw) throw new NotFoundException('订单不存在');
      // ADR-0004：试点期不退款，已支付订单不可自助取消（客服人工处理），
      // 系统任何路径都不再创建 Refund 记录。
      if (raw.status === 'paid')
        throw new BadRequestException('订单已支付，如需取消请联系客服处理');
      if (raw.status !== 'pending-payment')
        throw new BadRequestException('当前状态不可取消');
      // 条件更新抢占取消权：并发双取消只有一单成功，
      // 释放券等补偿动作全部移到抢占成功之后，防止双补。
      const won = await tx.order.updateMany({
        where: { id, status: raw.status },
        data: { status: 'cancelled', statusText: '订单已取消' },
      });
      if (!won.count) throw new BadRequestException('订单状态已变化');
      if (raw.couponId)
        // 取消订单：locked/used -> released，released 状态可再次选用。
        await tx.userCoupon.updateMany({
          where: { id: raw.couponId, status: { in: ['locked', 'used'] } },
          data: { status: 'released' },
        });
      // IKY6QE：释放下单时锁定的库存（与取消同事务，只释放一次）
      await this.releaseStockLock(tx, raw);
      const updated = await tx.order.findUniqueOrThrow({ where: { id } });
      return {
        view: this.orderView(updated),
        orderNo: raw.orderNo,
        campusId: raw.campusId,
      };
    });
    // IKY6QE：取消后通知微信关闭对应微信订单，阻止之后的付款（尽力而为）
    void this.payHooks
      ?.closeWechatOrder({
        orderNo: result.orderNo,
        campusId: result.campusId,
      })
      .catch(() => undefined);
    return result.view;
  }
  async addresses(userId: string, campusId: string) {
    return this.db.address.findMany({
      where: { userId, campusId },
      orderBy: { isDefault: 'desc' },
    });
  }
  /** IKVDHS：按名字解析楼栋——创建/编辑地址共用，id 与名字必须同源。
   *  查不到直接拒绝，不再把名字字符串当 buildingId 落库（隐形脏数据）。 */
  private async resolveBuildingByName(campusId: string, name: string) {
    const building = await this.db.building.findFirst({
      where: { campusId, name },
    });
    if (!building) throw new BadRequestException('楼栋不存在，请重新选择');
    return building;
  }
  async addAddress(userId: string, campusId: string, dto: CreateAddressDto) {
    if (dto.isDefault)
      await this.db.address.updateMany({
        where: { userId, campusId },
        data: { isDefault: false },
      });
    const campus = await this.campus(campusId);
    const building = await this.resolveBuildingByName(
      campusId,
      dto.buildingName,
    );
    return this.db.address.create({
      data: {
        userId,
        campusId,
        campusName: campus.name,
        buildingId: building.id,
        ...dto,
        isDefault: dto.isDefault ?? false,
      },
    });
  }
  async updateAddress(
    userId: string,
    campusId: string,
    id: string,
    dto: UpdateAddressDto,
  ) {
    const found = await this.db.address.findFirst({
      where: { id, userId, campusId },
    });
    if (!found) throw new NotFoundException('地址不存在');
    // IKVDHS：编辑换楼栋必须重绑 buildingId——此前只写名字快照，id 停在
    // 原楼栋，夜宵店按 id 定楼即「显示东五、实指西5」。同名重存也重绑，
    // 历史错位行重新保存一次即自愈。
    if (dto.buildingName !== undefined) {
      const building = await this.resolveBuildingByName(
        campusId,
        dto.buildingName,
      );
      return this.db.address.update({
        where: { id },
        data: { ...dto, buildingId: building.id },
      });
    }
    return this.db.address.update({ where: { id }, data: dto });
  }
  async deleteAddress(userId: string, campusId: string, id: string) {
    const found = await this.db.address.findFirst({
      where: { id, userId, campusId },
    });
    if (!found) throw new NotFoundException('地址不存在');
    await this.db.$transaction(async (tx) => {
      await tx.address.delete({ where: { id } });
      if (found.isDefault) {
        const next = await tx.address.findFirst({
          where: { userId, campusId },
          orderBy: { id: 'asc' },
        });
        if (next)
          await tx.address.update({
            where: { id: next.id },
            data: { isDefault: true },
          });
      }
    });
    return { id, deleted: true };
  }
  async setDefaultAddress(userId: string, campusId: string, id: string) {
    const found = await this.db.address.findFirst({
      where: { id, userId, campusId },
    });
    if (!found) throw new NotFoundException('地址不存在');
    await this.db.$transaction([
      this.db.address.updateMany({
        where: { userId, campusId },
        data: { isDefault: false },
      }),
      this.db.address.update({ where: { id }, data: { isDefault: true } }),
    ]);
    return { ...found, isDefault: true };
  }
  async availableCoupons(
    userId: string,
    campusId: string,
    dto: CreateOrderDto,
  ) {
    const { cart } = await this.validateQuote(userId, campusId, {
      ...dto,
      couponId: undefined,
    });
    // IKB3K1：券列表就标出「抵扣超过订单金额」的不可用券（口径同 checkout）
    const fee = await this.deliveryFeeFor(campusId, dto.deliveryMode);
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
        reason = `还差${yuan(threshold - cart.productAmount)}元可用`;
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
  /** 退款金额（IKHZKA）：实付 − 配送费（配送费不退），券抵扣全部算商品侧；负数钳 0。 */
  private refundAmountFor(order: {
    payableAmount: number;
    deliveryFee: number;
  }) {
    const payable = Number(order.payableAmount),
      fee = Number(order.deliveryFee);
    return Math.max(0, Math.min(payable - fee, payable));
  }

  /** 退款记录 C 端视图：金额 number 化、日期 ISO、图片还原数组、商品行。 */
  private refundView(record: {
    id: string;
    orderId: string;
    source: string;
    type: string | null;
    description: string;
    images: unknown;
    amount: number;
    reason: string;
    status: string;
    auditRemark: string;
    wxRefundId: string | null;
    refundedAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
    items?: Array<{
      id: string;
      productId: string;
      productName: string;
      unitPrice: number;
      quantity: number;
      amount: number;
    }>;
  }) {
    return {
      id: record.id,
      orderId: record.orderId,
      source: record.source,
      type: record.type,
      description: record.description,
      images: (record.images as string[] | null) ?? [],
      amount: Number(record.amount),
      reason: record.reason,
      status: record.status,
      statusText: REFUND_STATUS_TEXT[record.status] ?? record.status,
      auditRemark: record.auditRemark,
      wxRefundId: record.wxRefundId,
      refundedAt: record.refundedAt?.toISOString() ?? null,
      /** v2 部分退款：商品行（整单退为空数组） */
      items: (record.items ?? []).map((i) => ({
        id: i.id,
        productId: i.productId,
        productName: i.productName,
        unitPrice: Number(i.unitPrice),
        quantity: i.quantity,
        amount: Number(i.amount),
      })),
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  /** 售后申请（IKHZKA v2：productIds 勾选=部分退款，缺省=整单退）。 */
  async createAfterSales(
    userId: string,
    orderId: string,
    dto: CreateAfterSalesDto,
  ) {
    const order = await this.db.order.findFirst({
      where: { id: orderId, userId },
    });
    if (!order) throw new NotFoundException('订单不存在');
    // delivered（已送达待确认）即可申请售后，不必等用户确认收货。
    if (!['delivered', 'completed'].includes(order.status))
      throw new BadRequestException('订单送达后才能申请售后');
    // 送达时间回退链（2026-10-24 道哥实锤补录单 bug）：送达凭证时间 →
    // timeline 末节点时间 → paidAt。补录送达（改状态弹窗）的单可能两个
    // 来源都没有——无楼长链 timeline 无 last-mile 节点，markTimelineStep
    // 找不到节点不写时间——此前误入「超 24h」拒绝分支，补录单永远申请不了
    // 售后。回退 paidAt：补录单窗口从支付时刻起算 24h（Order 表无 updatedAt）。
    const pkg = jsonRecord(order.package);
    const proof = jsonRecord(pkg.proof);
    const timeline = order.timeline as unknown as TimelineStep[];
    const deliveredTimeStr = jsonStr(proof.time ?? timeline.at(-1)?.time);
    const deliveredAt = deliveredTimeStr
      ? new Date(deliveredTimeStr)
      : order.paidAt;
    if (
      !deliveredAt ||
      Date.now() - deliveredAt.getTime() > 24 * 60 * 60 * 1000
    )
      throw new BadRequestException('已超过送达后 24 小时售后期限');
    // v2 部分退款：按商品行快照解析勾选行（金额=行原价小计，Q3 定稿 B——审核可改）
    const items = this.parseRefundItems(order, dto.productIds ?? []);
    return this.createRefund(order, {
      source: 'after-sale',
      type: dto.type,
      description: dto.description,
      images: json(dto.images),
      reason: '',
      statusText: '售后审核中',
      items,
    });
  }

  /**
   * 解析勾选商品行（IKHZKA v2）：productId 匹配订单 items 快照，
   * 金额=行原价小计（price×quantity）。空勾选=整单退（items 空）。
   */
  /** 行解析（供客服通道复用）：productId 匹配订单快照行，金额=行原价小计。 */
  parseRefundItems(
    order: { items: unknown },
    productIds: string[],
  ): Array<{
    productId: string;
    productName: string;
    unitPrice: number;
    quantity: number;
    amount: number;
  }> {
    if (!productIds.length) return [];
    const lines =
      (order.items as Array<{
        product?: { id?: string; name?: string; price?: number };
        quantity: number;
      }>) ?? [];
    const picked: Array<{
      productId: string;
      productName: string;
      unitPrice: number;
      quantity: number;
      amount: number;
    }> = [];
    for (const pid of productIds) {
      const line = lines.find((l) => l.product?.id === pid);
      if (!line?.product) throw new BadRequestException('退款商品与订单不符');
      if (picked.some((p) => p.productId === pid))
        throw new BadRequestException('退款商品重复');
      picked.push({
        productId: pid,
        productName: line.product.name ?? '商品',
        unitPrice: Number(line.product.price ?? 0),
        quantity: line.quantity,
        amount: Math.round(Number(line.product.price ?? 0) * line.quantity),
      });
    }
    return picked;
  }

  /**
   * 创建退款申请（v2 重构）：一单可多条（orderId 唯一约束已解除）——
   * 存在 pending 申请时拦截；拒绝/撤销的旧申请保留历史，重新申请新建一条。
   */
  private async createRefund(
    order: {
      id: string;
      userId: string;
      status: string;
      payableAmount: number;
      deliveryFee: number;
    },
    input: {
      source: 'after-sale' | 'pre-delivery';
      type: string | null;
      description: string;
      images: Prisma.InputJsonValue;
      reason: string;
      statusText: string;
      items: Array<{
        productId: string;
        productName: string;
        unitPrice: number;
        quantity: number;
        amount: number;
      }>;
    },
  ) {
    const amount = input.items.length
      ? input.items.reduce((s, i) => s + i.amount, 0)
      : this.refundAmountFor(order);
    if (amount < 1)
      throw new BadRequestException('可退金额不足 0.01 元，无法提交退款');
    const record = await this.db.$transaction(async (tx) => {
      // 先条件锁定订单：同一订单并发申请只有一笔能从原状态
      // 进入 after-sales；退款创建失败则整个事务回滚。
      const locked = await tx.order.updateMany({
        where: { id: order.id, status: order.status },
        data: { status: 'after-sales', statusText: input.statusText },
      });
      if (!locked.count)
        throw new BadRequestException('该订单已有退款申请或状态已变化');
      const reserved = await tx.refund.aggregate({
        where: {
          orderId: order.id,
          status: { in: ['pending', 'approved', 'refunding', 'refunded'] },
        },
        _sum: { amount: true },
      });
      const available =
        this.refundAmountFor(order) - Number(reserved._sum.amount ?? 0);
      if (amount > available)
        throw new BadRequestException(
          `超出可退上限：本单最多还可退 ¥${(Math.max(0, available) / 100).toFixed(2)}`,
        );
      const created = await tx.refund.create({
        data: {
          userId: order.userId,
          orderId: order.id,
          source: input.source,
          type: input.type,
          description: input.description,
          images: input.images,
          reason: input.reason,
          amount,
          beforeStatus: order.status,
          status: 'pending',
          ...(input.items.length
            ? {
                items: {
                  create: input.items.map((i) => ({
                    productId: i.productId,
                    productName: i.productName,
                    unitPrice: i.unitPrice,
                    quantity: i.quantity,
                    amount: i.amount,
                  })),
                },
              }
            : {}),
        },
        include: { items: true },
      });
      return created;
    });
    return this.refundView(record);
  }

  /**
   * 未发货退款（IKHZKA）：已支付未出库（paid）可申请，人工审核通过后原路退回。
   * 出库即不可申请（货已离仓），引导联系客服。
   */
  async applyPreDeliveryRefund(
    userId: string,
    orderId: string,
    dto: ApplyPreDeliveryRefundDto,
  ) {
    const order = await this.db.order.findFirst({
      where: { id: orderId, userId },
    });
    if (!order) throw new NotFoundException('订单不存在');
    if (order.status === 'after-sales')
      throw new BadRequestException('该订单已有退款申请在审核中');
    if (order.status !== 'paid')
      throw new BadRequestException('订单已出库，无法申请退款，请联系客服处理');
    const reason = (dto.reason ?? '').trim();
    if (!reason)
      // DTO MinLength 拦不住纯空白；服务端兜底（道哥 2026-09-23：原因必填）
      throw new BadRequestException('请填写退款原因');
    return this.createRefund(order, {
      source: 'pre-delivery',
      type: null,
      description: '',
      images: json([]),
      reason: reason.slice(0, 120),
      statusText: '退款审核中',
      items: [], // 悔单维持整单退（IKHZKA v2 定稿）
    });
  }
  async afterSales(userId: string) {
    const items = await this.db.afterSale.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    return items.map((i) => ({
      ...i,
      images: i.images as string[],
      createdAt: i.createdAt.toISOString(),
    }));
  }
  async afterSale(userId: string, id: string) {
    const item = await this.db.afterSale.findFirst({ where: { id, userId } });
    if (!item) throw new NotFoundException('售后单不存在');
    return {
      ...item,
      images: item.images as string[],
      createdAt: item.createdAt.toISOString(),
    };
  }
  async cancelAfterSale(userId: string, id: string) {
    // IKHZKA：新申请走 Refund 表——撤销同时把订单回滚到申请前状态
    const refund = await this.db.refund.findFirst({ where: { id, userId } });
    if (refund) {
      if (refund.status !== 'pending')
        throw new BadRequestException('当前退款申请状态不可撤销');
      return this.db.$transaction(async (tx) => {
        const changed = await tx.refund.updateMany({
          where: { id, userId, status: 'pending' },
          data: { status: 'cancelled' },
        });
        if (!changed.count)
          throw new BadRequestException('退款状态已变化，请刷新');
        const record = await tx.refund.findUniqueOrThrow({ where: { id } });
        await this.restoreOrderFromRefund(
          tx,
          record.orderId,
          record.beforeStatus,
        );
        return this.refundView(record);
      });
    }
    // 遗留 AfterSale 只读兼容历史查询；新状态变更必须只写 Refund。
    const item = await this.db.afterSale.findFirst({ where: { id, userId } });
    if (!item) throw new NotFoundException('售后单不存在');
    throw new BadRequestException('历史售后记录仅供查看，无法修改');
  }

  /** 退款申请撤销/拒绝后订单回滚：仅当订单仍在售后态时回（并发推进则不动）。 */
  private async restoreOrderFromRefund(
    tx: Prisma.TransactionClient,
    orderId: string,
    beforeStatus: string,
  ) {
    const target = ['paid', 'delivered', 'completed'].includes(beforeStatus)
      ? beforeStatus
      : 'delivered';
    const statusText =
      target === 'paid'
        ? '仓库正在接单'
        : target === 'completed'
          ? '已确认收货'
          : '已送达寝室';
    await tx.order.updateMany({
      where: { id: orderId, status: 'after-sales' },
      data: { status: target, statusText },
    });
  }
  async refunds(userId: string) {
    const items = await this.db.refund.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { items: true },
    });
    return items.map((i) => this.refundView(i));
  }
  async refund(userId: string, id: string) {
    const item = await this.db.refund.findFirst({
      where: { id, userId },
      include: { items: true },
    });
    if (!item) throw new NotFoundException('退款记录不存在');
    return this.refundView(item);
  }
  private notificationChannel(value?: string): 'day' | 'night' | 'parcel' {
    if (value === undefined || value === '') return 'day';
    if (value !== 'day' && value !== 'night' && value !== 'parcel')
      throw new BadRequestException('业务类型不正确');
    return value;
  }
  async notifications(userId: string, businessType?: string) {
    const items = await this.db.notification.findMany({
      where: { userId, businessType: this.notificationChannel(businessType) },
      orderBy: { createdAt: 'desc' },
    });
    return items.map((i) => ({ ...i, createdAt: i.createdAt.toISOString() }));
  }
  async notificationsPage(
    userId: string,
    businessType?: string,
    page?: string,
    pageSize?: string,
  ) {
    const { page: p, pageSize: size } = parsePagination(page, pageSize);
    const where = {
      userId,
      businessType: this.notificationChannel(businessType),
    };
    const [items, total] = await Promise.all([
      this.db.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * size,
        take: size,
      }),
      this.db.notification.count({ where }),
    ]);
    return {
      items: items.map((i) => ({ ...i, createdAt: i.createdAt.toISOString() })),
      page: p,
      pageSize: size,
      total,
    };
  }
  async readNotification(userId: string, id: string) {
    const item = await this.db.notification.findFirst({
      where: { id, userId },
    });
    if (!item) throw new NotFoundException('消息不存在');
    return this.db.notification.update({ where: { id }, data: { read: true } });
  }
  async readAllNotifications(
    userId: string,
    type?: string,
    businessType?: string,
  ) {
    await this.db.notification.updateMany({
      where: {
        userId,
        businessType: this.notificationChannel(businessType),
        ...(type ? { type } : {}),
      },
      data: { read: true },
    });
    return this.unreadNotificationCount(userId, businessType);
  }
  async unreadNotificationCount(userId: string, businessType?: string) {
    const rows = await this.db.notification.groupBy({
      by: ['type'],
      where: {
        userId,
        businessType: this.notificationChannel(businessType),
        read: false,
      },
      _count: { _all: true },
    });
    return {
      total: rows.reduce((n, r) => n + r._count._all, 0),
      byType: Object.fromEntries(rows.map((r) => [r.type, r._count._all])),
    };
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
        BusinessService.logger.warn(
          `signup coupon grant skipped: coupon exhausted campus=${campusId} coupon=${c.id} userId=${userId}`,
        );
    }
    // IKRSIX #74：无候选券（未配置 signup 券/全部停用过期）此前完全静默，
    // 配置缺口长期无感知（2026-10-30 对账实锤：生物工程学院漏发即此因）——
    // 留 warn 便于从日志发现「校区忘了配新人券」
    if (!candidates.length)
      BusinessService.logger.warn(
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

  /* ---------- 楼长招募（IKEAGE，2026-09-09）：C 端报名，一人一条在途 ---------- */
  /** 我的报名（最新一条，任意状态）：C 端报名页即进度页；approved 附工号 */
  async recruitApplication(userId: string) {
    const app = await this.db.recruitingApplication.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    if (!app) return null;
    let staffNo = '';
    if (app.status === 'approved' && app.staffId) {
      const staff = await this.db.staff.findUnique({
        where: { id: app.staffId },
        select: { staffNo: true },
      });
      staffNo = staff?.staffNo ?? '';
    }
    // RBAC V1（2026-09-19 goal）：后台补录的证件与运营备注不回 C 端——
    // 候选人只需进度（状态/拒绝原因/工号），身份证照片更是私有附件
    const {
      idCardNo: _idCardNo,
      idCardImages: _idCardImages,
      staffRemark: _staffRemark,
      ...safe
    } = app;
    void _idCardNo;
    void _idCardImages;
    void _staffRemark;
    return { ...safe, staffNo };
  }

  /** 报名：在途（待联系/面试中/已通过）拦截；校区开放中；楼栋属该校区 */
  async recruitApply(
    userId: string,
    body: {
      campusId: string;
      buildingId: string;
      name: string;
      phone: string;
      note?: string;
    },
  ) {
    const active = await this.db.recruitingApplication.findFirst({
      where: {
        userId,
        status: { in: ['pending', 'interviewing', 'approved'] },
      },
      select: { status: true },
    });
    if (active)
      throw new BadRequestException(
        active.status === 'approved'
          ? '你已是楼长，无需重复报名'
          : '已有报名在审核中，请耐心等待',
      );
    const campus = await this.db.campus.findFirst({
      where: { id: body.campusId, status: 'active' },
    });
    if (!campus) throw new BadRequestException('校区不存在或未开放');
    const building = await this.db.building.findFirst({
      where: { id: body.buildingId, campusId: body.campusId, status: 'active' },
    });
    if (!building) throw new BadRequestException('楼栋不存在，请重新选择');
    const name = body.name?.trim() ?? '';
    const phone = body.phone?.trim() ?? '';
    if (!name) throw new BadRequestException('请填写姓名');
    return this.db.recruitingApplication.create({
      data: {
        userId,
        campusId: body.campusId,
        buildingId: building.id,
        buildingName: building.name,
        name,
        phone,
        note: (body.note ?? '').trim().slice(0, 200),
      },
    });
  }

  /** 审核前修改报名（IKEAGE）：仅 pending/interviewing 可改；校验同新建 */
  async recruitUpdate(
    userId: string,
    body: {
      campusId: string;
      buildingId: string;
      name: string;
      phone: string;
      note?: string;
    },
  ) {
    const app = await this.db.recruitingApplication.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    if (!app || !['pending', 'interviewing'].includes(app.status))
      throw new BadRequestException('当前状态不可修改报名信息');
    const campus = await this.db.campus.findFirst({
      where: { id: body.campusId, status: 'active' },
    });
    if (!campus) throw new BadRequestException('校区不存在或未开放');
    const building = await this.db.building.findFirst({
      where: { id: body.buildingId, campusId: body.campusId, status: 'active' },
    });
    if (!building) throw new BadRequestException('楼栋不存在，请重新选择');
    const name = body.name?.trim() ?? '';
    if (!name) throw new BadRequestException('请填写姓名');
    return this.db.recruitingApplication.update({
      where: { id: app.id },
      data: {
        campusId: body.campusId,
        buildingId: building.id,
        buildingName: building.name,
        name,
        phone: body.phone?.trim() ?? app.phone,
        note: (body.note ?? '').trim().slice(0, 200),
      },
    });
  }
}
