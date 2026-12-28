import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  actualStockOf,
  recordInventoryTxn,
  type ProductStockSnapshot,
} from '../../common/inventory-ledger';
import { perRetailUnitCostFen } from '../../common/product-units';
import { paginate, parsePagination } from '../../common/pagination';
import type {
  AdjustStockDto,
  CreateLocationDto,
  CreatePurchaseRecordDto,
  CreateRestockBatchDto,
  UpdateRestockBatchDto,
  SaveRestockOrderDto,
  AuditRestockOrderDto,
  CreatePurchaseOrderDto,
  ReceivePurchaseOrderDto,
  ClosePurchaseOrderDto,
  ShipRestockOrderDto,
  InventoryTxnQueryDto,
  StockInDto,
  StocktakeDto,
  UpdateLocationDto,
} from '../dto';
import {
  beijingDate,
  parseBeijingDateEnd,
  parseBeijingDateStart,
  requireBeijingDateRange,
} from '../../common/time';
import { HQ_CAMPUS_ID, OFFICIAL_CAMPUS_ID } from '../../common/campus';
import { AdminSharedContext } from './admin-shared';

export class AdminSupplyChainService {
  constructor(private readonly shared: AdminSharedContext) {}

  private get db() {
    return this.shared.db;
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

  async inventory<T extends { availableStock: number }>(
    campusId: string,
    categoryId: string | undefined,
    costRead: boolean,
    listProducts: (
      campusId: string,
      statuses?: string[],
      categoryId?: string,
      excludeImportedBy?: string,
      catalogScope?: 'platform',
      costRead?: boolean,
    ) => Promise<T[]>,
  ) {
    // IKA0VB 去批次：合成批次号/有效期已移除（零食饮料初期不做效期批次管理）。
    const [items, campus] = await Promise.all([
      // IKKRMY：库存总览复用商品行——成本字段同口径裁剪
      listProducts(
        campusId,
        undefined,
        categoryId,
        undefined,
        undefined,
        costRead,
      ),
      this.db.campus.findFirstOrThrow({ where: { id: campusId } }),
    ]);
    return items.map((x) => ({
      ...x,
      warehouse: campus.warehouseName,
      warning: x.availableStock < 20,
    }));
  }

  async stockIn(body: StockInDto, operator: string, campusId: string) {
    const product = await this.db.product.findFirst({
      where: { id: body.productId, campusId },
    });
    if (!product) throw new NotFoundException('商品不存在');
    if (campusId !== OFFICIAL_CAMPUS_ID && product.procurementMode !== 'LOCAL')
      throw new BadRequestException('只有本地采购商品可以手工采购入库');
    const { record, beforeStock, afterStock } = await this.db.$transaction(
      async (tx) => {
        const updatedRows = await tx.$queryRaw<ProductStockSnapshot[]>(
          campusId === OFFICIAL_CAMPUS_ID
            ? Prisma.sql`
                UPDATE "Product"
                SET stock = stock + ${body.quantity}
                WHERE id = ${body.productId}
                RETURNING stock, "lockedStock", "nightReservedStock"`
            : Prisma.sql`
                UPDATE "Product"
                SET stock = stock + ${body.quantity}
                WHERE id = ${body.productId}
                  AND "procurementMode" = 'LOCAL'
                RETURNING stock, "lockedStock", "nightReservedStock"`,
        );
        const snap = updatedRows[0];
        if (!snap)
          throw new BadRequestException('商品采购方式已变化，请刷新后重试');
        const txn = await recordInventoryTxn(tx, {
          productId: body.productId,
          type: 'stock-in',
          delta: body.quantity,
          reason: body.reason,
          operator,
          snapshot: snap,
        });
        const after = Number(snap.stock);
        return {
          record: txn,
          beforeStock: after - body.quantity,
          afterStock: after,
        };
      },
    );
    await this.audit(
      operator,
      'inventory.stock-in',
      'product',
      body.productId,
      { stock: beforeStock },
      { stock: afterStock, txnId: record.id },
      campusId,
    );
    return record;
  }

  async adjustStock(body: AdjustStockDto, operator: string, campusId: string) {
    if (!body.delta) throw new BadRequestException('调整数量不能为 0');
    const { record, previousStock } = await this.db.$transaction(async (tx) => {
      const [current] = await tx.$queryRaw<Array<{ stock: number }>>`
        SELECT stock FROM "Product"
        WHERE id = ${body.productId} AND "campusId" = ${campusId}
        FOR UPDATE`;
      if (!current) throw new NotFoundException('商品不存在');
      if (current.stock + body.delta < 0)
        throw new BadRequestException('调整后库存不能为负数');
      const updated = await tx.product.update({
        where: { id: body.productId },
        data: { stock: { increment: body.delta } },
        select: {
          stock: true,
          lockedStock: true,
          nightReservedStock: true,
        },
      });
      const record = await recordInventoryTxn(tx, {
        productId: body.productId,
        type: 'adjust',
        delta: body.delta,
        reason: body.reason,
        operator,
        snapshot: updated,
      });
      return { record, previousStock: current.stock };
    });
    await this.audit(
      operator,
      'inventory.adjust',
      'product',
      body.productId,
      { stock: previousStock },
      { stock: previousStock + body.delta, txnId: record.id },
      campusId,
    );
    return record;
  }

  /**
   * 盘点校准（IKD6FJ）：支持两种模式：
   * - reduceQty（推荐）：在行锁内按增量扣减可售库存；配合 expectedActualStock 乐观锁，
   *   若提交期间发生并发成交/入库/备货则返回 409 提示刷新，杜绝旧快照覆写并发库存；
   * - countedQty（兼容旧调用）：按实盘数折算 可售 = max(实盘 − 锁定 − 夜宵预留, 0)。
   * 账实相符（delta=0）时不落流水，仅返回核对结果。
   */
  async stocktake(body: StocktakeDto, operator: string, campusId: string) {
    if (body.reduceQty == null && body.countedQty == null)
      throw new BadRequestException('请填写核减数量或清点数量');
    if (body.reduceQty != null && body.reduceQty <= 0)
      throw new BadRequestException('核减数量必须为正整数');
    if (body.countedQty != null && body.countedQty < 0)
      throw new BadRequestException('清点数量不能为负数');
    const product = await this.db.product.findFirst({
      where: { id: body.productId, campusId },
    });
    if (!product) throw new NotFoundException('商品不存在');
    const settled = await this.db.$transaction(async (tx) => {
      // 锁行后读写：避免与并发下单锁定/入库交错
      const [fresh] = await tx.$queryRaw<ProductStockSnapshot[]>`
        SELECT stock, "lockedStock", "nightReservedStock"
        FROM "Product"
        WHERE id = ${product.id}
        FOR UPDATE`;
      const before = Number(fresh?.stock ?? product.stock);
      const lockedStock = Number(
        fresh?.lockedStock ?? product.lockedStock ?? 0,
      );
      const reservedStock = Number(
        fresh?.nightReservedStock ?? product.nightReservedStock ?? 0,
      );
      const beforeActual = before + lockedStock + reservedStock;
      if (
        body.expectedActualStock != null &&
        body.expectedActualStock !== beforeActual
      ) {
        throw new ConflictException(
          `提交期间库存已变动（原实物 ${body.expectedActualStock} → 当前实物 ${beforeActual}），请刷新确认后再提交`,
        );
      }
      let target: number;
      let countedQty: number;
      if (body.reduceQty != null) {
        if (body.reduceQty > before)
          throw new BadRequestException(
            `核减数量（${body.reduceQty}）超过当前可售库存（${before}）`,
          );
        target = before - body.reduceQty;
        countedQty = target + lockedStock + reservedStock;
      } else {
        countedQty = body.countedQty!;
        target = Math.max(countedQty - lockedStock - reservedStock, 0);
      }
      const delta = target - before;
      const afterActual = target + lockedStock + reservedStock;
      if (!delta)
        return {
          before,
          beforeActual,
          afterActual,
          countedQty,
          lockedStock,
          reservedStock,
          target,
          delta: 0,
          applied: false as const,
          txn: null,
        };
      const updated = await tx.product.update({
        where: { id: product.id },
        data: { stock: target },
        select: {
          stock: true,
          lockedStock: true,
          nightReservedStock: true,
        },
      });
      const record = await recordInventoryTxn(tx, {
        productId: product.id,
        type: 'adjust',
        delta,
        reason: body.reason?.trim()
          ? `盘点校准：${body.reason.trim()}`
          : '盘点校准',
        operator,
        snapshot: updated,
      });
      return {
        before,
        beforeActual,
        afterActual: actualStockOf(updated),
        countedQty,
        lockedStock,
        reservedStock,
        target,
        delta,
        applied: true as const,
        txn: record,
      };
    });
    if (settled.applied)
      await this.audit(
        operator,
        'inventory.stocktake',
        'product',
        product.id,
        { stock: settled.before, actualStock: settled.beforeActual },
        {
          stock: settled.target,
          actualStock: settled.afterActual,
          countedQty: settled.countedQty,
          lockedStock: settled.lockedStock,
          nightReservedStock: settled.reservedStock,
          delta: settled.delta,
          txnId: settled.txn.id,
        },
        campusId,
      );
    return {
      productId: product.id,
      before: settled.before,
      beforeActual: settled.beforeActual,
      afterActual: settled.afterActual,
      countedQty: settled.countedQty,
      lockedStock: settled.lockedStock,
      nightReservedStock: settled.reservedStock,
      stock: settled.target,
      delta: settled.delta,
      applied: settled.applied,
    };
  }

  /**
   * 盘点统计（IKRSIX #85，道哥 2026-10-30）：按盘点原因聚合核减流水——
   * 流水口径 = type=adjust 且 reason 带「盘点校准」前缀（service.stocktake
   * 落值；人工核减/采购入库等其他流水不混入）。count=流水条数（含盘盈）；
   * totalQty=核减数量和（delta<0 取绝对值，盘盈不进核减合计）；
   * totalCost/products.cost=数量×商品当前每零售单位成本（InventoryTxn 无
   * 成本快照，估算口径与订单行成本快照一致，见 unitCostFenOf）。
   * start/end 过滤 createdAt（北京时间自然日），缺省本月。
   */
  async stocktakeStats(start?: string, end?: string, campusId?: string) {
    const today = beijingDate();
    const { startAt, endAt } = requireBeijingDateRange(
      start,
      end,
      `${today.slice(0, 7)}-01`,
      today,
    );
    const txns = await this.db.inventoryTxn.findMany({
      where: {
        type: 'adjust',
        reason: { startsWith: '盘点校准' },
        createdAt: { gte: startAt, lte: endAt },
        ...(campusId ? { product: { campusId } } : {}),
      },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            procurementMode: true,
            wholesalePrice: true,
            localPurchasePrice: true,
            unitsPerCase: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    const byReason = new Map<
      string,
      {
        reason: string;
        count: number;
        totalQty: number;
        totalCost: number;
        products: Map<
          string,
          { productId: string; productName: string; qty: number; cost: number }
        >;
      }
    >();
    for (const t of txns) {
      // 老数据自由文本（如「盘点校准：库房潮湿受潮」）剥离前缀后按余文归组
      const reason =
        t.reason === '盘点校准'
          ? '未填写原因'
          : t.reason.replace(/^盘点校准：/, '');
      const cur = byReason.get(reason) ?? {
        reason,
        count: 0,
        totalQty: 0,
        totalCost: 0,
        products: new Map<
          string,
          {
            productId: string;
            productName: string;
            qty: number;
            cost: number;
          }
        >(),
      };
      cur.count += 1;
      const reducedQty = t.delta < 0 ? -t.delta : 0;
      const cost = reducedQty * this.unitCostFenOf(t.product);
      cur.totalQty += reducedQty;
      cur.totalCost += cost;
      const p = cur.products.get(t.productId) ?? {
        productId: t.product.id,
        productName: t.product.name,
        qty: 0,
        cost: 0,
      };
      p.qty += reducedQty;
      p.cost += cost;
      cur.products.set(t.productId, p);
      byReason.set(reason, cur);
    }
    return {
      items: [...byReason.values()].map((r) => ({
        reason: r.reason,
        count: r.count,
        totalQty: r.totalQty,
        totalCost: r.totalCost,
        products: [...r.products.values()],
      })),
    };
  }

  /** 商品每零售单位成本口径（IKFOPQ 与支付时行快照一致）：LOCAL=本地进货价
   *  （分/零售单位）| HQ=批发价快照（分/零售单位）| 历史未确认=批发价按含量折算。 */
  private unitCostFenOf(p: {
    procurementMode: string | null;
    wholesalePrice: number;
    localPurchasePrice: number | null;
    unitsPerCase: number;
  }) {
    if (p.procurementMode === 'LOCAL') return p.localPurchasePrice ?? 0;
    if (p.procurementMode === 'HQ') return p.wholesalePrice;
    return perRetailUnitCostFen(p.wholesalePrice, p.unitsPerCase);
  }

  /**
   * 采购申请列表（IKD6FJ）：校区看本校区，hq 跨校区（附校区名）。
   * status 空查全部；默认按提交时间倒序。
   */
  // ==================== 订货批次（IKFOQ0 2026-09-15 grilling 定版）====================
  // 批次=总部起止窗口+可订商品范围；校区一批次一张订货单按件订（unitsPerCase
  // 快照换算）；审核确认不锁库存（IKJC1R 订货驱动采购），发货只扣实库（IKFOQ2）。

  /** 批次阶段（grilling #9）：时间窗推导 + 手动关闭，不落状态字段。 */
  private restockPhase(b: {
    startAt: Date;
    endAt: Date;
    closedAt: Date | null;
  }) {
    if (b.closedAt) return 'closed' as const;
    const now = Date.now();
    if (now < b.startAt.getTime()) return 'upcoming' as const;
    if (now > b.endAt.getTime()) return 'ended' as const;
    return 'open' as const;
  }

  private restockBatchView(b: {
    id: string;
    name: string;
    startAt: Date;
    endAt: Date;
    closedAt: Date | null;
    createdBy: string;
    createdByName: string;
    createdAt: Date;
  }) {
    return { ...b, phase: this.restockPhase(b) };
  }

  /** 官方库在售全集（IKFOQ0 第二轮：批次范围恒等此集合，不再勾选落快照）。 */
  private officialOnSaleProducts() {
    return this.db.product.findMany({
      // IKKRMX：批次范围=平台目录在售行，组织目录行（同落伪校区）不入池
      where: {
        campusId: OFFICIAL_CAMPUS_ID,
        status: 'on-sale',
        organizationId: null,
      },
      select: {
        id: true,
        name: true,
        price: true,
        image: true,
        retailUnit: true,
        wholesaleUnit: true,
        unitsPerCase: true,
        status: true,
        // IKG7B9：订货单编辑器商品筛选（类别下拉）需要类别归属
        categoryId: true,
        category: { select: { name: true } },
      },
      orderBy: { name: 'asc' },
    });
  }

  async restockBatches(hqScope: boolean, campusId: string) {
    const rows = await this.db.restockBatch.findMany({
      orderBy: { startAt: 'desc' },
    });
    const orders = await this.db.restockOrder.findMany({
      where: hqScope ? {} : { campusId },
      select: { batchId: true, status: true },
    });
    const agg = new Map<
      string,
      {
        orderTotal: number;
        orderConfirmed: number;
        orderShipped: number;
        orderReceived: number;
      }
    >();
    for (const o of orders) {
      const cur = agg.get(o.batchId) ?? {
        orderTotal: 0,
        orderConfirmed: 0,
        orderShipped: 0,
        orderReceived: 0,
      };
      cur.orderTotal += 1;
      // IKFOQ2：shipped/received 是 confirmed 的下游态，统计按最远进度
      if (['confirmed', 'shipped', 'received'].includes(o.status))
        cur.orderConfirmed += 1;
      if (['shipped', 'received'].includes(o.status)) cur.orderShipped += 1;
      if (o.status === 'received') cur.orderReceived += 1;
      agg.set(o.batchId, cur);
    }
    return rows.map((b) => ({
      ...this.restockBatchView(b),
      orderTotal: agg.get(b.id)?.orderTotal ?? 0,
      orderConfirmed: agg.get(b.id)?.orderConfirmed ?? 0,
      orderShipped: agg.get(b.id)?.orderShipped ?? 0,
      orderReceived: agg.get(b.id)?.orderReceived ?? 0,
    }));
  }

  async createRestockBatch(body: CreateRestockBatchDto, operator: string) {
    const startAt = new Date(body.startAt);
    const endAt = new Date(body.endAt);
    if (endAt <= startAt)
      throw new BadRequestException('结束时间必须晚于开始时间');
    const account = await this.db.adminAccount.findUnique({
      where: { id: operator },
      select: { nickname: true },
    });
    const row = await this.db.restockBatch.create({
      data: {
        name: body.name.trim(),
        startAt,
        endAt,
        createdBy: operator,
        createdByName: account?.nickname ?? '',
      },
    });
    await this.audit(
      operator,
      'restock.batch-create',
      'restock-batch',
      row.id,
      null,
      { name: row.name, startAt, endAt },
      HQ_CAMPUS_ID,
    );
    return this.restockBatchView(row);
  }

  async updateRestockBatch(
    id: string,
    body: UpdateRestockBatchDto,
    operator: string,
  ) {
    const before = await this.db.restockBatch.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('订货批次不存在');
    const phase = this.restockPhase(before);
    if (phase === 'ended' || phase === 'closed')
      throw new BadRequestException('批次已结束或已关闭，不可修改');
    const startAt = body.startAt ? new Date(body.startAt) : before.startAt;
    const endAt = body.endAt ? new Date(body.endAt) : before.endAt;
    if (endAt <= startAt)
      throw new BadRequestException('结束时间必须晚于开始时间');
    const row = await this.db.restockBatch.update({
      where: { id },
      data: { name: body.name?.trim() ?? before.name, startAt, endAt },
    });
    await this.audit(
      operator,
      'restock.batch-update',
      'restock-batch',
      id,
      { name: before.name, startAt: before.startAt, endAt: before.endAt },
      { name: row.name, startAt, endAt },
      HQ_CAMPUS_ID,
    );
    return this.restockBatchView(row);
  }

  async closeRestockBatch(id: string, operator: string) {
    const before = await this.db.restockBatch.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('订货批次不存在');
    if (before.closedAt) return this.restockBatchView(before); // 幂等
    const row = await this.db.restockBatch.update({
      where: { id },
      data: { closedAt: new Date() },
    });
    await this.audit(
      operator,
      'restock.batch-close',
      'restock-batch',
      id,
      { closedAt: null },
      { closedAt: row.closedAt },
      HQ_CAMPUS_ID,
    );
    return this.restockBatchView(row);
  }

  /** 批次详情：可订商品=官方在售实时全集（IKFOQ0 第二轮恒等全集）+ 订货单。 */
  async restockBatchDetail(id: string, hqScope: boolean, campusId: string) {
    const batch = await this.db.restockBatch.findUnique({ where: { id } });
    if (!batch) throw new NotFoundException('订货批次不存在');
    const items = (await this.officialOnSaleProducts()).map((p) => ({
      productId: p.id,
      product: p,
    }));
    const orders = await this.db.restockOrder.findMany({
      where: hqScope ? { batchId: id } : { batchId: id, campusId },
      include: {
        campus: { select: { id: true, name: true, shortName: true } },
        items: true,
        shipment: { select: { shippedAt: true, receivedAt: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });
    // IKFOQ1 毛利预估：批发价合计（confirmed 单，实时价）− 全部采购单已收金额
    const confirmedItems = orders
      .filter((o) => o.status === 'confirmed')
      .flatMap((o) => o.items);
    const priceById = new Map(
      (
        await this.db.product.findMany({
          where: {
            id: { in: [...new Set(confirmedItems.map((i) => i.productId))] },
          },
          select: { id: true, price: true },
        })
      ).map((p) => [p.id, p.price]),
    );
    const wholesaleTotal = confirmedItems.reduce(
      (sum, i) =>
        sum + i.cases * i.unitsPerCase * (priceById.get(i.productId) ?? 0),
      0,
    );
    const pos = hqScope
      ? await this.db.purchaseOrder.findMany({
          where: { batchId: id },
          select: {
            id: true,
            closedAt: true,
            items: {
              select: {
                receivedCases: true,
                unitCost: true,
                unitsPerCase: true,
              },
            },
          },
        })
      : [];
    // IKFOPR 按听报价：已收金额=件数×听数×每听单价
    const purchaseReceivedTotal = pos.reduce(
      (sum, po) =>
        sum +
        po.items.reduce(
          (s2, i) => s2 + i.receivedCases * i.unitCost * i.unitsPerCase,
          0,
        ),
      0,
    );
    return {
      ...this.restockBatchView(batch),
      items,
      wholesaleTotal,
      // 采购和毛利是平台财务数据，校区只能读取自己的订货金额。
      ...(hqScope
        ? {
            purchaseReceivedTotal,
            grossEstimate: wholesaleTotal - purchaseReceivedTotal,
          }
        : {}),
      orders: orders.map((o) => ({
        id: o.id,
        campusId: o.campusId,
        campusName: o.campus.name,
        campusShortName: o.campus.shortName,
        status: o.status,
        shippedAt: o.shipment?.shippedAt ?? null,
        receivedAt: o.shipment?.receivedAt ?? null,
        totalCases: o.items.reduce((s, i) => s + i.cases, 0),
        totalUnits: o.items.reduce((s, i) => s + i.cases * i.unitsPerCase, 0),
        submitByName: o.submitByName,
        submittedAt: o.submittedAt,
        auditByName: o.auditByName,
        auditNote: o.auditNote,
        auditAt: o.auditAt,
        items: o.items,
      })),
    };
  }

  async restockOrders(
    hqScope: boolean,
    campusId: string,
    query: { batchId?: string; status?: string },
  ) {
    const rows = await this.db.restockOrder.findMany({
      where: {
        ...(hqScope ? {} : { campusId }),
        ...(query.batchId ? { batchId: query.batchId } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      include: {
        batch: {
          select: {
            id: true,
            name: true,
            startAt: true,
            endAt: true,
            closedAt: true,
          },
        },
        campus: { select: { id: true, name: true, shortName: true } },
        items: true,
        shipment: { select: { shippedAt: true, receivedAt: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map((o) => ({
      id: o.id,
      batchId: o.batchId,
      batchName: o.batch.name,
      batchPhase: this.restockPhase(o.batch),
      campusId: o.campusId,
      campusName: o.campus.name,
      campusShortName: o.campus.shortName,
      status: o.status,
      shippedAt: o.shipment?.shippedAt ?? null,
      receivedAt: o.shipment?.receivedAt ?? null,
      totalCases: o.items.reduce((s, i) => s + i.cases, 0),
      totalUnits: o.items.reduce((s, i) => s + i.cases * i.unitsPerCase, 0),
      itemCount: o.items.length,
      submitByName: o.submitByName,
      submittedAt: o.submittedAt,
      auditByName: o.auditByName,
      auditNote: o.auditNote,
      auditAt: o.auditAt,
      updatedAt: o.updatedAt,
    }));
  }

  /** 订货单详情（行含官方商品资料与换算）。校区只能看本校区单。 */
  async restockOrderDetail(id: string, hqScope: boolean, campusId: string) {
    const o = await this.db.restockOrder.findUnique({
      where: { id },
      include: {
        batch: {
          select: {
            id: true,
            name: true,
            startAt: true,
            endAt: true,
            closedAt: true,
          },
        },
        campus: { select: { id: true, name: true, shortName: true } },
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                image: true,
                retailUnit: true,
                wholesaleUnit: true,
                unitsPerCase: true,
              },
            },
          },
        },
        shipment: true,
      },
    });
    if (!o) throw new NotFoundException('订货单不存在');
    if (!hqScope && o.campusId !== campusId)
      throw new ForbiddenException('只能查看本校区订货单');
    return {
      ...o,
      batchPhase: this.restockPhase(o.batch),
      batchName: o.batch.name,
      campusName: o.campus.name,
      campusShortName: o.campus.shortName,
    };
  }

  private async restockOrderForCampus(batchId: string) {
    const batch = await this.db.restockBatch.findUnique({
      where: { id: batchId },
    });
    if (!batch) throw new NotFoundException('订货批次不存在');
    const phase = this.restockPhase(batch);
    if (phase !== 'open')
      throw new BadRequestException(
        phase === 'upcoming'
          ? '批次尚未开始，开始后才能订货'
          : '批次已结束或已关闭，不能再订货',
      );
    return batch;
  }

  /**
   * 提交订货单（IKJCJF 多单制）：填完即提交，每次生成一张新单（无草稿）；
   * 一批次一校区可多张，各自独立流转（审核/发货/到货）。
   * 商品必须是官方库在售行（IKFOQ0 第二轮恒等全集）。
   */
  async saveRestockOrder(
    batchId: string,
    body: SaveRestockOrderDto,
    operator: string,
    campusId: string,
  ) {
    await this.restockOrderForCampus(batchId);
    if (!body.items.length) throw new BadRequestException('请先填写订货商品');
    // 去重 + 行内校验；商品必须是官方库在售行（IKFOQ0 第二轮恒等全集）
    const seen = new Set<string>();
    const items = body.items.filter((i) => {
      if (seen.has(i.productId)) return false;
      seen.add(i.productId);
      return true;
    });
    const officials = await this.db.product.findMany({
      where: {
        id: { in: items.map((i) => i.productId) },
        campusId: OFFICIAL_CAMPUS_ID,
        status: 'on-sale',
        // IKKRMX：订货范围=平台目录行，组织目录行（同落伪校区）不可订
        organizationId: null,
      },
      select: { id: true, unitsPerCase: true },
    });
    if (officials.length !== items.length)
      throw new BadRequestException('部分商品不在官方库在售范围，无法订货');
    const unitsById = new Map(officials.map((p) => [p.id, p.unitsPerCase]));
    const account = await this.db.adminAccount.findUnique({
      where: { id: operator },
      select: { nickname: true },
    });
    const row = await this.db.$transaction(async (tx) => {
      const order = await tx.restockOrder.create({
        data: {
          batchId,
          campusId,
          status: 'submitted',
          submitBy: operator,
          submitByName: account?.nickname ?? '',
          submittedAt: new Date(),
          items: {
            create: items.map((i) => ({
              productId: i.productId,
              cases: i.cases,
              unitsPerCase: unitsById.get(i.productId) ?? 1,
              remark: i.remark?.trim() ?? '',
            })),
          },
        },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  image: true,
                  retailUnit: true,
                  wholesaleUnit: true,
                  unitsPerCase: true,
                },
              },
            },
          },
          // IKFOQ2：shipped 横幅+确认到货入口；received 展示到货时间
          shipment: {
            select: { id: true, shippedAt: true, receivedAt: true, note: true },
          },
        },
      });
      return order;
    });
    await this.audit(
      operator,
      'restock.order-submit',
      'restock-order',
      row.id,
      null,
      { status: 'submitted', itemCount: items.length },
      campusId,
    );
    return row;
  }

  /**
   * 校区删除订货单（IKJCJF，替代原撤回）：仅 submitted（总部审核前）可删，
   * 物理删除（连同行）；confirmed 起已进采购聚合不可删。
   */
  async deleteRestockOrder(
    orderId: string,
    operator: string,
    campusId: string,
  ) {
    const order = await this.db.restockOrder.findUnique({
      where: { id: orderId },
      select: { id: true, status: true, campusId: true },
    });
    if (!order || order.campusId !== campusId)
      throw new NotFoundException('订货单不存在');
    if (order.status !== 'submitted')
      throw new BadRequestException('只有待审核的订货单可以删除');
    await this.db.$transaction(async (tx) => {
      await tx.restockOrderItem.deleteMany({ where: { orderId } });
      await tx.restockOrder.delete({ where: { id: orderId } });
    });
    await this.audit(
      operator,
      'restock.order-delete',
      'restock-order',
      orderId,
      { status: 'submitted' },
      { deleted: true },
      campusId,
    );
    return { id: orderId, deleted: true };
  }

  /** 总部审核（IKJC1R 不锁库存）：confirm 确认、reject 驳回、revoke 撤销回待审核。 */
  async auditRestockOrder(
    orderId: string,
    body: AuditRestockOrderDto,
    operator: string,
  ) {
    const order = await this.db.restockOrder.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order) throw new NotFoundException('订货单不存在');
    const account = await this.db.adminAccount.findUnique({
      where: { id: operator },
      select: { nickname: true },
    });
    const note = body.note?.trim() ?? '';
    const auditData = {
      auditBy: operator,
      auditByName: account?.nickname ?? '',
      auditNote: note,
      auditAt: new Date(),
    };

    if (body.action === 'confirm') {
      if (order.status !== 'submitted')
        throw new BadRequestException('只有已提交的订货单可以确认');
      // IKJC1R（2026-09-30 道哥定稿）：订货=需求单驱动采购（先订后买），
      // 不再校验总部仓铺货/可用量、不再锁库存——货按订货量向供应商采购，
      // 到货经验收入库进总部仓（未铺货行自动建档）。
      const row = await this.db.restockOrder.update({
        where: { id: order.id },
        data: { status: 'confirmed', ...auditData },
      });
      await this.audit(
        operator,
        'restock.order-confirm',
        'restock-order',
        order.id,
        { status: order.status },
        { status: 'confirmed', note },
        order.campusId,
      );
      return { id: row.id, status: row.status };
    }

    if (body.action === 'reject') {
      if (order.status !== 'submitted')
        throw new BadRequestException('只有已提交的订货单可以驳回');
      const row = await this.db.restockOrder.update({
        where: { id: order.id },
        data: { status: 'rejected', ...auditData },
      });
      await this.audit(
        operator,
        'restock.order-reject',
        'restock-order',
        order.id,
        { status: order.status },
        { status: 'rejected', note },
        order.campusId,
      );
      return { id: row.id, status: row.status };
    }

    // revoke：confirmed → submitted（IKJC1R：无锁可释放，仅回状态）。
    // IKFOQ1：批次已生成采购单的订货单禁撤销——采购依据不能被抽走。
    if (order.status !== 'confirmed')
      throw new BadRequestException('只有已确认的订货单可以撤销确认');
    const poExists = await this.db.purchaseOrder.findFirst({
      where: { batchId: order.batchId },
      select: { id: true },
    });
    if (poExists)
      throw new BadRequestException(
        '该批次已生成采购单，订货单不能撤销确认；如需调整请走采购单关闭/重开',
      );
    // IKJC1R：确认已不锁库存，撤销对称不释放
    const row = await this.db.restockOrder.update({
      where: { id: order.id },
      data: { status: 'submitted', ...auditData },
    });
    await this.audit(
      operator,
      'restock.order-revoke',
      'restock-order',
      order.id,
      { status: 'confirmed' },
      { status: 'submitted', note },
      order.campusId,
    );
    return { id: row.id, status: 'submitted' as const };
  }

  // ==================== 采购单（IKFOQ1 2026-09-15 grilling 定版）====================
  // 批次已确认订货单一键聚合生成（供应商名称必填，一期不建档案）；快捷全收
  // （预填欠收可改小）；坏品入库再出库（到货全入库存，坏品自动出库扣回）；
  // 状态推导（待到货/部分到货/已收齐）+手动关闭可重开；金额=行单价×已收数量，
  // 行单价快照预填 costPrice 可改（IQ7）；批次详情预估毛利=批发价合计−已收金额（IQ8）。

  /** 采购单推导状态：closedAt 优先；已收 0 待到货 / 部分 / 已收齐（grilling #5）。 */
  private purchasePhase(
    po: { closedAt: Date | null },
    items: { requiredCases: number; receivedCases: number }[],
  ) {
    if (po.closedAt) return 'closed';
    const required = items.reduce((s, i) => s + i.requiredCases, 0);
    const received = items.reduce((s, i) => s + i.receivedCases, 0);
    if (received === 0) return 'pending';
    return received >= required ? 'completed' : 'partial';
  }

  /**
   * 手动采购记录（IKRSIX #97，道哥 2026-10-30）：校区自主零星采购台账——
   * 纯登记不动库存/不落 InventoryTxn（与订货批次流正交）；到期预警
   * （expiresAt 距今 ≤30 天 expiring / 已过 expired）服务端按北京时间
   * 算好下发，前端不自行判。start/end 过滤 purchasedAt（自然日），缺省本月。
   */
  async createPurchaseRecord(
    body: CreatePurchaseRecordDto,
    operator: string,
    campusId: string,
  ) {
    const purchasedAt = new Date(body.purchasedAt);
    if (Number.isNaN(purchasedAt.getTime()))
      throw new BadRequestException('入库日期不合法');
    const expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
    if (body.expiresAt && Number.isNaN(expiresAt!.getTime()))
      throw new BadRequestException('过期时间不合法');
    const row = await this.db.purchaseRecord.create({
      data: {
        campusId,
        productName: body.productName.trim(),
        qty: body.qty,
        price: body.price,
        expiresAt,
        purchasedAt,
        remark: body.remark?.trim() ?? '',
        createdBy: operator,
      },
    });
    await this.audit(
      operator,
      'purchase-record.create',
      'purchase-record',
      row.id,
      null,
      {
        productName: row.productName,
        qty: row.qty,
        price: row.price,
        purchasedAt: row.purchasedAt.toISOString(),
      },
      campusId,
    );
    return row;
  }

  async purchaseRecords(
    start?: string,
    end?: string,
    campusId?: string,
    keyword?: string,
  ) {
    const today = beijingDate();
    const { startAt, endAt } = requireBeijingDateRange(
      start,
      end,
      `${today.slice(0, 7)}-01`,
      today,
    );
    const kw = keyword?.trim();
    const rows = await this.db.purchaseRecord.findMany({
      where: {
        ...(campusId ? { campusId } : {}),
        purchasedAt: { gte: startAt, lte: endAt },
        ...(kw ? { productName: { contains: kw } } : {}),
      },
      orderBy: { purchasedAt: 'desc' },
    });
    const names = await this.operatorNames(rows.map((r) => r.createdBy));
    // 到期预警口径：expired=到期时刻已过北京时间今日 0 点；expiring=到期日
    // 距今 ≤30 自然日（按 UTC 日界差取整，'YYYY-MM-DD' 串落库即 UTC 零点，
    // 不受北京 8 小时偏移影响——ceil 会把 30 天整算成 31 天）
    const todayStart = parseBeijingDateStart(today).getTime();
    const todayUtc = new Date(`${today}T00:00:00Z`).getTime();
    const DAY_MS = 86400 * 1000;
    return rows.map((r) => {
      const expired = r.expiresAt != null && r.expiresAt.getTime() < todayStart;
      const daysToExpiry =
        r.expiresAt == null
          ? null
          : Math.floor((r.expiresAt.getTime() - todayUtc) / DAY_MS);
      return {
        id: r.id,
        campusId: r.campusId,
        productName: r.productName,
        qty: r.qty,
        price: r.price,
        expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
        purchasedAt: r.purchasedAt.toISOString(),
        remark: r.remark,
        createdBy: r.createdBy,
        createdByName: names.get(r.createdBy) ?? r.createdBy,
        createdAt: r.createdAt.toISOString(),
        // IKRSIX #97：到期预警服务端算好——≤30 天 expiring，已过 expired
        expiring: !expired && daysToExpiry != null && daysToExpiry <= 30,
        expired,
      };
    });
  }

  async purchaseOrders() {
    const rows = await this.db.purchaseOrder.findMany({
      include: {
        batch: {
          select: {
            id: true,
            name: true,
            startAt: true,
            endAt: true,
            closedAt: true,
          },
        },
        items: {
          select: {
            requiredCases: true,
            receivedCases: true,
            badCases: true,
            unitCost: true,
            unitsPerCase: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((po) => {
      const requiredCases = po.items.reduce((s, i) => s + i.requiredCases, 0);
      const receivedCases = po.items.reduce((s, i) => s + i.receivedCases, 0);
      const badCases = po.items.reduce((s, i) => s + i.badCases, 0);
      return {
        id: po.id,
        batchId: po.batchId,
        batchName: po.batch.name,
        batchPhase: this.restockPhase(po.batch),
        supplierName: po.supplierName,
        phase: this.purchasePhase(po, po.items),
        lineCount: po.items.length,
        requiredCases,
        receivedCases,
        badCases,
        // 金额口径（IQ7+IKFOPR 按听报价）：行金额=件数×听数×每听单价
        totalCost: po.items.reduce(
          (s, i) => s + i.requiredCases * i.unitCost * i.unitsPerCase,
          0,
        ),
        receivedCost: po.items.reduce(
          (s, i) => s + i.receivedCases * i.unitCost * i.unitsPerCase,
          0,
        ),
        closedAt: po.closedAt,
        createdByName: po.createdByName,
        createdAt: po.createdAt,
        updatedAt: po.updatedAt,
      };
    });
  }

  /** 采购单详情（行含商品资料、应收/已收/欠收、单价）。 */
  async purchaseOrderDetail(id: string) {
    const po = await this.db.purchaseOrder.findUnique({
      where: { id },
      include: {
        batch: {
          select: {
            id: true,
            name: true,
            startAt: true,
            endAt: true,
            closedAt: true,
          },
        },
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                image: true,
                retailUnit: true,
                wholesaleUnit: true,
              },
            },
          },
          orderBy: { id: 'asc' },
        },
      },
    });
    if (!po) throw new NotFoundException('采购单不存在');
    return {
      id: po.id,
      batchId: po.batchId,
      batchName: po.batch.name,
      batchPhase: this.restockPhase(po.batch),
      supplierName: po.supplierName,
      phase: this.purchasePhase(po, po.items),
      supplier: po.supplierName,
      closedAt: po.closedAt,
      closedNote: po.closedNote,
      closedByName: po.closedByName,
      createdByName: po.createdByName,
      createdAt: po.createdAt,
      items: po.items.map((i) => ({
        id: i.id,
        productId: i.productId,
        name: i.product.name,
        image: i.product.image,
        retailUnit: i.product.retailUnit,
        wholesaleUnit: i.product.wholesaleUnit,
        requiredCases: i.requiredCases,
        receivedCases: i.receivedCases,
        badCases: i.badCases,
        unitCost: i.unitCost,
        lastNote: i.lastNote,
        unitsPerCase: i.unitsPerCase,
      })),
    };
  }

  /** 一键聚合生成采购单（grilling #2）：行=该批次全部已确认订货单按商品求和。 */
  async createPurchaseOrder(
    batchId: string,
    body: CreatePurchaseOrderDto,
    operator: string,
  ) {
    const batch = await this.db.restockBatch.findUnique({
      where: { id: batchId },
    });
    if (!batch) throw new NotFoundException('订货批次不存在');
    const openPo = await this.db.purchaseOrder.findFirst({
      where: { batchId, closedAt: null },
      select: { id: true },
    });
    if (openPo)
      throw new BadRequestException(
        '该批次已有进行中的采购单，请先验收完毕或关闭后再生成（补采走新单）',
      );
    // 聚合快照：confirmed 订货单行按 productId 求 cases 和（应收以聚合为准）
    const confirmed = await this.db.restockOrder.findMany({
      where: { batchId, status: 'confirmed' },
      select: {
        items: { select: { productId: true, cases: true, unitsPerCase: true } },
      },
    });
    const agg = new Map<string, { cases: number; unitsPerCase: number }>();
    for (const o of confirmed) {
      for (const i of o.items) {
        const prev = agg.get(i.productId);
        agg.set(i.productId, {
          cases: (prev?.cases ?? 0) + i.cases,
          unitsPerCase: i.unitsPerCase,
        });
      }
    }
    if (!agg.size)
      throw new BadRequestException(
        '该批次还没有已确认的订货单，无法生成采购单',
      );
    const costByLine = new Map(
      body.lines.map((l) => [l.productId, l.unitCost]),
    );
    const unknown = body.lines
      .filter((l) => !agg.has(l.productId))
      .map((l) => l.productId);
    if (unknown.length)
      throw new BadRequestException('采购行包含不属于本批次已确认订货的商品');
    if (costByLine.size !== body.lines.length)
      throw new BadRequestException('采购行存在重复商品');
    // 行必须 ⊆ 聚合集合；允许部分行（关闭旧单后的补采可只采欠收部分，
    // 前端主入口仍按一键全量预填，IQ2 口径不变）
    // if 覆盖校验由前端全量预填保证，后端不硬拦部分行
    const account = await this.db.adminAccount.findUnique({
      where: { id: operator },
      select: { nickname: true },
    });
    const row = await this.db.purchaseOrder.create({
      data: {
        batchId,
        supplierName: body.supplierName.trim(),
        createdBy: operator,
        createdByName: account?.nickname ?? '',
        // 行集合=实际提交的 lines（应收数量/含量仍以聚合快照为准）；
        // 部分行补采单不再带出未采商品的 0 价行（IKFOQ2 修复）
        items: {
          create: body.lines.map((l) => ({
            productId: l.productId,
            requiredCases: agg.get(l.productId)!.cases,
            unitCost: costByLine.get(l.productId)!,
            unitsPerCase: agg.get(l.productId)!.unitsPerCase,
          })),
        },
      },
    });
    await this.audit(
      operator,
      'purchase.generate',
      'purchase-order',
      row.id,
      null,
      { batchId, supplierName: body.supplierName.trim(), lines: agg.size },
      '',
    );
    return { id: row.id };
  }

  /**
   * 验收入库（grilling #3/#4）：快捷全收（前端预填欠收可改小）；单事务内
   * 已收累计 + 总部仓入库 + 坏品自动出库 + 双流水；禁超收、已关闭拒收。
   */
  async receivePurchaseOrder(
    id: string,
    body: ReceivePurchaseOrderDto,
    operator: string,
  ) {
    const po = await this.db.purchaseOrder.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!po) throw new NotFoundException('采购单不存在');
    if (po.closedAt) throw new BadRequestException('采购单已关闭，不能再验收');
    const byProduct = new Map(po.items.map((i) => [i.productId, i]));
    type Line = {
      item: (typeof po.items)[number];
      receive: number;
      bad: number;
      note: string;
    };
    const lines: Line[] = [];
    const seen = new Set<string>();
    for (const l of body.lines) {
      if (seen.has(l.productId)) continue;
      seen.add(l.productId);
      const item = byProduct.get(l.productId);
      if (!item)
        throw new BadRequestException('验收行包含不属于本采购单的商品');
      const shortage = item.requiredCases - item.receivedCases;
      if (l.receiveCases > shortage)
        throw new BadRequestException(
          `${item.productId} 超收：欠收仅 ${shortage} 件`,
        );
      if (l.badCases > l.receiveCases)
        throw new BadRequestException('坏品数不能大于本次到货数');
      if (l.receiveCases > 0)
        lines.push({
          item,
          receive: l.receiveCases,
          bad: l.badCases,
          note: l.note?.trim() ?? '',
        });
      else if (l.badCases > 0)
        throw new BadRequestException('未到货的行不能登记坏品');
    }
    if (!lines.length)
      throw new BadRequestException('本次验收数量全为 0，无需提交');
    // 总部仓铺货行定位（同锁定口径）：官方行 id → sourceProductId 反查。
    // IKJC1R：未铺货自动建总部仓行再入库（订货驱动采购——到货必能收）。
    const hqRows = await this.db.product.findMany({
      where: {
        campusId: HQ_CAMPUS_ID,
        sourceProductId: { in: lines.map((l) => l.item.productId) },
        nightCatalog: false,
      },
      select: { id: true, sourceProductId: true, name: true },
    });
    const hqBySource = new Map(hqRows.map((r) => [r.sourceProductId, r]));
    await this.db.$transaction(async (tx) => {
      for (const l of lines) {
        const units = l.receive * l.item.unitsPerCase;
        const badUnits = l.bad * l.item.unitsPerCase;
        let hqId = hqBySource.get(l.item.productId)?.id;
        if (!hqId) {
          // 未铺货：复制官方资料建总部仓行（有货即铺，上架仍由总部仓自管）
          const official = await tx.product.findUnique({
            where: { id: l.item.productId },
          });
          if (!official)
            throw new BadRequestException(`商品不存在：${l.item.productId}`);
          const created = await tx.product.create({
            data: {
              campusId: HQ_CAMPUS_ID,
              categoryId: official.categoryId,
              name: official.name,
              subtitle: official.subtitle,
              price: official.price,
              originalPrice: official.originalPrice,
              costPrice: official.costPrice,
              wholesalePrice: official.price,
              procurementMode: 'HQ',
              stock: 0,
              tag: official.tag,
              image: official.image,
              images: (official.images as Prisma.InputJsonValue) ?? undefined,
              description: official.description,
              weight: official.weight,
              retailUnit: official.retailUnit,
              wholesaleUnit: official.wholesaleUnit,
              unitsPerCase: official.unitsPerCase,
              sales: 0,
              status: 'off-sale',
              sourceProductId: official.id,
              sourceSyncedAt: official.updatedAt,
            },
          });
          hqId = created.id;
        }
        const updatedHq = await tx.product.update({
          where: { id: hqId },
          data: { stock: { increment: units - badUnits } },
          select: {
            stock: true,
            lockedStock: true,
            nightReservedStock: true,
          },
        });
        const finalActual = actualStockOf(updatedHq);
        if (units)
          await recordInventoryTxn(tx, {
            productId: hqId,
            type: 'purchase-receive',
            delta: units,
            reason: `采购验收入库：${po.supplierName}（单 ${po.id.slice(-6)}）`,
            operator,
            // 坏品在同一次更新里扣减：收货流水落扣坏品前的中间结存，保持两条流水严格连续
            afterStock: updatedHq.stock + badUnits,
            afterActualStock: finalActual + badUnits,
          });
        if (badUnits)
          await recordInventoryTxn(tx, {
            productId: hqId,
            type: 'purchase-bad',
            delta: -badUnits,
            reason: `采购坏品出库：${po.supplierName}（单 ${po.id.slice(-6)}）`,
            operator,
            snapshot: updatedHq,
          });
        await tx.purchaseOrderItem.update({
          where: { id: l.item.id },
          data: {
            receivedCases: { increment: l.receive },
            badCases: { increment: l.bad },
            lastNote: l.note,
          },
        });
      }
    });
    await this.audit(
      operator,
      'purchase.receive',
      'purchase-order',
      po.id,
      null,
      {
        lines: lines.map((l) => ({
          productId: l.item.productId,
          receive: l.receive,
          bad: l.bad,
        })),
      },
      '',
    );
    const fresh = await this.db.purchaseOrder.findUnique({
      where: { id },
      select: {
        items: { select: { requiredCases: true, receivedCases: true } },
        closedAt: true,
      },
    });
    return {
      id,
      phase: fresh ? this.purchasePhase(fresh, fresh.items) : 'pending',
    };
  }

  /** 关闭采购单：欠收作废禁验收（grilling #5），可重开继续收。 */
  async closePurchaseOrder(
    id: string,
    body: ClosePurchaseOrderDto,
    operator: string,
  ) {
    const po = await this.db.purchaseOrder.findUnique({ where: { id } });
    if (!po) throw new NotFoundException('采购单不存在');
    if (po.closedAt) throw new BadRequestException('采购单已关闭');
    const account = await this.db.adminAccount.findUnique({
      where: { id: operator },
      select: { nickname: true },
    });
    await this.db.purchaseOrder.update({
      where: { id },
      data: {
        closedAt: new Date(),
        closedNote: body.note?.trim() ?? '',
        closedBy: operator,
        closedByName: account?.nickname ?? '',
      },
    });
    await this.audit(
      operator,
      'purchase.close',
      'purchase-order',
      id,
      null,
      { note: body.note?.trim() ?? '' },
      '',
    );
    return { id, phase: 'closed' as const };
  }

  async reopenPurchaseOrder(id: string, operator: string) {
    const po = await this.db.purchaseOrder.findUnique({ where: { id } });
    if (!po) throw new NotFoundException('采购单不存在');
    if (!po.closedAt) throw new BadRequestException('采购单未关闭，无需重开');
    const openPo = await this.db.purchaseOrder.findFirst({
      where: { batchId: po.batchId, closedAt: null, id: { not: id } },
      select: { id: true },
    });
    if (openPo)
      throw new BadRequestException(
        '该批次已有另一张进行中的采购单，不能重开两张',
      );
    await this.db.purchaseOrder.update({
      where: { id },
      data: { closedAt: null, closedNote: '', closedBy: '', closedByName: '' },
    });
    await this.audit(
      operator,
      'purchase.reopen',
      'purchase-order',
      id,
      null,
      null,
      '',
    );
    return { id };
  }

  // ==================== 分拨发货（IKFOQ2 2026-09-15 grilling 定版）====================
  // 已确认订货单一对一整单发货（不拆包）：总部仓 stock/lockedStock 双降（确认时
  // 锁定转实扣），行落进货价/批发价快照（毛利② IKFOPR 数据源），出库流水
  // restock-out；不支持撤销（grilling #4，发错线下调）。校区确认到货按发货数
  // 全额入账（grilling #3 不登记差异），校区行缺失自动建（官方资料、下架态），
  // 入账流水 restock-in。

  async shipRestockOrder(
    id: string,
    body: ShipRestockOrderDto,
    operator: string,
  ) {
    const order = await this.db.restockOrder.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!order) throw new NotFoundException('订货单不存在');
    if (order.status !== 'confirmed')
      throw new BadRequestException('只有已确认的订货单可以发货');
    const shipped = await this.db.restockShipment.findUnique({
      where: { orderId: id },
      select: { id: true },
    });
    if (shipped) throw new BadRequestException('该订货单已发货');
    const account = await this.db.adminAccount.findUnique({
      where: { id: operator },
      select: { nickname: true },
    });
    // 总部仓行定位（同确认锁定口径）：官方行 id → sourceProductId 反查
    const hqRows = await this.db.product.findMany({
      where: {
        campusId: HQ_CAMPUS_ID,
        sourceProductId: { in: order.items.map((i) => i.productId) },
        nightCatalog: false,
      },
      select: { id: true, sourceProductId: true, name: true, stock: true },
    });
    const hqBySource = new Map(hqRows.map((r) => [r.sourceProductId, r]));
    // 成本快照（口径 #4）：批次采购单实际成交价（IQ7 可改后的真实价）优先，
    // 多张采购单取最新一张；无采购单回退官方 costPrice
    const poItems = await this.db.purchaseOrderItem.findMany({
      where: {
        productId: { in: order.items.map((i) => i.productId) },
        order: { batchId: order.batchId },
      },
      select: {
        productId: true,
        unitCost: true,
        order: { select: { createdAt: true } },
      },
      orderBy: { order: { createdAt: 'desc' } },
    });
    const costBySource = new Map<string, number>();
    for (const pi of poItems)
      // 0 价视为未报价（防御：历史 0 价行不污染成本快照）
      if (pi.unitCost > 0 && !costBySource.has(pi.productId))
        costBySource.set(pi.productId, pi.unitCost);
    const officials = await this.db.product.findMany({
      where: { id: { in: order.items.map((i) => i.productId) } },
    });
    const officialById = new Map(officials.map((p) => [p.id, p]));
    // IKJC1R 追加（2026-09-30 道哥）：发货零校验——未铺货自动建行、库存不足
    // 照发（负库存=账实差异由盘点修），不再阻断。
    await this.db.$transaction(async (tx) => {
      const shipment = await tx.restockShipment.create({
        data: {
          orderId: order.id,
          batchId: order.batchId,
          campusId: order.campusId,
          note: body?.note?.trim() ?? '',
          shippedBy: operator,
          shippedByName: account?.nickname ?? '',
          items: {
            create: order.items.map((it) => ({
              productId: it.productId,
              cases: it.cases,
              unitsPerCase: it.unitsPerCase,
              // 每件价=听价×听数（IKFOPR 拍板按听报价）：行金额=件数×每件价，整除无尾差
              costPerCase:
                (costBySource.get(it.productId) ??
                  officialById.get(it.productId)?.costPrice ??
                  0) * it.unitsPerCase,
              wholesalePerCase:
                (officialById.get(it.productId)?.price ?? 0) * it.unitsPerCase,
            })),
          },
        },
      });
      for (const it of order.items) {
        const units = it.cases * it.unitsPerCase;
        // 未铺货自动建总部仓行（扣成负库存=账实差异，验收/盘点回正）
        let hqId = hqBySource.get(it.productId)?.id;
        if (!hqId) {
          const official = officialById.get(it.productId);
          if (!official)
            throw new BadRequestException(`商品不存在：${it.productId}`);
          const created = await tx.product.create({
            data: {
              campusId: HQ_CAMPUS_ID,
              categoryId: official.categoryId,
              name: official.name,
              subtitle: official.subtitle,
              price: official.price,
              originalPrice: official.originalPrice,
              costPrice: official.costPrice,
              wholesalePrice: official.price,
              procurementMode: 'HQ',
              stock: 0,
              tag: official.tag,
              image: official.image,
              images: (official.images as Prisma.InputJsonValue) ?? undefined,
              description: official.description,
              weight: official.weight,
              retailUnit: official.retailUnit,
              wholesaleUnit: official.wholesaleUnit,
              unitsPerCase: official.unitsPerCase,
              sales: 0,
              status: 'off-sale',
              sourceProductId: official.id,
              sourceSyncedAt: official.updatedAt,
            },
          });
          hqId = created.id;
        }
        // IKJC1R：确认环节已不锁库存，发货只扣实库（可负）
        const updatedHq = await tx.product.update({
          where: { id: hqId },
          data: { stock: { decrement: units } },
          select: {
            stock: true,
            lockedStock: true,
            nightReservedStock: true,
          },
        });
        await recordInventoryTxn(tx, {
          productId: hqId,
          type: 'restock-out',
          delta: -units,
          reason: `分拨发货（单 ${shipment.id.slice(-6)}）`,
          operator,
          snapshot: updatedHq,
        });
      }
      await tx.restockOrder.update({
        where: { id: order.id },
        data: { status: 'shipped' },
      });
    });
    await this.audit(
      operator,
      'restock.ship',
      'restock-order',
      order.id,
      { status: 'confirmed' },
      { status: 'shipped', note: body?.note?.trim() ?? '' },
      order.campusId,
    );
    return { id: order.id, status: 'shipped' as const };
  }

  /** 校区确认到货：按发货数全额入账；收货校区本人操作（hq 不代确认）。 */
  async confirmRestockReceipt(id: string, operator: string, campusId: string) {
    const order = await this.db.restockOrder.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!order) throw new NotFoundException('订货单不存在');
    if (!campusId || order.campusId !== campusId)
      throw new ForbiddenException('只有收货校区可以确认到货');
    const shipment = await this.db.restockShipment.findUnique({
      where: { orderId: id },
      include: { items: true },
    });
    if (!shipment || order.status !== 'shipped')
      throw new BadRequestException('只有已发货的订货单可以确认到货');
    const account = await this.db.adminAccount.findUnique({
      where: { id: operator },
      select: { nickname: true },
    });
    const officials = await this.db.product.findMany({
      where: { id: { in: order.items.map((i) => i.productId) } },
    });
    const officialById = new Map(officials.map((p) => [p.id, p]));
    const campusRows = await this.db.product.findMany({
      where: {
        campusId: order.campusId,
        sourceProductId: { in: order.items.map((i) => i.productId) },
        nightCatalog: false,
      },
      select: { id: true, sourceProductId: true, procurementMode: true },
    });
    const campusBySource = new Map(
      campusRows.map((r) => [r.sourceProductId, r]),
    );
    await this.db.$transaction(async (tx) => {
      for (const it of order.items) {
        const units = it.cases * it.unitsPerCase;
        const official = officialById.get(it.productId);
        if (!official)
          throw new BadRequestException(
            `商品 ${it.productId} 官方资料缺失，无法入账`,
          );
        const campusRow = campusBySource.get(it.productId);
        let rowId = campusRow?.id;
        let receiptSnap: ProductStockSnapshot;
        if (rowId) {
          if (campusRow?.procurementMode === 'LOCAL')
            throw new BadRequestException(
              `${official.name}是本地采购商品，不能接收总部订货`,
            );
          const acceptedRows = await tx.$queryRaw<ProductStockSnapshot[]>`
            UPDATE "Product"
            SET stock = stock + ${units},
                "procurementMode" = 'HQ'
            WHERE id = ${rowId}
              AND ("procurementMode" IS NULL OR "procurementMode" = 'HQ')
            RETURNING stock, "lockedStock", "nightReservedStock"`;
          if (!acceptedRows[0])
            throw new BadRequestException(
              `${official.name}采购方式已变化，不能接收总部订货`,
            );
          receiptSnap = acceptedRows[0];
        } else {
          // 自动建档（grilling #2）：复制官方资料、下架态、库存=到货数，校区自己上架
          // 条码撞该校区已有自建行时置空（货已到入账优先，条码可人工补）
          const bcTaken = official.barcode
            ? await tx.product.findFirst({
                where: { campusId: order.campusId, barcode: official.barcode },
                select: { id: true },
              })
            : null;
          const created = await tx.product.create({
            data: {
              barcode: bcTaken ? null : official.barcode,
              campusId: order.campusId,
              categoryId: await this.remapCategoryToCampus(
                official.categoryId,
                order.campusId,
                tx,
              ),
              name: official.name,
              subtitle: official.subtitle,
              price: official.price,
              originalPrice: official.originalPrice,
              costPrice: official.costPrice,
              wholesalePrice: official.price,
              procurementMode: 'HQ',
              stock: units,
              tag: official.tag,
              image: official.image,
              images: (official.images as Prisma.InputJsonValue) ?? undefined,
              description: official.description,
              weight: official.weight,
              retailUnit: official.retailUnit,
              wholesaleUnit: official.wholesaleUnit,
              unitsPerCase: official.unitsPerCase,
              sales: 0,
              status: 'off-sale',
              sourceProductId: official.id,
              sourceSyncedAt: official.updatedAt,
            },
          });
          rowId = created.id;
          receiptSnap = {
            stock: units,
            lockedStock: 0,
            nightReservedStock: 0,
          };
        }
        await recordInventoryTxn(tx, {
          productId: rowId,
          type: 'restock-in',
          delta: units,
          reason: `订货到货入账（单 ${shipment.id.slice(-6)}）`,
          operator,
          snapshot: receiptSnap,
        });
      }
      await tx.restockShipment.update({
        where: { id: shipment.id },
        data: {
          receivedBy: operator,
          receivedByName: account?.nickname ?? '',
          receivedAt: new Date(),
        },
      });
      await tx.restockOrder.update({
        where: { id: order.id },
        data: { status: 'received' },
      });
    });
    await this.audit(
      operator,
      'restock.receipt',
      'restock-shipment',
      shipment.id,
      null,
      { orderId: order.id, lineCount: order.items.length },
      order.campusId,
    );
    return { id: order.id, status: 'received' as const };
  }

  /** 发货单详情（按订货单）：行快照价+发货/收货信息。校区限本单。 */
  async restockShipmentDetail(
    orderId: string,
    hqScope: boolean,
    campusId: string,
  ) {
    const shipment = await this.db.restockShipment.findUnique({
      where: { orderId },
      include: {
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                image: true,
                retailUnit: true,
                wholesaleUnit: true,
              },
            },
          },
          orderBy: { id: 'asc' },
        },
        order: {
          select: {
            campusId: true,
            status: true,
            campus: { select: { name: true, shortName: true } },
          },
        },
        batch: { select: { name: true } },
      },
    });
    if (!shipment) throw new NotFoundException('发货单不存在');
    if (!hqScope && shipment.order.campusId !== campusId)
      throw new ForbiddenException('只能查看本校区发货单');
    return {
      id: shipment.id,
      orderId: shipment.orderId,
      orderStatus: shipment.order.status,
      batchId: shipment.batchId,
      batchName: shipment.batch.name,
      campusName: shipment.order.campus.name,
      campusShortName: shipment.order.campus.shortName,
      note: shipment.note,
      shippedByName: shipment.shippedByName,
      shippedAt: shipment.shippedAt,
      receivedByName: shipment.receivedByName,
      receivedAt: shipment.receivedAt,
      totalCases: shipment.items.reduce((s, i) => s + i.cases, 0),
      totalUnits: shipment.items.reduce(
        (s, i) => s + i.cases * i.unitsPerCase,
        0,
      ),
      // IKFOPR 单据毛利（每件价口径）：批发金额−进货金额，gross=两者差
      wholesaleTotal: shipment.items.reduce(
        (s, i) => s + i.cases * i.wholesalePerCase,
        0,
      ),
      costTotal: shipment.items.reduce(
        (s, i) => s + i.cases * i.costPerCase,
        0,
      ),
      items: shipment.items.map((i) => ({
        productId: i.productId,
        name: i.product.name,
        image: i.product.image,
        retailUnit: i.product.retailUnit,
        wholesaleUnit: i.product.wholesaleUnit,
        cases: i.cases,
        unitsPerCase: i.unitsPerCase,
        costPerCase: i.costPerCase,
        wholesalePerCase: i.wholesalePerCase,
      })),
    };
  }

  async inventoryTxns(campusId: string, query: InventoryTxnQueryDto) {
    const { productId, start, end } = query;
    if (start && end && start > end)
      throw new BadRequestException('开始日期不能晚于结束日期');
    // Prisma 的 contains 使用 LIKE。按原文查找商品名、账号等，避免 % 和 _ 扩大匹配范围。
    const contains = (value: string) => ({
      contains: value.trim().replace(/[\\%_]/g, '\\$&'),
      mode: Prisma.QueryMode.insensitive,
    });
    const where: Prisma.InventoryTxnWhereInput = {
      productId: productId || undefined,
      product: {
        campusId,
        name: query.productName?.trim()
          ? contains(query.productName)
          : undefined,
      },
      type: query.type?.trim() || undefined,
      createdAt: {
        gte: start ? parseBeijingDateStart(start) : undefined,
        lte: end ? parseBeijingDateEnd(end) : undefined,
      },
    };
    if (query.operator?.trim()) {
      const match = contains(query.operator);
      const accounts = await this.db.adminAccount.findMany({
        where: { OR: [{ nickname: match }, { username: match }] },
        select: { id: true },
      });
      where.OR = [
        { operator: match },
        { operator: { in: accounts.map((a) => a.id) } },
      ];
    }
    const { page, pageSize } = parsePagination(query.page, query.pageSize);
    const keyword = query.keyword?.trim();
    const list = {
      where,
      include: { product: { select: { id: true, name: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    } satisfies Prisma.InventoryTxnFindManyArgs;
    // 旧 keyword 针对映射后的行执行通用匹配；结构化筛选直接在数据库计数、分页。
    const [rows, total] = keyword
      ? ([await this.db.inventoryTxn.findMany(list), 0] as const)
      : await this.db.$transaction(
          async (tx) => {
            const count = await tx.inventoryTxn.count({ where });
            const skip = (page - 1) * pageSize;
            const slice =
              skip < count
                ? await tx.inventoryTxn.findMany({
                    ...list,
                    skip,
                    take: pageSize,
                  })
                : [];
            return [slice, count] as const;
          },
          { isolationLevel: 'RepeatableRead' },
        );
    const names = await this.operatorNames(rows.map((x) => x.operator));
    const items = rows.map((x) => ({
      ...x,
      operatorName: names.get(x.operator) ?? x.operator,
    }));
    if (keyword) return paginate(items, query.page, query.pageSize, keyword);
    return { items, page, pageSize, total };
  }

  /* ---------- 库位管理（IKA0VG）：库位字典 CRUD，商品表单下拉消费 ---------- */
  async locations(campusId: string) {
    return this.db.storageLocation.findMany({
      where: { campusId },
      orderBy: [{ sort: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async createLocation(
    body: CreateLocationDto,
    operator: string,
    campusId: string,
  ) {
    const after = await this.db.storageLocation.create({
      data: {
        campusId,
        name: body.name.trim(),
        note: body.note?.trim() ?? '',
        sort: body.sort ?? 0,
      },
    });
    await this.audit(
      operator,
      'location.create',
      'location',
      after.id,
      null,
      after,
      campusId,
    );
    return after;
  }

  async updateLocation(
    id: string,
    body: UpdateLocationDto,
    operator: string,
    campusId: string,
  ) {
    const before = await this.db.storageLocation.findFirst({
      where: { id, campusId },
    });
    if (!before) throw new NotFoundException('库位不存在');
    const after = await this.db.storageLocation.update({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name.trim() } : {}),
        ...(body.note !== undefined ? { note: body.note.trim() } : {}),
        ...(body.sort !== undefined ? { sort: body.sort } : {}),
      },
    });
    await this.audit(
      operator,
      'location.update',
      'location',
      id,
      before,
      after,
      campusId,
    );
    return after;
  }

  async deleteLocation(id: string, operator: string, campusId: string) {
    const before = await this.db.storageLocation.findFirst({
      where: { id, campusId },
    });
    if (!before) throw new NotFoundException('库位不存在');
    // 商品仍引用该库位时拒绝删除，避免商品表单下拉出现空引用。
    const using = await this.db.product.count({
      where: { campusId, location: before.name },
    });
    if (using > 0)
      throw new BadRequestException(
        `仍有 ${using} 个商品使用该库位，请先调整商品的库位`,
      );
    await this.db.storageLocation.delete({ where: { id } });
    await this.audit(
      operator,
      'location.delete',
      'location',
      id,
      before,
      null,
      campusId,
    );
  }
}
