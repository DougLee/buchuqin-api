import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  beijingDate,
  parseBeijingDateEnd,
  parseBeijingDateStart,
  requireBeijingDateRange,
} from '../../common/time';
import { AdminSharedContext, trimReportCost } from './admin-shared';

export class AdminAnalyticsService {
  constructor(private readonly shared: AdminSharedContext) {}

  private get db() {
    return this.shared.db;
  }

  // ==================== 总部经营日报（IKFOPR 2026-09-15 grilling 定版）====================
  // 实时聚合发货单：按到货确认时点（receivedAt）计收，只计闭环单，收入/成本
  // 同一张发货单同口径；行=日期×校区，毛利率万分比整数。不建跑批表
  // （T+1 语义=昨日数已落定不再变，聚合即对账）。

  async hqDailyReport(
    start: string,
    end: string,
    campusId?: string,
    // IKKRMY：无 cost.read 剔除成本/毛利列（结构性不可达防御，见文件头注释）
    costRead = true,
  ) {
    // 业务日界按北京时间切
    const { startAt, endAt } = requireBeijingDateRange(start, end, start, end);
    const shipments = await this.db.restockShipment.findMany({
      where: {
        receivedAt: { gte: startAt, lte: endAt },
        ...(campusId ? { campusId } : {}),
      },
      include: {
        items: {
          select: { cases: true, costPerCase: true, wholesalePerCase: true },
        },
        order: {
          select: { campus: { select: { name: true, shortName: true } } },
        },
      },
    });
    const agg = new Map<
      string,
      {
        date: string;
        campusId: string;
        campusName: string;
        campusShortName: string;
        shipments: number;
        wholesaleTotal: number;
        costTotal: number;
      }
    >();
    for (const s of shipments) {
      const date = beijingDate(s.receivedAt!);
      const k = `${date}|${s.campusId}`;
      const cur = agg.get(k) ?? {
        date,
        campusId: s.campusId,
        campusName: s.order.campus.name,
        campusShortName: s.order.campus.shortName,
        shipments: 0,
        wholesaleTotal: 0,
        costTotal: 0,
      };
      cur.shipments += 1;
      cur.wholesaleTotal += s.items.reduce(
        (sum, i) => sum + i.cases * i.wholesalePerCase,
        0,
      );
      cur.costTotal += s.items.reduce(
        (sum, i) => sum + i.cases * i.costPerCase,
        0,
      );
      agg.set(k, cur);
    }
    const rows = [...agg.values()]
      .map((r) => {
        const gross = r.wholesaleTotal - r.costTotal;
        return {
          ...r,
          gross,
          marginRate: r.wholesaleTotal
            ? Math.round((gross / r.wholesaleTotal) * 10000)
            : 0,
        };
      })
      .sort((a, b) =>
        a.date < b.date
          ? 1
          : a.date > b.date
            ? -1
            : a.campusName.localeCompare(b.campusName, 'zh'),
      );
    const tWholesale = rows.reduce((s, r) => s + r.wholesaleTotal, 0);
    const tCost = rows.reduce((s, r) => s + r.costTotal, 0);
    const tGross = tWholesale - tCost;
    return costRead
      ? {
          totals: {
            shipments: rows.reduce((s, r) => s + r.shipments, 0),
            wholesaleTotal: tWholesale,
            costTotal: tCost,
            gross: tGross,
            marginRate: tWholesale
              ? Math.round((tGross / tWholesale) * 10000)
              : 0,
          },
          rows,
        }
      : // IKKRMY：无 cost.read 输出零成本口径（costTotal/gross/marginRate 剔除）
        trimReportCost({
          totals: {
            shipments: rows.reduce((s, r) => s + r.shipments, 0),
            wholesaleTotal: tWholesale,
            costTotal: tCost,
            gross: tGross,
            marginRate: tWholesale
              ? Math.round((tGross / tWholesale) * 10000)
              : 0,
          },
          rows,
        });
  }

  // ==================== 转单管理（IKRQR7）：骑手转单留痕报表 ====================

  /** 转单记录列表（道哥定稿仅超管）：骑手/日期筛选，join 订单号与骑手信息 */
  async transferLogs(
    opts: { staffId?: string; start?: string; end?: string; campusId?: string },
    page = 1,
    pageSize = 20,
  ) {
    const startAt = opts.start ? parseBeijingDateStart(opts.start) : undefined;
    const endAt = opts.end ? parseBeijingDateEnd(opts.end) : undefined;
    const where = {
      ...(opts.staffId ? { staffId: opts.staffId } : {}),
      ...(startAt || endAt
        ? {
            createdAt: {
              ...(startAt ? { gte: startAt } : {}),
              ...(endAt ? { lte: endAt } : {}),
            },
          }
        : {}),
      ...(opts.campusId ? { order: { campusId: opts.campusId } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.db.transferLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          staff: { select: { name: true, staffNo: true } },
          order: {
            select: { orderNo: true, campusId: true, payableAmount: true },
          },
        },
      }),
      this.db.transferLog.count({ where }),
    ]);
    return {
      items: rows.map((t) => ({
        id: t.id,
        orderNo: t.order.orderNo,
        campusId: t.order.campusId,
        amount: Number(t.order.payableAmount),
        staffName: t.staff.name,
        staffNo: t.staff.staffNo,
        fromStatus: t.fromStatus,
        createdAt: t.createdAt.toISOString(),
      })),
      total,
      page,
      pageSize,
    };
  }

  // ==================== 用户行为分析（IKRGLV）：埋点漏斗+热度报表 ====================

  /**
   * 行为分析汇总（道哥 2026-10-29 定稿：仅超管可见）：
   * - 漏斗：埋点事件（浏览/看商品/加购）+ 交易段（下单/支付，从 Order 表口径）
   * - 商品热度 Top10：product_view/add_cart 按 targetId 聚合，join 商品名
   * - 搜索词 Top10：search 事件按词聚合
   * 业务日界北京时间切（与日报同口径）。
   */
  async analyticsSummary(start: string, end: string, campusId?: string) {
    const startAt = parseBeijingDateStart(start);
    const endAt = parseBeijingDateEnd(end);
    const evFilter = campusId
      ? Prisma.sql`AND "campusId" = ${campusId}`
      : Prisma.empty;
    const events = await this.db.$queryRaw<
      Array<{ event: string; hits: bigint; users: bigint }>
    >`
      SELECT "event", COUNT(*) AS hits, COUNT(DISTINCT "userId") AS users
      FROM "UserEvent"
      WHERE "createdAt" BETWEEN ${startAt} AND ${endAt} ${evFilter}
      GROUP BY "event"`;
    const topProducts = await this.db.$queryRaw<
      Array<{ targetId: string; views: bigint; carts: bigint }>
    >`
      SELECT "targetId",
             COUNT(*) FILTER (WHERE "event" = 'product_view') AS views,
             COUNT(*) FILTER (WHERE "event" = 'add_cart') AS carts
      FROM "UserEvent"
      WHERE "event" IN ('product_view', 'add_cart')
        AND "createdAt" BETWEEN ${startAt} AND ${endAt} ${evFilter}
      GROUP BY "targetId"
      ORDER BY carts DESC, views DESC
      LIMIT 10`;
    const topKeywords = await this.db.$queryRaw<
      Array<{ targetId: string; hits: bigint }>
    >`
      SELECT "targetId", COUNT(*) AS hits
      FROM "UserEvent"
      WHERE "event" = 'search'
        AND "createdAt" BETWEEN ${startAt} AND ${endAt} ${evFilter}
      GROUP BY "targetId"
      ORDER BY hits DESC
      LIMIT 10`;
    // 交易段：与日报同口径——paidAt 落窗、排除待支付/取消
    const trade = await this.db.order.aggregate({
      where: {
        paidAt: { gte: startAt, lte: endAt },
        ...(campusId ? { campusId } : {}),
        status: { notIn: ['pending-payment', 'cancelled'] },
      },
      _count: { _all: true },
      _sum: { payableAmount: true },
    });
    // 商品名补齐（商品可能已删，缺名显示截断 id）
    const productIds = topProducts.map((p) => p.targetId);
    const products = productIds.length
      ? await this.db.product.findMany({
          where: { id: { in: productIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameOf = new Map(products.map((p) => [p.id, p.name]));
    const num = (v: bigint | number | null | undefined) => Number(v ?? 0);
    return {
      range: { start, end },
      funnel: events.map((e) => ({
        event: e.event,
        hits: num(e.hits),
        users: num(e.users),
      })),
      trade: {
        orders: num(trade._count._all),
        amount: num(trade._sum.payableAmount),
      },
      topProducts: topProducts.map((p) => ({
        productId: p.targetId,
        name: nameOf.get(p.targetId) ?? p.targetId.slice(0, 12),
        views: num(p.views),
        carts: num(p.carts),
      })),
      topKeywords: topKeywords.map((k) => ({
        keyword: k.targetId,
        hits: num(k.hits),
      })),
    };
  }

  // ==================== 校区经营日报（IKFOPS）：C 端订单实时聚合 ====================
  // 口径（2026-09-16 道哥拍板，与 IKFOPR 同族）：paidAt 支付时间落日、只计 completed；
  // 销售额=payableAmount 实付；综合毛利=实付−配送费−成本（IKJ92S：配送费
  // 交付配送员属配送成本，不进毛利）；毛利=商品金额−成本（未扣券）；
  // 成本=IKFOPQ 行级 unitWholesaleCost 快照×数量（快照上线前历史单按 0 计）；
  // 实时聚合不建跑批表；行=日期×校区（校区角色查询天然单校区）。
  async campusDailyReport(
    start: string,
    end: string,
    opts: {
      campusId?: string;
      buildingId?: string;
      hqScope: boolean;
      userCampusId?: string;
      /** IKKRMY：无 cost.read 剔除成本/毛利口径字段（结构性不可达防御） */
      costRead?: boolean;
    },
  ) {
    // 业务日界按北京时间切
    const { startAt, endAt } = requireBeijingDateRange(start, end, start, end);
    // 数据范围：平台视角（hq/admin）可跨校区筛选；校区角色锁本校区
    const campusId = opts.hqScope ? opts.campusId : opts.userCampusId;
    const orders = await this.db.order.findMany({
      where: {
        // IKLEDG（道哥 2026-10-13 拍板）：有效单口径——排除待支付/已取消；
        // 退款单按 paidAt 落日单列 refundedTotal（销售额为净额）。原只计
        // completed，用户不点「确认收货」的单（大多数）永远进不了日报，
        // 系统性少报且数字随确认收货漂移（实测 10-10 湖工大漏 85% 金额）。
        status: { notIn: ['pending-payment', 'cancelled'] },
        paidAt: { gte: startAt, lte: endAt },
        ...(campusId ? { campusId } : {}),
      },
      select: {
        campusId: true,
        status: true,
        paidAt: true,
        payableAmount: true,
        productAmount: true,
        deliveryFee: true,
        // IKRSIX #84b：优惠合计（订单 discount 字段，券+活动抵扣）
        discount: true,
        items: true,
        address: true,
        refunds: {
          where: { status: 'refunded' },
          // IKRSIY #110/#91：refundDeliveryFee 参与整单已退上限判定
          select: { amount: true, source: true, refundDeliveryFee: true },
        },
        campus: { select: { name: true, shortName: true } },
      },
    });
    // 楼栋筛选：address Json 的 buildingId（老单缺失自然剔除）
    const scoped = opts.buildingId
      ? orders.filter(
          (o) =>
            (o.address as { buildingId?: string } | null)?.buildingId ===
            opts.buildingId,
        )
      : orders;
    const agg = new Map<
      string,
      {
        date: string;
        campusId: string;
        campusName: string;
        campusShortName: string;
        orders: number;
        salesTotal: number;
        productTotal: number;
        deliveryTotal: number;
        // IKRSIX #84b：优惠合计（订单 discount 字段，口径跟随 deliveryTotal）
        discountTotal: number;
        costTotal: number;
        /** IKLEDG：当日支付且已退款合计（分），不进销售额 */
        refundedTotal: number;
      }
    >();
    for (const o of scoped) {
      const date = beijingDate(o.paidAt!);
      const k = `${date}|${o.campusId}`;
      const cur = agg.get(k) ?? {
        date,
        campusId: o.campusId,
        campusName: o.campus.name,
        campusShortName: o.campus.shortName,
        orders: 0,
        salesTotal: 0,
        productTotal: 0,
        deliveryTotal: 0,
        discountTotal: 0,
        costTotal: 0,
        refundedTotal: 0,
      };
      const actualRefunded = o.refunds.reduce((sum, r) => sum + r.amount, 0);
      // IKRSIY #110/#91：任一批次含配送费 → 整单判定上限=实付全额，
      // 否则维持「实付−配送费」（与 finishRefund 的 fullRefundCeiling 同口径）
      const fullCeiling = o.refunds.some((r) => r.refundDeliveryFee)
        ? o.payableAmount
        : o.payableAmount - o.deliveryFee;
      const fullPreDelivery =
        o.refunds.some((r) => r.source === 'pre-delivery') &&
        actualRefunded >= fullCeiling;
      cur.orders += 1;
      // 净额必须使用 Refund.amount；不能用订单状态推断，也不能把不退的配送费算退款。
      cur.salesTotal += o.payableAmount - actualRefunded;
      cur.refundedTotal += actualRefunded;
      // IKISZ2 商品金额合计（毛利未扣券口径的分母项）
      cur.productTotal += fullPreDelivery
        ? 0
        : Math.max(0, o.productAmount - actualRefunded);
      // IKJ92S 配送费合计（综合毛利剔除项：交付配送员的配送成本）
      cur.deliveryTotal += o.deliveryFee;
      // IKRSIX #84b 优惠合计（订单 discount 字段——券+活动抵扣口径）
      cur.discountTotal += o.discount;
      // 行成本=数量×IKFOPQ 每零售单位批发成本快照（缺快照按 0）
      cur.costTotal += fullPreDelivery
        ? 0
        : (
            o.items as Array<{
              quantity: number;
              product?: { unitGrossCost?: number; unitWholesaleCost?: number };
            }>
          ).reduce(
            (sum, line) =>
              sum +
              line.quantity *
                (line.product?.unitGrossCost ??
                  line.product?.unitWholesaleCost ??
                  0),
            0,
          );
      agg.set(k, cur);
    }
    const rows = [...agg.values()]
      .map((r) => {
        // IKISZ2 双口径：毛利=商品金额−成本（未扣券，同详情逐行加总）；
        // gross=综合毛利=实付−配送费−成本（IKJ92S：剔除交付配送员的配送费）；
        // marginRawRate=毛利率（未扣券基数=商品金额），marginRate=综合毛利率（基数=实付）
        const gross = r.salesTotal - r.deliveryTotal - r.costTotal;
        const marginTotal = r.productTotal - r.costTotal;
        return {
          ...r,
          marginTotal,
          gross,
          marginRawRate: r.productTotal
            ? Math.round((marginTotal / r.productTotal) * 10000)
            : 0,
          marginRate: r.salesTotal
            ? Math.round((gross / r.salesTotal) * 10000)
            : 0,
        };
      })
      .sort((a, b) =>
        a.date < b.date
          ? 1
          : a.date > b.date
            ? -1
            : a.campusName.localeCompare(b.campusName, 'zh'),
      );
    const tSales = rows.reduce((s, r) => s + r.salesTotal, 0);
    const tCost = rows.reduce((s, r) => s + r.costTotal, 0);
    const tDelivery = rows.reduce((s, r) => s + r.deliveryTotal, 0);
    // IKRSIX #84b：优惠合计（totals 项，行合计与跨校区一致）
    const tDiscount = rows.reduce((s, r) => s + r.discountTotal, 0);
    const tRefunded = rows.reduce((s, r) => s + r.refundedTotal, 0);
    const tGross = tSales - tDelivery - tCost;
    const tMargin = rows.reduce((s, r) => s + r.marginTotal, 0);
    // IKISZ2+：合计毛利率按合计金额重算（非行均值），productTotal 随 rows 带出
    const tProduct = rows.reduce((s, r) => s + (r.productTotal ?? 0), 0);
    // IKKRMY：无 cost.read 输出零成本口径（costTotal/毛利额/毛利率全剔除）
    if (opts.costRead === false)
      return trimReportCost({
        totals: {
          orders: rows.reduce((s, r) => s + r.orders, 0),
          salesTotal: tSales,
          costTotal: tCost,
          productTotal: tProduct,
          marginTotal: tMargin,
          gross: tGross,
          // IKRSIX #84b：优惠合计非成本口径，cost.read 关闭也照常下发
          discountTotal: tDiscount,
          // 配送费合计（道哥 2026-11-02 补漏）：行级算了 totals 漏带，前端恒「—」
          deliveryTotal: tDelivery,
          refundedTotal: tRefunded,
          marginRawRate: tProduct
            ? Math.round((tMargin / tProduct) * 10000)
            : 0,
          marginRate: tSales ? Math.round((tGross / tSales) * 10000) : 0,
        },
        rows,
      });
    return {
      totals: {
        orders: rows.reduce((s, r) => s + r.orders, 0),
        salesTotal: tSales,
        costTotal: tCost,
        productTotal: tProduct,
        marginTotal: tMargin,
        gross: tGross,
        // IKRSIX #84b：优惠合计（订单 discount 字段合计）
        discountTotal: tDiscount,
        // 配送费合计（道哥 2026-11-02 补漏）：行级算了 totals 漏带，前端恒「—」
        deliveryTotal: tDelivery,
        refundedTotal: tRefunded,
        marginRawRate: tProduct ? Math.round((tMargin / tProduct) * 10000) : 0,
        marginRate: tSales ? Math.round((tGross / tSales) * 10000) : 0,
      },
      rows,
    };
  }

  // ==================== 营销作战地图（IKFOQ3）：寝室级下单覆盖 ====================
  // 口径（2026-09-17 道哥拍板）：🟢 paidAt 非空即算已下单（付过钱=被触达，含退款/
  // 履约中）；🟡 有注册用户（Address buildingId+roomNo 二元匹配，roomNo 全楼唯一）
  // 但无订单；⚪ 均无=未开发。实时聚合不建跑批表。
  private async battleMapBuildingChecked(campusId: string, buildingId: string) {
    const building = await this.db.building.findUnique({
      where: { id: buildingId },
    });
    // 防串校区：校区级恒本校区；空串=平台全校区视角放行（IKISDN 页内选校区）
    if (!building || (campusId && building.campusId !== campusId))
      throw new NotFoundException('楼栋不存在');
    return building;
  }

  async battleMapBuilding(campusId: string, buildingId: string) {
    const building = await this.battleMapBuildingChecked(campusId, buildingId);
    const rooms = await this.db.room.findMany({
      where: { buildingId },
      orderBy: [{ floor: 'asc' }, { roomNo: 'asc' }],
      select: { id: true, floor: true, roomNo: true },
    });
    // 已支付订单按房号聚合（address Json 的 buildingId+room 二元匹配）
    const orders = await this.db.order.findMany({
      where: {
        paidAt: { not: null },
        address: { path: ['buildingId'], equals: buildingId },
      },
      select: { address: true },
    });
    const ordersByRoom = new Map<string, number>();
    for (const o of orders) {
      const room = (o.address as { room?: string } | null)?.room ?? '';
      ordersByRoom.set(room, (ordersByRoom.get(room) ?? 0) + 1);
    }
    // 注册用户按房号聚合（去重：一人多地址同寝室只算一次）
    const addrs = await this.db.address.findMany({
      where: { buildingId },
      select: { room: true, userId: true },
    });
    const usersByRoom = new Map<string, Set<string>>();
    for (const a of addrs) {
      const set = usersByRoom.get(a.room) ?? new Set<string>();
      set.add(a.userId);
      usersByRoom.set(a.room, set);
    }
    // 按楼层组装：格子三色 + 汇总
    const floorMap = new Map<
      number,
      {
        floor: number;
        total: number;
        ordered: number;
        registered: number;
        fresh: number;
        rooms: Array<{
          roomId: string;
          roomNo: string;
          status: 'ordered' | 'registered' | 'fresh';
          userCount: number;
          orderCount: number;
        }>;
      }
    >();
    for (const r of rooms) {
      const f = floorMap.get(r.floor) ?? {
        floor: r.floor,
        total: 0,
        ordered: 0,
        registered: 0,
        fresh: 0,
        rooms: [],
      };
      f.total += 1;
      const userCount = usersByRoom.get(r.roomNo)?.size ?? 0;
      const orderCount = ordersByRoom.get(r.roomNo) ?? 0;
      const status =
        orderCount > 0 ? 'ordered' : userCount > 0 ? 'registered' : 'fresh';
      if (status === 'ordered') f.ordered += 1;
      else if (status === 'registered') f.registered += 1;
      else f.fresh += 1;
      f.rooms.push({
        roomId: r.id,
        roomNo: r.roomNo,
        status,
        userCount,
        orderCount,
      });
      floorMap.set(r.floor, f);
    }
    return {
      building: { id: building.id, name: building.name },
      floors: [...floorMap.values()].map((f) => ({
        ...f,
        coverageRate: f.total ? Math.round((f.ordered / f.total) * 10000) : 0,
      })),
    };
  }

  async battleMapRoom(campusId: string, roomId: string) {
    const room = await this.db.room.findUnique({ where: { id: roomId } });
    if (!room) throw new NotFoundException('寝室不存在');
    await this.battleMapBuildingChecked(campusId, room.buildingId);
    // 寝室注册用户（Address 归属去重）
    const addrs = await this.db.address.findMany({
      where: { buildingId: room.buildingId, room: room.roomNo },
      select: { userId: true },
    });
    const userIds = [...new Set(addrs.map((a) => a.userId))];
    const users = userIds.length
      ? await this.db.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, nickname: true, phone: true, createdAt: true },
          orderBy: { createdAt: 'asc' },
        })
      : [];
    // 每人已支付订单统计：累计 + 近 30 天（高频=近 30 天 ≥3）
    const since = new Date(Date.now() - 30 * 86400 * 1000);
    const [totalByUser, recentByUser, roomOrders] = await Promise.all([
      this.db.order.groupBy({
        by: ['userId'],
        where: { userId: { in: userIds }, paidAt: { not: null } },
        _count: { _all: true },
        _sum: { payableAmount: true },
      }),
      this.db.order.groupBy({
        by: ['userId'],
        where: { userId: { in: userIds }, paidAt: { gte: since, not: null } },
        _count: { _all: true },
      }),
      // 该寝室的已支付订单数（按订单地址 buildingId+room 匹配，与格子绿态同口径；
      // Json filter 不支持字段内 AND，顶层 AND 组合两个 Json 条件）
      this.db.order.count({
        where: {
          paidAt: { not: null },
          AND: [
            { address: { path: ['buildingId'], equals: room.buildingId } },
            { address: { path: ['room'], equals: room.roomNo } },
          ],
        },
      }),
    ]);
    const totalMap = new Map(totalByUser.map((x) => [x.userId, x]));
    const recentMap = new Map(
      recentByUser.map((x) => [x.userId, x._count._all]),
    );
    return {
      room: { id: room.id, roomNo: room.roomNo, floor: room.floor },
      orderCount: roomOrders,
      users: users.map((u) => {
        const total = totalMap.get(u.id);
        const recent = recentMap.get(u.id) ?? 0;
        return {
          userId: u.id,
          nickname: u.nickname,
          // 手机号明文（道哥 2026-11-01：后台不脱敏）
          phone: u.phone ?? '',
          registeredAt: u.createdAt.toISOString(),
          orderCount: total?._count._all ?? 0,
          totalAmount: total?._sum.payableAmount ?? 0,
          recentCount: recent,
          highFrequency: recent >= 3,
        };
      }),
    };
  }

  /**
   * 营销地图（IKD6FI）：楼栋 × 楼层 × 寝室的下单聚合（近 N 天已支付订单，
   * 地址取订单 Json 快照）。格子以 Room 表寝室为底（未下单寝室补零），
   * 快照寝室（legacy 手填）额外并入。
   */
  async marketingMap(buildingId: string, campusId: string, days = 30) {
    const building = await this.db.building.findFirst({
      where: { id: buildingId, campusId },
    });
    if (!building) throw new NotFoundException('楼栋不存在');
    const since = new Date(Date.now() - Math.max(1, days) * 86_400_000);
    const [orders, rooms] = await Promise.all([
      this.db.order.findMany({
        where: { campusId, paidAt: { not: null }, createdAt: { gte: since } },
        select: { address: true, payableAmount: true, userId: true },
      }),
      this.db.room.findMany({
        where: { buildingId },
        select: { floor: true, roomNo: true },
        orderBy: [{ floor: 'asc' }, { roomNo: 'asc' }],
      }),
    ]);
    type Cell = {
      floor: number;
      room: string;
      orders: number;
      amount: number;
      users: Set<string>;
    };
    const cells = new Map<string, Cell>();
    const ensure = (floor: number, room: string) => {
      const key = `${floor}-${room}`;
      let cell = cells.get(key);
      if (!cell) {
        cell = { floor, room, orders: 0, amount: 0, users: new Set() };
        cells.set(key, cell);
      }
      return cell;
    };
    for (const r of rooms) ensure(r.floor, r.roomNo);
    for (const o of orders) {
      const a = o.address as {
        buildingId?: string;
        buildingName?: string;
        floor?: number;
        room?: string;
      };
      if (!a?.floor || !a.room) continue;
      // 快照匹配：buildingId 优先，legacy 手填地址按楼栋名兜底
      if (a.buildingId !== buildingId && a.buildingName !== building.name)
        continue;
      const cell = ensure(a.floor, a.room);
      cell.orders += 1;
      cell.amount += o.payableAmount;
      cell.users.add(o.userId);
    }
    const floorMap = new Map<number, Cell[]>();
    for (const cell of cells.values()) {
      const list = floorMap.get(cell.floor) ?? [];
      list.push(cell);
      floorMap.set(cell.floor, list);
    }
    const floors = [...floorMap.entries()]
      .sort((x, y) => x[0] - y[0])
      .map(([floor, list]) => {
        const sorted = list.sort((a, b) =>
          a.room.localeCompare(b.room, 'zh-Hans-CN', { numeric: true }),
        );
        return {
          floor,
          orders: sorted.reduce((s, x) => s + x.orders, 0),
          amount: sorted.reduce((s, x) => s + x.amount, 0),
          rooms: sorted.map((x) => ({
            room: x.room,
            orders: x.orders,
            amount: x.amount,
            users: x.users.size,
          })),
        };
      });
    return {
      building: { id: building.id, name: building.name },
      days: Math.max(1, days),
      totals: {
        orders: floors.reduce((s, f) => s + f.orders, 0),
        amount: floors.reduce((s, f) => s + f.amount, 0),
      },
      floors,
    };
  }
}
