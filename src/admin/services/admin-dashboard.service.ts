import { jsonRecord, jsonStr } from '../../common/order-types';
import { perRetailUnitCostFen } from '../../common/product-units';
import { beijingDate, requireBeijingDateRange } from '../../common/time';
import {
  AdminSharedContext,
  AUDIT_ACTION_TEXTS,
  trimReportCost,
} from './admin-shared';

export class AdminDashboardService {
  /** 履约超时阈值：支付后 90 分钟仍未送达视为超时（MVP 口径，正式 SLA 见规则快照 IK8W5L）。 */
  private static readonly FULFILLMENT_TIMEOUT_MS = 90 * 60 * 1000;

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

  /**
   * 跨校区汇总看板（IKAJSL 总部工作台）：每校区今日营业概览 + 总部合计。
   * 口径：营业额/订单 = 今日支付的有效单；新用户 = 今日注册；异常 = 状态
   * exception 的未结单（不限当日，代表当前待处理）。轻量 groupBy，不复用
   * 单校区 dashboard 的重查询。
   */
  private async hqDashboard(organizationId?: string) {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    // 组织级汇总必须先解析本组织校区集合，随后所有聚合查询都用同一集合
    // 收口，不能先查全平台再在内存中过滤，否则既浪费资源也容易泄漏汇总值。
    const campuses = await this.db.campus.findMany({
      where: {
        status: { not: 'official' },
        ...(organizationId ? { organizationId } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
    const campusIds = campuses.map((campus) => campus.id);
    const campusWhere = organizationId ? { campusId: { in: campusIds } } : {};
    const [
      paidAgg,
      userAgg,
      exceptionAgg,
      buildingAgg,
      profitRows,
      refundRows,
    ] = await Promise.all([
      this.db.order.groupBy({
        by: ['campusId'],
        where: {
          ...campusWhere,
          paidAt: { gte: startOfToday },
          status: { notIn: ['pending-payment', 'cancelled'] },
        },
        _count: { _all: true },
        _sum: { payableAmount: true },
      }),
      this.db.user.groupBy({
        by: ['campusId'],
        where: { ...campusWhere, createdAt: { gte: startOfToday } },
        _count: { _all: true },
      }),
      this.db.order.groupBy({
        by: ['campusId'],
        where: { ...campusWhere, status: 'exception' },
        _count: { _all: true },
      }),
      this.db.building.groupBy({
        by: ['campusId'],
        where: campusWhere,
        _count: { _all: true },
      }),
      // 校区概览毛利（2026-09-18 道哥）：口径与校区经营日报一致——
      // 综合毛利=实付−配送费 − 行级 unitWholesaleCost 快照×数量（IKJ92S：
      // 配送费交付配送员属配送成本，不进毛利；快照前历史单按 0 成本计）；
      // IKISZ2 增毛利（未扣券）=商品金额 − 同口径成本
      this.db.order.findMany({
        where: {
          ...campusWhere,
          paidAt: { gte: startOfToday },
          status: { notIn: ['pending-payment', 'cancelled'] },
        },
        select: {
          campusId: true,
          payableAmount: true,
          productAmount: true,
          deliveryFee: true,
          discount: true,
          items: true,
        },
      }),
      this.db.refund.findMany({
        where: {
          status: 'refunded',
          refundedAt: { gte: startOfToday },
          order: campusWhere,
        },
        select: {
          amount: true,
          order: { select: { campusId: true } },
        },
      }),
    ]);
    const paidByCampus = new Map(paidAgg.map((r) => [r.campusId, r]));
    const usersByCampus = new Map(
      userAgg.map((r) => [r.campusId, r._count._all]),
    );
    const exceptionByCampus = new Map(
      exceptionAgg.map((r) => [r.campusId, r._count._all]),
    );
    const buildingsByCampus = new Map(
      buildingAgg.map((r) => [r.campusId, r._count._all]),
    );
    const profitByCampus = new Map<string, number>();
    const marginByCampus = new Map<string, number>();
    const couponByCampus = new Map<string, number>();
    const refundsByCampus = new Map<string, number>();
    for (const refund of refundRows)
      refundsByCampus.set(
        refund.order.campusId,
        (refundsByCampus.get(refund.order.campusId) ?? 0) + refund.amount,
      );
    for (const o of profitRows) {
      const lines =
        (o.items as unknown as Array<{
          quantity: number;
          product?: { unitGrossCost?: number; unitWholesaleCost?: number };
        }>) ?? [];
      const cost = lines.reduce(
        (sum, line) =>
          sum +
          line.quantity *
            (line.product?.unitGrossCost ??
              line.product?.unitWholesaleCost ??
              0),
        0,
      );
      profitByCampus.set(
        o.campusId,
        (profitByCampus.get(o.campusId) ?? 0) +
          (o.payableAmount - o.deliveryFee - cost),
      );
      marginByCampus.set(
        o.campusId,
        (marginByCampus.get(o.campusId) ?? 0) + (o.productAmount - cost),
      );
      couponByCampus.set(
        o.campusId,
        (couponByCampus.get(o.campusId) ?? 0) + o.discount,
      );
    }
    const campusRows = campuses.map((c) => {
      const paid = paidByCampus.get(c.id);
      const refunded = refundsByCampus.get(c.id) ?? 0;
      return {
        campusId: c.id,
        name: c.name,
        shortName: c.shortName,
        status: c.status,
        buildings: buildingsByCampus.get(c.id) ?? 0,
        revenue: this.num(paid?._sum.payableAmount ?? 0) - refunded,
        refundedAmount: refunded,
        // IKISZ2 双口径：margin=毛利（未扣券） / profit=综合毛利（实付−成本）
        margin: this.num(marginByCampus.get(c.id) ?? 0) - refunded,
        // 今日优惠券消耗（订单优惠抵扣，IKJ9YP）
        coupon: this.num(couponByCampus.get(c.id) ?? 0),
        profit: this.num(profitByCampus.get(c.id) ?? 0) - refunded,
        orders: paid?._count._all ?? 0,
        newUsers: usersByCampus.get(c.id) ?? 0,
        exceptions: exceptionByCampus.get(c.id) ?? 0,
      };
    });
    return {
      campusRows,
      kpis: {
        revenue: campusRows.reduce((sum, r) => sum + r.revenue, 0),
        refundedAmount: campusRows.reduce(
          (sum, r) => sum + r.refundedAmount,
          0,
        ),
        margin: campusRows.reduce((sum, r) => sum + r.margin, 0),
        coupon: campusRows.reduce((sum, r) => sum + r.coupon, 0),
        profit: campusRows.reduce((sum, r) => sum + r.profit, 0),
        orders: campusRows.reduce((sum, r) => sum + r.orders, 0),
        newUsers: campusRows.reduce((sum, r) => sum + r.newUsers, 0),
        exceptions: campusRows.reduce((sum, r) => sum + r.exceptions, 0),
        campuses: campusRows.length,
      },
      caliber: {
        revenue: '全部校区今日实付减今日实际退款金额后的净额（分）',
        refundedAmount:
          '全部校区今日确认成功的 Refund.amount 实际退款金额合计（分）',
        margin:
          '全部校区今日支付的有效单毛利合计（商品金额−行级批发成本快照，未扣券，分）',
        coupon:
          '全部校区今日支付的有效单优惠券抵扣合计（订单 discount 字段，分）',
        profit:
          '全部校区今日净综合毛利（实付−当日实际退款−配送费−行级批发成本快照，分）',
        orders: '全部校区今日支付的有效单合计',
        newUsers: '全部校区今日新增用户',
        exceptions: '状态为异常的未结订单（不限当日）',
      },
    };
  }

  async dashboard(campusId: string, costRead = true, organizationId?: string) {
    // IKAJSL：总部账号 campusId 空 → 跨校区汇总；带 ?campus= 可看单校区明细
    // IKKRMY：总部汇总含校区毛利/综合毛利，无 cost.read 时裁剪（单校区看板
    // 无成本字段，天然干净）
    if (!campusId) {
      const report = await this.hqDashboard(organizationId);
      return costRead ? report : trimReportCost(report);
    }
    const [
      campus,
      orders,
      buildings,
      trend,
      activities,
      staffRows,
      stageRows,
      refundsToday,
      totalRefundedAgg,
      stockRows,
      stocktakeAgg,
    ] = await Promise.all([
      this.db.campus.findFirstOrThrow({ where: { id: campusId } }),
      // 仅拉取有效订单的看板所需列（排除 pending-payment/cancelled 及大 JSON items 列）
      this.db.order.findMany({
        where: {
          campusId,
          status: { notIn: ['pending-payment', 'cancelled'] },
        },
        select: {
          id: true,
          orderNo: true,
          userId: true,
          status: true,
          createdAt: true,
          paidAt: true,
          payableAmount: true,
          deliveryFee: true,
          discount: true,
          address: true,
          package: true,
          timeline: true,
        },
      }),
      this.db.building.findMany({ where: { campusId } }),
      this.trend(campusId),
      this.activities(campusId),
      // IKAJSS 水位下钻：在职履约人员按角色计数
      this.db.staff.groupBy({
        by: ['role'],
        where: { campusId, dayDuty: true, status: { not: 'deleted' } },
        _count: { _all: true },
      }),
      // IKAJSS 水位下钻：各节点平均停留（自支付起算的分钟数；paid+picking 并入待拣货）
      this.db.$queryRaw<Array<{ node: string; minutes: number | null }>>`
          SELECT CASE
                   WHEN status IN ('paid','picking') THEN 'waitingPick'
                   -- IKRSIY #109：arrived（已到店）归入待取货节点同口径
                   WHEN status = 'arrived' THEN 'waiting-first-mile'
                   ELSE status END AS node,
                 (AVG(EXTRACT(EPOCH FROM (now() - "paidAt")) / 60))::int AS minutes
          FROM "Order"
          WHERE "campusId" = ${campusId} AND "paidAt" IS NOT NULL
            AND status IN ('paid','picking','waiting-first-mile','arrived','first-mile','waiting-handover','last-mile')
          GROUP BY 1`,
      this.db.refund.findMany({
        where: {
          status: 'refunded',
          refundedAt: { gte: new Date(new Date().setHours(0, 0, 0, 0)) },
          order: { campusId },
        },
        select: { amount: true },
      }),
      // IKRSIX #82/#116：历史总销售额的退款合计（Refund.amount 口径同多校区汇总）
      this.db.refund.aggregate({
        where: { status: 'refunded', order: { campusId } },
        _sum: { amount: true },
      }),
      // IKRSIX #82/#116：存货成本/预计销售额底表（可售=stock，库存页 availableStock
      // 同口径；lockedStock 全链路只读恒 0，不另扣减）
      this.db.product.findMany({
        where: { campusId },
        select: {
          id: true,
          price: true,
          procurementMode: true,
          wholesalePrice: true,
          localPurchasePrice: true,
          unitsPerCase: true,
          stock: true,
        },
      }),
      // IKRSIX #82/#116：库存核减流水（adjust 负向，含盘点校准与人工核减）按商品聚合
      this.db.inventoryTxn.groupBy({
        by: ['productId'],
        where: { type: 'adjust', delta: { lt: 0 }, product: { campusId } },
        _sum: { delta: true },
      }),
    ]);
    // 有效单：排除待支付/已取消，后续所有口径基于有效单计算。
    const effective = orders.filter(
      (x) => !['pending-payment', 'cancelled'].includes(x.status),
    );
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    // 今日订单口径：createdAt >= 今日 0 点的有效单。
    const todayOrders = effective.filter(
      (x) => x.createdAt.getTime() >= startOfToday.getTime(),
    );
    // 支付金额口径：paidAt 落在今日（今日支付后退款的单计入支付额，退款额单独统计）。
    const paidToday = effective.filter(
      (x) => x.paidAt && x.paidAt.getTime() >= startOfToday.getTime(),
    );
    const refundedAmountToday = refundsToday.reduce(
      (sum, refund) => sum + refund.amount,
      0,
    );
    // IKRSIX #82/#116（道哥 2026-10-30）：看板根级经营 KPI——
    // totalSales=历史总销售额（有效单排除 pending-payment/cancelled/refunded，
    // 实付合计 − Refund.amount 已退款合计）；todayDeliveryFee=今日 paidAt 有效单
    // 配送费合计；stockCost/forecastSales=存货成本/预计销售额（可售=stock，
    // 单位成本与订单行成本快照同口径）；stocktakeCost=库存核减流水数量×当前
    // 成本价估算（InventoryTxn 无成本快照，用商品当前成本口径，见字段注释）。
    const validSalesOrders = orders.filter(
      (x) => !['pending-payment', 'cancelled', 'refunded'].includes(x.status),
    );
    const totalRefunded = this.num(totalRefundedAgg._sum.amount ?? 0);
    const unitCost = (p: (typeof stockRows)[number]) =>
      p.procurementMode === 'LOCAL'
        ? (p.localPurchasePrice ?? 0)
        : p.procurementMode === 'HQ'
          ? p.wholesalePrice
          : perRetailUnitCostFen(p.wholesalePrice, p.unitsPerCase);
    const stockCost = stockRows.reduce(
      (sum, p) => sum + p.stock * unitCost(p),
      0,
    );
    const forecastSales = stockRows.reduce(
      (sum, p) => sum + p.stock * p.price,
      0,
    );
    const stockQtyByProduct = new Map(
      stocktakeAgg.map((r) => [r.productId, -this.num(r._sum.delta ?? 0)]),
    );
    const stocktakeCost = stockRows.reduce(
      (sum, p) => sum + (stockQtyByProduct.get(p.id) ?? 0) * unitCost(p),
      0,
    );
    // 送达时间优先取送达凭证时间（delivered 动作写入），历史单回退 timeline 末节点。
    const deliveredAt = (order: (typeof orders)[number]) => {
      const pkg = jsonRecord(order.package);
      const proof = jsonRecord(pkg.proof);
      const steps = Array.isArray(order.timeline)
        ? (order.timeline as Array<Record<string, unknown>>)
        : [];
      const time = jsonStr(proof.time ?? steps.at(-1)?.time);
      return time ? new Date(time) : null;
    };
    // 送达口径：delivered（已送达待确认）与 completed 都计入履约完成。
    const completed = effective.filter((x) =>
      ['delivered', 'completed'].includes(x.status),
    );
    // 准时口径：estimatedArrival 是展示文案（“预计 30-60 分钟送达”）不可机读，
    // 暂按“支付当日送达”（当日达）计算，字段语义见 caliber 说明。
    const isOnTime = (order: (typeof orders)[number]) => {
      const time = deliveredAt(order);
      return (
        !!time &&
        !!order.paidAt &&
        time.toDateString() === order.paidAt.toDateString()
      );
    };
    const onTime = completed.filter(isOnTime);
    const rate = (n: number, d: number) =>
      d ? Number(((n / d) * 100).toFixed(1)) : 0;
    // 履约超时：真实统计支付后超过阈值仍未送达（未送达单按当前时刻算进行中超时）。
    // IKAJSS：超时从计数扩为 Top5 列表（单号+超时时长），工作台可直达处理。
    const overtimes = effective.filter((x) => {
      if (!x.paidAt) return false;
      const end = deliveredAt(x)?.getTime() ?? Date.now();
      return (
        end - x.paidAt.getTime() > AdminDashboardService.FULFILLMENT_TIMEOUT_MS
      );
    });
    const timeout = overtimes.length;
    const timeoutOrders = overtimes
      .map((x) => ({
        id: x.id,
        orderNo: x.orderNo,
        overtimeMinutes: Math.round(
          ((deliveredAt(x)?.getTime() ?? Date.now()) - x.paidAt!.getTime()) /
            60000,
        ),
      }))
      .sort((a, b) => b.overtimeMinutes - a.overtimeMinutes)
      .slice(0, 5);
    // 楼栋排行：优先用 Building 表关联（address.buildingId）取规范楼栋名，
    // 关联缺失（历史快照/手填楼栋）时回退字符串聚合，保证不丢数据。
    const buildingNameById = new Map(buildings.map((b) => [b.id, b.name]));
    const buildingMap = new Map<
      string,
      {
        name: string;
        orders: number;
        revenue: number;
        completed: number;
        onTime: number;
      }
    >();
    for (const order of effective) {
      const addr = jsonRecord(order.address);
      const name =
        buildingNameById.get(jsonStr(addr.buildingId)) ??
        jsonStr(addr.buildingName, '未知楼栋');
      const item = buildingMap.get(name) ?? {
        name,
        orders: 0,
        revenue: 0,
        completed: 0,
        onTime: 0,
      };
      item.orders += 1;
      item.revenue += this.num(order.payableAmount);
      if (['delivered', 'completed'].includes(order.status)) {
        item.completed += 1;
        if (isOnTime(order)) item.onTime += 1;
      }
      buildingMap.set(name, item);
    }
    // IKAJSS 水位下钻数据：作业人数按节点角色（骑手接 waiting-first-mile/first-mile，
    // 楼长接 waiting-handover/last-mile；仓库出库是后台账号不在 Staff 表，记 0）。
    const staffByRole = new Map(staffRows.map((r) => [r.role, r._count._all]));
    const riders =
      (staffByRole.get('fulltime-rider') ?? 0) +
      (staffByRole.get('parttime-rider') ?? 0);
    const managers = staffByRole.get('building-manager') ?? 0;
    const minutesByNode = new Map(
      stageRows.map((r) => [r.node, Number(r.minutes) || 0]),
    );
    const detail = (
      staff: number,
      node?: string,
    ): { staff: number; avgMinutes: number | null } => ({
      staff,
      avgMinutes: node ? (minutesByNode.get(node) ?? null) : null,
    });
    return {
      campus,
      updatedAt: new Date().toISOString(),
      kpis: {
        // 金额单位:分——整数求和，无浮点误差（IK8W5K）。
        revenue:
          paidToday.reduce((s, x) => s + this.num(x.payableAmount), 0) -
          refundedAmountToday,
        // 与多校区汇总同口径：今日已支付有效单的订单优惠抵扣合计。
        coupon: paidToday.reduce((s, x) => s + this.num(x.discount), 0),
        orders: todayOrders.length,
        paidUsers: new Set(paidToday.map((x) => x.userId)).size,
        newUsers: await this.db.user.count({
          where: { campusId, createdAt: { gte: startOfToday } },
        }),
        refundedAmount: refundedAmountToday,
        fulfillmentRate: rate(completed.length, effective.length),
        exceptions: effective.filter((x) => x.status === 'exception').length,
        onTimeRate: rate(onTime.length, completed.length),
      },
      // KPI 口径说明（前端标签需按此对齐 PRD §8.4）。
      caliber: {
        revenue: '今日净支付金额：今日实付合计减去今日确认成功的实际退款金额',
        coupon:
          '今日优惠券消耗：paidAt 为今日的有效单优惠券抵扣合计（订单 discount 字段，分）',
        refundedAmount:
          '今日退款金额：refundedAt 为今日的 Refund.amount 实际金额合计',
        orders: '今日订单：createdAt >= 今日 0 点的有效单（待支付/已取消排除）',
        newUsers: '今日新用户：createdAt >= 今日 0 点',
        fulfillmentRate:
          '履约完成率：全量有效单中 delivered+completed 占比（送达即完成，确认收货为终态）',
        onTimeRate:
          '准时率：送达时间（送达凭证时间，历史单取 timeline 末节点）与支付时间同日（当日达口径）；estimatedArrival 为展示文案不可机读，结构化后切换真实 SLA',
        exceptions: '状态为异常的未结订单（不限当日）',
        timeout: `履约超时：支付后超过 ${AdminDashboardService.FULFILLMENT_TIMEOUT_MS / 60000} 分钟未送达（未送达单按当前时刻计）`,
        waitingHandover:
          'status=waiting-handover（骑手到楼下等待楼长交接，IK93GQ 拆分后的独立状态）',
        lastMile: 'status=last-mile（楼长送往寝室途中）',
        // IKRSIX #82/#116：根级经营 KPI 口径说明（与字段一一对应）
        totalSales:
          '历史总销售额：全部有效订单（排除 pending-payment/cancelled/refunded）实付合计 − 已退款合计（Refund.amount，分）',
        todayDeliveryFee:
          '今日配送费：paidAt 为今日的有效单 deliveryFee 合计（分）',
        stockCost:
          '存货成本：可售库存（stock）× 商品当前每零售单位成本（与订单行成本快照同口径：LOCAL=本地进货价/HQ=批发价/历史=批发价按含量折算）；无 cost.read 恒 0',
        stocktakeCost:
          '盘点成本：库存核减流水（InventoryTxn adjust 负向，含盘点校准与人工核减）数量 × 商品当前成本价估算（流水无成本快照，估算口径同 stockCost）；无 cost.read 恒 0',
        forecastSales:
          '预计销售额：可售库存（stock）× 商品售价（price）合计（分）',
      },
      trend,
      activities,
      fulfillment: {
        // IKAJSS：待拣货口径对齐订单 Tab「待出库」= paid+picking（v1 出库一步制）
        waitingPick: effective.filter((x) =>
          ['paid', 'picking'].includes(x.status),
        ).length,
        // IKRSIY #109：arrived（已到店待出发）按「已接单待取货」同类并入
        waitingFirstMile: effective.filter((x) =>
          ['waiting-first-mile', 'arrived'].includes(x.status),
        ).length,
        firstMile: effective.filter((x) => x.status === 'first-mile').length,
        waitingHandover: effective.filter(
          (x) => x.status === 'waiting-handover',
        ).length,
        lastMile: effective.filter((x) => x.status === 'last-mile').length,
        delivered: effective.filter((x) => x.status === 'delivered').length,
        timeout,
      },
      // IKAJSS 水位下钻：作业人数 + 平均停留分钟（自支付起算，见 dashboard 头部说明）
      fulfillmentDetail: {
        waitingPick: detail(0, 'waitingPick'),
        waitingFirstMile: detail(riders, 'waiting-first-mile'),
        firstMile: detail(riders, 'first-mile'),
        waitingHandover: detail(managers, 'waiting-handover'),
        lastMile: detail(managers, 'last-mile'),
        delivered: detail(managers),
        timeout: detail(riders + managers),
      },
      timeoutOrders,
      // IKRSIX #82/#116/#81b：看板根级新增经营 KPI（单校区视角；总部汇总分支
      // 不下发——存货维度无跨校区口径）。stockCost/stocktakeCost 属成本口径，
      // 无 cost.read 一律置 0（同 IKKRMY 输出层裁剪精神，键位保留给前端）。
      totalSales:
        validSalesOrders.reduce((s, x) => s + this.num(x.payableAmount), 0) -
        totalRefunded,
      todayDeliveryFee: paidToday.reduce(
        (s, x) => s + this.num(x.deliveryFee),
        0,
      ),
      stockCost: costRead ? stockCost : 0,
      stocktakeCost: costRead ? stocktakeCost : 0,
      forecastSales,
      // IKRSJ0 #81：道哥拍板排行改前 10（原 5 条），「完整数据」跳楼栋经营榜新页
      hotBuildings: [...buildingMap.values()]
        .sort((a, b) => b.orders - a.orders)
        .slice(0, 10)
        .map((item) => ({
          name: item.name,
          orders: item.orders,
          revenue: item.revenue,
          completionRate: rate(item.completed, item.orders),
          onTimeRate: rate(item.onTime, item.completed),
        })),
    };
  }

  /**
   * 楼栋经营榜（IKRSJ0 #81b/#116，道哥 2026-10-30）：Dashboard 排行「完整数据」
   * 落地页——时间段内全部楼栋（不截断），orders=有效订单数（排除
   * pending-payment/cancelled），salesTotal=实付合计 − 已退款合计，按
   * salesTotal 降序。楼栋归属按订单 address JSON 的 buildingId/buildingName，
   * 与 dashboard hotBuildings 同一解析口径（buildingId 缺失的历史单按楼栋名
   * 兜底成组）。start/end 为北京时间自然日（YYYY-MM-DD），缺省本月。
   */
  async buildingRank(start?: string, end?: string, campusId?: string) {
    const today = beijingDate();
    const { startAt, endAt } = requireBeijingDateRange(
      start,
      end,
      `${today.slice(0, 7)}-01`,
      today,
    );
    const orders = await this.db.order.findMany({
      where: {
        status: { notIn: ['pending-payment', 'cancelled'] },
        paidAt: { gte: startAt, lte: endAt },
        ...(campusId ? { campusId } : {}),
      },
      select: {
        address: true,
        payableAmount: true,
        refunds: { where: { status: 'refunded' }, select: { amount: true } },
      },
    });
    const map = new Map<
      string,
      {
        buildingId: string;
        buildingName: string;
        orders: number;
        sales: number;
      }
    >();
    for (const o of orders) {
      const addr = o.address as {
        buildingId?: string;
        buildingName?: string;
      } | null;
      const buildingId = String(addr?.buildingId ?? '');
      const buildingName = String(addr?.buildingName ?? '未知楼栋');
      const key = buildingId || buildingName;
      const cur = map.get(key) ?? {
        buildingId,
        buildingName,
        orders: 0,
        sales: 0,
      };
      cur.orders += 1;
      // 净额口径同校区日报 IKLEDG：实付 − Refund.amount（不用订单状态推断）
      cur.sales +=
        this.num(o.payableAmount) -
        o.refunds.reduce((sum, r) => sum + r.amount, 0);
      map.set(key, cur);
    }
    return {
      items: [...map.values()]
        .map((x) => ({
          buildingId: x.buildingId,
          buildingName: x.buildingName,
          orders: x.orders,
          salesTotal: x.sales,
        }))
        .sort((a, b) => b.salesTotal - a.salesTotal),
    };
  }

  /** 近 7 日订单/支付金额/新用户聚合（数据库分组，缺数据日期补零，按校园过滤）。 */
  private async trend(campusId: string) {
    const since = new Date();
    since.setHours(0, 0, 0, 0);
    since.setDate(since.getDate() - 6);
    const [orderRows, userRows] = await Promise.all([
      this.db.$queryRaw<
        Array<{ day: Date; orders: number; paidAmount: number | string }>
      >`
        SELECT "createdAt"::date AS day,
               COUNT(*)::int AS orders,
               COALESCE(SUM(CASE WHEN status NOT IN ('pending-payment', 'cancelled')
                            THEN "payableAmount" ELSE 0 END), 0) AS "paidAmount"
        FROM "Order"
        WHERE "createdAt" >= ${since} AND "campusId" = ${campusId}
        GROUP BY 1`,
      this.db.$queryRaw<Array<{ day: Date; newUsers: number }>>`
        SELECT "createdAt"::date AS day, COUNT(*)::int AS "newUsers"
        FROM "User"
        WHERE "createdAt" >= ${since} AND "campusId" = ${campusId}
        GROUP BY 1`,
    ]);
    const key = (d: Date) =>
      `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const byDay = new Map(
      orderRows.map((row) => [
        key(row.day),
        { orders: row.orders, paidAmount: Number(row.paidAmount) },
      ]),
    );
    const usersByDay = new Map(
      userRows.map((row) => [key(row.day), row.newUsers]),
    );
    return Array.from({ length: 7 }, (_, i) => {
      const day = new Date(since);
      day.setDate(since.getDate() + i);
      const bucket = byDay.get(key(day));
      return {
        date: key(day),
        orders: bucket?.orders ?? 0,
        paidAmount: bucket?.paidAmount ?? 0,
        newUsers: usersByDay.get(key(day)) ?? 0,
      };
    });
  }

  /** 最近订单事件 + 审计日志合并的活动流（取前 8 条，按校园过滤）。 */
  private async activities(campusId: string) {
    const [orders, audits] = await Promise.all([
      this.db.order.findMany({
        where: { campusId },
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: { createdAt: true, orderNo: true, statusText: true },
      }),
      this.db.auditLog.findMany({
        where: { campusId },
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: {
          createdAt: true,
          operator: true,
          action: true,
          entityType: true,
        },
      }),
    ]);
    // IKB5P8：审计事件人话化（操作人昵称 + 中文动作，未知代码不外露）
    const names = await this.operatorNames(audits.map((x) => x.operator));
    return [
      ...orders.map((x) => ({
        time: x.createdAt.toISOString(),
        text: `订单 ${x.orderNo} · ${x.statusText}`,
        type: 'order',
        // IKAJSS：动态流直达路由用（前端按 entityType 跳对应处理页）
        entityType: 'order',
        orderNo: x.orderNo,
      })),
      ...audits.map((x) => ({
        time: x.createdAt.toISOString(),
        text: `${names.get(x.operator) ?? '系统'} · ${AUDIT_ACTION_TEXTS[x.action] ?? '后台操作'}`,
        type: 'audit',
        entityType: x.entityType,
      })),
    ]
      .sort((a, b) => b.time.localeCompare(a.time))
      .slice(0, 8);
  }
}
