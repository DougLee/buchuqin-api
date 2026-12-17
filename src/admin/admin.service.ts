import { RbacService } from './rbac/rbac.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import { PrismaService } from '../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  PrinterService,
  type ReceiptOrderContext,
} from '../printer/printer.service';
import {
  jsonNonEmptyStr,
  jsonStr,
  type OrderPackageSnapshot,
} from '../common/order-types';
import { BusinessService } from '../business/business.service';
import { perRetailUnitCostFen } from '../common/product-units';
import { parsePagination } from '../common/pagination';
import { maskIdCard } from '../common/sensitive';
import { CommissionService } from '../commission/commission.service';
import { PaymentsService } from '../payments/payments.service';
import type {
  AdjustStockDto,
  CreateAccountDto,
  CreateBannerDto,
  CreateBuildingDto,
  CreateCampusDto,
  CreateCategoryDto,
  CreateCommissionRuleDto,
  CreateCouponDto,
  BindPrinterDto,
  CreateDispatchInvitationDto,
  CreateLocationDto,
  CreateOrganizationDto,
  CreateProductDto,
  CreatePromotionDto,
  CreatePurchaseRecordDto,
  CreateRestockBatchDto,
  CreateOrgProductDto,
  OrganizationBootstrapDto,
  UpdateOrgProductDto,
  UpdateOrganizationDto,
  UpdateRestockBatchDto,
  SaveRestockOrderDto,
  AuditRestockOrderDto,
  CreatePurchaseOrderDto,
  ReceivePurchaseOrderDto,
  ClosePurchaseOrderDto,
  ShipRestockOrderDto,
  UpdateCampusDto,
  UpdatePromotionDto,
  UpdateProductDto,
  CreateRoomDto,
  CreateStaffDto,
  IssueCouponDto,
  InventoryTxnQueryDto,
  StockInDto,
  StocktakeDto,
  UpdateBannerDto,
  UpdateRecruitApplicationDto,
  UpdateBuildingDto,
  UpdateCategoryDto,
  UpdateCommissionRuleDto,
  UpdateCouponDto,
  UpdateDeliveryConfigDto,
  UpdateLocationDto,
  CreateSlotDto,
  UpdateSlotDto,
  CreateNoticeDto,
  UpdateNoticeDto,
  UpdateOrderStatusDto,
  UpdateStaffDto,
} from './dto';
import {
  ORDER_STATUSES,
  ORDER_STATUS_TEXT,
  markTimelineStep,
  type OrderStatus,
} from '../common/order-state';
import { parseBeijingDateEnd, parseBeijingDateStart } from '../common/time';
import { OFFICIAL_CAMPUS_ID } from '../common/campus';
import { campusStaffDelivery } from '../common/organization';
import { staffNightStoreNames } from '../night/night.helpers';
import { NightOrderService } from '../night/night-order.service';
import {
  assertSameDutyBuilding,
  lockManagerAssignments,
  setNightStoreManager,
  withDepositReview,
} from '../night/night-store-assignment';
import { NightInventoryService } from '../night/night-inventory.service';
import {
  AdminSharedContext,
  AUDIT_ACTION_TEXTS,
  AUDIT_ENTITY_TEXTS,
  LATE_PAYMENT_SOURCE,
  ORDER_ITEM_COST_FIELDS,
  PRODUCT_COST_FIELDS,
  REPORT_COST_FIELDS,
  trimOrderCost,
  trimProductCost,
  trimReportCost,
} from './services/admin-shared';
import { AdminDashboardService } from './services/admin-dashboard.service';
import { AdminAnalyticsService } from './services/admin-analytics.service';
import { AdminMarketingService } from './services/admin-marketing.service';
import { AdminSupplyChainService } from './services/admin-supply-chain.service';
import { AdminRefundService } from './services/admin-refund.service';
import { AdminTenantService } from './services/admin-tenant.service';

export {
  ORDER_ITEM_COST_FIELDS,
  PRODUCT_COST_FIELDS,
  REPORT_COST_FIELDS,
  trimOrderCost,
  trimProductCost,
  trimReportCost,
};

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);
  private readonly shared: AdminSharedContext;
  private readonly dashboardSvc: AdminDashboardService;
  private readonly analyticsSvc: AdminAnalyticsService;
  private readonly marketingSvc: AdminMarketingService;
  private readonly supplyChainSvc: AdminSupplyChainService;
  private readonly refundSvc: AdminRefundService;
  private readonly tenantSvc: AdminTenantService;

  constructor(
    private readonly db: PrismaService,
    private readonly business: BusinessService,
    private readonly commissions: CommissionService = new CommissionService(db),
    // 渠道推送（IK8W5M）：可选注入——测试不传时跳过推送。
    @Optional() private readonly push?: NotificationsService,
    // 小票打印（IKBT6N）：可选注入——补打端点用；测试不传时报「未配置」。
    @Optional() private readonly printer?: PrinterService,
    // 微信退款（IKHZKA）：可选注入——审核批准时原路退回；测试不传时报「未就绪」。
    @Optional() private readonly payments?: PaymentsService,
    private readonly rbac: RbacService = new RbacService(db),
    @Optional() private readonly nightOrders?: NightOrderService,
  ) {
    this.shared = new AdminSharedContext(db);
    this.dashboardSvc = new AdminDashboardService(this.shared);
    this.analyticsSvc = new AdminAnalyticsService(this.shared);
    this.marketingSvc = new AdminMarketingService(this.shared);
    this.supplyChainSvc = new AdminSupplyChainService(this.shared);
    this.refundSvc = new AdminRefundService(
      this.shared,
      business,
      commissions,
      push,
      payments,
    );
    this.tenantSvc = new AdminTenantService(this.shared);
    // IKY6QE：向 PaymentsService 注册晚到支付处理器（setter 注入，避免 admin ↔
    // payments 循环依赖）；单测里 payments 为桩时静默跳过。
    payments?.registerLatePaymentHandler?.(this);
  }

  static readonly LATE_PAYMENT_SOURCE = LATE_PAYMENT_SOURCE;

  private num(x: unknown) {
    return this.shared.num(x);
  }
  private operatorNames(ids: string[]) {
    return this.shared.operatorNames(ids);
  }
  private remapCategoryToCampus(
    officialCategoryId: string,
    campusId: string,
    tx: Prisma.TransactionClient = this.db,
  ) {
    return this.shared.remapCategoryToCampus(officialCategoryId, campusId, tx);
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
  dashboard(campusId: string, costRead = true, organizationId?: string) {
    return this.dashboardSvc.dashboard(campusId, costRead, organizationId);
  }
  buildingRank(start?: string, end?: string, campusId?: string) {
    return this.dashboardSvc.buildingRank(start, end, campusId);
  }

  async products(
    campusId: string,
    statuses?: string[],
    categoryId?: string,
    // 导入弹窗去重（道哥 2026-09-09）：传操作者本校区 id 时，排除该校区
    // 已导入（sourceProductId 指向）的官方商品。仅 official-library 端点
    // 传此参数；官方库管理视角（GET /admin/products view=official）与
    // 状态计数不受影响，各校区互不干扰。
    excludeImportedBy?: string,
    // IKKRMW（ADR-0001 决策 3）：平台目录视角按 catalogScope='platform' 过滤
    // （campus-official 伪校区的解绑过渡标记）。缺省不过滤——现有全部调用方
    // （含 /admin/products view=official 旧路径）查询语义零改动。
    catalogScope?: 'platform',
    // IKKRMY：cost.read=false 时输出剔除成本字段（控制器按 capability 计算）
    costRead = true,
    // IKRSJ1 #93：列排序（道哥 2026-10-30）——price/wholesalePrice 升降序；
    // 非法值回退默认销量序。仅 /admin/products 端点透传，其余调用方不受影响。
    sortBy?: string,
    sortDir?: string,
  ) {
    // 先取本校区已导入行指向的官方商品 id 集；为空必须跳过 notIn
    // （Prisma notIn: [] 会排除全部行）
    const importedSourceIds = excludeImportedBy
      ? (
          await this.db.product.findMany({
            where: {
              campusId: excludeImportedBy,
              nightCatalog: false,
              sourceProductId: { not: null },
            },
            select: { sourceProductId: true },
          })
        )
          .map((x) => x.sourceProductId)
          .filter((id): id is string => !!id)
      : [];
    const xs = await this.db.product.findMany({
      // IKD6FG：categoryId 分类筛选（官方库/本校区/库存共用）
      where: {
        campusId,
        // IKSW1F 夜宵隔离：夜主档行（nightCatalog=true）不进白天商品管理
        // 列表（夜主档走 /admin/night/catalog 独立数据面）；存量行默认
        // false，该过滤对存量行为零变化
        nightCatalog: false,
        ...(categoryId ? { categoryId } : {}),
        ...(catalogScope ? { catalogScope } : {}),
        // IKKRMX：组织目录行也落 campus-official 伪校区（复用校区模型不建
        // 新表）——平台/官方库视角（未显式传 catalogScope 的调用方）一律排除
        // 组织行，组织目录只经 /admin/org-products 数据面出入
        ...(campusId === OFFICIAL_CAMPUS_ID && !catalogScope
          ? { organizationId: null }
          : {}),
        ...(importedSourceIds.length
          ? { id: { notIn: importedSourceIds } }
          : {}),
      },
      // IKRSJ1 #93：价格列排序（售价/批发价/建议零售价），缺省维持销量序
      // IKY6QE 追加：已售列（sales）可排序——升序排查滞销、降序看畅销
      orderBy:
        sortBy &&
        ['price', 'wholesalePrice', 'originalPrice', 'sales'].includes(sortBy)
          ? {
              [sortBy]: sortDir === 'asc' ? 'asc' : 'desc',
            }
          : { sales: 'desc' },
    });
    // IKAJSO「上游已更新」角标：官方库 updatedAt 晚于本校区同步时间即标记
    const sourceIds = xs
      .map((x) => x.sourceProductId)
      .filter((id): id is string => !!id);
    const upstream = sourceIds.length
      ? await this.db.product.findMany({
          where: { id: { in: sourceIds }, campusId: OFFICIAL_CAMPUS_ID },
          select: { id: true, updatedAt: true },
        })
      : [];
    const upstreamAt = new Map(
      upstream.map((u) => [u.id, u.updatedAt.getTime()]),
    );
    const isOfficial = campusId === OFFICIAL_CAMPUS_ID;
    const rows = xs.map((x) => ({
      ...x,
      price: this.num(x.price),
      originalPrice: this.num(x.originalPrice),
      // IKC1AC：价格三层输出（校区端展示批发价快照；进货价由前端按角色显隐）
      costPrice: this.num(x.costPrice),
      wholesalePrice: this.num(x.wholesalePrice),
      localPurchasePrice:
        x.localPurchasePrice == null ? null : this.num(x.localPurchasePrice),
      weight: this.num(x.weight),
      skuNo: `SKU-${x.id.toUpperCase()}`,
      // 官方库不记库存（IKAJSM）：库存归校区，不参与售罄映射
      actualStock: x.stock + x.lockedStock + x.nightReservedStock,
      nightReservedStock: x.nightReservedStock,
      availableStock: x.stock,
      status: isOfficial || x.stock ? x.status : 'sold-out',
      upstreamChanged: !!(
        x.sourceProductId &&
        x.sourceSyncedAt &&
        (upstreamAt.get(x.sourceProductId) ?? 0) > x.sourceSyncedAt.getTime()
      ),
    }));
    // IKRSJ1 扩展（道哥 2026-11-01）：本地进货价/可售库存是映射后显示字段
    // （LOCAL 自报价、总部直供 ¥0；可售=stock），DB 层排不了——内存按显示
    // 口径排；null（未报价）恒排末尾。JS sort 稳定，同值保持销量序。
    if (sortBy && ['localPurchasePrice', 'availableStock'].includes(sortBy)) {
      const dir = sortDir === 'asc' ? 1 : -1;
      const key = sortBy as 'localPurchasePrice' | 'availableStock';
      rows.sort((a, b) => {
        const va = a[key];
        const vb = b[key];
        if (va == null && vb == null) return 0;
        if (va == null) return 1;
        if (vb == null) return -1;
        return (va - vb) * dir;
      });
    }
    // IKB3K9：状态 Tab 服务端过滤（口径含售罄映射，直接滤映射后状态）
    // IKKRMY：无 cost.read 时输出层统一裁剪成本字段（CSV 导出同口径）
    const scoped = statuses?.length
      ? rows.filter((x) => statuses.includes(x.status))
      : rows;
    return costRead ? scoped : scoped.map((x) => trimProductCost(x));
  }

  /** 商品状态计数（IKB3K9 Tab 角标）：口径同列表（售罄=在售但库存 0）。 */
  async productStatusCounts(campusId: string) {
    const rows = await this.products(campusId);
    return rows.reduce<Record<string, number>>((acc, x) => {
      acc[x.status] = (acc[x.status] ?? 0) + 1;
      return acc;
    }, {});
  }

  /**
   * 平台商品目录（IKKRMW，ADR-0001 决策 3）：catalogScope='platform' 行 =
   * 原官方商品库数据源（落 campus-official 伪校区，物理解绑留 IKKRMX）。
   * /admin/platform-products 的数据面——语义别名复用官方库链路（读写仍走
   * products/createProduct/updateProduct 传 OFFICIAL_CAMPUS_ID），为 IKKRMX
   * 组织导入做准备；旧 /admin/products view=official 路径保留兼容。
   */
  platformProducts(statuses?: string[], categoryId?: string, costRead = true) {
    return this.products(
      OFFICIAL_CAMPUS_ID,
      statuses,
      categoryId,
      undefined,
      'platform',
      costRead,
    );
  }

  /* ---------- 组织商品目录（IKKRMX，ADR-0001 决策 4）---------- */
  // 组织目录行=organizationId 非空且 catalogScope='org' 的 Product 行（复用
  // 校区模型不建新表：行物理上仍落 campus-official 伪校区，平台/官方库视角
  // 查询一律 organizationId IS NULL 排除）。字段语义与校区行不同：
  // price=组织供货价、costPrice=组织进货价、supplyMode=采购来源
  // （'platform'=平台供货 / 'local'=自主采购）。
  //
  // 组织毛利口径钉死（本 issue 仅注释+字段，报表属后续 issue）：
  //   组织毛利 = 组织供货价(price) − 当前明确成本
  //     - 平台供货（supplyMode='platform'）：成本=平台批发价快照(wholesalePrice)
  //     - 自主采购（supplyMode='local'）：成本=组织进货价(costPrice)

  /** 目标组织存在性收口（平台账号 ?organizationId / 组织级账号固定组织）。 */
  private async assertOrganization(organizationId: string) {
    const org = await this.db.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });
    if (!org) throw new BadRequestException(`组织不存在: ${organizationId}`);
  }

  /** 组织目录列表：本组织 org 行全集（不依赖 campusId 维度）。 */
  async orgProducts(
    organizationId: string,
    statuses?: string[],
    categoryId?: string,
    // IKKRMY：组织目录成本字段（组织进货价/平台批发价快照）同口径裁剪
    costRead = true,
  ) {
    await this.assertOrganization(organizationId);
    const xs = await this.db.product.findMany({
      where: {
        organizationId,
        catalogScope: 'org',
        ...(categoryId ? { categoryId } : {}),
      },
      orderBy: { sales: 'desc' },
    });
    // 目录行不记库存（同官方库口径，库存归校区副本），无售罄映射
    const rows = xs.map((x) => ({
      ...x,
      price: this.num(x.price),
      originalPrice: this.num(x.originalPrice),
      costPrice: this.num(x.costPrice),
      wholesalePrice: this.num(x.wholesalePrice),
      weight: this.num(x.weight),
      skuNo: `SKU-${x.id.toUpperCase()}`,
      actualStock: x.stock + x.lockedStock + x.nightReservedStock,
      nightReservedStock: x.nightReservedStock,
      availableStock: x.stock,
    }));
    // IKKRMY：组织目录行无 cost.read 账号剔除成本字段（supplyMode 一并隐藏）
    const scoped = statuses?.length
      ? rows.filter((x) => statuses.includes(x.status))
      : rows;
    return costRead ? scoped : scoped.map((x) => trimProductCost(x));
  }

  /**
   * 组织目录建档（IKKRMX）：默认不可售（IKC1AB 同口径——目录行核对后放行，
   * 放行后方可导入校区）；组织供货价(price)/组织进货价(costPrice)/采购来源
   * (supplyMode) 为组织层经营字段，毛利口径见本节注释钉死。
   */
  async createOrgProduct(
    body: CreateOrgProductDto,
    operator: string,
    organizationId: string,
  ) {
    await this.assertOrganization(organizationId);
    const supplyMode = body.supplyMode ?? 'platform';
    if (supplyMode === 'local' && body.costPrice == null)
      throw new BadRequestException('自主采购商品必须填写组织进货价');
    // 条码在 campus-official 伪校区维度去重（@@unique[campusId,barcode]）：
    // 组织行与平台行同落伪校区，撞码需换码或不填（跨组织/跨层撞码同理）
    if (body.barcode != null) {
      const duplicate = await this.db.product.findFirst({
        where: { barcode: body.barcode, campusId: OFFICIAL_CAMPUS_ID },
      });
      if (duplicate) throw new BadRequestException('该条码已录入商品库');
    }
    const category = await this.db.category.findUnique({
      where: { id: body.categoryId },
    });
    if (!category) throw new BadRequestException('商品分类不存在');
    const product = await this.db.product.create({
      data: {
        // 复用校区模型不建新表：行落 campus-official 伪校区（schema campusId
        // 仍 NOT NULL 的过渡口径），归属按 organizationId+catalogScope 圈定
        campusId: OFFICIAL_CAMPUS_ID,
        catalogScope: 'org',
        organizationId,
        supplyMode,
        barcode: body.barcode,
        name: body.name,
        subtitle: body.subtitle ?? '',
        categoryId: body.categoryId,
        // price=组织供货价（组织层经营字段，非零售价）
        price: body.price,
        originalPrice: body.originalPrice ?? body.price,
        // costPrice=组织进货价（自主采购口径的成本）；wholesalePrice=平台
        // 批发价快照（平台供货口径的成本基数），毛利公式二选一按 supplyMode
        costPrice: body.costPrice ?? 0,
        wholesalePrice: body.wholesalePrice ?? 0,
        stock: 0,
        tag: body.tag ?? '新品',
        image: body.image ?? '',
        images: body.images,
        location: body.location ?? '',
        purchaseLimit: body.purchaseLimit ?? 'none',
        weight: body.weight ?? 0,
        retailUnit: body.retailUnit?.trim() ?? '',
        wholesaleUnit: body.wholesaleUnit?.trim() || '件',
        unitsPerCase: body.unitsPerCase ?? 1,
        sales: 0,
        status: 'off-sale',
      },
    });
    await this.audit(
      operator,
      'product.create',
      'product',
      product.id,
      null,
      product,
      OFFICIAL_CAMPUS_ID,
    );
    return product;
  }

  /**
   * 组织目录编辑（IKKRMX）：组织供货价/进货价/采购来源/资料/放行回收。
   * 切换采购来源为自主采购必须显式带组织进货价（成本口径重新确认）；
   * 校区行专属字段（库存/校区采购方式/本地进货价）不在组织端点可写集。
   */
  async updateOrgProduct(
    id: string,
    body: UpdateOrgProductDto,
    operator: string,
    organizationId: string,
  ) {
    // 行隔离按组织收口：越组织/已删/非 org 行一律 404（不泄露存在性）
    const before = await this.db.product.findFirst({
      where: { id, organizationId, catalogScope: 'org' },
    });
    if (!before) throw new NotFoundException('商品不存在');
    if (
      body.supplyMode !== undefined &&
      body.supplyMode !== (before.supplyMode ?? 'platform') &&
      body.supplyMode === 'local' &&
      body.costPrice == null
    )
      throw new BadRequestException('自主采购商品必须填写组织进货价');
    if (body.name !== undefined && !body.name.trim())
      throw new BadRequestException('商品名称不能为空');
    if (body.name !== undefined) body.name = body.name.trim();
    if (
      body.categoryId !== undefined &&
      body.categoryId !== before.categoryId
    ) {
      const category = await this.db.category.findUnique({
        where: { id: body.categoryId },
      });
      if (!category) throw new BadRequestException('分类不存在');
    }
    if (body.unitsPerCase != null && body.unitsPerCase < 1)
      throw new BadRequestException('每件含量不能小于 1');
    const after = await this.db.product.update({
      where: { id },
      data: {
        ...(body.supplyMode !== undefined
          ? { supplyMode: body.supplyMode }
          : {}),
        ...(body.price !== undefined ? { price: body.price } : {}),
        ...(body.originalPrice !== undefined
          ? { originalPrice: body.originalPrice }
          : {}),
        ...(body.costPrice !== undefined ? { costPrice: body.costPrice } : {}),
        ...(body.wholesalePrice !== undefined
          ? { wholesalePrice: body.wholesalePrice }
          : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.subtitle !== undefined ? { subtitle: body.subtitle } : {}),
        ...(body.tag !== undefined ? { tag: body.tag } : {}),
        ...(body.image !== undefined ? { image: body.image } : {}),
        ...(body.images !== undefined ? { images: body.images } : {}),
        ...(body.weight !== undefined ? { weight: body.weight } : {}),
        ...(body.categoryId !== undefined
          ? { categoryId: body.categoryId }
          : {}),
        ...(body.description !== undefined
          ? { description: body.description }
          : {}),
        ...(body.location !== undefined ? { location: body.location } : {}),
        // IKQZY7 周期限购：校区行经营策略，可选不传不动
        ...(body.purchaseLimit !== undefined
          ? { purchaseLimit: body.purchaseLimit }
          : {}),
        ...(body.locationCode !== undefined
          ? { locationCode: body.locationCode }
          : {}),
        ...(body.retailUnit !== undefined
          ? { retailUnit: body.retailUnit }
          : {}),
        ...(body.wholesaleUnit !== undefined
          ? { wholesaleUnit: body.wholesaleUnit }
          : {}),
        ...(body.unitsPerCase !== undefined
          ? { unitsPerCase: body.unitsPerCase }
          : {}),
      },
    });
    await this.audit(
      operator,
      'product.update',
      'product',
      id,
      before,
      after,
      OFFICIAL_CAMPUS_ID,
    );
    return after;
  }

  /**
   * 组织目录→组织内校区导入（IKKRMX，复用 importProducts 模式）：复制组织
   * 目录资料落目标校区，副本行以 orgCatalogId 指回组织目录行（三层来源链
   * platform←org←campus 的第二跳），导入后即解耦——组织行调价/停用不连坐
   * 校区副本；校区售价(price)/上下架(status)/库存(stock)自管，导入初始
   * 下架+零库存。幂等：同 orgCatalogId 已导入/条码撞本校区商品时跳过并回因。
   * 目标校区必须属于该组织（越组织 403）。
   */
  async importOrgProduct(
    id: string,
    campusId: string,
    operator: string,
    organizationId: string,
  ) {
    await this.assertOrganization(organizationId);
    const campus = await this.db.campus.findUnique({
      where: { id: campusId },
      select: { id: true, organizationId: true },
    });
    if (!campus) throw new BadRequestException('目标校区不存在');
    if ((campus.organizationId ?? null) !== organizationId)
      throw new ForbiddenException('目标校区不属于该组织');
    // IKC1AB 同口径：仅放行（on-sale）的组织商品可导入——双保险
    const orgRow = await this.db.product.findFirst({
      where: { id, organizationId, catalogScope: 'org', status: 'on-sale' },
    });
    if (!orgRow) {
      const any = await this.db.product.findFirst({
        where: { id, organizationId, catalogScope: 'org' },
      });
      if (!any) throw new NotFoundException('商品不存在');
      throw new BadRequestException('仅放行（在售）的组织商品可导入');
    }
    const existing = await this.db.product.findFirst({
      where: { campusId, orgCatalogId: id },
      select: { id: true },
    });
    if (existing)
      return {
        imported: false,
        reason: '已导入过，无需重复导入',
        campusProductId: existing.id,
      };
    if (orgRow.barcode) {
      const clash = await this.db.product.findFirst({
        where: { campusId, barcode: orgRow.barcode },
        select: { id: true },
      });
      if (clash)
        return {
          imported: false,
          reason: `条码 ${orgRow.barcode} 与本校区现有商品冲突`,
          campusProductId: null,
        };
    }
    // IKKA1S：类别重映射到本校区副本（缺失自动建）
    const campusCategoryId = await this.remapCategoryToCampus(
      orgRow.categoryId,
      campusId,
    );
    const created = await this.db.product.create({
      data: {
        campusId,
        // 副本=组织校区行；组织归属走 campus.organizationId（不落组织字段），
        // 上游关系走 orgCatalogId（sourceProductId 仍专属平台目录链，本副本无）
        catalogScope: 'campus',
        organizationId: null,
        orgCatalogId: orgRow.id,
        barcode: orgRow.barcode,
        name: orgRow.name,
        subtitle: orgRow.subtitle,
        categoryId: campusCategoryId,
        // 售价起步=组织供货价，校区可改；库存归校区，导入为 0
        price: orgRow.price,
        originalPrice: orgRow.originalPrice,
        // 成本快照随导入落校区行：批发价快照=组织供货价、进货价留档=组织
        // 进货价（口径同官方库导入的快照链）
        costPrice: orgRow.costPrice,
        wholesalePrice: orgRow.price,
        // 校区从组织获得供货（非校区自主采购），procurementMode=HQ
        procurementMode: 'HQ',
        stock: 0,
        tag: orgRow.tag,
        image: orgRow.image,
        images: (orgRow.images as Prisma.InputJsonValue) ?? undefined,
        description: orgRow.description,
        weight: orgRow.weight,
        retailUnit: orgRow.retailUnit,
        wholesaleUnit: orgRow.wholesaleUnit,
        unitsPerCase: orgRow.unitsPerCase,
        sales: 0,
        status: 'off-sale',
        sourceSyncedAt: orgRow.updatedAt,
      },
    });
    await this.audit(
      operator,
      'product.import',
      'product',
      created.id,
      null,
      {
        name: created.name,
        orgCatalogId: orgRow.id,
        organizationId,
        orgName: orgRow.name,
      },
      campusId,
    );
    return { imported: true, reason: '', campusProductId: created.id };
  }

  /**
   * 商品类别管理（2026-08-19 grilling）：全局字典（无 campusId 维度），
   * 名称应用层唯一（DB 无约束，避免迁移）；sort 升序 = 小程序分类 tab 顺序；
   * 有关联商品的类别拒绝删除（决策：提示数量，运营先转移再删）。
   */
  /** 首页推荐位（IKH0EK）：本校区已选推荐商品，featuredSort 升序 */
  async featured(campusId: string) {
    return this.db.product.findMany({
      where: { campusId, featured: true, nightCatalog: false },
      orderBy: { featuredSort: 'asc' },
      select: {
        id: true,
        name: true,
        price: true,
        image: true,
        status: true,
        stock: true,
        sales: true,
        categoryId: true,
      },
    });
  }

  /** 推荐位保存（IKH0EK）：全量有序提交，事务清位重设；越界/跨校区 id 静默剔除 */
  async saveFeatured(ids: string[], campusId: string) {
    const own = await this.db.product.findMany({
      where: { id: { in: ids }, campusId, nightCatalog: false },
      select: { id: true },
    });
    const ownIds = new Set(own.map((r) => r.id));
    const valid = ids.filter((id) => ownIds.has(id));
    await this.db.$transaction([
      this.db.product.updateMany({
        where: { campusId, featured: true, nightCatalog: false },
        data: { featured: false, featuredSort: 0 },
      }),
      // 逐行写序（数组序=展示序，1 起）
      ...valid.map((id, i) =>
        this.db.product.update({
          where: { id },
          data: { featured: true, featuredSort: i + 1 },
        }),
      ),
    ]);
    return { count: valid.length };
  }
  categories(campusId?: string) {
    return this.marketingSvc.categories(campusId);
  }
  createCategory(body: CreateCategoryDto, operator: string, campusId: string) {
    return this.marketingSvc.createCategory(body, operator, campusId);
  }
  updateCategory(
    id: string,
    body: UpdateCategoryDto,
    operator: string,
    campusId: string,
  ) {
    return this.marketingSvc.updateCategory(id, body, operator, campusId);
  }
  deleteCategory(id: string, operator: string, campusId: string) {
    return this.marketingSvc.deleteCategory(id, operator, campusId);
  }
  banners(
    campusId: string,
    placement?: string,
    status?: string,
    businessType = 'day',
  ) {
    return this.marketingSvc.banners(campusId, placement, status, businessType);
  }
  createBanner(body: CreateBannerDto, operator: string, campusId: string) {
    return this.marketingSvc.createBanner(body, operator, campusId);
  }
  updateBanner(
    id: string,
    body: UpdateBannerDto,
    operator: string,
    campusId: string,
  ) {
    return this.marketingSvc.updateBanner(id, body, operator, campusId);
  }
  deleteBanner(id: string, operator: string, campusId: string) {
    return this.marketingSvc.deleteBanner(id, operator, campusId);
  }
  promotions(
    campusId: string,
    state?: string,
    categoryId?: string,
    businessType = 'day',
  ) {
    return this.marketingSvc.promotions(
      campusId,
      state,
      categoryId,
      businessType,
    );
  }
  createPromotion(
    body: CreatePromotionDto,
    operator: string,
    campusId: string,
  ) {
    return this.marketingSvc.createPromotion(body, operator, campusId);
  }
  updatePromotion(
    id: string,
    body: UpdatePromotionDto,
    operator: string,
    campusId: string,
  ) {
    return this.marketingSvc.updatePromotion(id, body, operator, campusId);
  }

  async lookupBarcode(barcode: string, campusId: string, costRead = true) {
    // 条码唯一改校区维度（IKAJSM）：本校区库内命中优先
    const product = await this.db.product.findFirst({
      where: { barcode, campusId },
    });
    if (product)
      return {
        found: true,
        source: 'product-database',
        product: {
          // IKC1AC：进货价不下发校区端（扫码回填场景同样剔除）；
          // IKKRMY：无 cost.read 连批发价/本地采购价/采购来源一并剔除
          ...(costRead
            ? { ...product, costPrice: undefined }
            : trimProductCost(product)),
          price: this.num(product.price),
          originalPrice: this.num(product.originalPrice),
          weight: this.num(product.weight),
        },
      };
    // IKAJSO：本校区未录入时先查官方库——命中即可一键导入，不再走人工建档。
    // IKC1AB：与导入候选池同口径，仅命中总部放行（on-sale）的商品；
    // IKKRMX：组织目录行（同落伪校区）不参与扫码命中
    if (campusId !== OFFICIAL_CAMPUS_ID) {
      const official = await this.db.product.findFirst({
        where: {
          barcode,
          campusId: OFFICIAL_CAMPUS_ID,
          status: 'on-sale',
          organizationId: null,
        },
      });
      if (official)
        return {
          found: true,
          source: 'official-library',
          product: {
            // IKKRMY：官方库命中同口径（默认含成本，供导入建档回填）
            ...(costRead ? official : trimProductCost(official)),
            price: this.num(official.price),
            originalPrice: this.num(official.originalPrice),
            weight: this.num(official.weight),
          },
        };
    }
    try {
      const response = await fetch(
        `https://world.openfoodfacts.org/api/v2/product/${barcode}.json?fields=product_name_zh,product_name,brands,quantity,image_front_url,categories_tags`,
        {
          headers: { 'User-Agent': 'BuChuQinShiShe/1.0 (product-entry)' },
          signal: AbortSignal.timeout(3500),
        },
      );
      const body = (await response.json()) as {
        status?: number;
        product?: Record<string, unknown>;
      };
      if (body.status === 1 && body.product) {
        const item = body.product;
        const name = jsonNonEmptyStr(
          item.product_name_zh,
          jsonStr(item.product_name),
        );
        const tags = Array.isArray(item.categories_tags)
          ? item.categories_tags.join(' ')
          : '';
        const categoryId = /instant|noodle|方便|速食/i.test(tags)
          ? 'instant'
          : /fruit|水果/i.test(tags)
            ? 'fruit'
            : 'snack';
        return {
          found: true,
          exists: false,
          source: 'open-food-facts',
          product: {
            barcode,
            name,
            subtitle: [item.brands, item.quantity].filter(Boolean).join(' · '),
            categoryId,
            price: 0,
            originalPrice: 0,
            stock: 0,
            tag: '新品',
            image: jsonStr(item.image_front_url),
            weight: 0,
          },
        };
      }
    } catch {
      // 公共条码库不可用时继续人工录入，不阻断仓库作业。
    }
    return {
      found: false,
      source: 'manual',
      product: {
        barcode,
        name: '',
        subtitle: '',
        categoryId: 'snack',
        price: 0,
        originalPrice: 0,
        stock: 0,
        tag: '新品',
        image: '',
        weight: 0,
      },
    };
  }

  async createProduct(
    body: CreateProductDto,
    operator: string,
    campusId: string,
  ) {
    if (campusId !== OFFICIAL_CAMPUS_ID && body.localPurchasePrice == null)
      throw new BadRequestException('本地采购商品必须填写进货价');
    // 条码唯一改校区维度（IKAJSM）：同校区内去重，官方库/他校区可同码。
    // IKFQQ0：条码选填后必须前置非空判断——where.barcode 为 undefined 时
    // Prisma 会忽略该条件，把同校区任意商品误判成重复
    if (body.barcode != null) {
      const duplicate = await this.db.product.findFirst({
        where: { barcode: body.barcode, campusId },
      });
      if (duplicate) throw new BadRequestException('该条码已录入商品库');
    }
    const category = await this.db.category.findUnique({
      where: { id: body.categoryId },
    });
    if (!category) throw new BadRequestException('商品分类不存在');
    const product = await this.db.product.create({
      data: {
        campusId,
        // IKKRMW：官方库行=平台目录行（解绑过渡标记）；组织校区行走缺省
        // 'campus'，显式落值防未来缺省口径变化
        catalogScope: campusId === OFFICIAL_CAMPUS_ID ? 'platform' : 'campus',
        barcode: body.barcode,
        name: body.name,
        subtitle: body.subtitle ?? '',
        categoryId: body.categoryId,
        price: body.price,
        originalPrice: body.originalPrice ?? body.price,
        stock: body.stock,
        tag: body.tag ?? '新品',
        image: body.image ?? '',
        // IK9SNS/IK9U40：详情多图（顺序即轮播顺序）与库位拣货指引
        images: body.images,
        location: body.location ?? '',
        weight: body.weight ?? 0,
        // 单位属性（IKFOPU）：零售单位空 = 展示不显示单位；批发单位缺省「件」、
        // 含量缺省 1（无件概念），订货/入库链路按它换算
        retailUnit: body.retailUnit?.trim() ?? '',
        wholesaleUnit: body.wholesaleUnit?.trim() || '件',
        unitsPerCase: body.unitsPerCase ?? 1,
        sales: 0,
        // IKC1AB：官方库商品默认「不可售」，总部核对后手动放行（校区导入
        // 候选池只见可售）；校区自建商品仍默认在售
        status: campusId === OFFICIAL_CAMPUS_ID ? 'off-sale' : 'on-sale',
        // IKC1AC：进货价/批发价格仅官方库行维护；批发价缺省取 price
        // IKFOPQ：校区自建行接受批发价（自报，行内毛利基数），进货价仍仅官方
        ...(campusId === OFFICIAL_CAMPUS_ID
          ? {
              costPrice: body.costPrice ?? 0,
              wholesalePrice: body.wholesalePrice ?? body.price,
              procurementMode: 'HQ',
            }
          : {
              // 校区手工建档只能代表本地采购；总部供货必须经官方库导入/到货。
              procurementMode: 'LOCAL',
              localPurchasePrice: body.localPurchasePrice,
              wholesalePrice: body.wholesalePrice ?? 0,
            }),
      },
    });
    await this.audit(
      operator,
      'product.create',
      'product',
      product.id,
      null,
      product,
      campusId,
    );
    return product;
  }

  async updateProduct(
    id: string,
    body: UpdateProductDto,
    operator: string,
    campusId: string,
  ) {
    const before = await this.db.product.findFirst({
      where: {
        id,
        campusId,
        nightCatalog: false,
        // IKKRMX：平台端点不碰组织目录行（伪校区上的组织行走 org-products
        // 链路，越层 id 一律 404 不泄露存在性）
        ...(campusId === OFFICIAL_CAMPUS_ID ? { organizationId: null } : {}),
      },
    });
    if (!before) throw new NotFoundException('商品不存在');
    // 库存只读（道哥 2026-11-02）：商品编辑不再允许直改库存——所有调整统一
    // 走库存管理（盘点/入库），保证 InventoryTxn 流水不断链。等值回写放行
    // （幂等保存不误伤），值变化即拒。
    if (body.stock !== undefined && body.stock !== before.stock)
      throw new BadRequestException(
        '商品编辑不支持修改库存，请到库存管理（盘点/入库）调整',
      );
    if (
      body.procurementMode !== undefined &&
      body.procurementMode !== before.procurementMode
    ) {
      // IKKRMZ / ADR-0001 决策 4：有剩余库存禁止切换采购来源——旧库存直接
      // 套新成本会污染毛利口径，清零（盘点/出库）后才允许切。null 是历史数据
      // 首次确认（认领来源），并非切换，允许有存量时认领。lockedStock 恒 0
      // （IKJC1R 确认不再锁库存），存量脏数据的残余防御由下方条件 updateMany
      // 的 stock:0+lockedStock:0 前置兜底。
      if (before.procurementMode != null && before.stock > 0)
        throw new BadRequestException(
          `还有剩余库存 ${before.stock} 件，不能切换采购来源；` +
            '请先清零库存（盘点/出库）后再切换',
        );
      if (
        body.procurementMode === 'LOCAL' &&
        body.localPurchasePrice == null &&
        before.localPurchasePrice == null
      )
        throw new BadRequestException('本地采购商品必须填写进货价');
      const [pendingPurchase, pendingRestock] = await Promise.all([
        this.db.purchaseRequest.count({
          where: { productId: id, status: 'pending' },
        }),
        this.db.restockOrderItem.count({
          where: {
            productId: before.sourceProductId ?? '__none__',
            order: {
              campusId,
              status: { in: ['submitted', 'confirmed', 'shipped'] },
            },
          },
        }),
      ]);
      if (pendingPurchase || pendingRestock)
        throw new BadRequestException(
          '商品存在待处理采购或订货单，不能切换采购方式',
        );
    }
    if (
      (body.procurementMode ?? before.procurementMode) === 'LOCAL' &&
      body.localPurchasePrice === null
    )
      throw new BadRequestException('本地采购商品必须填写进货价');
    // 资料可编辑：空白名拒绝；校区更换分类只能选择本校区类别。
    if (body.name !== undefined && !body.name.trim())
      throw new BadRequestException('商品名称不能为空');
    if (body.name !== undefined) body.name = body.name.trim();
    if (
      body.categoryId !== undefined &&
      body.categoryId !== before.categoryId
    ) {
      const category = await this.db.category.findFirst({
        where: { id: body.categoryId, campusId },
      });
      if (!category) throw new BadRequestException('分类不存在或不属于该校区');
    }
    // IKC1AC：进货价仅官方库行可改（校区视角不可见也不可写）
    // IKFOPU：单位属性同属官方资料——校区「导入行」（有来源）剔除三字段只读，
    // 校区自建行（无来源）保留可改
    // IKFOPQ：校区自建行放开批发价编辑——其行内毛利 = 售价 − 自报批发价
    const data: UpdateProductDto =
      campusId === OFFICIAL_CAMPUS_ID
        ? body
        : before.sourceProductId
          ? {
              ...body,
              costPrice: undefined,
              wholesalePrice: undefined,
              retailUnit: undefined,
              wholesaleUnit: undefined,
              unitsPerCase: undefined,
            }
          : { ...body, costPrice: undefined, wholesalePrice: undefined };
    // 等值库存字段用于兼容老客户端，资料编辑仍只写经营字段。
    data.stock = undefined;
    if (data.unitsPerCase != null && data.unitsPerCase < 1)
      throw new BadRequestException('每件含量不能小于 1');
    // 采购方式变化使用带旧值/零库存前置条件的条件更新，避免校验后并发入库
    // 或另一管理员改来源导致覆盖。普通资料更新仍走唯一 id。
    let after;
    if (
      body.procurementMode !== undefined &&
      body.procurementMode !== before.procurementMode
    ) {
      const changed = await this.db.product.updateMany({
        where: {
          id,
          procurementMode: before.procurementMode,
          ...(before.procurementMode == null
            ? {}
            : { stock: 0, lockedStock: 0 }),
        },
        data,
      });
      if (changed.count !== 1)
        throw new BadRequestException('商品库存或采购方式已变化，请刷新后重试');
      after = await this.db.product.findUniqueOrThrow({ where: { id } });
    } else {
      after = await this.db.product.update({ where: { id }, data });
    }
    // 进货价自动下发（2026-09-19 道哥定版「统一用校区价格」）：官方库调进货价
    // → 全部同步行的快照即时跟随（此前是导入时快照，总部调价后校区不自动跟，
    // 促销弹窗与官方库出现两个进货价）。自建行（无来源）不受影响。
    if (
      campusId === OFFICIAL_CAMPUS_ID &&
      body.costPrice !== undefined &&
      body.costPrice !== before.costPrice
    ) {
      await this.db.product.updateMany({
        where: { sourceProductId: id },
        data: { costPrice: body.costPrice },
      });
    }
    await this.audit(
      operator,
      'product.update',
      'product',
      id,
      before,
      after,
      campusId,
    );
    // IKKRMZ：采购来源切换专项留痕（ADR-0001 决策 4 验收：操作人+切换前后
    // 来源+成本依据）。通用 product.update 已落全行快照；专项 action 让切换
    // 流水可按动作直接检索（null→值 的首次认领同样落此 action，before 为
    // null 可区分认领与切换）。
    if (
      body.procurementMode !== undefined &&
      body.procurementMode !== before.procurementMode
    )
      await this.audit(
        operator,
        'product.procurement-switch',
        'product',
        id,
        {
          procurementMode: before.procurementMode,
          localPurchasePrice: before.localPurchasePrice,
          costPrice: before.costPrice,
          wholesalePrice: before.wholesalePrice,
          stock: before.stock,
        },
        {
          procurementMode: after.procurementMode,
          localPurchasePrice: after.localPurchasePrice,
          costPrice: after.costPrice,
          wholesalePrice: after.wholesalePrice,
          stock: after.stock,
        },
        campusId,
      );
    return after;
  }

  /** 批量放行/回收（IKCKX4）：作用域=campusId（官方库视角只动官方行，
   *  本校区视角只动本校区行）；越界 id 由 updateMany 天然忽略，返回实际更新数。 */
  async batchUpdateProductStatus(
    ids: string[],
    status: 'on-sale' | 'off-sale',
    operator: string,
    campusId: string,
  ) {
    if (!ids.length) return { count: 0 };
    const result = await this.db.product.updateMany({
      where: {
        id: { in: ids },
        campusId,
        // IKKRMX：官方库视角的批量放行/回收不连坐组织目录行（组织行自管）
        ...(campusId === OFFICIAL_CAMPUS_ID ? { organizationId: null } : {}),
      },
      data: { status },
    });
    await this.audit(
      operator,
      'product.batch-status',
      'product',
      `batch:${ids.length}`,
      { ids, campusId },
      { status, count: result.count },
      campusId,
    );
    return { count: result.count };
  }

  /**
   * 校区从官方库导入商品（IKAJSO 道哥决策版）：复制官方资料落本校区，
   * 本地售价（price）/上下架（status）/库存（stock）自管——导入初始下架 +
   * 零库存，校区定价备货后自行上架。幂等：同 sourceProductId 已导入跳过；
   * 条码撞本校区自建商品跳过（@@unique[campusId,barcode]）。
   *
   * IKKRMW（ADR-0001 决策 3）导入副本保护钉死：
   * - 副本行以 sourceProductId 保留来源关系（指向平台目录行），导入后即与
   *   源行解耦——平台行停用/回收（batch-status 按 campusId 作用域）不删除、
   *   不改动组织校区已有行；上游变化只产生「待同步」提示（pullUpstream 钉死）。
   * - 平台目录行是导入「源」不是「目标」：伪校区不可作为导入落点（最小校验）。
   */
  async importProducts(
    productIds: string[],
    operator: string,
    campusId: string,
  ) {
    if (campusId === OFFICIAL_CAMPUS_ID)
      throw new BadRequestException('平台目录行不可作为导入目标');
    const officials = await this.db.product.findMany({
      // IKC1AB：仅总部放行（on-sale）的商品可导入——候选池与导入双保险；
      // IKKRMW：导入源=平台目录行（catalogScope='platform'，伪校区解绑后
      // 仍按此口径收口，组织级导入属 IKKRMX 另立端点）
      where: {
        id: { in: productIds },
        campusId: OFFICIAL_CAMPUS_ID,
        catalogScope: 'platform',
        status: 'on-sale',
      },
    });
    const officialById = new Map(officials.map((o) => [o.id, o]));
    const existing = await this.db.product.findMany({
      where: { campusId, nightCatalog: false },
      select: { sourceProductId: true, barcode: true },
    });
    const importedSources = new Set(
      existing.map((x) => x.sourceProductId).filter(Boolean),
    );
    const campusBarcodes = new Set(
      existing.map((x) => x.barcode).filter(Boolean),
    );
    const imported: string[] = [];
    const skipped: { id: string; name: string; reason: string }[] = [];
    for (const id of productIds) {
      const official = officialById.get(id);
      if (!official) {
        skipped.push({ id, name: id, reason: '官方库中不存在该商品' });
        continue;
      }
      if (importedSources.has(official.id)) {
        skipped.push({
          id,
          name: official.name,
          reason: '已导入过，无需重复导入',
        });
        continue;
      }
      if (official.barcode && campusBarcodes.has(official.barcode)) {
        skipped.push({
          id,
          name: official.name,
          reason: `条码 ${official.barcode} 与本校区现有商品冲突`,
        });
        continue;
      }
      // IKKA1S：类别重映射到本校区副本（缺失自动建）
      const campusCategoryId = await this.remapCategoryToCampus(
        official.categoryId,
        campusId,
      );
      const created = await this.db.product.create({
        data: {
          campusId,
          // IKKRMW：导入副本=组织校区行（显式钉死口径；与缺省一致）
          catalogScope: 'campus',
          barcode: official.barcode,
          name: official.name,
          subtitle: official.subtitle,
          categoryId: campusCategoryId,
          // 售价/划线价取官方价起步，校区可改；库存归校区，导入为 0
          price: official.price,
          originalPrice: official.originalPrice,
          // IKC1AC：批发价/进货价快照随导入落校区行（校区端展示批发价，
          // 进货价仅数据留档、校区出口剔除）
          costPrice: official.costPrice,
          wholesalePrice: official.price,
          procurementMode: 'HQ',
          stock: 0,
          tag: official.tag,
          image: official.image,
          images: (official.images as Prisma.InputJsonValue) ?? undefined,
          description: official.description,
          weight: official.weight,
          // 单位属性（IKFOPU）：官方资料随导入落地校区行（校区只读）
          retailUnit: official.retailUnit,
          wholesaleUnit: official.wholesaleUnit,
          unitsPerCase: official.unitsPerCase,
          sales: 0,
          status: 'off-sale',
          sourceProductId: official.id,
          sourceSyncedAt: official.updatedAt,
        },
      });
      importedSources.add(official.id);
      if (official.barcode) campusBarcodes.add(official.barcode);
      imported.push(created.id);
      await this.audit(
        operator,
        'product.import',
        'product',
        created.id,
        null,
        {
          name: created.name,
          sourceProductId: official.id,
          officialName: official.name,
        },
        campusId,
      );
    }
    return {
      importedCount: imported.length,
      importedProductIds: imported,
      skipped,
    };
  }

  /**
   * 一键拉取官方库最新资料（IKAJSO）：只同步资料字段（名称/副题/划线价/
   * 标签/重量/图片/介绍/分类），不动本校区售价、上下架状态与库存；
   * 拉完记 sourceSyncedAt，「上游已更新」角标清零。
   *
   * IKKRMW（ADR-0001 决策 3）钉死：上游=平台目录行；上层修改只产生
   * 「待同步」提示（列表 upstreamChanged 角标），永不自动覆盖下层经营
   * 字段（售价/库存/状态）——资料也只有校区显式拉取才同步。
   *
   * IKKRMX（ADR-0001 决策 4）上游同步保护钉死（三层来源链 platform←org←campus
   * 逐层同口径）：组织目录行的 pullUpstream（后续 issue 落地）从平台目录行
   * 拉资料时，同样**永不自动覆盖组织层的经营字段**——组织供货价(price)/
   * 采购来源(supplyMode)/经营状态(status) 只由组织显式修改；组织行→校区
   * 副本（orgCatalogId 链）亦然。上层变化一律只产生「待同步」提示。
   */
  async pullUpstream(id: string, operator: string, campusId: string) {
    const local = await this.db.product.findFirst({
      where: { id, campusId, nightCatalog: false },
    });
    if (!local) throw new NotFoundException('商品不存在');
    if (!local.sourceProductId)
      throw new BadRequestException('自建商品无官方库来源，无需拉取');
    // 上游=平台目录行（campus-official 伪校区；IKKRMX 解绑后改按
    // catalogScope='platform' 定位，行为不变）
    const official = await this.db.product.findFirst({
      where: { id: local.sourceProductId, campusId: OFFICIAL_CAMPUS_ID },
    });
    if (!official)
      throw new BadRequestException('官方库中该商品已被删除，无法拉取');
    const categoryId = await this.remapCategoryToCampus(
      official.categoryId,
      campusId,
    );
    const after = await this.db.product.update({
      where: { id },
      data: {
        name: official.name,
        subtitle: official.subtitle,
        originalPrice: official.originalPrice,
        // IKC1AC：总部改价（批发价/进货价）随拉取同步到校区行
        wholesalePrice: official.price,
        costPrice: official.costPrice,
        tag: official.tag,
        image: official.image,
        images: (official.images as Prisma.InputJsonValue) ?? undefined,
        description: official.description,
        categoryId,
        weight: official.weight,
        // 单位属性（IKFOPU）：官方改动随拉取同步（校区行只读语义闭环）
        retailUnit: official.retailUnit,
        wholesaleUnit: official.wholesaleUnit,
        unitsPerCase: official.unitsPerCase,
        sourceSyncedAt: official.updatedAt,
      },
    });
    await this.audit(
      operator,
      'product.pull-upstream',
      'product',
      id,
      { name: local.name, sourceSyncedAt: local.sourceSyncedAt },
      { name: after.name, sourceSyncedAt: after.sourceSyncedAt },
      campusId,
    );
    return after;
  }
  inventory(campusId: string, categoryId?: string, costRead = true) {
    return this.supplyChainSvc.inventory(
      campusId,
      categoryId,
      costRead,
      (...args) => this.products(...args),
    );
  }
  stockIn(body: StockInDto, operator: string, campusId: string) {
    return this.supplyChainSvc.stockIn(body, operator, campusId);
  }
  adjustStock(body: AdjustStockDto, operator: string, campusId: string) {
    return this.supplyChainSvc.adjustStock(body, operator, campusId);
  }
  stocktake(body: StocktakeDto, operator: string, campusId: string) {
    return this.supplyChainSvc.stocktake(body, operator, campusId);
  }
  stocktakeStats(start?: string, end?: string, campusId?: string) {
    return this.supplyChainSvc.stocktakeStats(start, end, campusId);
  }
  restockBatches(hqScope: boolean, campusId: string) {
    return this.supplyChainSvc.restockBatches(hqScope, campusId);
  }
  createRestockBatch(body: CreateRestockBatchDto, operator: string) {
    return this.supplyChainSvc.createRestockBatch(body, operator);
  }
  updateRestockBatch(
    id: string,
    body: UpdateRestockBatchDto,
    operator: string,
  ) {
    return this.supplyChainSvc.updateRestockBatch(id, body, operator);
  }
  closeRestockBatch(id: string, operator: string) {
    return this.supplyChainSvc.closeRestockBatch(id, operator);
  }
  restockBatchDetail(id: string, hqScope: boolean, campusId: string) {
    return this.supplyChainSvc.restockBatchDetail(id, hqScope, campusId);
  }
  restockOrders(
    hqScope: boolean,
    campusId: string,
    query: { batchId?: string; status?: string },
  ) {
    return this.supplyChainSvc.restockOrders(hqScope, campusId, query);
  }
  restockOrderDetail(id: string, hqScope: boolean, campusId: string) {
    return this.supplyChainSvc.restockOrderDetail(id, hqScope, campusId);
  }
  saveRestockOrder(
    batchId: string,
    body: SaveRestockOrderDto,
    operator: string,
    campusId: string,
  ) {
    return this.supplyChainSvc.saveRestockOrder(
      batchId,
      body,
      operator,
      campusId,
    );
  }
  deleteRestockOrder(orderId: string, operator: string, campusId: string) {
    return this.supplyChainSvc.deleteRestockOrder(orderId, operator, campusId);
  }
  auditRestockOrder(
    orderId: string,
    body: AuditRestockOrderDto,
    operator: string,
  ) {
    return this.supplyChainSvc.auditRestockOrder(orderId, body, operator);
  }
  createPurchaseRecord(
    body: CreatePurchaseRecordDto,
    operator: string,
    campusId: string,
  ) {
    return this.supplyChainSvc.createPurchaseRecord(body, operator, campusId);
  }
  purchaseRecords(
    start?: string,
    end?: string,
    campusId?: string,
    keyword?: string,
  ) {
    return this.supplyChainSvc.purchaseRecords(start, end, campusId, keyword);
  }
  purchaseOrders() {
    return this.supplyChainSvc.purchaseOrders();
  }
  purchaseOrderDetail(id: string) {
    return this.supplyChainSvc.purchaseOrderDetail(id);
  }
  createPurchaseOrder(
    batchId: string,
    body: CreatePurchaseOrderDto,
    operator: string,
  ) {
    return this.supplyChainSvc.createPurchaseOrder(batchId, body, operator);
  }
  receivePurchaseOrder(
    id: string,
    body: ReceivePurchaseOrderDto,
    operator: string,
  ) {
    return this.supplyChainSvc.receivePurchaseOrder(id, body, operator);
  }
  closePurchaseOrder(
    id: string,
    body: ClosePurchaseOrderDto,
    operator: string,
  ) {
    return this.supplyChainSvc.closePurchaseOrder(id, body, operator);
  }
  reopenPurchaseOrder(id: string, operator: string) {
    return this.supplyChainSvc.reopenPurchaseOrder(id, operator);
  }
  shipRestockOrder(id: string, body: ShipRestockOrderDto, operator: string) {
    return this.supplyChainSvc.shipRestockOrder(id, body, operator);
  }
  confirmRestockReceipt(id: string, operator: string, campusId: string) {
    return this.supplyChainSvc.confirmRestockReceipt(id, operator, campusId);
  }
  hqDailyReport(
    start: string,
    end: string,
    campusId?: string,
    costRead = true,
  ) {
    return this.analyticsSvc.hqDailyReport(start, end, campusId, costRead);
  }
  transferLogs(
    opts: { staffId?: string; start?: string; end?: string; campusId?: string },
    page = 1,
    pageSize = 20,
  ) {
    return this.analyticsSvc.transferLogs(opts, page, pageSize);
  }
  analyticsSummary(start: string, end: string, campusId?: string) {
    return this.analyticsSvc.analyticsSummary(start, end, campusId);
  }
  campusDailyReport(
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
    return this.analyticsSvc.campusDailyReport(start, end, opts);
  }
  battleMapBuilding(campusId: string, buildingId: string) {
    return this.analyticsSvc.battleMapBuilding(campusId, buildingId);
  }
  battleMapRoom(campusId: string, roomId: string) {
    return this.analyticsSvc.battleMapRoom(campusId, roomId);
  }
  restockShipmentDetail(orderId: string, hqScope: boolean, campusId: string) {
    return this.supplyChainSvc.restockShipmentDetail(
      orderId,
      hqScope,
      campusId,
    );
  }
  inventoryTxns(campusId: string, query: InventoryTxnQueryDto) {
    return this.supplyChainSvc.inventoryTxns(campusId, query);
  }

  /**
   * 订单列表（IKAJSP）：status 支持逗号分隔多状态——运营 Tab 是原始状态的
   * 分组（如「配送中」= waiting-first-mile,first-mile,last-mile），单值兼容旧下拉。
   * IKAJSL：campusId 空 = 总部跨校区视角（附 campusName 列）。
   */
  private buildOrdersWhere(
    status: string | undefined,
    campusId: string,
    deliveryMode?: string,
    start?: string,
    end?: string,
  ): Prisma.OrderWhereInput {
    const statuses =
      status && status !== 'all'
        ? status
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    return {
      ...(campusId ? { campusId } : {}),
      ...(statuses.length ? { status: { in: statuses } } : {}),
      // IKD6FG：配送方式筛选（instant/scheduled）
      ...(deliveryMode ? { deliveryMode } : {}),
      // IKJ9XQ 对账：创建时间范围（北京时间日界，与列表「下单时间」列同字段）
      ...(start || end
        ? {
            createdAt: {
              ...(start ? { gte: parseBeijingDateStart(start) } : {}),
              ...(end ? { lte: parseBeijingDateEnd(end) } : {}),
            },
          }
        : {}),
    };
  }

  private async enrichOrders(
    xs: Array<
      Prisma.OrderGetPayload<{
        include: {
          user: { select: { id: true; nickname: true; phone: true } };
          campus: {
            select: { name: true; shortName: true; warehouseName: true };
          };
        };
      }>
    >,
    costRead: boolean,
  ) {
    // IKB5P5：items 快照不含库位，按 productId 回查实时库位（拣货看当前库位，
    // 商品调位后历史单也指向新位置）；查不到（官方库下架）回落空。
    const productIds = [
      ...new Set(
        xs.flatMap((x) =>
          ((x.items as any as Array<{ product?: { id?: string } }>) ?? [])
            .map((line) => line?.product?.id)
            .filter((id): id is string => !!id),
        ),
      ),
    ];
    const locationRows = productIds.length
      ? await this.db.product.findMany({
          where: { id: { in: productIds } },
          select: {
            id: true,
            location: true,
            locationCode: true,
            // IKFTK7 第三轮：历史单毛利估算用进货价（换算成每零售单位，与快照同口径）
            costPrice: true,
            unitsPerCase: true,
          },
        })
      : [];
    const locationById = new Map(locationRows.map((p) => [p.id, p]));
    const mapped = xs.map((x) => ({
      ...x,
      items: ((x.items as any as Array<{ product?: object }>) ?? []).map(
        (line) => {
          const live = line?.product
            ? locationById.get((line.product as { id?: string }).id ?? '')
            : undefined;
          // IKFTK7 第三轮（道哥拍板）：毛利成本口径 = 进货价。快照前历史单无
          // unitPurchaseCost 时补当前每单位进货成本供前端标「估算」展示；
          // 有快照的行绝不覆盖（快照是毛利的唯一精确口径）。
          // 进货价 0 = 成本 0 照补（道哥 2026-09-15：0 就按 0 计算，毛利=实收）
          const snapshotCost = (
            line?.product as { unitPurchaseCost?: number } | undefined
          )?.unitPurchaseCost;
          let estimate: number | undefined;
          if (live && snapshotCost == null) {
            estimate = perRetailUnitCostFen(live.costPrice, live.unitsPerCase);
          }
          return {
            ...line,
            product: {
              ...line.product,
              ...(live
                ? {
                    location: live.location,
                    locationCode: live.locationCode,
                    ...(estimate != null
                      ? { currentUnitPurchaseCost: estimate }
                      : {}),
                  }
                : {}),
            },
          };
        },
      ),
      productAmount: this.num(x.productAmount),
      deliveryFee: this.num(x.deliveryFee),
      discount: this.num(x.discount),
      payableAmount: this.num(x.payableAmount),
      // IKAJSL：跨校区列表需要校区列（单校区视角冗余无害）
      campusName: x.campus?.shortName || x.campus?.name || '',
      // 用户信息：手机号明文（道哥 2026-11-01 拍板：后台手机号不脱敏）
      user: {
        id: x.user.id,
        nickname: x.user.nickname,
        phone: x.user.phone ?? '',
      },
      userPhone: x.user.phone ?? '',
      packageNo:
        jsonStr((x.package as OrderPackageSnapshot | null)?.id) || '--',
    }));
    // IKKRMY：成本快照字段输出层裁剪（无 cost.read 不可见，前端毛利列同源隐藏）
    return costRead ? mapped : mapped.map((row) => trimOrderCost(row));
  }

  async orders(
    status: string | undefined,
    campusId: string,
    deliveryMode?: string,
    start?: string,
    end?: string,
    // IKKRMY：无 cost.read 时 items 行内成本快照/估算字段剔除（毛利列口径来源）
    costRead = true,
  ) {
    const xs = await this.db.order.findMany({
      where: this.buildOrdersWhere(status, campusId, deliveryMode, start, end),
      include: {
        user: { select: { id: true, nickname: true, phone: true } },
        // warehouseName：小票票头（IKBT6N）
        campus: {
          select: { name: true, shortName: true, warehouseName: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return this.enrichOrders(xs, costRead);
  }

  /** DB 层分页订单列表（无 keyword 时直接 skip/take，避免全表扫描与全量商品回查）。 */
  async ordersPage(
    status: string | undefined,
    campusId: string,
    deliveryMode: string | undefined,
    start: string | undefined,
    end: string | undefined,
    costRead: boolean,
    page?: string,
    pageSize?: string,
  ) {
    const { page: p, pageSize: size } = parsePagination(page, pageSize);
    const where = this.buildOrdersWhere(
      status,
      campusId,
      deliveryMode,
      start,
      end,
    );
    const [xs, total] = await Promise.all([
      this.db.order.findMany({
        where,
        include: {
          user: { select: { id: true, nickname: true, phone: true } },
          campus: {
            select: { name: true, shortName: true, warehouseName: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * size,
        take: size,
      }),
      this.db.order.count({ where }),
    ]);
    return {
      items: await this.enrichOrders(xs, costRead),
      page: p,
      pageSize: size,
      total,
    };
  }

  /** 订单状态计数（IKAJSP）：一次 groupBy 拉全量状态分布，Tab 角标用；先不做缓存，量级到了再说。
   *  IKAJSL：campusId 空 = 全校区合计。 */
  async orderStatusCounts(campusId: string) {
    const groups = await this.db.order.groupBy({
      by: ['status'],
      where: campusId ? { campusId } : {},
      _count: { _all: true },
    });
    return Object.fromEntries(groups.map((g) => [g.status, g._count._all]));
  }

  /**
   * 新订单与退款水位线（IKHFWV 30s 轮询）：今日（上海时区）已支付订单累计数 + 最新一单摘要，
   * 以及白天售后退款、夜宵售后/退款、跑腿退款的今日累计与最新摘要。
   * 累计口径不随状态流转回落——增量即新事件，防漏报。
   */
  async newOrderWatch(campusId: string) {
    const start = new Date();
    start.setUTCHours(16, 0, 0, 0); // 上海 00:00 = UTC 16:00（前一日）
    if (start.getTime() > Date.now())
      start.setTime(start.getTime() - 86400_000);
    const where = { paidAt: { gte: start }, ...(campusId ? { campusId } : {}) };
    const dayRefundWhere = {
      createdAt: { gte: start },
      ...(campusId ? { order: { campusId } } : {}),
    };
    const nightAfterSaleWhere = {
      afterSaleStatus: 'requested',
      ...(campusId ? { store: { campusId } } : {}),
    };
    const nightRefundWhere = {
      createdAt: { gte: start },
      ...(campusId ? { store: { campusId } } : {}),
    };
    const [
      count,
      latest,
      dayRefundCount,
      dayRefundLatest,
      nightAfterSaleCount,
      nightAfterSaleLatest,
      nightRefundCount,
      nightRefundLatest,
      parcelRefundRows,
      parcelRefundLatestRows,
    ] = await Promise.all([
      this.db.order.count({ where }),
      this.db.order.findFirst({
        where,
        orderBy: { paidAt: 'desc' },
        select: { id: true, orderNo: true, payableAmount: true },
      }),
      this.db.refund.count({ where: dayRefundWhere }),
      this.db.refund.findFirst({
        where: dayRefundWhere,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          amount: true,
          order: { select: { orderNo: true } },
        },
      }),
      this.db.nightOrder.count({ where: nightAfterSaleWhere }),
      this.db.nightOrder.findFirst({
        where: nightAfterSaleWhere,
        orderBy: { createdAt: 'desc' },
        select: { id: true, orderNo: true, payableAmount: true },
      }),
      this.db.nightRefund.count({ where: nightRefundWhere }),
      this.db.nightRefund.findFirst({
        where: nightRefundWhere,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          totalAmount: true,
          order: { select: { orderNo: true } },
        },
      }),
      campusId
        ? this.db.$queryRaw<Array<{ count: number }>>`
            SELECT COUNT(*)::int AS count
            FROM "ParcelRefundLine" r
            JOIN "ParcelOrder" o ON o.id = r."orderId"
            WHERE r."createdAt" >= ${start} AND o."campusId" = ${campusId}
          `
        : this.db.$queryRaw<Array<{ count: number }>>`
            SELECT COUNT(*)::int AS count
            FROM "ParcelRefundLine" r
            WHERE r."createdAt" >= ${start}
          `,
      campusId
        ? this.db.$queryRaw<
            Array<{ id: string; orderNo: string; amount: number }>
          >`
            SELECT r.id, r."orderId" AS "orderNo", r.amount
            FROM "ParcelRefundLine" r
            JOIN "ParcelOrder" o ON o.id = r."orderId"
            WHERE r."createdAt" >= ${start} AND o."campusId" = ${campusId}
            ORDER BY r."createdAt" DESC
            LIMIT 1
          `
        : this.db.$queryRaw<
            Array<{ id: string; orderNo: string; amount: number }>
          >`
            SELECT r.id, r."orderId" AS "orderNo", r.amount
            FROM "ParcelRefundLine" r
            WHERE r."createdAt" >= ${start}
            ORDER BY r."createdAt" DESC
            LIMIT 1
          `,
    ]);
    const parcelLatest = parcelRefundLatestRows[0] ?? null;
    return {
      todayPaid: count,
      latest,
      refunds: {
        day: {
          count: dayRefundCount,
          latest: dayRefundLatest
            ? {
                id: dayRefundLatest.id,
                orderNo: dayRefundLatest.order.orderNo,
                amount: dayRefundLatest.amount,
              }
            : null,
        },
        nightAfterSale: {
          count: nightAfterSaleCount,
          latest: nightAfterSaleLatest
            ? {
                id: nightAfterSaleLatest.id,
                orderNo: nightAfterSaleLatest.orderNo,
                amount: nightAfterSaleLatest.payableAmount,
              }
            : null,
        },
        night: {
          count: nightRefundCount,
          latest: nightRefundLatest
            ? {
                id: nightRefundLatest.id,
                orderNo: nightRefundLatest.order.orderNo,
                amount: nightRefundLatest.totalAmount,
              }
            : null,
        },
        parcel: {
          count: Number(parcelRefundRows[0]?.count ?? 0),
          latest: parcelLatest
            ? {
                id: parcelLatest.id,
                orderNo: parcelLatest.orderNo,
                amount: Number(parcelLatest.amount),
              }
            : null,
        },
      },
    };
  }

  async order(
    id: string,
    campusId: string,
    costRead = true,
    withDeliveryChain = false,
  ) {
    const x = await this.db.order.findFirst({
      where: { id, ...(campusId ? { campusId } : {}) },
      include: {
        // IKRQR7：转单留痕（新→旧），订单详情显示谁在何时从何状态转出
        transferLogs: {
          orderBy: { createdAt: 'desc' },
          include: { staff: { select: { name: true, staffNo: true } } },
        },
      },
    });
    if (!x) throw new NotFoundException('订单不存在');
    // IKKRMY：订单详情同列表口径——无 cost.read 剔除行内成本快照（内部
    // 调用方（orderAction/补打小票）走缺省 true，不受影响）
    const base = costRead ? x : trimOrderCost(x);
    const transferLogs = x.transferLogs.map((t) => ({
      id: t.id,
      staffName: t.staff.name,
      staffNo: t.staff.staffNo,
      fromStatus: t.fromStatus,
      createdAt: t.createdAt.toISOString(),
    }));
    // 配送链（IKP0AP）：仅后台订单详情端点开启——内部调用（orderAction/
    // 手动改状态/补打小票）复用本方法做审计 before 快照，带链会污染 diff。
    if (!withDeliveryChain) return { ...base, transferLogs };
    return {
      ...base,
      transferLogs,
      deliveryChain: await this.deliveryChain(id, x.riderId),
    };
  }

  /**
   * 配送链（IKP0AP）：订单详情组装骑手/楼长的姓名+电话+工号，后台可直接拨号。
   * - rider：order.riderId → Staff（接单配送员；未接单为 null）；
   * - manager：Commission 按 orderId 反查楼长角色（building-manager/
   *   intern-building-manager）取最近一条——订单无楼长列，送达时落库的提成
   *   快照是唯一可靠的「本单楼长」凭证；customer-pickup/员工配送组织无楼长
   *   链路时为 null。骑手/楼长按 staff.role 天然区分，各取其一（详情页单查，
   *   性能无虞）。
   */
  private async deliveryChain(orderId: string, riderId: string | null) {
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

  /**
   * IKKRMV 后台员工配送动作迁移表（组织 B，Organization.deliveryMode=
   * 'staff_delivery'）。两种模式共用订单状态语义——复用既有 12 态状态机
   * （common/order-state.ts IKKRMV 注释段），不新增状态：组织 B 无骑手/
   * 楼长链路，waiting-handover/last-mile 交接微状态不经过——
   * - staff-deliver：waiting-first-mile → first-mile（员工取货出发，同骑手
   *   depart 语义）；
   * - staff-complete：first-mile/last-mile → delivered（员工送达寝室，无楼长
   *   交接；last-mile 兼容后台 advance/手动改状态推进到末段的在途单）。
   * 不生成提成快照：员工配送不进骑手提成链路（Commission 仅由骑手端
   * delivered 动作产生，FulfillmentService.updateTask）。
   */
  private static readonly STAFF_DELIVERY_ACTIONS: Record<
    string,
    Record<string, OrderStatus>
  > = {
    'staff-deliver': { 'waiting-first-mile': 'first-mile' },
    'staff-complete': { 'first-mile': 'delivered', 'last-mile': 'delivered' },
  };

  async orderAction(
    id: string,
    action: string,
    operator: string,
    campusId: string,
  ) {
    const order = await this.order(id, campusId);
    let result: unknown;
    if (action === 'cancel')
      result = await this.business.cancel(order.userId, id);
    else if (action === 'advance')
      result = await this.business.advance(order.userId, id);
    // 仓库出库（IKA0UQ）：paid/picking 一步转待配送 + 出库流水，仓储角色可用。
    else if (action === 'outbound')
      result = await this.business.outbound(id, operator);
    else if (action === 'mark-exception')
      result = await this.db.order.update({
        where: { id },
        data: { status: 'exception', statusText: '运营标记异常' },
      });
    // IKKRMV 后台员工配送（staff_delivery 组织）：出库后订单不进骑手任务池
    // （不入池不通知），配送与送达由以下两个后台动作完成同一状态机推进。
    else if (action === 'staff-deliver' || action === 'staff-complete') {
      // 骑手配送模式校区不认员工配送动作（组织 A 走骑手小程序履约，禁串道）。
      if (!(await campusStaffDelivery(this.db, order.campusId)))
        throw new BadRequestException('该校区为骑手配送模式，无员工配送操作');
      const next =
        AdminService.STAFF_DELIVERY_ACTIONS[action][order.status] ?? null;
      if (!next)
        throw new BadRequestException(
          ['paid', 'picking'].includes(order.status)
            ? '订单尚未出库，请先在管理后台完成出库'
            : `当前订单状态为「${order.statusText}」，不能执行此操作`,
        );
      // 条件更新：并发推进（双人操作/与手动改状态撞车）时仅一笔生效。
      const won = await this.db.order.updateMany({
        where: { id, status: order.status },
        data: {
          status: next,
          statusText: ORDER_STATUS_TEXT[next],
          timeline: markTimelineStep(order.timeline, next),
        },
      });
      if (!won.count)
        throw new BadRequestException('订单状态已变化，请刷新后重试');
      result = await this.db.order.findUniqueOrThrow({ where: { id } });
      // 渠道推送（IK8W5M）：与履约端出发/送达同口径——fire-and-forget 订阅
      // 消息（未配置静默跳过），两种模式对用户可见的「配送中/已送达」推送
      // 语义一致。
      void this.push?.orderStatusPush({
        id,
        userId: order.userId,
        orderNo: order.orderNo,
        status: next,
        statusText: ORDER_STATUS_TEXT[next],
        payableAmount: order.payableAmount,
      });
    } else throw new BadRequestException('不支持的订单操作');
    await this.audit(
      operator,
      `order.${action}`,
      'order',
      id,
      order,
      result,
      campusId,
    );
    return result;
  }

  /**
   * 补打小票（IKBT6N）：芯烨云重推订单小票（支付成功时已自动打，本端点兜底
   * 缺纸/卡纸重打场景）。校区隔离复用 this.order；写审计日志留痕。
   * 补打跟随绑定打印机联数（IKCZOX）：补=重现整套票。
   */
  async reprintReceipt(id: string, operator: string, campusId: string) {
    if (!this.printer?.accountConfigured)
      throw new BadRequestException(
        '打印机未配置，请联系平台管理员配置芯烨云凭证',
      );
    const order = await this.order(id, campusId);
    // IKBW0Q：校区绑定打印机优先，未绑定回落 env 试点单机；copies 随绑定带出；
    // IKFFHO：联间发送间隔随绑定带出（补打同样应用间隔）
    const bound = await this.db.printer.findUnique({
      where: { campusId: order.campusId },
      select: { sn: true, status: true, copies: true, copiesGapSeconds: true },
    });
    const active = bound && bound.status === 'active' ? bound : null;
    if (!active?.sn)
      throw new BadRequestException(
        '本校区尚未绑定打印机，请先在「打印机」页绑定',
      );
    const campus = await this.db.campus.findUnique({
      where: { id: order.campusId },
      select: { warehouseName: true },
    });
    const receiptContext: ReceiptOrderContext = {
      id: order.id,
      orderNo: order.orderNo,
      campusId: order.campusId,
      // IKHFDZ：带出已有序号→printOrderReceipt 复用（补打同单同号）
      dailySeq: order.dailySeq,
      warehouseName: campus?.warehouseName ?? '',
      deliveryMode: order.deliveryMode,
      deliverySlot: order.deliverySlot,
      estimatedArrival: order.estimatedArrival,
      remark: order.remark,
      createdAt: order.createdAt,
      address: (order.address as ReceiptOrderContext['address']) ?? null,
      items: Array.isArray(order.items)
        ? (order.items as ReceiptOrderContext['items'])
        : [],
      productAmount: Number(order.productAmount),
      deliveryFee: Number(order.deliveryFee),
      discount: Number(order.discount),
      payableAmount: Number(order.payableAmount),
    };
    // IKD6H4：库位实时注入（分拣备货单要「现在放哪」）
    receiptContext.items = await this.printer.attachLocations(
      receiptContext.items,
    );
    await this.printer.printOrderReceipt(
      receiptContext,
      active.sn,
      active.copies,
      active.copiesGapSeconds,
    );
    await this.audit(
      operator,
      'order.print-receipt',
      'order',
      id,
      null,
      { orderNo: order.orderNo },
      campusId,
    );
    return { printed: true, orderNo: order.orderNo };
  }

  /* ---------- 校区打印机绑定（IKBW0Q） ---------- */
  // IKC1AF 口径：打印机与校区为一对一（一校区一台，campusId 唯一约束），
  // 后台按「编辑页」形态管理；一台多机需求出现时再扩 Printer.campusId 唯一约束。
  async printers(campusId: string) {
    const rows = await this.db.printer.findMany({
      where: { campusId },
      orderBy: { createdAt: 'desc' },
      // IKC1AF：带出归属校区（列表/编辑页展示）
      include: { campus: { select: { name: true, shortName: true } } },
    });
    return rows.map((r) => ({
      ...r,
      campusName: r.campus?.shortName || r.campus?.name || '',
    }));
  }

  /** 绑定/换绑（IKBW0Q）：先在芯烨云侧把终端加进开发者账号（幂等），成功后
   *  upsert 本校区记录（一校区一台，换绑覆盖原记录）。 */
  async bindPrinter(body: BindPrinterDto, operator: string, campusId: string) {
    if (!campusId) throw new BadRequestException('仅校区账号可绑定打印机');
    if (!this.printer) throw new BadRequestException('打印服务未启用');
    // IKC3FF：芯烨云无按台密钥，绑定只凭 SN（归属校验在云端）
    await this.printer.addPrinter(body.sn, body.name);
    let row;
    try {
      // IKCZOX：copies 随绑定表单落库（缺省 1=旧票面）；
      // IKFFHO：联间发送间隔随表单落库（缺省 0=单次 POST 拼联）
      const copies = body.copies ?? 1;
      const copiesGapSeconds = body.copiesGapSeconds ?? 0;
      row = await this.db.printer.upsert({
        where: { campusId },
        create: {
          campusId,
          name: body.name,
          sn: body.sn,
          key: '',
          copies,
          copiesGapSeconds,
        },
        update: {
          name: body.name,
          sn: body.sn,
          key: '',
          copies,
          copiesGapSeconds,
          status: 'active',
        },
      });
    } catch (error) {
      // sn 全局唯一：被其他校区占用时给可读提示
      if (String(error).includes('Unique'))
        throw new BadRequestException('该打印机已被其他校区绑定');
      throw error;
    }
    await this.audit(
      operator,
      'printer.bind',
      'printer',
      row.id,
      null,
      { name: row.name, sn: row.sn },
      campusId,
    );
    return row;
  }

  async unbindPrinter(id: string, operator: string, campusId: string) {
    const row = await this.db.printer.findFirst({ where: { id, campusId } });
    if (!row) throw new NotFoundException('打印机不存在');
    await this.db.printer.delete({ where: { id: row.id } });
    // 仅删本地绑定记录；芯烨云账号侧的终端绑定保留（无害，重绑幂等）
    await this.audit(
      operator,
      'printer.unbind',
      'printer',
      id,
      { name: row.name, sn: row.sn },
      null,
      campusId,
    );
    return row;
  }

  /** 测试打印（IKBW0Q）：绑定后连通性验证；云端失败原样透传给后台提示。 */
  async testPrintPrinter(id: string, operator: string, campusId: string) {
    const row = await this.db.printer.findFirst({ where: { id, campusId } });
    if (!row) throw new NotFoundException('打印机不存在');
    if (!this.printer) throw new BadRequestException('打印服务未启用');
    try {
      await this.printer.printTest(row.sn);
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : '测试打印失败',
      );
    }
    await this.audit(
      operator,
      'printer.test-print',
      'printer',
      id,
      null,
      { sn: row.sn },
      campusId,
    );
    return { printed: true, sn: row.sn };
  }

  /**
   * 手动改订单状态（IKA0UT）：运营兜底工具（异常处理/客服纠偏）。仅接受
   * 12 态白名单，statusText 用标准文案，原因写入审计日志（after.reason）留痕。
   */
  async updateOrderStatus(
    id: string,
    body: UpdateOrderStatusDto,
    operator: string,
    campusId: string,
  ) {
    const before = await this.order(id, campusId);
    if (!ORDER_STATUSES.includes(body.status as OrderStatus))
      throw new BadRequestException(`未知订单状态：${body.status}`);
    // 2026-10-16 道哥定稿（A 方案）：钱货不清/已完结五态禁改——本弹窗只管
    // 履约中的单（paid→delivered 各态可改，→异常是送达纠纷的兜底）。
    // 未支付走支付/超时；取消/退款/完成走逆向专案（客服人工），复活即双花。
    const FROZEN_BEFORE_STATUSES = [
      'pending-payment', // 未实际支付（改 paid=未收款先发货，且真支付回调会被拒、钱挂起）
      'cancelled', // 用户取消/支付超时（DB 同状态仅文案区分）
      'refunded', // 已退款，复活=双花
      'completed', // 已完成（提成已结算），改异常无回滚
      'after-sales', // 售后审核中——Refund 落账条件 status='after-sales'，改走卡死退款流程
    ];
    if (FROZEN_BEFORE_STATUSES.includes(before.status))
      throw new BadRequestException(
        `订单当前状态（${before.statusText}）不可修改`,
      );
    // 2026-10-16 道哥拍板：delivered/completed 开放运营补录（线下送达/骑手
    // 不用小程序/楼长失联的兜底）。守三条换证据链：
    // ① 原因后端强制必填（前端 reason 校验只是第一道）；
    // ② 前置态由五态冻结守卫统一把关（钱货不清/已完结不可改入）；
    // ③ delivered 补录与履约端 delivered 钩子同口径：同事务生成提成快照
    //    （@@unique 幂等，跳档直达 completed 也补——钩子没跑过）+ 用户收货
    //    通知（orderStatusPush 订阅消息带短信兜底）。
    if (
      (body.status === 'delivered' || body.status === 'completed') &&
      !body.reason?.trim()
    )
      throw new BadRequestException('补录已送达/已完成必须填写变更原因');
    if (before.status === body.status) return before;
    // 条件更新+提成同事务：与并发推进（骑手动作/用户确认/另一管理员）互斥
    const after = await this.db.$transaction(async (tx) => {
      const won = await tx.order.updateMany({
        where: { id, status: before.status },
        data: {
          status: body.status,
          // delivered 补录文案与履约端 customer-pickup 分支同款（普适楼下/寝室）
          statusText:
            body.status === 'delivered'
              ? '已送达，待确认收货'
              : ORDER_STATUS_TEXT[body.status as OrderStatus],
          timeline: markTimelineStep(before.timeline, body.status),
        },
      });
      if (!won.count)
        throw new BadRequestException('订单状态已变化，请刷新重试');
      // 运营强制取消（履约中→cancelled）补券释放：与用户自助 cancel 同款
      // （locked/used→released）。原实现裸改状态不释放，券永久锁死。
      if (body.status === 'cancelled' && before.couponId)
        await tx.userCoupon.updateMany({
          where: {
            id: before.couponId,
            status: { in: ['locked', 'used'] },
          },
          data: { status: 'released' },
        });
      if (body.status === 'delivered' || body.status === 'completed')
        await this.commissions.recordForDelivered(tx, {
          ...before,
          status: body.status,
        });
      return tx.order.findUniqueOrThrow({ where: { id } });
    });
    await this.audit(
      operator,
      'order.manual-status',
      'order',
      id,
      { status: before.status, statusText: before.statusText },
      { status: after.status, reason: body.reason ?? '' },
      campusId,
    );
    // 用户收货通知（fire-and-forget 静默）：delivered 补录必推；completed
    // 仅跳档直达时推（从 delivered 正常确认来的已推过，不重复打扰）
    if (
      body.status === 'delivered' ||
      (body.status === 'completed' && before.status !== 'delivered')
    )
      void this.push?.orderStatusPush({
        id: after.id,
        userId: after.userId,
        orderNo: after.orderNo,
        status: after.status,
        statusText: after.statusText,
        payableAmount: after.payableAmount,
      });
    // 2026-09-09：手动置「已到楼下待交接」与履约端 arrive 同口径——补推该楼栋
    // 全部楼长/实习楼长订阅消息（fire-and-forget 静默；上方同态早退已兜住幂等）。
    // 道哥 2026-09-09：配送中（first-mile）同样补推，双时点与履约端一致。
    if (body.status === 'waiting-handover')
      void this.push?.notifyManagerOnArrive(id);
    if (body.status === 'first-mile')
      void this.push?.notifyManagersOnDepart(id);
    return after;
  }
  locations(campusId: string) {
    return this.supplyChainSvc.locations(campusId);
  }
  createLocation(body: CreateLocationDto, operator: string, campusId: string) {
    return this.supplyChainSvc.createLocation(body, operator, campusId);
  }
  updateLocation(
    id: string,
    body: UpdateLocationDto,
    operator: string,
    campusId: string,
  ) {
    return this.supplyChainSvc.updateLocation(id, body, operator, campusId);
  }
  deleteLocation(id: string, operator: string, campusId: string) {
    return this.supplyChainSvc.deleteLocation(id, operator, campusId);
  }

  /** IKB5PA：status 过滤（online/paused/offline），不传 = 全部在职口径（除 deleted）。 */
  async staff(
    campusId: string,
    status?: string,
    role?: string,
    duty?: string,
    dutyReview?: string,
  ) {
    if (duty && !['day', 'night', 'both'].includes(duty))
      throw new BadRequestException('负责业务无效');
    if (dutyReview && dutyReview !== 'pending')
      throw new BadRequestException('职责核对状态无效');
    const dutyFilter: Prisma.StaffWhereInput =
      dutyReview === 'pending' ? { dutyReviewPending: true } : {};
    if (duty) {
      dutyFilter.role = 'building-manager';
      dutyFilter.dayDuty = duty !== 'night';
      if (duty !== 'night')
        dutyFilter.nightStores =
          duty === 'both' ? { some: { campusId } } : { none: { campusId } };
    }
    const xs = await this.db.staff.findMany({
      where: {
        campusId,
        ...(status ? { status } : { status: { not: 'deleted' } }),
        // IKD6FG：角色筛选（楼长/全职/兼职）
        ...(role ? { role } : {}),
        AND: dutyFilter,
      },
      include: {
        buildingRef: true,
        nightStores: {
          where: { campusId },
          select: {
            id: true,
            buildingId: true,
            building: { select: { name: true } },
          },
        },
      },
      orderBy: { staffNo: 'asc' },
    });
    return xs.map((x) => ({
      ...x,
      onTimeRate: this.num(x.onTimeRate),
      proofRate: x.proofRate == null ? null : this.num(x.proofRate),
      income: this.num(x.income),
      online: x.status === 'online',
    }));
  }

  /** 服务范围（IKGVOO，2026-09-18 道哥定版）：员工可选所属校区——必须是真实
   *  运营校区（type=campus，拒绝 official/hq 伪校区），缺省回落账号绑定校区。 */
  private async staffCampus(tx: Prisma.TransactionClient, campusId: string) {
    const campus = await tx.campus.findFirst({
      where: { id: campusId, type: 'campus' },
      select: { id: true, name: true },
    });
    if (!campus)
      throw new BadRequestException('所属校区不存在或不可用，请先选择服务范围');
    return campus;
  }

  private async staffBuilding(
    tx: Prisma.TransactionClient,
    campusId: string,
    buildingId: string,
    role: string,
    staffId?: string,
  ) {
    const building = await tx.building.findFirst({
      where: { id: buildingId, campusId },
      select: { name: true },
    });
    if (!building) throw new BadRequestException('楼栋不存在');
    if (
      role === 'building-manager' &&
      (await tx.staff.findFirst({
        where: {
          buildingId,
          dayDuty: true,
          role,
          status: { not: 'deleted' },
          ...(staffId ? { id: { not: staffId } } : {}),
        },
        select: { id: true },
      }))
    )
      throw new BadRequestException('该楼栋已有在职楼长');
    return building.name;
  }

  private staffRoleText(role: string, building: string, dayDuty: boolean) {
    if (role === 'building-manager')
      return dayDuty ? `${building}楼长` : '夜店楼长';
    if (role === 'intern-building-manager') return `${building}实习楼长`;
    return role === 'fulltime-rider' ? '全职配送员' : '兼职配送员';
  }

  /** Awaiting first/last-mile fulfillment still belongs to the current day assignment. */
  private async assertDayHandover(
    tx: Prisma.TransactionClient,
    staff: {
      campusId: string;
      buildingId: string | null;
      building: string;
      role: string;
      dayDuty: boolean;
    },
  ) {
    if (
      !staff.dayDuty ||
      !staff.buildingId ||
      !['building-manager', 'intern-building-manager'].includes(staff.role)
    )
      return;
    const order = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Order"
      WHERE "campusId" = ${staff.campusId}
        AND status IN ('pending-payment','paid','picking','waiting-first-mile','arrived','first-mile','waiting-handover','last-mile')
        AND (address->>'buildingId' = ${staff.buildingId}
             OR (address->>'buildingId' IS NULL AND address->>'buildingName' = ${staff.building}))
        AND (package->>'lastMileMode') IS DISTINCT FROM 'customer-pickup'
      LIMIT 1`;
    if (order.length)
      throw new BadRequestException(
        '原负责楼栋还有未完成的白天订单，请先完成履约后交接',
      );
  }

  async createStaff(body: CreateStaffDto, operator: string, campusId: string) {
    const staff = await withDepositReview(
      () =>
        this.db.$transaction(
          async (tx) => {
            await lockManagerAssignments(tx);
            const target = await this.staffCampus(
              tx,
              body.campusId || campusId,
            );
            if (
              await tx.staff.findUnique({
                where: { staffNo: body.staffNo },
                select: { id: true },
              })
            )
              throw new BadRequestException('工号已存在');
            const dayDuty = body.dayDuty ?? true;
            const isManager = [
              'building-manager',
              'intern-building-manager',
            ].includes(body.role);
            if (
              (!dayDuty || body.nightStoreId) &&
              body.role !== 'building-manager'
            )
              throw new BadRequestException('夜店负责人须为正式楼长');
            if (!dayDuty && !body.nightStoreId)
              throw new BadRequestException('仅夜店楼长必须指定负责的夜店');
            if (!dayDuty && body.buildingId)
              throw new BadRequestException('仅夜店楼长无需绑定白天楼栋');
            if (!isManager && body.buildingId)
              throw new BadRequestException('配送员角色无需绑定楼栋');
            if (isManager && dayDuty && !body.buildingId)
              throw new BadRequestException('楼长必须绑定楼栋');
            const building = body.buildingId
              ? await this.staffBuilding(
                  tx,
                  target.id,
                  body.buildingId,
                  body.role,
                )
              : target.name;
            const created = await tx.staff.create({
              data: {
                campusId: target.id,
                name: body.name,
                role: body.role,
                dayDuty,
                roleText: this.staffRoleText(body.role, building, dayDuty),
                staffNo: body.staffNo,
                phone: body.phone ?? '',
                buildingId: body.buildingId ?? null,
                building: dayDuty ? building : '待分配',
                status: body.status ?? 'online',
                onTimeRate: 100,
                income: 0,
              },
            });
            if (body.nightStoreId)
              await setNightStoreManager(
                tx,
                new NightInventoryService(this.db),
                body.nightStoreId,
                target.id,
                created.id,
                false,
              );
            return created;
          },
          { timeout: 20000 },
        ),
      this.nightOrders,
    );
    await this.audit(
      operator,
      'staff.create',
      'staff',
      staff.id,
      null,
      {
        name: staff.name,
        staffNo: staff.staffNo,
        dayDuty: staff.dayDuty,
        nightStoreId: body.nightStoreId ?? null,
      },
      staff.campusId,
    );
    return staff;
  }

  async updateStaff(
    id: string,
    body: UpdateStaffDto,
    operator: string,
    campusId?: string,
  ) {
    const { before, after } = await withDepositReview(
      () =>
        this.db.$transaction(
          async (tx) => {
            await lockManagerAssignments(tx);
            const before = await tx.staff.findFirst({
              where: {
                id,
                ...(campusId !== undefined ? { campusId } : {}),
                status: { not: 'deleted' },
              },
              include: {
                nightStores: { select: { id: true, buildingId: true } },
              },
            });
            if (!before) throw new NotFoundException('员工不存在');
            const incompleteReview =
              body.confirmDuties &&
              (body.expectedDayDuty === undefined ||
                body.expectedDayBuildingId === undefined ||
                body.expectedNightStoreId === undefined);
            if (
              incompleteReview ||
              (body.expectedDayDuty !== undefined &&
                before.dayDuty !== body.expectedDayDuty) ||
              (body.expectedDayBuildingId !== undefined &&
                before.buildingId !== body.expectedDayBuildingId)
            )
              throw new ConflictException(
                '该楼长的分工已变更，请刷新后重新核对',
              );
            if (
              body.expectedNightStoreId !== undefined &&
              (before.nightStores[0]?.id ?? null) !== body.expectedNightStoreId
            )
              throw new ConflictException(
                '该楼长负责的夜店已变更，请刷新后重试',
              );
            if (
              body.staffNo &&
              body.staffNo !== before.staffNo &&
              (await tx.staff.findUnique({
                where: { staffNo: body.staffNo },
                select: { id: true },
              }))
            )
              throw new BadRequestException('工号已存在');
            const target = await this.staffCampus(
              tx,
              body.campusId || before.campusId,
            );
            const campusChanged = target.id !== before.campusId;
            const role = body.role ?? before.role;
            const manager = [
              'building-manager',
              'intern-building-manager',
            ].includes(role);
            const dayDuty =
              body.dayDuty ??
              (role === 'building-manager' ? before.dayDuty : true);
            if (role !== 'building-manager' && (!dayDuty || body.nightStoreId))
              throw new BadRequestException('夜店负责人须为正式楼长');
            if (campusChanged && before.nightStores.length)
              throw new BadRequestException(
                '请先交接原校区夜店，再更改所属校区',
              );
            if (
              role !== 'building-manager' &&
              before.nightStores.length &&
              body.nightStoreId !== null
            )
              throw new BadRequestException('请先交接夜店，再更改员工角色');
            const nightStore =
              body.nightStoreId !== undefined
                ? body.nightStoreId
                : before.nightStores[0]?.id;
            if (
              !dayDuty &&
              !nightStore &&
              (before.dayDuty || body.nightStoreId !== undefined)
            )
              throw new BadRequestException('仅夜店楼长必须指定负责的夜店');
            if (body.buildingId && (!manager || !dayDuty))
              throw new BadRequestException(
                !manager
                  ? '配送员角色无需绑定楼栋'
                  : '仅夜店楼长无需绑定白天楼栋',
              );
            let buildingId =
              body.buildingId === undefined
                ? before.buildingId
                : body.buildingId;
            if (
              !dayDuty ||
              !manager ||
              (campusChanged && body.buildingId === undefined)
            )
              buildingId = null;
            if (dayDuty && manager && !before.dayDuty && !buildingId)
              throw new BadRequestException('请绑定白天负责的楼栋');
            const assignmentChanged =
              campusChanged ||
              role !== before.role ||
              dayDuty !== before.dayDuty ||
              buildingId !== before.buildingId;
            if (assignmentChanged || body.confirmDuties) {
              for (const store of before.nightStores) {
                if (
                  body.nightStoreId === undefined ||
                  store.id === body.nightStoreId
                )
                  assertSameDutyBuilding(
                    { dayDuty, buildingId },
                    store.buildingId,
                  );
              }
            }
            if (
              campusChanged ||
              before.buildingId !== buildingId ||
              !dayDuty ||
              !manager
            )
              await this.assertDayHandover(tx, before);
            let building = before.building;
            if (assignmentChanged || body.buildingId !== undefined) {
              building = buildingId
                ? await this.staffBuilding(tx, target.id, buildingId, role, id)
                : manager
                  ? '待分配'
                  : target.name;
            }
            const inventory = new NightInventoryService(this.db);
            if (body.nightStoreId !== undefined) {
              for (const old of before.nightStores) {
                if (old.id !== body.nightStoreId)
                  await setNightStoreManager(
                    tx,
                    inventory,
                    old.id,
                    before.campusId,
                    null,
                    false,
                  );
              }
            }
            const after = await tx.staff.update({
              where: { id },
              data: {
                campusId: target.id,
                role,
                dayDuty,
                buildingId,
                building,
                ...(body.confirmDuties ||
                assignmentChanged ||
                (body.nightStoreId !== undefined &&
                  (before.nightStores[0]?.id ?? null) !== body.nightStoreId)
                  ? { dutyReviewPending: false }
                  : {}),
                ...(assignmentChanged || body.buildingId !== undefined
                  ? { roleText: this.staffRoleText(role, building, dayDuty) }
                  : {}),
                name: body.name,
                staffNo: body.staffNo,
                status: body.status,
                ...(body.phone !== undefined
                  ? { phone: body.phone ?? '' }
                  : {}),
              },
            });
            if (
              body.nightStoreId &&
              !before.nightStores.some((s) => s.id === body.nightStoreId)
            )
              await setNightStoreManager(
                tx,
                inventory,
                body.nightStoreId,
                target.id,
                id,
                false,
              );
            return { before, after };
          },
          { timeout: 20000 },
        ),
      this.nightOrders,
    );
    await this.audit(
      operator,
      'staff.update',
      'staff',
      id,
      before,
      { ...after, nightStoreId: body.nightStoreId },
      after.campusId,
    );
    return after;
  }

  async deleteStaff(id: string, operator: string, campusId?: string) {
    const { before, after } = await this.db.$transaction(async (tx) => {
      await lockManagerAssignments(tx);
      const before = await tx.staff.findFirst({
        where: {
          id,
          ...(campusId !== undefined ? { campusId } : {}),
          status: { not: 'deleted' },
        },
      });
      if (!before) throw new NotFoundException('员工不存在');
      const boundStores = await staffNightStoreNames(tx, id);
      if (boundStores.length)
        throw new BadRequestException(
          `该楼长名下有 ${boundStores.length} 家夜宵店（${boundStores.join('、')}），请先在夜宵店铺中更换楼长或完成退出清算后再删除`,
        );
      await this.assertDayHandover(tx, before);
      const after = await tx.staff.update({
        where: { id },
        data: { status: 'deleted' },
      });
      return { before, after };
    });
    await this.audit(
      operator,
      'staff.delete',
      'staff',
      id,
      before,
      after,
      before.campusId,
    );
    return { id, deleted: true };
  }

  /** IK9SO6：配送费/起送门槛按校园配置（business.cart/checkout 已按此生效）。
   *  IKG1C（IKGI1C 打烊停单）：闭店窗/手动开关同页一并读写。 */
  async deliveryConfig(campusId: string) {
    const campus = await this.db.campus.findFirstOrThrow({
      where: { id: campusId },
      select: {
        deliveryFeeInstant: true,
        deliveryFeeScheduled: true,
        deliveryThreshold: true,
        closeStart: true,
        closeEnd: true,
        manualClosed: true,
        // IKM55A 订单自动出库：配送与营业 tab 同区配置
        autoOutboundEnabled: true,
        autoOutboundDelaySeconds: true,
        // IKRSIX #112：楼长提成模式/比例（结算 tab 同页读写）
        managerCommissionMode: true,
        managerCommissionRate: true,
        // IKRSIY #195/#107/#91：企微客服链接 / 订单详情真实电话开关 /
        // 到店前退配送费开关（配送与客服 tab 同页读写）
        serviceKfUrl: true,
        serviceKfCorpId: true,
        showDeliveryContacts: true,
        refundDeliveryFeeBeforeArrive: true,
      },
    });
    return campus;
  }

  async updateDeliveryConfig(
    body: UpdateDeliveryConfigDto,
    operator: string,
    campusId: string,
  ) {
    const before = await this.deliveryConfig(campusId);
    const after = await this.db.campus.update({
      where: { id: campusId },
      data: {
        deliveryFeeInstant: body.deliveryFeeInstant,
        deliveryFeeScheduled: body.deliveryFeeScheduled,
        deliveryThreshold: body.deliveryThreshold,
        // IKG1C（IKGI1C 打烊停单）：三字段可选，不传/空（null、undefined）
        // 不动原值——配错时间窗不至于把闭店开关一起带飞
        ...(body.closeStart ? { closeStart: body.closeStart } : {}),
        ...(body.closeEnd ? { closeEnd: body.closeEnd } : {}),
        ...(body.manualClosed === undefined || body.manualClosed === null
          ? {}
          : { manualClosed: body.manualClosed }),
        // IKHMKR：无楼长提示（校区自定义，可选不传不动）
        ...(body.noManagerTip != null
          ? { noManagerTip: body.noManagerTip }
          : {}),
        // IKSN20：预约达营销文案 + 商品详情页「配送到寝」说明三段
        //（校区自定义，空串=回落默认；可选不传不动）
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
        // IKM55A 订单自动出库：开关+秒数，可选不传不动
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
        // IKRSIY #195/#107/#91：企微客服链接/真实电话开关/到店前退配送费开关
        //（可选不传不动，同页读写）
        ...(body.serviceKfUrl != null
          ? { serviceKfUrl: body.serviceKfUrl }
          : {}),
        ...(body.serviceKfCorpId != null
          ? { serviceKfCorpId: body.serviceKfCorpId }
          : {}),
        ...(body.showDeliveryContacts === undefined ||
        body.showDeliveryContacts === null
          ? {}
          : { showDeliveryContacts: body.showDeliveryContacts }),
        ...(body.refundDeliveryFeeBeforeArrive === undefined ||
        body.refundDeliveryFeeBeforeArrive === null
          ? {}
          : {
              refundDeliveryFeeBeforeArrive: body.refundDeliveryFeeBeforeArrive,
            }),
      },
      select: {
        deliveryFeeInstant: true,
        deliveryFeeScheduled: true,
        deliveryThreshold: true,
        closeStart: true,
        closeEnd: true,
        manualClosed: true,
        noManagerTip: true,
        scheduledGiftText: true,
        deliveryStoryTitle: true,
        deliveryStoryMain: true,
        deliveryStoryDesc: true,
        receiptShowLocation: true,
        receiptShowQrcode: true,
        autoOutboundEnabled: true,
        autoOutboundDelaySeconds: true,
        managerSalesVisible: true,
        managerCommissionMode: true,
        managerCommissionRate: true,
        serviceKfUrl: true,
        serviceKfCorpId: true,
        showDeliveryContacts: true,
        refundDeliveryFeeBeforeArrive: true,
      },
    });
    await this.audit(
      operator,
      'campus.updateDeliveryConfig',
      'campus',
      campusId,
      before,
      after,
      campusId,
    );
    return after;
  }

  async buildings(campusId: string) {
    const xs = await this.db.building.findMany({
      where: { campusId },
      include: {
        _count: { select: { rooms: true } },
        staff: {
          where: { dayDuty: true, status: { not: 'deleted' } },
          select: { id: true, name: true, role: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    return xs.map((x) => {
      const manager = x.staff.find((s) => s.role === 'building-manager');
      return {
        id: x.id,
        name: x.name,
        floors: x.floors,
        hasElevator: x.hasElevator,
        gender: x.gender,
        // 经营日报「启用中的楼栋」过滤消费（道哥 2026-11-02 补漏：组装漏带
        // status，前端过滤恒空显示「该校区暂无启用中的楼栋」）
        status: x.status,
        roomsCount: x._count.rooms,
        staffName: x.staff.map((s) => s.name).join('、') || undefined,
        dayManager: manager ? { id: manager.id, name: manager.name } : null,
      };
    });
  }

  async createBuilding(
    body: CreateBuildingDto,
    operator: string,
    campusId: string,
  ) {
    const duplicate = await this.db.building.findFirst({
      where: { name: body.name, campusId },
    });
    if (duplicate) throw new BadRequestException('楼栋名称已存在');
    const campus = await this.db.campus.findUniqueOrThrow({
      where: { id: campusId },
      select: { nightDeliveryThreshold: true },
    });
    const building = await this.db.building.create({
      data: {
        campusId,
        nightDeliveryThreshold: campus.nightDeliveryThreshold,
        name: body.name,
        floors: body.floors,
        hasElevator: body.hasElevator,
        gender: body.gender,
      },
    });
    await this.audit(
      operator,
      'building.create',
      'building',
      building.id,
      null,
      building,
      campusId,
    );
    return building;
  }

  async updateBuilding(
    id: string,
    body: UpdateBuildingDto,
    operator: string,
    campusId: string,
  ) {
    const before = await this.db.building.findFirst({
      where: { id, campusId },
    });
    if (!before) throw new NotFoundException('楼栋不存在');
    const after = await this.db.building.update({ where: { id }, data: body });
    await this.audit(
      operator,
      'building.update',
      'building',
      id,
      before,
      after,
      campusId,
    );
    return after;
  }

  async deleteBuilding(id: string, operator: string, campusId: string) {
    const building = await this.db.building.findFirst({
      where: { id, campusId },
      include: {
        _count: { select: { rooms: true } },
        staff: { where: { status: { not: 'deleted' } } },
      },
    });
    if (!building) throw new NotFoundException('楼栋不存在');
    if (building._count.rooms)
      throw new BadRequestException('楼栋下存在寝室，无法删除');
    if (building.staff.length)
      throw new BadRequestException('楼栋下仍有在职员工，无法删除');
    await this.db.building.delete({ where: { id } });
    await this.audit(
      operator,
      'building.delete',
      'building',
      id,
      building,
      null,
      campusId,
    );
    return { id, deleted: true };
  }

  async rooms(buildingId: string, campusId: string) {
    const building = await this.db.building.findFirst({
      where: { id: buildingId, campusId },
    });
    if (!building) throw new NotFoundException('楼栋不存在');
    const xs = await this.db.room.findMany({
      where: { buildingId },
      orderBy: [{ floor: 'asc' }, { roomNo: 'asc' }],
    });
    return xs.map((x) => ({
      id: x.id,
      floor: x.floor,
      roomNo: x.roomNo,
      qrToken: x.qrToken,
    }));
  }

  async createRoom(
    buildingId: string,
    body: CreateRoomDto,
    operator: string,
    campusId: string,
  ) {
    const building = await this.db.building.findFirst({
      where: { id: buildingId, campusId },
    });
    if (!building) throw new NotFoundException('楼栋不存在');
    if (body.floor > building.floors)
      throw new BadRequestException('楼层超出楼栋总层数');
    const duplicate = await this.db.room.findUnique({
      where: {
        buildingId_floor_roomNo: {
          buildingId,
          floor: body.floor,
          roomNo: body.roomNo,
        },
      },
    });
    if (duplicate) throw new BadRequestException('该寝室已存在');
    const room = await this.db.room.create({
      data: {
        buildingId,
        floor: body.floor,
        roomNo: body.roomNo,
        qrToken: `qr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      },
    });
    await this.audit(
      operator,
      'room.create',
      'room',
      room.id,
      null,
      room,
      campusId,
    );
    return room;
  }

  async deleteRoom(
    buildingId: string,
    roomId: string,
    operator: string,
    campusId: string,
  ) {
    const room = await this.db.room.findFirst({
      where: { id: roomId, buildingId, building: { campusId } },
    });
    if (!room) throw new NotFoundException('寝室不存在');
    await this.db.room.delete({ where: { id: roomId } });
    await this.audit(
      operator,
      'room.delete',
      'room',
      roomId,
      room,
      null,
      campusId,
    );
    return { id: roomId, deleted: true };
  }

  /**
   * 寝室导入模板（IKD6FH）：xlsx 两列——楼层 / 寝室号，附 2 行示例。
   * 楼栋名写进文件名，下载即知导入目标。
   */
  async roomTemplate(buildingId: string, campusId: string) {
    const building = await this.db.building.findFirst({
      where: { id: buildingId, campusId },
    });
    if (!building) throw new NotFoundException('楼栋不存在');
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('寝室导入');
    sheet.columns = [
      { header: '楼层', key: 'floor', width: 12 },
      { header: '寝室号', key: 'roomNo', width: 20 },
    ];
    sheet.addRow({ floor: 1, roomNo: '101' });
    sheet.addRow({ floor: 1, roomNo: '102' });
    const buffer = await wb.xlsx.writeBuffer();
    return {
      filename: `寝室导入模板-${building.name}.xlsx`,
      buffer: Buffer.from(buffer),
    };
  }

  /**
   * 寝室批量导入（IKD6FH）：解析模板 xlsx（楼层/寝室号两列，首行表头），
   * 楼栋内已存在的寝室自动跳过（唯一约束 buildingId+floor+roomNo），
   * createMany skipDuplicates 兜底并发。行级错误（楼层非正整数/寝室号空）
   * 收集返回，合法行照常导入。
   */
  async importRooms(
    buildingId: string,
    campusId: string,
    file: Buffer,
    operator: string,
  ) {
    const building = await this.db.building.findFirst({
      where: { id: buildingId, campusId },
    });
    if (!building) throw new NotFoundException('楼栋不存在');
    const wb = new ExcelJS.Workbook();
    try {
      // exceljs 4.4 自带类型钉在旧 @types/node 的 Buffer 上，与项目
      // Buffer<ArrayBufferLike> 不兼容（运行时无差别），此处按参数类型断言
      await wb.xlsx.load(file as unknown as Parameters<typeof wb.xlsx.load>[0]);
    } catch {
      throw new BadRequestException('文件解析失败，请使用下载的 xlsx 模板');
    }
    const sheet = wb.worksheets[0];
    if (!sheet) throw new BadRequestException('表格为空');
    const errors: string[] = [];
    const rows: Array<{ floor: number; roomNo: string }> = [];
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return; // 表头
      const floor = Number(row.getCell(1).value);
      const roomNoCell = row.getCell(2).value;
      const roomNo =
        typeof roomNoCell === 'object' && roomNoCell && 'text' in roomNoCell
          ? jsonStr((roomNoCell as { text?: unknown }).text).trim()
          : jsonStr(roomNoCell).trim();
      if (!Number.isInteger(floor) || floor < 1 || floor > 100) {
        errors.push(`第 ${rowNumber} 行：楼层必须是 1-100 的整数`);
        return;
      }
      if (!roomNo || roomNo.length > 20) {
        errors.push(`第 ${rowNumber} 行：寝室号必填且不超过 20 字`);
        return;
      }
      rows.push({ floor, roomNo });
    });
    if (!rows.length)
      throw new BadRequestException(
        errors[0] ?? '没有可导入的数据行，请按模板填写',
      );
    const result = await this.db.room.createMany({
      data: rows.map((r) => ({
        buildingId,
        floor: r.floor,
        roomNo: r.roomNo,
        qrToken: `qr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      })),
      skipDuplicates: true,
    });
    const imported = result.count;
    const skipped = rows.length - imported;
    await this.audit(
      operator,
      'room.import',
      'building',
      buildingId,
      null,
      { total: rows.length, imported, skipped },
      campusId,
    );
    return { total: rows.length, imported, skipped, errors };
  }
  afterSales(campusId: string, status?: string) {
    return this.refundSvc.afterSales(campusId, status);
  }
  refunds(campusId: string, status?: string, source?: string) {
    return this.refundSvc.refunds(campusId, status, source);
  }
  auditRefund(
    id: string,
    action: 'approve' | 'reject',
    operator: string,
    scope: string | null,
    remark = '',
    amounts?: Array<{ itemId: string; amount: number }>,
    refundDeliveryFee?: boolean,
    totalAmount?: number,
  ) {
    return this.refundSvc.auditRefund(
      id,
      action,
      operator,
      scope,
      remark,
      amounts,
      refundDeliveryFee,
      totalAmount,
    );
  }
  handleLatePayment(
    order: {
      id: string;
      userId: string;
      orderNo: string;
      campusId: string;
      payableAmount: number;
      statusText: string;
    },
    transactionId: string | null,
  ) {
    return this.refundSvc.handleLatePayment(order, transactionId);
  }
  syncRefund(id: string, operator: string, scope: string | null) {
    return this.refundSvc.syncRefund(id, operator, scope);
  }
  reconcileWechatRefundStatus(
    id: string,
    wxStatus: string,
    wxRefundId: string | undefined,
    operator: string,
    scope: string | null = null,
  ) {
    return this.refundSvc.reconcileWechatRefundStatus(
      id,
      wxStatus,
      wxRefundId,
      operator,
      scope,
    );
  }
  syncOutstandingRefunds() {
    return this.refundSvc.syncOutstandingRefunds();
  }
  createAndApproveRefund(
    orderId: string,
    input: {
      productIds?: string[];
      amounts?: Array<{ productId: string; amount: number }>;
      remark?: string;
      /** IKUISI：整单退款金额（分），透传 createUnshippedFullRefund 校验锁定 */
      amount?: number;
    },
    operator: string,
    scope: string | null,
  ) {
    return this.refundSvc.createAndApproveRefund(
      orderId,
      input,
      operator,
      scope,
    );
  }

  /** 提成规则列表（版本倒序，含失效规则）。 */
  async commissionRules(campusId: string) {
    const xs = await this.db.commissionRule.findMany({
      where: { campusId },
      orderBy: [{ status: 'asc' }, { version: 'desc' }],
    });
    return xs.map((x) => ({
      ...x,
      price: this.num(x.price),
      weightFrom: x.weightFrom == null ? null : this.num(x.weightFrom),
      weightTo: x.weightTo == null ? null : this.num(x.weightTo),
      effectiveAt: x.effectiveAt.toISOString(),
      createdAt: x.createdAt.toISOString(),
    }));
  }

  async createCommissionRule(
    body: CreateCommissionRuleDto,
    operator: string,
    campusId: string,
  ) {
    if (body.buildingId) {
      const building = await this.db.building.findFirst({
        where: { id: body.buildingId, campusId },
      });
      if (!building) throw new BadRequestException('楼栋不存在');
    }
    if (body.floor && body.floor < 1)
      throw new BadRequestException('楼层必须为正整数');
    // 版本号：校园内自增，快照引用（同校园并发建规则极端情况下版本可能并列，择优时按版本+生效时间兜底）
    const latest = await this.db.commissionRule.findFirst({
      where: { campusId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const rule = await this.db.commissionRule.create({
      data: {
        campusId,
        buildingId: body.buildingId ?? null,
        floor: body.floor ?? null,
        weightFrom: body.weightFrom ?? null,
        weightTo: body.weightTo ?? null,
        mode: body.mode ?? null,
        price: body.price,
        version: (latest?.version ?? 0) + 1,
        status: 'active',
        effectiveAt: body.effectiveAt ? new Date(body.effectiveAt) : new Date(),
      },
    });
    await this.audit(
      operator,
      'commission-rule.create',
      'commission-rule',
      rule.id,
      null,
      { ...rule, price: this.num(rule.price) },
      campusId,
    );
    return rule;
  }

  async updateCommissionRule(
    id: string,
    body: UpdateCommissionRuleDto,
    operator: string,
    campusId: string,
  ) {
    const before = await this.db.commissionRule.findFirst({
      where: { id, campusId },
    });
    if (!before) throw new NotFoundException('提成规则不存在');
    const changed =
      (body.price !== undefined && body.price !== this.num(before.price)) ||
      body.status !== undefined;
    // 价格/状态变更即版本自增：在途 Commission 仍引用旧版本快照，不追溯。
    const after = await this.db.commissionRule.update({
      where: { id },
      data: {
        ...(body.price !== undefined ? { price: body.price } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(changed ? { version: { increment: 1 } } : {}),
      },
    });
    await this.audit(
      operator,
      'commission-rule.update',
      'commission-rule',
      id,
      { ...before, price: this.num(before.price) },
      { ...after, price: this.num(after.price) },
      campusId,
    );
    return after;
  }

  /**
   * 月度结算账单（IK8W5L）：按月聚合 Commission + 底薪，物化为 BmBill 返回。
   * 已确认/已支付的账单金额锁定（历史凭证不可变），仅待复核账单跟随记录重算。
   */
  /** IKB5PA：status 过滤（pending-review/confirmed/paid），不传 = 全部。 */
  async settlements(campusId: string, month?: string, status?: string) {
    const period = month ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(period))
      throw new BadRequestException('月份格式必须为 YYYY-MM');
    // IKDHLN（道哥拍板A）：历史月只物化有业务的员工——原「查询即物化」
    // 给切到的任何月份生成全员占位账单（底薪/0），换月观感"没变化"。
    // 历史月无提成且无既有账单 → 跳过（空列表）；当月照旧全员（结算工作流）
    const isCurrentPeriod = period === new Date().toISOString().slice(0, 7);
    const staffList = await this.db.staff.findMany({
      where: { campusId, status: { not: 'deleted' } },
    });
    // IKDOIU：楼长底薪改为校区维度后台配置（分，0=无底薪），取代硬编码 50000
    const campus = await this.db.campus.findUnique({
      where: { id: campusId },
      select: { buildingManagerBaseSalary: true },
    });
    const managerBaseSalary = campus?.buildingManagerBaseSalary ?? 0;
    for (const s of staffList) {
      const { commissionTotal, adjustment } = await this.commissions.monthly(
        s.id,
        period,
      );
      const existing = await this.db.bmBill.findUnique({
        where: { staffId_period: { staffId: s.id, period } },
      });
      const baseSalary =
        !isCurrentPeriod && existing
          ? existing.baseSalary
          : s.dayDuty && s.role === 'building-manager'
            ? managerBaseSalary
            : 0;
      const payable = baseSalary + commissionTotal + adjustment;
      if (
        (!isCurrentPeriod || !s.dayDuty) &&
        !existing &&
        commissionTotal === 0 &&
        adjustment === 0
      )
        continue;
      if (!existing) {
        await this.db.bmBill.createMany({
          skipDuplicates: true,
          data: {
            staffId: s.id,
            campusId,
            period,
            baseSalary,
            commissionTotal,
            adjustment,
            payable,
            status: 'pending-review',
          },
        });
      } else if (existing.status === 'pending-review') {
        await this.db.bmBill.updateMany({
          where: { id: existing.id, status: 'pending-review' },
          data: { baseSalary, commissionTotal, adjustment, payable },
        });
      }
    }
    const bills = await this.db.bmBill.findMany({
      where: { campusId, period, ...(status ? { status } : {}) },
      include: {
        staff: { select: { name: true, roleText: true, staffNo: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    return bills.map((x) => ({
      id: x.id,
      staffId: x.staffId,
      staffName: x.staff.name,
      staffNo: x.staff.staffNo,
      roleText: x.staff.roleText,
      period: x.period,
      baseSalary: this.num(x.baseSalary),
      commissionTotal: this.num(x.commissionTotal),
      adjustment: this.num(x.adjustment),
      payable: this.num(x.payable),
      status: x.status,
      confirmedAt: x.confirmedAt?.toISOString() ?? null,
      paidAt: x.paidAt?.toISOString() ?? null,
    }));
  }

  /** 账单确认：pending-review → confirmed（条件更新防重复确认）。 */
  async confirmSettlement(id: string, operator: string, campusId: string) {
    const bill = await this.db.bmBill.findFirst({ where: { id, campusId } });
    if (!bill) throw new NotFoundException('结算账单不存在');
    const won = await this.db.bmBill.updateMany({
      where: { id, status: 'pending-review' },
      data: { status: 'confirmed', confirmedAt: new Date() },
    });
    if (!won.count) throw new BadRequestException('账单已确认或已支付');
    const after = await this.db.bmBill.findUniqueOrThrow({ where: { id } });
    await this.audit(
      operator,
      'settlement.confirm',
      'bm-bill',
      id,
      { status: bill.status },
      { status: after.status },
      campusId,
    );
    return after;
  }

  /** 账单支付：confirmed → paid，并把同期 pending 提成标记 settled（后续退款走跨期负向调整）。 */
  async paySettlement(id: string, operator: string, campusId: string) {
    const bill = await this.db.bmBill.findFirst({ where: { id, campusId } });
    if (!bill) throw new NotFoundException('结算账单不存在');
    const paid = await this.db.$transaction(async (tx) => {
      // 条件更新：未确认的账单不可支付，重复支付只有一笔生效。
      const won = await tx.bmBill.updateMany({
        where: { id, status: 'confirmed' },
        data: { status: 'paid', paidAt: new Date() },
      });
      if (!won.count) throw new BadRequestException('账单未确认或已支付');
      await tx.commission.updateMany({
        where: {
          staffId: bill.staffId,
          period: bill.period,
          status: 'pending',
        },
        data: { status: 'settled' },
      });
      return tx.bmBill.findUniqueOrThrow({ where: { id } });
    });
    await this.audit(
      operator,
      'settlement.pay',
      'bm-bill',
      id,
      { status: bill.status },
      { status: paid.status },
      campusId,
    );
    return paid;
  }
  campuses(campusId?: string, organizationId?: string) {
    return this.tenantSvc.campuses(campusId, organizationId);
  }
  organizations(organizationId?: string) {
    return this.tenantSvc.organizations(organizationId);
  }
  organizationDetail(id: string) {
    return this.tenantSvc.organizationDetail(id);
  }
  createOrganization(body: CreateOrganizationDto, operator: string) {
    return this.tenantSvc.createOrganization(body, operator);
  }
  updateOrganization(
    id: string,
    body: UpdateOrganizationDto,
    operator: string,
  ) {
    return this.tenantSvc.updateOrganization(id, body, operator);
  }
  setOrganizationStatus(
    id: string,
    status: 'active' | 'disabled',
    operator: string,
  ) {
    return this.tenantSvc.setOrganizationStatus(id, status, operator);
  }
  bootstrapOrganization(
    id: string,
    body: OrganizationBootstrapDto,
    operator: string,
  ) {
    return this.tenantSvc.bootstrapOrganization(id, body, operator);
  }
  createCampus(
    body: CreateCampusDto,
    operator: string,
    organizationId: string,
  ) {
    return this.tenantSvc.createCampus(body, operator, organizationId);
  }
  updateCampus(id: string, body: UpdateCampusDto, operator: string) {
    return this.tenantSvc.updateCampus(id, body, operator);
  }

  /** 请假列表（IK8W5Y）：含请假人角色与所属楼栋（楼长调配决策依据）。
   *  IKB5PA：status 过滤（pending/approved/rejected/cancelled），不传 = 全部。 */
  async leaveRequests(campusId: string, status?: string) {
    const xs = await this.db.leaveRequest.findMany({
      where: { staff: { campusId }, ...(status ? { status } : {}) },
      include: {
        staff: {
          select: {
            id: true,
            name: true,
            role: true,
            roleText: true,
            staffNo: true,
            building: true,
            buildingId: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return xs.map((x) => ({
      ...x,
      startAt: x.startAt.toISOString(),
      endAt: x.endAt.toISOString(),
      createdAt: x.createdAt.toISOString(),
    }));
  }

  /** 调配邀请列表（IK8W5Y）：含目标楼长信息。
   *  IKB5PA：status 过滤（invited/accepted/rejected/cancelled），不传 = 全部。 */
  async dispatchInvitations(campusId: string, status?: string) {
    const xs = await this.db.dispatchInvitation.findMany({
      where: { staff: { campusId }, ...(status ? { status } : {}) },
      include: {
        staff: {
          select: { id: true, name: true, roleText: true, staffNo: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return xs.map((x) => ({
      ...x,
      reward: this.num(x.reward),
      startAt: x.startAt.toISOString(),
      endAt: x.endAt.toISOString(),
      createdAt: x.createdAt.toISOString(),
    }));
  }

  /**
   * 创建调配邀请（IK8W5Y）：楼长请假 → 平台邀请其他楼长代管楼栋。
   * 校验：目标为在职楼长、且不是该楼当前绑定的楼长（自己无需被调配）。
   */
  async createDispatchInvitation(
    body: CreateDispatchInvitationDto,
    operator: string,
    campusId: string,
  ) {
    const staff = await this.db.staff.findFirst({
      where: { id: body.targetStaffId, campusId },
    });
    if (!staff || staff.status === 'deleted')
      throw new NotFoundException('目标员工不存在');
    if (staff.role !== 'building-manager' || !staff.dayDuty)
      throw new BadRequestException('调配目标必须是楼长且负责白天配送');
    const building = await this.db.building.findFirst({
      where: { id: body.buildingId, campusId },
    });
    if (!building) throw new BadRequestException('楼栋不存在');
    if (staff.buildingId === building.id)
      throw new BadRequestException('目标楼长已是该楼绑定楼长，无需调配');
    const startAt = new Date(body.startAt),
      endAt = new Date(body.endAt);
    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime()))
      throw new BadRequestException('时间格式不正确');
    if (startAt.getTime() >= endAt.getTime())
      throw new BadRequestException('结束时间必须晚于开始时间');
    const invitation = await this.db.dispatchInvitation.create({
      data: {
        staffId: staff.id,
        buildingId: building.id,
        building: building.name,
        startAt,
        endAt,
        reward: body.reward ?? 0,
        status: 'invited',
        statusText: '待接受调配',
      },
    });
    await this.audit(
      operator,
      'dispatch-invitation.create',
      'dispatch-invitation',
      invitation.id,
      null,
      { ...invitation, reward: this.num(invitation.reward) },
      campusId,
    );
    return invitation;
  }

  /** 取消调配邀请：仅"待接受"可取消（条件更新，与楼长接受/拒绝互斥）。 */
  async cancelDispatchInvitation(
    id: string,
    operator: string,
    campusId: string,
  ) {
    const before = await this.db.dispatchInvitation.findFirst({
      where: { id, staff: { campusId } },
    });
    if (!before) throw new NotFoundException('调配邀请不存在');
    const won = await this.db.dispatchInvitation.updateMany({
      where: { id, status: 'invited' },
      data: { status: 'cancelled', statusText: '平台已取消' },
    });
    if (!won.count) throw new BadRequestException('邀请已处理，无法取消');
    const after = await this.db.dispatchInvitation.findUniqueOrThrow({
      where: { id },
    });
    await this.audit(
      operator,
      'dispatch-invitation.cancel',
      'dispatch-invitation',
      id,
      { status: before.status },
      { status: after.status },
      campusId,
    );
    return after;
  }
  coupons(campusId: string, status?: string, businessType?: string) {
    return this.marketingSvc.coupons(campusId, status, businessType);
  }
  couponRecords(
    campusId: string,
    opts: {
      couponId?: string;
      status?: string;
      keyword?: string;
      start?: string;
      end?: string;
    },
  ) {
    return this.marketingSvc.couponRecords(campusId, opts);
  }
  createCoupon(body: CreateCouponDto, operator: string, campusId: string) {
    return this.marketingSvc.createCoupon(body, operator, campusId);
  }
  deleteCoupon(id: string, operator: string, campusId: string) {
    return this.marketingSvc.deleteCoupon(id, operator, campusId);
  }
  updateCoupon(
    id: string,
    body: UpdateCouponDto,
    operator: string,
    campusId: string,
  ) {
    return this.marketingSvc.updateCoupon(id, body, operator, campusId);
  }
  issueCoupon(
    id: string,
    body: IssueCouponDto,
    operator: string,
    campusId: string,
  ) {
    return this.marketingSvc.issueCoupon(id, body, operator, campusId);
  }
  marketingMap(buildingId: string, campusId: string, days = 30) {
    return this.analyticsSvc.marketingMap(buildingId, campusId, days);
  }

  private async formatAuditLogs(
    rows: Array<Prisma.AuditLogGetPayload<Record<string, never>>>,
  ) {
    const names = await this.operatorNames(rows.map((x) => x.operator));
    const safeRecruitSnapshot = (value: Prisma.JsonValue | null) => {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        return value;
      const { staffRemark, idCardImages, idCardNo, ...rest } = value;
      void idCardImages;
      return {
        ...rest,
        ...(staffRemark !== undefined
          ? { hasStaffRemark: Boolean(staffRemark) }
          : {}),
        ...(typeof idCardNo === 'string'
          ? { idCardNo: maskIdCard(idCardNo) }
          : {}),
      };
    };
    return rows.map((x) => ({
      ...x,
      ...(x.entityType === 'recruitingApplication'
        ? {
            before: safeRecruitSnapshot(x.before),
            after: safeRecruitSnapshot(x.after),
          }
        : {}),
      operatorName: names.get(x.operator) ?? '系统',
      actionText: AUDIT_ACTION_TEXTS[x.action] ?? '后台操作',
      entityText: AUDIT_ENTITY_TEXTS[x.entityType] ?? '后台数据',
    }));
  }

  /** 审计日志：IKAJSL campusId 空 = 总部跨校区视角。 */
  /** IKB5P8：审计列表同样人话化——附操作人昵称/中文动作/中文对象，原始代码只留 entityId 备查。 */
  async auditLogs(campusId: string) {
    const rows = await this.db.auditLog.findMany({
      // Permission snapshots may contain grants in other campuses. They belong only
      // to the separately authorized, platform-only RBAC audit endpoint.
      where: {
        ...(campusId ? { campusId } : {}),
        NOT: { action: { startsWith: 'rbac.' } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return this.formatAuditLogs(rows);
  }

  /** DB 层分页审计日志（无 keyword 时直接 skip/take，避免全表加载 AuditLog）。 */
  async auditLogsPage(campusId: string, page?: string, pageSize?: string) {
    const { page: p, pageSize: size } = parsePagination(page, pageSize);
    const where: Prisma.AuditLogWhereInput = {
      ...(campusId ? { campusId } : {}),
      NOT: { action: { startsWith: 'rbac.' } },
    };
    const [rows, total] = await Promise.all([
      this.db.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * size,
        take: size,
      }),
      this.db.auditLog.count({ where }),
    ]);
    return {
      items: await this.formatAuditLogs(rows),
      page: p,
      pageSize: size,
      total,
    };
  }

  /* ---------- 后台账号管理（IK9KWO → RBAC V1 2026-09-19）：仅超管（rbac.accounts.*） ---------- */
  /** 账号查询（rbac/me 等控制器路径用）。 */
  findAccount(id: string) {
    return this.db.adminAccount.findUnique({ where: { id } });
  }

  /** 列表不回 passwordHash；附 RBAC 角色授权明细与状态（V1 全量视角）。 */
  async accounts(campusId?: string) {
    const xs = await this.db.adminAccount.findMany({
      where: campusId ? { campusId } : {},
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        username: true,
        nickname: true,
        role: true,
        campusId: true,
        status: true,
        createdAt: true,
        // IKKRMP：账号固定数据边界（NULL=历史推导；组织 UI 属 IKKRMS）
        orgLevel: true,
        organizationId: true,
        rbacRoles: {
          include: {
            role: { select: { code: true, name: true, status: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    const grantsByAccount = new Map<
      string,
      {
        roleCode: string;
        roleName: string;
        roleStatus: string;
        scope: string;
        campusId: string | null;
      }[]
    >();
    for (const x of xs) {
      grantsByAccount.set(
        x.id,
        x.rbacRoles.map((g) => ({
          roleCode: g.role.code,
          roleName: g.role.name,
          roleStatus: g.role.status,
          scope: g.scope,
          campusId: g.campusId,
        })),
      );
    }
    const campuses = await this.db.campus.findMany({
      select: { id: true, name: true, shortName: true },
    });
    const nameById = new Map(
      campuses.map((c) => [c.id, c.shortName || c.name]),
    );
    return xs.map(({ rbacRoles, ...x }) => {
      void rbacRoles;
      return {
        ...x,
        grants: grantsByAccount.get(x.id) ?? [],
        campusName: x.campusId ? (nameById.get(x.campusId) ?? '') : '平台',
        campusNames: [
          ...new Set(
            (grantsByAccount.get(x.id) ?? [])
              .filter((g) => g.scope === 'campus' && g.campusId)
              .map((g) => nameById.get(g.campusId!) ?? '')
              .filter(Boolean),
          ),
        ],
      };
    });
  }

  /** Account profile and permissions share an atomic RBAC transaction.
   * IKKRMQ：账号写端点现状超管独占（守卫拦截非超管），此处仅剩 spec 夹具
   * 调用——操作者按超管声明（对齐控制器 grantActor 透传 ctx.super）。 */
  createAccount(body: CreateAccountDto, operator: string) {
    return this.rbac.createAccount(
      { id: operator, username: operator, super: true },
      body,
    );
  }

  updateAccount(id: string, body: { nickname?: string }, operator: string) {
    return this.rbac.updateAccount(
      { id: operator, username: operator, super: true },
      id,
      body,
    );
  }

  deleteAccount(id: string, operator: string) {
    return this.rbac.deleteAccount(
      { id: operator, username: operator, super: true },
      id,
    );
  }
  wechatGroups(campusId: string) {
    return this.marketingSvc.wechatGroups(campusId);
  }
  upsertWechatGroup(
    body: { buildingId?: string; image: string },
    operator: string,
    campusId: string,
  ) {
    return this.marketingSvc.upsertWechatGroup(body, operator, campusId);
  }
  deleteWechatGroup(id: string, operator: string, campusId: string) {
    return this.marketingSvc.deleteWechatGroup(id, operator, campusId);
  }
  guardMarketingEnabled(campusId?: string | null) {
    return this.marketingSvc.guardMarketingEnabled(campusId);
  }
  wheel(campusId: string) {
    return this.marketingSvc.wheel(campusId);
  }
  upsertWheel(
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
    return this.marketingSvc.upsertWheel(body, operator, campusId);
  }
  users(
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
    return this.tenantSvc.users(campusId, opts);
  }
  userStats(campusId: string) {
    return this.tenantSvc.userStats(campusId);
  }
  userOrders(userId: string, campusId: string) {
    return this.tenantSvc.userOrders(userId, campusId);
  }
  revealUserPhone(id: string, operator: string, campusId: string) {
    return this.tenantSvc.revealUserPhone(id, operator, campusId);
  }
  recruitApplications(campusId: string, status?: string, keyword?: string) {
    return this.tenantSvc.recruitApplications(campusId, status, keyword);
  }
  recruitIdcard(id: string, campusId: string) {
    return this.tenantSvc.recruitIdcard(id, campusId);
  }
  recruitStatusCounts(campusId: string) {
    return this.tenantSvc.recruitStatusCounts(campusId);
  }
  updateRecruitApplication(
    id: string,
    body: UpdateRecruitApplicationDto,
    operator: string,
    campusId: string,
  ) {
    return this.tenantSvc.updateRecruitApplication(
      id,
      body,
      operator,
      campusId,
    );
  }
  recruitTransition(id: string, operator: string, campusId: string) {
    return this.tenantSvc.recruitTransition(id, operator, campusId);
  }
  recruitReject(
    id: string,
    reason: string,
    operator: string,
    campusId: string,
  ) {
    return this.tenantSvc.recruitReject(id, reason, operator, campusId);
  }
  recruitApprove(id: string, operator: string, campusId: string) {
    return this.tenantSvc.recruitApprove(id, operator, campusId);
  }
  campusConfig(campusId: string) {
    return this.tenantSvc.campusConfig(campusId);
  }
  createSlot(body: CreateSlotDto, operator: string, scope: string) {
    return this.tenantSvc.createSlot(body, operator, scope);
  }
  updateSlot(id: string, body: UpdateSlotDto, operator: string, scope: string) {
    return this.tenantSvc.updateSlot(id, body, operator, scope);
  }
  deleteSlot(id: string, operator: string, scope: string) {
    return this.tenantSvc.deleteSlot(id, operator, scope);
  }
  notices(campusId: string, businessType = 'day') {
    return this.tenantSvc.notices(campusId, businessType);
  }
  createNotice(body: CreateNoticeDto, operator: string, scope: string) {
    return this.tenantSvc.createNotice(body, operator, scope);
  }
  updateNotice(
    id: string,
    body: UpdateNoticeDto,
    operator: string,
    scope: string,
  ) {
    return this.tenantSvc.updateNotice(id, body, operator, scope);
  }
  deleteNotice(id: string, operator: string, scope: string) {
    return this.tenantSvc.deleteNotice(id, operator, scope);
  }
}
