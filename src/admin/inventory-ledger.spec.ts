import { ConflictException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { BusinessService } from '../business/business.service';
import { CommissionService } from '../commission/commission.service';
import { AdminService } from './admin.service';
import { NightInventoryService } from '../night/night-inventory.service';
import { NightAdminService } from '../night/night-admin.service';
import { NightOrderService } from '../night/night-order.service';
import { PaymentsService } from '../payments/payments.service';

/**
 * 总仓出入库流水与盘点乐观锁回归测试：
 * 1. stockIn → pay(out) → outbound(不双记) → pre-delivery refund(refund-restore)
 *    全链路 afterActualStock 严格满足 prev + delta === cur；
 * 2. 过渡兜底：历史 paid 态订单（未在 pay 记 out）在 outbound 时补记 out；
 * 3. stocktake：reduceQty + expectedActualStock 乐观锁冲突拦截（409），且在
 *    含 lockedStock / nightReservedStock 场景下精确扣可售并记实物结存；
 * 4. 夜宵调拨（night-transfer-out / night-transfer-in）同步写入总仓流水与结存；
 * 5. auditNightReservations 只读巡检能发现异常且不自动篡改库存。
 */
describe('inventory ledger snapshots, refund/night-transfer txns & stocktake lock', () => {
  const db = new PrismaService();
  const business = new BusinessService(db);
  const commissions = new CommissionService(db);
  const admin = new AdminService(db, business, commissions);
  const payments = new PaymentsService(db, business);
  const nightInv = new NightInventoryService(db);
  const nightOrder = new NightOrderService(db, payments, nightInv);
  const nightAdmin = new NightAdminService(db, payments, nightOrder, nightInv);

  const seed = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  const CAMPUS = `campus-ledger-${seed}`;
  let categoryId = '';
  let buildingId = '';
  let userId = '';
  let addressId = '';
  let productId = '';
  let nightCatId = '';
  let nightStoreId = '';
  let nightProductId = '';

  beforeAll(async () => {
    await db.campus.create({
      data: {
        id: CAMPUS,
        name: `流水测试校区${seed}`,
        shortName: `流水测试${seed.slice(-4)}`,
        warehouseName: '流水测试仓',
        nightEnabled: true,
        deliveryThreshold: 0,
      },
    });
    const building = await db.building.create({
      data: { campusId: CAMPUS, name: '9栋', floors: 6 },
    });
    buildingId = building.id;
    const category = await db.category.create({
      data: { campusId: CAMPUS, name: `测试饮料${seed}` },
    });
    categoryId = category.id;
    const user = await db.user.create({
      data: {
        campusId: CAMPUS,
        nickname: '流水测试用户',
        phone: `138${seed.replace(/\D/g, '').slice(0, 8).padEnd(8, '0')}`,
      },
    });
    userId = user.id;
    const addr = await db.address.create({
      data: {
        userId,
        campusId: CAMPUS,
        campusName: `流水测试校区${seed}`,
        buildingId,
        buildingName: '9栋',
        floor: 2,
        room: '201',
        contactName: '张三',
        phone: '13800138000',
        isDefault: true,
      },
    });
    addressId = addr.id;
    const product = await db.product.create({
      data: {
        campusId: CAMPUS,
        categoryId,
        name: '冰红茶测试',
        subtitle: '',
        price: 450,
        originalPrice: 500,
        procurementMode: 'LOCAL',
        localPurchasePrice: 250,
        stock: 10,
        tag: '',
        image: '',
        weight: 0.5,
      },
    });
    productId = product.id;

    const nightCat = await db.product.create({
      data: {
        campusId: CAMPUS,
        categoryId,
        nightCatalog: true,
        warehouseProductId: productId,
        name: '冰红茶测试',
        subtitle: '',
        price: 450,
        originalPrice: 500,
        stock: 0,
        tag: '',
        image: '',
        weight: 0.5,
      },
    });
    nightCatId = nightCat.id;

    const store = await db.nightStore.create({
      data: {
        campusId: CAMPUS,
        buildingId,
        status: 'open',
        deposit: 50000,
        commissionRate: 2000,
      },
    });
    nightStoreId = store.id;

    const np = await db.nightProduct.create({
      data: {
        storeId: nightStoreId,
        catalogProductId: nightCatId,
        stock: 0,
        inventoryValue: 0,
      },
    });
    nightProductId = np.id;
  });

  afterAll(async () => {
    await db.auditLog.deleteMany({ where: { campusId: CAMPUS } });
    await db.nightStockTxn.deleteMany({ where: { storeId: nightStoreId } });
    await db.nightStockOrder.deleteMany({ where: { storeId: nightStoreId } });
    await db.nightProduct.deleteMany({ where: { storeId: nightStoreId } });
    await db.nightStore.deleteMany({ where: { campusId: CAMPUS } });
    await db.refund.deleteMany({ where: { order: { campusId: CAMPUS } } });
    await db.notification.deleteMany({ where: { userId } });
    await db.cartItem.deleteMany({ where: { userId } });
    await db.order.deleteMany({ where: { campusId: CAMPUS } });
    await db.inventoryTxn.deleteMany({
      where: { productId: { in: [productId, nightCatId] } },
    });
    await db.product.deleteMany({ where: { campusId: CAMPUS } });
    await db.category.deleteMany({ where: { campusId: CAMPUS } });
    await db.address.deleteMany({ where: { campusId: CAMPUS } });
    await db.user.deleteMany({ where: { campusId: CAMPUS } });
    await db.building.deleteMany({ where: { campusId: CAMPUS } });
    await db.campus.delete({ where: { id: CAMPUS } });
    await db.$disconnect();
  });

  it('stockIn → pay(out) → outbound(幂等不双记) → 退款回补(refund-restore) 结存连续闭环', async () => {
    // 初始 stock=10 → 入库 +5 → stock=15, actual=15
    const inTxn = await admin.stockIn(
      { productId, quantity: 5, reason: '测试采购入库' },
      'op-1',
      CAMPUS,
    );
    expect(inTxn.afterStock).toBe(15);
    expect(inTxn.afterActualStock).toBe(15);

    // 下单锁 2 件（stock=13, locked=2, actual=15）→ 支付兑现（stock=13, locked=0, actual=13）
    await db.cartItem.create({
      data: { userId, productId, quantity: 2, asSeckill: false },
    });
    const created = await business.createOrder(userId, CAMPUS, {
      addressId,
      deliveryMode: 'instant',
    } as never);
    await business.pay(userId, created.id);

    const outTxnsAfterPay = await db.inventoryTxn.findMany({
      where: { productId, type: 'out', reason: { contains: created.orderNo } },
    });
    expect(outTxnsAfterPay).toHaveLength(1);
    expect(outTxnsAfterPay[0].delta).toBe(-2);
    expect(outTxnsAfterPay[0].afterStock).toBe(13);
    expect(outTxnsAfterPay[0].afterActualStock).toBe(13);

    // 出库（outbound）：新单在 pay 已记 out，不应重复写第二条 out
    await business.outbound(created.id, 'op-1');
    const outTxnsAfterOutbound = await db.inventoryTxn.findMany({
      where: { productId, type: 'out', reason: { contains: created.orderNo } },
    });
    expect(outTxnsAfterOutbound).toHaveLength(1);

    // 模拟 pre-delivery 整单退款落账：回补 +2 并记 refund-restore（stock=15, actual=15）
    const refund = await db.refund.create({
      data: {
        userId,
        orderId: created.id,
        source: 'pre-delivery',
        beforeStatus: 'waiting-first-mile',
        amount: created.payableAmount,
        status: 'refunding',
        auditBy: 'op-refund',
      },
    });
    await admin.reconcileWechatRefundStatus(
      refund.id,
      'SUCCESS',
      `WXREF-${seed}`,
      'op-refund',
      CAMPUS,
    );

    const restoreTxn = await db.inventoryTxn.findFirstOrThrow({
      where: {
        productId,
        type: 'refund-restore',
        reason: { contains: created.orderNo },
      },
    });
    expect(restoreTxn.delta).toBe(2);
    expect(restoreTxn.afterStock).toBe(15);
    expect(restoreTxn.afterActualStock).toBe(15);
  });

  it('过渡期兜底：发版前已支付未出库订单（无 pay out 流水）在 outbound 时补记 out', async () => {
    const legacyNo = `BCQLEGACY${seed.toUpperCase()}`;
    const legacyOrder = await db.order.create({
      data: {
        orderNo: legacyNo,
        userId,
        campusId: CAMPUS,
        status: 'paid',
        statusText: '仓库正在接单',
        paidAt: new Date(),
        address: { buildingId, buildingName: '9栋', room: '201' },
        deliveryMode: 'instant',
        items: [{ product: { id: productId, name: '冰红茶测试' }, quantity: 1 }],
        productAmount: 450,
        totalQuantity: 1,
        deliveryThreshold: 0,
        deliveryFee: 0,
        discount: 0,
        payableAmount: 450,
        estimatedArrival: '30分钟',
        timeline: [],
      },
    });
    await business.outbound(legacyOrder.id, 'op-legacy');
    const txns = await db.inventoryTxn.findMany({
      where: { productId, type: 'out', reason: { contains: legacyNo } },
    });
    expect(txns).toHaveLength(1);
    expect(txns[0].delta).toBe(-1);
    expect(txns[0].afterStock).toBe(15);
    expect(txns[0].afterActualStock).toBe(15);
  });

  it('stocktake：reduceQty + expectedActualStock 乐观锁冲突抛 409，并正确处理锁定与夜宵预留', async () => {
    // 当前 stock=15；模拟 1 件订单锁定 + 2 件夜宵预留 → stock=12, locked=1, reserved=2, actual=15
    await db.product.update({
      where: { id: productId },
      data: { stock: 12, lockedStock: 1, nightReservedStock: 2 },
    });

    // 传入过期的 expectedActualStock=16 → 必须 409 拒绝且库存不变
    await expect(
      admin.stocktake(
        {
          productId,
          reduceQty: 3,
          expectedActualStock: 16,
          reason: '线下销售',
        },
        'op-1',
        CAMPUS,
      ),
    ).rejects.toThrow(ConflictException);

    // 传入正确的 expectedActualStock=15，核减 3 → stock: 12→9, actual: 15→12
    const res = await admin.stocktake(
      {
        productId,
        reduceQty: 3,
        expectedActualStock: 15,
        reason: '线下销售',
      },
      'op-1',
      CAMPUS,
    );
    expect(res.before).toBe(12);
    expect(res.stock).toBe(9);
    expect(res.beforeActual).toBe(15);
    expect(res.afterActual).toBe(12);
    expect(res.delta).toBe(-3);

    const latestTxn = await db.inventoryTxn.findFirstOrThrow({
      where: { productId, type: 'adjust' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    expect(latestTxn.delta).toBe(-3);
    expect(latestTxn.afterStock).toBe(9);
    expect(latestTxn.afterActualStock).toBe(12);

    // 清理锁定与预留，方便后续用例
    await db.product.update({
      where: { id: productId },
      data: { stock: 12, lockedStock: 0, nightReservedStock: 0 },
    });
  });

  it('夜宵人工调拨进店/退货回仓同步记录总仓流水及结存快照', async () => {
    // 调拨 4 件进 9栋夜宵店：总仓 stock 12 → 8
    await nightAdmin.adjustStock('op-night', nightStoreId, nightProductId, {
      type: 'adjust',
      delta: 4,
      reason: '临时补货',
    });
    const outTxn = await db.inventoryTxn.findFirstOrThrow({
      where: { productId, type: 'night-transfer-out' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    expect(outTxn.delta).toBe(-4);
    expect(outTxn.afterStock).toBe(8);
    expect(outTxn.afterActualStock).toBe(8);
    expect(outTxn.reason).toContain('9栋');

    // 从 9栋退货 2 件回共享仓：总仓 stock 8 → 10
    await nightAdmin.adjustStock('op-night', nightStoreId, nightProductId, {
      type: 'returnOut',
      delta: -2,
      reason: '多余退回',
    });
    const inTxn = await db.inventoryTxn.findFirstOrThrow({
      where: { productId, type: 'night-transfer-in' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    expect(inTxn.delta).toBe(2);
    expect(inTxn.afterStock).toBe(10);
    expect(inTxn.afterActualStock).toBe(10);
    expect(inTxn.reason).toContain('9栋');
  });

  it('auditNightReservations：只读告警不自动修改夜宵预留库存', async () => {
    await db.product.update({
      where: { id: productId },
      data: { nightReservedStock: 3 },
    });
    const audit = await business.auditNightReservations();
    expect(audit.mismatched).toBeGreaterThanOrEqual(1);
    const unchanged = await db.product.findUniqueOrThrow({
      where: { id: productId },
      select: { nightReservedStock: true },
    });
    expect(unchanged.nightReservedStock).toBe(3);

    // 恢复归零
    await db.product.update({
      where: { id: productId },
      data: { nightReservedStock: 0 },
    });
  });
});
