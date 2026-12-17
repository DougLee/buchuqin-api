import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { isFormalManagerRole } from '../auth/staff-roles';
import { campusOrganizationId } from '../common/organization';
import { nightOpeningAllowed } from './night-opening.service';
import { nightAccess, hasCampusNightHistory } from '../common/night-access';
import { NightOrderService } from './night-order.service';
import {
  inNightWindow,
  nextDepositTier,
  depositTierPreview,
} from './night.helpers';
import { NightStockOrderDto, NightDeliverDto } from './night.dto';
import { NightInventoryService } from './night-inventory.service';
import { parsePagination } from '../common/pagination';
import { NightReportingService } from './night-reporting.service';

/**
 * 楼长端夜宵服务（IKSW1F /night-rider/*）：押金缴纳、备货下单（押金额度
 * 校验）、营业管理（互斥校验）、商品上下架、接单配送、收入明细。
 * 全部以「本人绑定的夜宵店」为唯一数据边界（store.managerStaffId=staffId）。
 */
@Injectable()
export class NightRiderService {
  constructor(
    private readonly db: PrismaService,
    private readonly orders: NightOrderService,
    private readonly inventory: NightInventoryService = new NightInventoryService(
      db,
    ),
  ) {}

  /** 所有履约员工均可查询；时间和资格由服务端裁决。 */
  async businessContext(staffId: string) {
    const staff = await this.db.staff.findUnique({
      where: { id: staffId },
      include: { campus: true },
    });
    if (!staff || staff.status === 'deleted')
      throw new NotFoundException('员工不存在');
    const campus = staff.campus;
    const enabled = (await nightAccess(this.db, campus.id)).enabled;
    const dayClosed =
      campus.manualClosed || inNightWindow(campus.closeStart, campus.closeEnd);
    const store = isFormalManagerRole(staff.role)
      ? await this.db.nightStore.findFirst({
          where: { managerStaffId: staffId, campusId: staff.campusId },
        })
      : null;
    const nightWindow = store
      ? await nightOpeningAllowed(this.db, store, campus)
      : false;
    const hasNightHistory =
      !!store &&
      !enabled &&
      (await hasCampusNightHistory(this.db, campus.id, staff.id));
    const dayDuty =
      staff.role !== 'building-manager' || staff.dayDuty !== false;
    const canManageNightStore =
      enabled && staff.role === 'building-manager' && Boolean(store);
    const useNightWorkspace =
      canManageNightStore &&
      (!dayDuty || (store?.status === 'open' && nightWindow));
    return {
      staffId: staff.id,
      staffRole: staff.role,
      campusId: staff.campusId,
      buildingId: staff.buildingId,
      nightStoreId: store?.id ?? null,
      dayDuty,
      canManageNightStore,
      canSwitchWorkspace: dayDuty && canManageNightStore,
      nightEnabled: enabled,
      hasNightHistory,
      mode: useNightWorkspace
        ? 'night'
        : dayDuty && !dayClosed
          ? 'day'
          : 'rest',
      hasNightStore: Boolean(store),
      campusName: campus.name,
      nightStartAt: enabled ? campus.nightStartAt : null,
      nightEndAt: enabled ? campus.nightEndAt : null,
      reason: !dayClosed
        ? ''
        : !enabled
          ? '当前已休息'
          : !store
            ? '当前已休息，暂无夜宵经营资格'
            : '尚未进入夜宵营业时间',
    };
  }

  /** 校区押金档位（分）：Campus.nightDeposit（IKWLHZ，默认 500 元）。 */
  private async campusDepositTier(campusId: string): Promise<number> {
    const campus = await this.db.campus.findUniqueOrThrow({
      where: { id: campusId },
      select: { nightDeposit: true },
    });
    return campus.nightDeposit > 0 ? campus.nightDeposit : 50000;
  }

  private async myStore(staffId: string) {
    const staff = await this.db.staff.findUnique({ where: { id: staffId } });
    if (!staff || !isFormalManagerRole(staff.role))
      throw new ForbiddenException('仅正式楼长可管理夜宵店');
    const store = await this.db.nightStore.findFirst({
      where: { managerStaffId: staffId, campusId: staff.campusId },
      include: {
        building: {
          select: { id: true, name: true, nightDeliveryThreshold: true },
        },
        campus: {
          select: {
            id: true,
            name: true,
            nightEnabled: true,
            nightStartAt: true,
            nightEndAt: true,
            nightAcceptTimeout: true,
            nightDeposit: true,
            closeStart: true,
            closeEnd: true,
            manualClosed: true,
          },
        },
      },
    });
    if (!store) throw new NotFoundException('尚未绑定夜宵店，请联系运营分配');
    return store;
  }

  /* ==================== 押金 ==================== */

  /** 押金档位：当前余额 + 下一档 + 差额（档位基数校区可配，IKWLHZ 默认 500）。 */
  async depositTiers(staffId: string) {
    const store = await this.myStore(staffId);
    const base = await this.campusDepositTier(store.campusId);
    const nextTier = nextDepositTier(store.deposit, base);
    return {
      deposit: store.deposit,
      base,
      nextTier,
      gapToNext: nextTier - store.deposit,
      // 预览后续三档（按配置档位递增）
      tiers: depositTierPreview(store.deposit, base, 3),
    };
  }

  /** 押金详情：余额 + 流水（缴纳/扣除/退还全量，时间倒序）。 */
  async depositDetail(staffId: string, page?: string, pageSize?: string) {
    const store = await this.myStore(staffId);
    const base = await this.campusDepositTier(store.campusId);
    const records = await this.inventory.depositTransactions(
      store.id,
      page,
      pageSize,
    );
    const nextTier = nextDepositTier(store.deposit, base);
    return {
      staffId,
      storeId: store.id,
      deposit: store.deposit,
      nextTier,
      gapToNext: nextTier - store.deposit,
      total: records.total,
      page: records.page,
      pageSize: records.pageSize,
      txns: records.items.map((t) => ({
        id: t.id,
        type: t.type,
        amount: t.amount,
        payOrderNo: t.payOrderNo,
        remark: t.remark,
        createdAt: t.createdAt,
      })),
    };
  }

  /** 发起押金缴纳（微信支付；复用 payments JSAPI 通道，ND 业务标记）。 */
  async initiateDepositPay(staffId: string, targetTier?: number) {
    const store = await this.myStore(staffId);
    const staff = await this.db.staff.findUniqueOrThrow({
      where: { id: staffId },
      select: { openid: true },
    });
    // 押金走履约端 openid？楼长在履约端操作——支付拉起在履约端小程序，
    // openid 必须是履约端签发的 openid。Staff.openid 即履约端绑定 openid。
    if (!staff.openid)
      throw new BadRequestException('当前账号未绑定微信，无法发起支付');
    // payer openid 属履约端 AppID（楼长在履约端小程序支付）——预下单 appid
    // 必须同源：组织登记了履约端 AppID 用之，否则 env 兜底（上线配置项：
    // 商户号须绑定履约端 AppID，否则微信报 appid/openid 不匹配）
    const payerAppId = await this.deliveryAppId(store.campusId);
    return this.orders.initiateDepositPay(
      store.id,
      store.campusId,
      staff.openid,
      payerAppId,
      targetTier,
      staffId,
    );
  }

  /** 履约端 AppID：组织行 deliveryWxAppId 优先，env WX_APPID_DELIVERY 兜底。 */
  private async deliveryAppId(campusId: string): Promise<string | undefined> {
    const organizationId = await campusOrganizationId(this.db, campusId);
    if (organizationId) {
      const org = await this.db.organization.findUnique({
        where: { id: organizationId },
        select: { deliveryWxAppId: true },
      });
      if (org?.deliveryWxAppId) return org.deliveryWxAppId;
    }
    if (organizationId && organizationId !== 'org-a') return undefined;
    return process.env.WX_APPID_DELIVERY?.trim() || undefined;
  }

  /** 押金支付结果查询兜底（回调故障时主动查微信单）。 */
  async depositPayStatus(staffId: string, outTradeNo?: string) {
    const store = await this.myStore(staffId);
    return this.orders.depositPayStatus(store.id, store.campusId, outTradeNo);
  }

  /* ==================== 备货 ==================== */

  /**
   * 商品池：本校区夜主档（Product.nightCatalog，on-sale）+ 本店楼栋行
   * （当前库存/上架状态）。楼栋行未配置的显示为「未配置」。
   */
  async stockPool(staffId: string) {
    return this.inventory.stockPool(staffId);
  }

  /**
   * 备货申请提交即预留共享仓库存和押金额度。校区审核出库后由楼长确认实收入库。
   * 少收差异转报损，审核通过后释放对应额度。
   */
  async createStockOrder(staffId: string, dto: NightStockOrderDto) {
    return this.inventory.createStockOrder(staffId, dto);
  }

  /** 备货记录列表。 */
  async stockOrders(staffId: string) {
    const store = await this.inventory.myStore(staffId);
    return this.inventory.stockOrders(store.id, staffId);
  }
  async stockOrdersPage(
    staffId: string,
    status?: string,
    page?: string,
    pageSize?: string,
  ) {
    const store = await this.inventory.myStore(staffId);
    return this.inventory.stockOrdersPage(
      store.id,
      staffId,
      status,
      page,
      pageSize,
    );
  }

  /* ==================== 营业管理 ==================== */

  async setDeliveryThreshold(
    staffId: string,
    campusId: string,
    storeId: string,
    nightDeliveryThreshold: number,
  ) {
    return this.db.$transaction(async (tx) => {
      // 与楼长换绑共用门店锁，拒绝旧工作台在交接后提交的修改。
      const store = await this.inventory.lockStore(tx, storeId, staffId);
      if (store.campusId !== campusId)
        throw new ForbiddenException('仅可设置本校区本人门店的起送价');
      const where = { id: store.buildingId, campusId };
      const select = { nightDeliveryThreshold: true };
      const previous = await tx.building.findUniqueOrThrow({ where, select });
      const updated = await tx.building.update({
        where,
        select,
        data: { nightDeliveryThreshold },
      });
      await tx.auditLog.create({
        data: {
          campusId,
          operator: staffId,
          action: 'night.store.delivery-threshold',
          entityType: 'nightStore',
          entityId: store.id,
          before: previous,
          after: updated,
        },
      });
      return updated;
    });
  }

  openStore(staffId: string) {
    return this.changeStoreStatus(staffId, 'open');
  }
  pauseStore(staffId: string) {
    return this.changeStoreStatus(staffId, 'pause');
  }
  resumeStore(staffId: string) {
    return this.changeStoreStatus(staffId, 'resume');
  }
  closeStore(staffId: string) {
    return this.changeStoreStatus(staffId, 'close');
  }

  /** 与后台停业、解绑、库存和下单共用店锁，不能用锁外旧快照覆盖新的经营限制。 */
  private async changeStoreStatus(
    staffId: string,
    action: 'open' | 'pause' | 'resume' | 'close',
  ) {
    const initial = await this.myStore(staffId);
    return this.db.$transaction(
      async (tx) => {
        const store = await this.inventory.lockStore(tx, initial.id, staffId);
        const staff = await tx.staff.findUnique({
          where: { id: staffId },
          select: { role: true, campusId: true },
        });
        if (
          !staff ||
          !isFormalManagerRole(staff.role) ||
          staff.campusId !== store.campusId
        )
          throw new ForbiddenException('仅正式楼长可管理夜宵店');
        if (store.status === 'suspended')
          throw new BadRequestException('店铺已被平台停业，请联系运营');
        if (action === 'pause' && store.status !== 'open')
          throw new BadRequestException('当前不是营业中状态');
        if (action === 'resume' && store.status !== 'paused')
          throw new BadRequestException('当前不是暂停状态');
        if (action === 'close' && store.status === 'closed')
          return { id: store.id, status: 'closed' };
        if (action === 'open' || action === 'resume') {
          if (staff.role !== 'building-manager')
            throw new BadRequestException('仅正式楼长可开始营业');
          const campus = await tx.campus.findUniqueOrThrow({
            where: { id: store.campusId },
          });
          await this.orders.assertStoreWindow(tx, store, campus);
        }
        if (action === 'open') {
          if (store.deposit <= 0)
            throw new BadRequestException('请先缴纳经营押金（首次 500 元）');
          const count = await tx.nightProduct.count({
            where: {
              storeId: store.id,
              onShelf: true,
              saleAllowed: true,
              stock: { gt: 0 },
              catalogProduct: { status: 'on-sale' },
            },
          });
          if (!count)
            throw new BadRequestException('暂无可售商品，请先备货并上架');
        }
        const status =
          action === 'close'
            ? 'closed'
            : action === 'pause'
              ? 'paused'
              : 'open';
        await tx.nightStore.update({
          where: { id: store.id },
          data: {
            status,
            ...(action === 'open' ? { openedAt: new Date() } : {}),
            ...(action === 'close' ? { closedAt: new Date() } : {}),
          },
        });
        await tx.auditLog.create({
          data: {
            campusId: store.campusId,
            operator: staffId,
            action: `night.store.${action}`,
            entityType: 'nightStore',
            entityId: store.id,
            before: { status: store.status },
            after: { status },
          },
        });
        return { id: store.id, status };
      },
      { timeout: 20000 },
    );
  }

  /** 备货页只需库存额度，与工作台、提交进货申请共用同一个计算口径。 */
  stockQuota(storeId: string) {
    return this.inventory.summary(storeId);
  }

  /** 工作台：场次/营业态/押金/待接单/今日销售额/库存货值/佣金汇总。 */
  async dashboard(staffId: string) {
    const store = await this.myStore(staffId);
    const reporting = new NightReportingService(this.db);
    const [pendingOrders, sales, quota, commissionAgg, monthly] =
      await Promise.all([
        this.db.nightOrder.count({
          where: {
            storeId: store.id,
            managerStaffId: staffId,
            status: 'pending-accept',
            OR: [
              { afterSaleStatus: null },
              { afterSaleStatus: { not: 'refund-processing' } },
            ],
          },
        }),
        reporting.sales(store.id, store.campus),
        this.inventory.summary(store.id),
        this.db.nightCommissionTxn.groupBy({
          by: ['type', 'status'],
          where: { managerStaffId: staffId },
          _sum: { amount: true },
        }),
        reporting.income(staffId, store.campus),
      ]);
    const commission = { estimated: 0, pending: 0, settled: 0 };
    const deliveryFee = { estimated: 0, pending: 0, settled: 0 };
    for (const row of commissionAgg) {
      const bucket = row.type === 'commission' ? commission : deliveryFee;
      if (row.status === 'estimated') bucket.estimated += row._sum.amount ?? 0;
      if (row.status === 'pending') bucket.pending += row._sum.amount ?? 0;
      if (row.status === 'settled') bucket.settled += row._sum.amount ?? 0;
    }
    const c = store.campus;
    return {
      store: {
        id: store.id,
        status: store.status,
        buildingName: store.building.name,
        nightDeliveryThreshold: store.building.nightDeliveryThreshold,
        commissionRate: store.commissionRate,
      },
      campus: {
        nightEnabled: c.nightEnabled,
        nightStartAt: c.nightStartAt,
        nightEndAt: c.nightEndAt,
      },
      inWindow: inNightWindow(c.nightStartAt, c.nightEndAt),
      gapToNextTier:
        nextDepositTier(store.deposit, c.nightDeposit || 50000) - store.deposit,
      pendingOrders,
      ...sales,
      todayIncome: monthly.days
        .filter((d) => d.day === sales.businessDate)
        .reduce((sum, d) => sum + d.commission + d.deliveryFee, 0),
      monthIncome:
        monthly.summary.commission.pending +
        monthly.summary.commission.settled +
        monthly.summary.deliveryFee.pending +
        monthly.summary.deliveryFee.settled,
      ...quota,
      // 楼长侧透明化（V1.5 修订项 2）：佣金/配送费两列分账
      commission,
      deliveryFee,
    };
  }

  /* ==================== 商品 ==================== */

  /** 本店商品列表（含库存/上下架/停售状态）。 */
  async myProducts(staffId: string) {
    return this.inventory.products(staffId);
  }

  /**
   * 上下架切换（楼长选择）：恢复上架实时校验——主档在售 + 后台未停售
   * （PRD B19：楼长不能绕过后台停售）；下架不影响库存与既有订单。
   */
  async toggleShelf(staffId: string, nightProductId: string, onShelf: boolean) {
    const store = await this.myStore(staffId);
    const product = await this.db.nightProduct.findFirst({
      where: { id: nightProductId, storeId: store.id },
      include: { catalogProduct: { select: { status: true, name: true } } },
    });
    if (!product) throw new NotFoundException('商品不存在');
    if (onShelf) {
      if (!product.saleAllowed)
        throw new BadRequestException('商品已被后台停售，暂不能上架');
      if (product.stock <= 0)
        throw new BadRequestException('暂无库存，请先进货');
      if (product.catalogProduct.status !== 'on-sale')
        throw new BadRequestException(
          `${product.catalogProduct.name}已被后台停售，暂不能上架`,
        );
    }
    await this.db.nightProduct.update({
      where: { id: product.id },
      data: { onShelf },
    });
    return { id: product.id, onShelf };
  }

  /**
   * 楼长推荐（IKTU033 道哥 2026-11-09）：楼栋行级 featured——本店首页/货架
   * 排序自管（featured 优先、featuredSort 小值在前），与主档运营推荐位
   * （admin 设的 catalogProduct.featured）两级并存、楼栋行优先。
   * 不触碰主档资料/价格（PRD B4.4 边界不变）。
   */
  async setProductFeatured(
    staffId: string,
    nightProductId: string,
    featured: boolean,
    featuredSort?: number,
  ) {
    const store = await this.myStore(staffId);
    const product = await this.db.nightProduct.findFirst({
      where: { id: nightProductId, storeId: store.id },
    });
    if (!product) throw new NotFoundException('商品不存在');
    await this.db.nightProduct.update({
      where: { id: product.id },
      data: {
        featured,
        featuredSort: featured ? (featuredSort ?? 0) : 0,
      },
    });
    return {
      id: product.id,
      featured,
      featuredSort: featured ? (featuredSort ?? 0) : 0,
    };
  }

  /* ==================== 订单 ==================== */

  /** 本店订单列表（按状态筛选）。 */
  async storeOrders(staffId: string, status?: string) {
    return (await this.storeOrdersPage(staffId, status, '1', '100')).items;
  }

  async storeOrdersPage(
    staffId: string,
    status?: string,
    page?: string,
    pageSize?: string,
  ) {
    const store = await this.myStore(staffId);
    const paging = parsePagination(page, pageSize);
    const where: Prisma.NightOrderWhereInput = {
      storeId: store.id,
      managerStaffId: staffId,
      ...(status && status !== 'all'
        ? status === 'todo'
          ? { status: { in: ['pending-accept', 'delivering'] } }
          : { status }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.db.nightOrder.findMany({
        where,
        include: {
          refund: true,
          store: { include: { building: { select: { name: true } } } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (paging.page - 1) * paging.pageSize,
        take: paging.pageSize,
      }),
      this.db.nightOrder.count({ where }),
    ]);
    return {
      items: rows.map((o) => this.orders.orderView(o)),
      total,
      ...paging,
    };
  }

  /** 接单（校验本人店铺；pending-accept → delivering）。 */
  async accept(staffId: string, orderId: string) {
    const store = await this.myStore(staffId);
    return this.orders.acceptOrder(staffId, store.id, orderId);
  }

  /** 送达（delivering → delivered）。 */
  async deliver(staffId: string, orderId: string, proof: NightDeliverDto) {
    const store = await this.myStore(staffId);
    return this.orders.deliverOrder(staffId, store.id, orderId, proof);
  }

  /** 本店订单详情（楼长视角：含地址联系方式，仅本店单）。 */
  async storeOrderDetail(staffId: string, orderId: string) {
    const store = await this.myStore(staffId);
    const order = await this.db.nightOrder.findFirst({
      where: { id: orderId, storeId: store.id, managerStaffId: staffId },
      include: {
        refund: true,
        store: { include: { building: { select: { name: true } } } },
      },
    });
    if (!order) throw new NotFoundException('订单不存在');
    return this.orders.orderView(order);
  }

  /* ==================== 售后处理（IKXW9K） ==================== */

  /** 售后列表（pending=待处理 / handled=已处理）。 */
  aftersales(staffId: string, scope: 'pending' | 'handled') {
    return this.orders.managerAfterSales(staffId, scope);
  }

  /** 待处理数（夜宵经营入口角标）。 */
  aftersalesSummary(staffId: string) {
    return this.orders.managerAfterSaleSummary(staffId);
  }

  /** 同意售后退款（仅正式楼长）。 */
  approveAfterSale(staffId: string, orderId: string) {
    return this.orders.managerApproveAfterSale(staffId, orderId);
  }

  /** 拒绝售后（仅正式楼长，理由必填）。 */
  rejectAfterSale(staffId: string, orderId: string, reason: string) {
    return this.orders.managerRejectAfterSale(staffId, orderId, reason);
  }

  /** 转交平台处理（实习楼长唯一动作）。 */
  escalateAfterSale(staffId: string, orderId: string) {
    return this.orders.managerEscalateAfterSale(staffId, orderId);
  }

  /* ==================== 收入 ==================== */

  /** 收入页：佣金流水（商品佣金/配送费两列）+ 期间汇总。 */
  async income(
    staffId: string,
    filters: {
      month?: string;
      status?: string;
      page?: string;
      pageSize?: string;
    } = {},
  ) {
    const store = await this.myStore(staffId);
    return {
      ...(await new NightReportingService(this.db).income(
        staffId,
        store.campus,
        filters,
      )),
      deposit: store.deposit,
    };
  }

  /** 佣金单条试算（楼长查看某单应得 = 商品佣金 + 配送费，V1.5 L14）。 */
  async orderEarning(staffId: string, orderId: string) {
    const store = await this.myStore(staffId);
    const order = await this.db.nightOrder.findFirst({
      where: { id: orderId, storeId: store.id, managerStaffId: staffId },
      include: { refund: true },
    });
    if (!order) throw new NotFoundException('订单不存在');
    const refund = order.refund?.status === 'succeeded' ? order.refund : null;
    const base =
      order.productAmount - order.couponDiscount - (refund?.productAmount ?? 0);
    const rows = await this.db.nightCommissionTxn.groupBy({
      by: ['type'],
      where: { orderId, managerStaffId: staffId },
      _sum: { amount: true },
    });
    const commission =
      rows.find((r) => r.type === 'commission')?._sum.amount ?? 0;
    const deliveryFee =
      rows.find((r) => r.type === 'deliveryFee')?._sum.amount ?? 0;
    return {
      orderNo: order.orderNo,
      productAmount: order.productAmount,
      couponDiscount: order.couponDiscount,
      // 透明化（V1.5 B22）：券优惠进入佣金基数，必须可见
      commissionBase: base,
      commissionRate: order.commissionRate,
      commission,
      deliveryFee,
      total: commission + deliveryFee,
    };
  }
}
