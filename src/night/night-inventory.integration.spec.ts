import { RbacService } from '../admin/rbac/rbac.service';
import { NotificationsService } from '../notifications/notifications.service';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NightOpeningService } from './night-opening.service';
import { UserOrdersService } from '../business/user-orders.service';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { NightInventoryService } from './night-inventory.service';
import { NightOrderService } from './night-order.service';
import { PaymentsService } from '../payments/payments.service';
import { NightAdminService } from './night-admin.service';
import { AdminService } from '../admin/admin.service';
import { BusinessService } from '../business/business.service';
import { FulfillmentService } from '../fulfillment/fulfillment.service';
import { CommissionService } from '../commission/commission.service';
import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { WechatRefundOutcomeUnknownError } from '../payments/payments.service';
import { NightReportingService } from './night-reporting.service';
import { NightRiderService } from './night-rider.service';
import { NightUserService } from './night-user.service';
import { NightUserController } from './night-user.controller';
import { beijingMinutes, nightBusinessDate } from './night.helpers';

// This suite opts into a fresh isolated schema. Never run against the shared public schema.
const integration =
  process.env.NIGHT_STOCK_INTEGRATION === '1' ? describe : describe.skip;
integration('已确认的夜宵备货库存流程（独立 PostgreSQL schema）', () => {
  const organizationId = `night-inventory-${randomUUID()}`;
  let db: PrismaService;
  let service: NightInventoryService;
  let staffId: string;
  let storeId: string;
  let catalogId: string;
  const officialFixtureIds: string[] = [];
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (
      !url.pathname.endsWith('_spec') ||
      !url.searchParams.get('schema')?.startsWith('night_stock_')
    )
      throw new Error('夜宵库存集成测试只允许独立 night_stock_ 测试 schema');
    db = new PrismaService();
    await db.$connect();
    await db.organization.create({ data: { id: organizationId, name: organizationId, nightEnabled: true } });
    await new RbacService(db).syncRegistry();
    service = new NightInventoryService(db);
    const campus = await db.campus.create({
      data: {
        name: '库存验收校区',
        shortName: '库存验收',
        warehouseName: '验收仓',
        organizationId,
        nightEnabled: true,
      },
    });
    const building = await db.building.create({
      data: { campusId: campus.id, name: '验收楼' },
    });
    const staff = await db.staff.create({
      data: {
        campusId: campus.id,
        name: '验收楼长',
        role: 'building-manager',
        roleText: '楼长',
        staffNo: `NS-${Date.now()}`,
        building: building.name,
        onTimeRate: 100,
        income: 0,
      },
    });
    const category = await db.category.create({
      data: { campusId: campus.id, name: '验收商品' },
    });
    const warehouse = await db.product.create({
      data: {
        campusId: campus.id,
        categoryId: category.id,
        name: '验收饮料',
        subtitle: '',
        price: 600,
        originalPrice: 600,
        stock: 100,
        tag: '',
        image: '',
        weight: 0,
      },
    });
    const catalog = await db.product.create({
      data: {
        campusId: campus.id,
        categoryId: category.id,
        name: warehouse.name,
        subtitle: '',
        price: 500,
        originalPrice: 500,
        stock: 0,
        nightCatalog: true,
        warehouseProductId: warehouse.id,
        tag: '',
        image: '',
        weight: 0,
      },
    });
    const store = await db.nightStore.create({
      data: {
        campusId: campus.id,
        buildingId: building.id,
        managerStaffId: staff.id,
        deposit: 50000,
        commissionRate: 2000,
      },
    });
    staffId = staff.id;
    storeId = store.id;
    catalogId = catalog.id;
  });
  afterAll(async () => {
    if (db && officialFixtureIds.length) await db.product.deleteMany({ where: { id: { in: officialFixtureIds } } });
    await db?.$disconnect();
  });

  async function fixture(deposit = 50000, warehouseStock = 100) {
    const nowMinutes = beijingMinutes();
    const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    const campus = await db.campus.create({
      data: {
        name: '库存边界验收',
        shortName: '验收',
        warehouseName: '验收仓',
        manualClosed: true,
        organizationId,
        nightEnabled: true,
        nightStartAt: clock((nowMinutes + 1080) % 1440),
        nightEndAt: clock((nowMinutes + 360) % 1440),
        nightDeliveryFee: 0,
      },
    });
    const building = await db.building.create({
      data: { campusId: campus.id, name: '验收楼' },
    });
    const staff = await db.staff.create({
      data: {
        campusId: campus.id,
        name: '验收楼长',
        role: 'building-manager',
        roleText: '楼长',
        staffNo: randomUUID(),
        building: building.name,
        onTimeRate: 100,
        income: 0,
      },
    });
    const category = await db.category.create({
      data: { campusId: campus.id, name: '验收类目' },
    });
    const warehouse = await db.product.create({
      data: {
        campusId: campus.id,
        categoryId: category.id,
        name: '边界验收饮料',
        subtitle: '',
        price: 500,
        originalPrice: 500,
        stock: warehouseStock,
        tag: '',
        image: '',
        weight: 0,
      },
    });
    const catalog = await db.product.create({
      data: {
        campusId: campus.id,
        categoryId: category.id,
        name: warehouse.name,
        subtitle: '',
        price: 500,
        originalPrice: 500,
        stock: 0,
        nightCatalog: true,
        warehouseProductId: warehouse.id,
        tag: '',
        image: '',
        weight: 0,
      },
    });
    const store = await db.nightStore.create({
      data: {
        campusId: campus.id,
        buildingId: building.id,
        managerStaffId: staff.id,
        deposit,
        commissionRate: 2000,
      },
    });
    const request = (qty: number, requestId = randomUUID()) =>
      service.createStockOrder(staff.id, {
        requestId,
        items: [{ catalogProductId: catalog.id, quantity: qty }],
      });
    const receive = async (qty: number) => {
      const o = await request(qty);
      await service.reviewStockOrder('test-admin', o.id, true, '同意');
      await service.shipStockOrder('test-admin', o.id);
      await service.receiveStockOrder(staff.id, o.id, [
        { catalogProductId: catalog.id, quantity: qty },
      ]);
      return o;
    };
    return {
      campus,
      building,
      staff,
      catalog,
      warehouse,
      store,
      request,
      receive,
    };
  }

  it('夜宵起送价在建楼时复制校区默认，已有楼栋保持自己的设置', async () => {
    const f = await fixture();
    const admin = new AdminService(db, new BusinessService(db));
    const night = new NightAdminService(db, {} as PaymentsService, {} as NightOrderService);
    const config = { campusId: f.campus.id, nightEnabled: true, nightStartAt: '22:00', nightEndAt: '06:00' };
    const newBuilding = (name: string) => admin.createBuilding(
      { name, floors: 6, hasElevator: false, gender: 'mixed' }, 'test-admin', f.campus.id,
    );
    expect(f.campus.nightDeliveryThreshold).toBe(0);
    expect(f.building.nightDeliveryThreshold).toBe(0);
    await night.saveConfig('test-admin', { ...config, nightDeliveryThreshold: 1260 });
    expect(await night.saveConfig('test-admin', config)).toMatchObject({ nightDeliveryThreshold: 1260 });
    const first = await newBuilding('首栋');
    expect(first.nightDeliveryThreshold).toBe(1260);
    await night.saveConfig('test-admin', { ...config, nightDeliveryThreshold: 0 });
    expect((await newBuilding('次栋')).nightDeliveryThreshold).toBe(0);
    expect((await db.building.findUniqueOrThrow({ where: { id: first.id } })).nightDeliveryThreshold).toBe(1260);
    expect((await db.campus.findUniqueOrThrow({ where: { id: f.campus.id } })).deliveryThreshold).toBe(f.campus.deliveryThreshold);
  });

  it('校区未开通拒绝新增备货和押金，不留单据；既有已出库备货仍可收货', async () => {
    const f = await fixture();
    const old = await f.request(2);
    await service.reviewStockOrder('test-admin', old.id, true, '同意');
    await service.shipStockOrder('test-admin', old.id);
    await db.campus.update({ where: { id: f.campus.id }, data: { nightEnabled: false } });
    const rider = new NightRiderService(db, {} as NightOrderService);
    expect(await rider.businessContext(f.staff.id)).toMatchObject({ nightEnabled: false, hasNightStore: true, canSwitchWorkspace: false });
    const prepay = jest.fn();
    const orders = new NightOrderService(db, { registerNightPaymentHandler() {}, nightPrepay: prepay } as unknown as PaymentsService);
    await expect(f.request(1)).rejects.toThrow('本校区未开通夜宵服务');
    await expect(orders.initiateDepositPay(f.store.id, f.campus.id, 'test-openid')).rejects.toThrow('本校区未开通夜宵服务');
    expect(prepay).not.toHaveBeenCalled();
    expect(await db.nightStockOrder.count({ where: { storeId: f.store.id } })).toBe(1);
    expect(await db.nightDepositOrder.count({ where: { storeId: f.store.id } })).toBe(0);
    await service.receiveStockOrder(f.staff.id, old.id, [{ catalogProductId: f.catalog.id, quantity: 2 }]);
    expect(await db.nightProduct.findFirst({ where: { storeId: f.store.id } })).toMatchObject({ stock: 2 });
    expect((await service.stockOrders(f.store.id, f.staff.id)).length).toBe(1);
  });

  it('143首次押金待到账时关闭校区，仍保留历史与主动查单入口资格', async () => {
    const f = await fixture(0);
    await db.campus.update({ where: { id: f.campus.id }, data: { nightEnabled: false } });
    const rider = new NightRiderService(db, {} as NightOrderService);
    expect((await rider.businessContext(f.staff.id)).hasNightHistory).toBe(false);
    await db.nightDepositOrder.create({ data: { storeId: f.store.id, outTradeNo: `ND${randomUUID()}`, amount: 50000, targetTier: 50000 } });
    expect(await rider.businessContext(f.staff.id)).toMatchObject({ hasNightHistory: true, nightEnabled: false, canSwitchWorkspace: false });
  });

  it('137判责全额/部分扣款只记一次，平台责任0扣款，金额越界拒绝', async () => {
    const f = await fixture(); await f.receive(5);
    const p = await db.nightProduct.findFirstOrThrow({ where: { storeId: f.store.id } });
    const report = await service.createReport(f.staff.id, { requestId: randomUUID(), kind: 'loss', reason: '清点破损', items: [{ nightProductId: p.id, quantity: 2, inventoryVersion: p.inventoryVersion }] });
    await expect(service.reviewReport('test-admin', report.id, true, '不合法', { responsibility: 'platform', compensationAmount: 100 })).rejects.toThrow('平台责任');
    await expect(service.reviewReport('test-admin', report.id, true, '不合法', { responsibility: 'manager', compensationAmount: 1001 })).rejects.toThrow('申报损失货值');
    const approved = await service.reviewReport('test-admin', report.id, true, '楼长部分承担', { responsibility: 'manager', compensationAmount: 300 });
    await service.reviewReport('test-admin', report.id, true, '重复请求', { responsibility: 'manager', compensationAmount: 300 });
    expect(approved).toMatchObject({ responsibility: 'manager', compensationAmount: 300, heldValue: 0 });
    expect(await db.nightStore.findUniqueOrThrow({ where: { id: f.store.id } })).toMatchObject({ deposit: 49700 });
    expect(await db.nightDepositTxn.count({ where: { storeId: f.store.id, type: 'deduct' } })).toBe(1);
    await expect(service.reviewReport('test-admin', report.id, true, '修改已审金额', { responsibility: 'manager', compensationAmount: 500 })).rejects.toThrow('不能修改');
    const current = await db.nightProduct.findUniqueOrThrow({ where: { id: p.id } });
    const platform = await service.createReport(f.staff.id, { requestId: randomUUID(), kind: 'loss', reason: '平台运输破损', items: [{ nightProductId: p.id, quantity: 1, inventoryVersion: current.inventoryVersion }] });
    await service.reviewReport('test-admin', platform.id, true, '平台承担', { responsibility: 'platform', compensationAmount: 0 });
    expect(await db.nightDepositTxn.count({ where: { storeId: f.store.id, type: 'deduct' } })).toBe(1);
  });

  it('137满额度混合盘盈盘亏并赔偿不能重复利用损失额度，失败整单回滚', async () => {
    const f = await fixture(5000); await f.receive(10);
    const row = await db.nightProduct.findFirstOrThrow({ where: { storeId: f.store.id } });
    const extra = await db.product.create({ data: { campusId: f.campus.id, categoryId: f.catalog.categoryId, name: '盘盈商品', subtitle: '', price: 500, originalPrice: 500, stock: 0, nightCatalog: true, image: '', tag: '', weight: 0 } });
    const gain = await db.nightProduct.create({ data: { storeId: f.store.id, catalogProductId: extra.id } });
    const report = await service.createReport(f.staff.id, { requestId: randomUUID(), kind: 'stocktake', reason: '一亏一盈', items: [{ nightProductId: row.id, quantity: 9, inventoryVersion: row.inventoryVersion }, { nightProductId: gain.id, quantity: 1, inventoryVersion: gain.inventoryVersion }] });
    await expect(service.reviewReport('test-admin', report.id, true, '赔偿且盘盈', { responsibility: 'manager', compensationAmount: 500 })).rejects.toThrow('盘盈入库超出押金额度');
    expect((await db.nightStore.findUniqueOrThrow({ where: { id: f.store.id } })).deposit).toBe(5000);
    expect((await db.nightInventoryReport.findUniqueOrThrow({ where: { id: report.id } })).status).toBe('pending');
    expect(await db.nightDepositTxn.count({ where: { storeId: f.store.id, type: 'deduct' } })).toBe(0);
    expect((await db.nightProduct.findUniqueOrThrow({ where: { id: gain.id } })).stock).toBe(0);
  });

  it('137押金被既有扣款降至占用以下，纯盘亏仍可审核释放额度', async () => {
    const f = await fixture(5000); await f.receive(10);
    // IKY6QE 追加：押金补录对称用例（先补 500 再扣 1000，验证流水与余额）
    await new NightAdminService(db, {} as PaymentsService, {} as NightOrderService).addDeposit('test-admin', f.store.id, { amount: 500, reason: '线下收款补录' });
    expect((await db.nightStore.findUniqueOrThrow({ where: { id: f.store.id } })).deposit).toBe(5500);
    expect(await db.nightDepositTxn.count({ where: { storeId: f.store.id, type: 'deposit', remark: '线下收款补录' } })).toBe(1);
    await new NightAdminService(db, {} as PaymentsService, {} as NightOrderService).deductDeposit('test-admin', f.store.id, { amount: 1000, reason: '既有责任扣款' });
    const row = await db.nightProduct.findFirstOrThrow({ where: { storeId: f.store.id } });
    const report = await service.createReport(f.staff.id, { requestId: randomUUID(), kind: 'loss', reason: '平台承担损耗', items: [{ nightProductId: row.id, quantity: 1, inventoryVersion: row.inventoryVersion }] });
    await service.reviewReport('test-admin', report.id, true, '确认平台责任', { responsibility: 'platform', compensationAmount: 0 });
    expect((await db.nightInventoryReport.findUniqueOrThrow({ where: { id: report.id } })).status).toBe('approved');
    expect((await db.nightProduct.findUniqueOrThrow({ where: { id: row.id } })).frozenStock).toBe(0);
    expect((await db.nightStore.findUniqueOrThrow({ where: { id: f.store.id } })).deposit).toBe(4000);
    expect(await db.nightDepositTxn.count({ where: { storeId: f.store.id, type: 'deduct' } })).toBe(1);
  });

  it('139存量菜单升级只补既有夜宵配置授权，幂等且不复活自定义空权限', async () => {
    const codes = ['night-stores', 'night-stores.write'];
    const old = await db.adminMenu.findMany({ where: { code: { in: codes } } });
    expect(old).toHaveLength(2);
    const sql = readFileSync(resolve(__dirname, '../../prisma/migrations/20261117120000_night_opening_menu_permissions/migration.sql'), 'utf8');
    const state = await db.rbacState.findUniqueOrThrow({ where: { id: 'global' } });
    try {
      await db.adminMenu.update({ where: { code: codes[0] }, data: { perms: 'GET /admin/night/stores,GET /custom/read' } });
      await db.adminMenu.update({ where: { code: codes[1] }, data: { perms: 'PUT /admin/night/config,POST /custom/write' } });
      await db.$executeRawUnsafe(sql);
      const read = await db.adminMenu.findUniqueOrThrow({ where: { code: codes[0] } });
      const write = await db.adminMenu.findUniqueOrThrow({ where: { code: codes[1] } });
      expect(read.perms).toBe('GET /admin/night/stores,GET /custom/read,GET /admin/night/opening-requests');
      expect(write.perms).toBe('PUT /admin/night/config,POST /custom/write,POST /admin/night/opening-requests/:id/review');
      expect((await db.rbacState.findUniqueOrThrow({ where: { id: 'global' } })).version).toBe(state.version + 1);
      await db.$executeRawUnsafe(sql);
      expect((await db.rbacState.findUniqueOrThrow({ where: { id: 'global' } })).version).toBe(state.version + 1);
      await db.adminMenu.update({ where: { code: codes[0] }, data: { perms: '' } });
      await db.adminMenu.update({ where: { code: codes[1] }, data: { perms: 'PATCH /admin/night/catalog/:id' } });
      await db.$executeRawUnsafe(sql);
      expect((await db.adminMenu.findUniqueOrThrow({ where: { code: codes[0] } })).perms).toBe('');
      expect((await db.adminMenu.findUniqueOrThrow({ where: { code: codes[1] } })).perms).toBe('PATCH /admin/night/catalog/:id');
      expect((await db.rbacState.findUniqueOrThrow({ where: { id: 'global' } })).version).toBe(state.version + 1);
    } finally {
      for (const menu of old) await db.adminMenu.update({ where: { id: menu.id }, data: { perms: menu.perms } });
    }
  });

  it('139临时营业申请校区审批、本楼优先、到期失效及存量订单保留', async () => {
    const f = await refundFixture();
    const opening = new NightOpeningService(db, service), rider = new NightRiderService(db, f.orders), users = new NightUserService(db, f.orders);
    await db.campus.update({ where: { id: f.campus.id }, data: { nightStartAt: '00:00', nightEndAt: '00:00', manualClosed: false } });
    await db.nightStore.update({ where: { id: f.store.id }, data: { status: 'closed' } });
    await expect(rider.openStore(f.staff.id)).rejects.toThrow('申请临时营业');
    const body = { requestId: randomUUID(), startAt: new Date(Date.now() - 60000).toISOString(), endAt: new Date(Date.now() + 3600000).toISOString(), reason: '楼栋活动临时供餐' };
    const row = await opening.request(f.staff.id, body);
    expect((await opening.request(f.staff.id, body)).id).toBe(row.id);
    await expect(opening.request(f.staff.id, { ...body, requestId: randomUUID() })).rejects.toThrow('待审核');
    await expect(rider.openStore(f.staff.id)).rejects.toThrow('申请临时营业');
    await opening.review('test-admin', row.id, true, '同意本楼临时营业');
    await rider.openStore(f.staff.id);
    expect(await users.entry(f.campus.id, f.building.id)).toMatchObject({ inNightSession: true, dayClosed: false });
    const other = await db.building.create({ data: { campusId: f.campus.id, name: '其他楼' } });
    expect((await users.entry(f.campus.id, other.id)).inNightSession).toBe(false);
    const b = await f.orders.submitOrder(f.user.id, { requestId: randomUUID(), storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 1 }] });
    expect(b.status).toBe('pending-payment');
    await db.nightOpeningRequest.update({ where: { id: row.id }, data: { endAt: new Date(Date.now() - 1) } });
    expect((await users.entry(f.campus.id, f.building.id)).inNightSession).toBe(false);
    await expect(f.orders.submitOrder(f.user.id, { requestId: randomUUID(), storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 1 }] })).rejects.toThrow('申请临时营业');
    await opening.closeExpired();
    expect((await db.nightStore.findUniqueOrThrow({ where: { id: f.store.id } })).status).toBe('closed');
    expect((await f.orders.myOrder(f.user.id, f.order.id)).status).toBe('pending-accept');
  });

  it('140支付和送达提交后才通知，重复回调/送达不重复推送', async () => {
    const f = await refundFixture();
    const states: string[] = [];
    const push = { notifyNightManagerNewOrder: jest.fn(async (payload: { orderId: string }) => { states.push((await db.nightOrder.findUniqueOrThrow({ where: { id: payload.orderId } })).status); }), orderStatusPush: jest.fn(async (payload: { id: string }) => { states.push((await db.nightOrder.findUniqueOrThrow({ where: { id: payload.id } })).status); }) };
    const orders = new NightOrderService(db, { registerNightPaymentHandler() {} } as unknown as PaymentsService, push as unknown as NotificationsService);
    const pending = await orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 1 }] });
    await orders.applyNightOrderPaid(pending.orderNo);
    await Promise.all([...push.notifyNightManagerNewOrder.mock.results, ...push.orderStatusPush.mock.results].map(result => result.value));
    expect(states).toEqual(['pending-accept', 'pending-accept']);
    await orders.applyNightOrderPaid(pending.orderNo);
    expect(push.notifyNightManagerNewOrder).toHaveBeenCalledTimes(1); expect(push.orderStatusPush).toHaveBeenCalledTimes(1);
    await orders.acceptOrder(f.staff.id, f.store.id, pending.id);
    await orders.deliverOrder(f.staff.id, f.store.id, pending.id, { images: ['http://127.0.0.1/isolated-proof.jpg'] });
    await Promise.all(push.orderStatusPush.mock.results.map(result => result.value));
    expect(states.at(-1)).toBe('completed');
    expect(push.orderStatusPush).toHaveBeenLastCalledWith(expect.objectContaining({ businessType: 'night', status: 'delivered', id: pending.id }));
    await orders.deliverOrder(f.staff.id, f.store.id, pending.id, { images: ['http://127.0.0.1/isolated-proof.jpg'] });
    expect(push.orderStatusPush).toHaveBeenCalledTimes(2);
  });

  it('138夜单快照不随调价改变，成本只对获授权后台返回', async () => {
    const f = await refundFixture();
    await db.product.update({ where: { id: f.warehouse.id }, data: { procurementMode: 'HQ', wholesalePrice: 200 } });
    const order = await f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 1 }] });
    await f.orders.applyNightOrderPaid(order.orderNo);
    await db.product.update({ where: { id: f.warehouse.id }, data: { wholesalePrice: 400 } });
    const publicOrder = await f.orders.myOrder(f.user.id, order.id);
    expect(publicOrder.items[0]).not.toHaveProperty('unitGrossCost');
    expect((await f.orders.adminOrderDetail(order.id)).items[0]).not.toHaveProperty('unitGrossCost');
    const detail = await f.orders.adminOrderDetail(order.id, true);
    expect(detail.items[0]).toMatchObject({ unitGrossCost: 200 });
    expect(detail.profit).toMatchObject({ cost: 200, netProductRevenue: 500, campusGrossProfit: 200 });
  });

  it('商品库组合筛选支持条码、分类、来源和仓库库存，选项不跨校区', async () => {
    const f = await fixture();
    await db.product.update({
      where: { id: f.catalog.id },
      data: { nightBarcode: 'FILTER-69001' },
    });
    expect(
      await service.catalog(f.campus.id, '69001', {
        categoryId: f.catalog.categoryId,
        status: 'on-sale',
        source: 'manual',
        stock: 'available',
      }),
    ).toHaveLength(1);
    expect(
      await service.catalog(f.campus.id, undefined, { source: 'official' }),
    ).toHaveLength(0);
    expect(
      await service.catalog(f.campus.id, undefined, { stock: 'empty' }),
    ).toHaveLength(0);
    await db.product.update({
      where: { id: f.warehouse.id },
      data: { stock: 0 },
    });
    expect(
      await service.catalog(f.campus.id, undefined, { stock: 'empty' }),
    ).toHaveLength(1);
    expect(
      await service.catalog(f.campus.id, undefined, { stock: 'unlinked' }),
    ).toHaveLength(0);
    expect(await service.catalogCategories(f.campus.id)).toEqual([
      { id: f.catalog.categoryId, name: '验收类目' },
    ]);
    await expect(
      service.catalog(f.campus.id, undefined, { status: 'bad' }),
    ).rejects.toThrow('筛选条件无效');
  });

  it('楼栋商品筛选正确处理 false、冻结、分类，并隔离其他校区', async () => {
    const a = await fixture(),
      b = await fixture();
    await a.receive(5);
    await b.receive(2);
    const p = (await service.products(a.staff.id))[0];
    await service.createReport(a.staff.id, {
      requestId: randomUUID(),
      kind: 'loss',
      reason: '包装破损',
      items: [
        {
          nightProductId: p.id,
          quantity: 1,
          inventoryVersion: p.inventoryVersion,
        },
      ],
    });
    await db.nightProduct.update({
      where: { id: p.id },
      data: { onShelf: false, saleAllowed: false },
    });
    const rows = await service.campusProducts(a.campus.id, {
      stock: 'frozen',
      saleAllowed: 'false',
      onShelf: 'false',
      categoryId: a.catalog.categoryId,
      keyword: a.staff.name,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      stock: 4,
      frozenStock: 1,
      inventoryValue: 2000,
      purchasable: false,
    });
    expect((await service.summary(a.store.id)).usedQuota).toBe(2500);
    expect(
      await service.campusProducts(a.campus.id, { storeId: b.store.id }),
    ).toHaveLength(0);
    expect(
      await service.campusProducts(a.campus.id, { saleAllowed: 'true' }),
    ).toHaveLength(0);
    await expect(
      service.campusProducts(a.campus.id, { saleAllowed: 'no' }),
    ).rejects.toThrow('筛选条件无效');
  });

  it('审批筛选按北京时间包含完整日期，支持状态、商品、楼长、类型和校区', async () => {
    const a = await fixture(),
      b = await fixture();
    const order = await a.receive(5);
    await b.request(1);
    await db.nightStockOrder.update({
      where: { id: order.id },
      data: { createdAt: new Date('2026-11-06T15:59:59.999Z') },
    });
    expect(
      await service.campusStockOrders(a.campus.id, 'received', a.store.id, {
        keyword: a.catalog.name,
        from: '2026-11-06',
        to: '2026-11-06',
      }),
    ).toHaveLength(1);
    expect(
      await service.campusStockOrders(a.campus.id, undefined, undefined, {
        from: '2026-11-07',
      }),
    ).toHaveLength(0);
    expect(
      await service.campusStockOrders(a.campus.id, undefined, b.store.id),
    ).toHaveLength(0);
    const p = (await service.products(a.staff.id))[0];
    const report = await service.createReport(a.staff.id, {
      requestId: randomUUID(),
      kind: 'loss',
      reason: '瓶身漏液待核对',
      items: [
        {
          nightProductId: p.id,
          quantity: 1,
          inventoryVersion: p.inventoryVersion,
        },
      ],
    });
    await db.nightInventoryReport.update({
      where: { id: report.id },
      data: { createdAt: new Date('2026-11-05T16:00:00.000Z') },
    });
    expect(
      await service.campusReports(a.campus.id, 'pending', undefined, {
        kind: 'loss',
        keyword: '漏液',
        from: '2026-11-06',
        to: '2026-11-06',
      }),
    ).toHaveLength(1);
    expect(
      await service.campusReports(a.campus.id, undefined, undefined, {
        kind: 'stocktake',
      }),
    ).toHaveLength(0);
    for (const filters of [
      { from: '2026-02-30' },
      { to: 'wrong' },
      { from: '2026-11-07', to: '2026-11-06' },
    ])
      await expect(
        service.campusStockOrders(a.campus.id, undefined, undefined, filters),
      ).rejects.toThrow();
    await expect(
      service.campusReports(a.campus.id, undefined, undefined, { kind: 'bad' }),
    ).rejects.toThrow('筛选条件无效');
  });

  it('同店并发申请不能拆单绕过额度；同一请求重试只占用一次', async () => {
    const f = await fixture(1500);
    const results = await Promise.allSettled([f.request(2), f.request(2)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await service.summary(f.store.id)).usedQuota).toBe(1000);
    const requestId = randomUUID();
    const first = await f.request(1, requestId);
    expect((await f.request(1, requestId)).id).toBe(first.id);
    await expect(f.request(2, requestId)).rejects.toThrow('原单不一致');
    expect((await service.summary(f.store.id)).usedQuota).toBe(1500);
  });

  it('额度不足的同备货申请补缴后可重试，预付取消不增押金且重复到账只释放一次新额度', async () => {
    const f = await fixture(500);
    const requestId = randomUUID();
    await expect(f.request(2, requestId)).rejects.toThrow('押金额度不足');
    const payments = { registerNightPaymentHandler() {}, nightDepositRoute: async () => ({ payAppId: 'isolated-test-app', payMerchantId: 'isolated-test-merchant' }), nightPrepay: jest.fn(async () => ({ appId: 'isolated-test-app', merchantId: 'isolated-test-merchant' })) } as unknown as PaymentsService;
    const orders = new NightOrderService(db, payments, undefined, service);
    const intent = await orders.initiateDepositPay(f.store.id, f.campus.id, 'isolated-openid', 'isolated-test-app', 50000);
    expect(intent.amount).toBe(49500);
    expect((await service.summary(f.store.id)).deposit).toBe(500);
    await expect(f.request(2, requestId)).rejects.toThrow('押金额度不足');
    const retry = await orders.initiateDepositPay(f.store.id, f.campus.id, 'isolated-openid', 'isolated-test-app', 50000);
    expect(retry.outTradeNo).toBe(intent.outTradeNo);
    await orders.applyNightDepositPaid(intent.outTradeNo, 'isolated-paid');
    await orders.applyNightDepositPaid(intent.outTradeNo, 'isolated-paid');
    const stock = await f.request(2, requestId);
    expect((await f.request(2, requestId)).id).toBe(stock.id);
    expect(await service.summary(f.store.id)).toMatchObject({ deposit: 50000, reservedValue: 1000, stockValue: 0, usableQuota: 49000 });
    expect(await db.nightDepositTxn.count({ where: { storeId: f.store.id, payOrderNo: intent.outTradeNo } })).toBe(1);
  });

  it('两个店并发提交只有一个能预留共享仓商品，白天可用量立即减少', async () => {
    const f = await fixture(50000, 10);
    const building = await db.building.create({
      data: { campusId: f.campus.id, name: '第二验收楼' },
    });
    const staff = await db.staff.create({
      data: {
        campusId: f.campus.id,
        name: '第二楼长',
        role: 'building-manager',
        roleText: '楼长',
        staffNo: randomUUID(),
        building: building.name,
        onTimeRate: 100,
        income: 0,
      },
    });
    const peer = await db.nightStore.create({
      data: {
        campusId: f.campus.id,
        buildingId: building.id,
        managerStaffId: staff.id,
        deposit: 50000,
        commissionRate: 2000,
      },
    });
    const result = await Promise.allSettled([
      f.request(6),
      service.createStockOrder(staff.id, {
        requestId: randomUUID(),
        items: [{ catalogProductId: f.catalog.id, quantity: 6 }],
      }),
    ]);
    expect(result.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failure = result.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(failure?.reason.message).toContain('当前可用 4 件');
    expect((await service.stockPool(f.staff.id))[0].warehouseAvailable).toBe(4);
    const admin = new AdminService(db, new BusinessService(db));
    expect((await admin.inventory(f.campus.id)).find(row => row.id === f.warehouse.id))
      .toMatchObject({ availableStock: 4, nightReservedStock: 6, actualStock: 10 });
    const [first, second] = await Promise.all([
      service.summary(f.store.id),
      service.summary(peer.id),
    ]);
    expect(first.reservedValue + second.reservedValue).toBe(3000);
  });

  it('申请可用库存 4 件时拒绝 7 件，按共享仓 SKU 合计，允许申请恰好 4 件', async () => {
    const f = await fixture(50000, 4);
    const anotherListing = await db.product.create({
      data: {
        campusId: f.campus.id, categoryId: f.catalog.categoryId,
        name: '同一个实物商品', subtitle: '', image: '', price: 500,
        originalPrice: 500, tag: '', weight: 0, stock: 0,
        nightCatalog: true, warehouseProductId: f.warehouse.id,
      },
    });
    await expect(f.request(7)).rejects.toThrow('当前可用 4 件');
    await expect(service.createStockOrder(f.staff.id, {
      items: [
        { catalogProductId: f.catalog.id, quantity: 3 },
        { catalogProductId: anotherListing.id, quantity: 2 },
      ],
    })).rejects.toThrow('当前可用 4 件');
    expect(await service.stockOrders(f.store.id)).toEqual([]);
    expect(await service.products(f.staff.id)).toEqual([]);
    expect((await service.summary(f.store.id)).usedQuota).toBe(0);
    const requestId = randomUUID();
    const order = await f.request(4, requestId);
    expect((await f.request(4, requestId)).id).toBe(order.id);
    expect((await service.stockPool(f.staff.id))[0].warehouseAvailable).toBe(0);
    await service.reviewStockOrder('test-admin', order.id, false, '驳回');
    await service.reviewStockOrder('test-admin', order.id, false, '重试');
    expect((await service.stockPool(f.staff.id))[0].warehouseAvailable).toBe(4);
    expect((await service.summary(f.store.id)).usedQuota).toBe(0);
  });

  it('多商品备货申请中任一商品缺货时回滚其他商品的预留', async () => {
    const f = await fixture(50000, 4);
    const emptyWarehouse = await db.product.create({
      data: {
        id: `z-${randomUUID()}`,
        campusId: f.campus.id, categoryId: f.catalog.categoryId,
        name: '仓库空货', subtitle: '', image: '', price: 500,
        originalPrice: 500, tag: '', weight: 0, stock: 0,
      },
    });
    const emptyCatalog = await db.product.create({
      data: {
        campusId: f.campus.id, categoryId: f.catalog.categoryId,
        name: emptyWarehouse.name, subtitle: '', image: '', price: 500,
        originalPrice: 500, tag: '', weight: 0, stock: 0,
        nightCatalog: true, warehouseProductId: emptyWarehouse.id,
      },
    });
    await expect(service.createStockOrder(f.staff.id, {
      items: [
        { catalogProductId: f.catalog.id, quantity: 3 },
        { catalogProductId: emptyCatalog.id, quantity: 1 },
      ],
    })).rejects.toThrow('仓库空货');
    expect((await service.stockPool(f.staff.id)).find(row => row.catalogProductId === f.catalog.id))
      .toMatchObject({ warehouseAvailable: 4 });
    expect(await service.stockOrders(f.store.id)).toEqual([]);
    expect(await service.products(f.staff.id)).toEqual([]);
    expect((await service.summary(f.store.id)).usedQuota).toBe(0);
  });

  it('旧待审核单批准时补做预留，旧单撤回或取消按实际预留量处理', async () => {
    const f = await fixture(50000, 4);
    const legacy = () => db.nightStockOrder.create({
      data: {
        storeId: f.store.id, managerStaffId: f.staff.id, totalValue: 1500, heldValue: 1500,
        items: [{
          catalogProductId: f.catalog.id, warehouseProductId: f.warehouse.id,
          name: f.catalog.name, price: 500, quantity: 3,
        }],
      },
    });
    const approved = await legacy();
    await service.reviewStockOrder('test-admin', approved.id, true, '审批旧单');
    expect((await service.stockPool(f.staff.id))[0].warehouseAvailable).toBe(1);
    const pending = await legacy();
    await expect(service.reviewStockOrder('test-admin', pending.id, true, '审批旧单'))
      .rejects.toThrow('当前可用 1 件');
    await service.cancelStockOrder(pending.id, { staffId: f.staff.id }, '撤回旧单');
    expect((await service.stockPool(f.staff.id))[0].warehouseAvailable).toBe(1);
    await service.cancelStockOrder(approved.id, { operatorId: 'test-admin' }, '取消旧单');
    expect((await service.stockPool(f.staff.id))[0].warehouseAvailable).toBe(4);
  });

  it('审核前楼长可撤回，审核后仅校区取消并完整释放仓库预留和额度', async () => {
    const f = await fixture();
    const a = await f.request(3);
    expect((await service.stockPool(f.staff.id))[0].warehouseAvailable).toBe(97);
    await service.cancelStockOrder(a.id, { staffId: f.staff.id }, '撤回');
    expect((await service.stockPool(f.staff.id))[0].warehouseAvailable).toBe(100);
    expect((await service.summary(f.store.id)).usedQuota).toBe(0);
    const b = await f.request(4);
    await service.reviewStockOrder('test-admin', b.id, true, '同意');
    await expect(
      service.cancelStockOrder(b.id, { staffId: f.staff.id }, '撤回'),
    ).rejects.toThrow('请联系校区');
    await service.cancelStockOrder(b.id, { operatorId: 'test-admin' }, '取消');
    await service.cancelStockOrder(b.id, { operatorId: 'test-admin' }, '重试');
    expect((await service.stockPool(f.staff.id))[0].warehouseAvailable).toBe(
      100,
    );
    expect((await service.summary(f.store.id)).usedQuota).toBe(0);
    await expect(service.shipStockOrder('test-admin', b.id)).rejects.toThrow(
      '仅已审核',
    );
  });

  it('出库不可取消，重复实收不重复入库，少收报损驳回仍占额度直至重新报审通过', async () => {
    const f = await fixture();
    const o = await f.request(5);
    await service.reviewStockOrder('test-admin', o.id, true, '同意');
    await service.shipStockOrder('test-admin', o.id);
    await expect(
      service.cancelStockOrder(o.id, { operatorId: 'test-admin' }, '取消'),
    ).rejects.toThrow('已出库');
    const received = [{ catalogProductId: f.catalog.id, quantity: 3 }];
    await service.receiveStockOrder(f.staff.id, o.id, received);
    await service.receiveStockOrder(f.staff.id, o.id, received);
    await expect(
      service.receiveStockOrder(f.staff.id, o.id, [
        { catalogProductId: f.catalog.id, quantity: 4 },
      ]),
    ).rejects.toThrow('不能修改');
    const report = (await service.reports(f.store.id))[0];
    await service.reviewReport('test-admin', report.id, false, '请补充核对');
    expect((await service.summary(f.store.id)).usedQuota).toBe(2500);
    await service.resubmitShortage(f.staff.id, report.id, '已复核，少收两件');
    await service.reviewReport('test-admin', report.id, true, '确认');
    expect((await service.summary(f.store.id)).usedQuota).toBe(1500);
    expect((await service.products(f.staff.id))[0].stock).toBe(3);
  });

  it('报损驳回恢复冻结数量和历史货值；过期盘点版本拒绝，盘盈审核才入库', async () => {
    const f = await fixture();
    await f.receive(5);
    let p = (await service.products(f.staff.id))[0];
    const r = await service.createReport(f.staff.id, {
      requestId: randomUUID(),
      kind: 'loss',
      reason: '破损待核对',
      items: [
        {
          nightProductId: p.id,
          quantity: 2,
          inventoryVersion: p.inventoryVersion,
        },
      ],
    });
    await expect(
      service.createReport(f.staff.id, {
        requestId: randomUUID(),
        kind: 'stocktake',
        reason: '重盘',
        items: [
          {
            nightProductId: p.id,
            quantity: 5,
            inventoryVersion: p.inventoryVersion,
          },
        ],
      }),
    ).rejects.toThrow('已有待审核');
    await service.reviewReport('test-admin', r.id, false, '实物完整');
    expect((await service.products(f.staff.id))[0]).toMatchObject({
      stock: 5,
      frozenStock: 0,
      inventoryValue: 2500,
    });
    await expect(
      service.createReport(f.staff.id, {
        requestId: randomUUID(),
        kind: 'stocktake',
        reason: '盘盈',
        items: [
          {
            nightProductId: p.id,
            quantity: 6,
            inventoryVersion: p.inventoryVersion,
          },
        ],
      }),
    ).rejects.toThrow('库存已变化');
    p = (await service.products(f.staff.id))[0];
    const gain = await service.createReport(f.staff.id, {
      requestId: randomUUID(),
      kind: 'stocktake',
      reason: '实物多一件',
      items: [
        {
          nightProductId: p.id,
          quantity: 6,
          inventoryVersion: p.inventoryVersion,
        },
      ],
    });
    expect((await service.products(f.staff.id))[0].stock).toBe(5);
    await service.reviewReport('test-admin', gain.id, true, '复核通过');
    expect((await service.products(f.staff.id))[0]).toMatchObject({
      stock: 6,
      inventoryValue: 3000,
    });
  });

  it('改价不会重估旧库存；新备货按申请价锁定而非收货时售价', async () => {
    const f = await fixture();
    await f.receive(3);
    const o = await f.request(2);
    await db.product.update({
      where: { id: f.catalog.id },
      data: { price: 900 },
    });
    expect((await service.summary(f.store.id)).usedQuota).toBe(2500);
    await service.reviewStockOrder('test-admin', o.id, true, '同意');
    await service.shipStockOrder('test-admin', o.id);
    await service.receiveStockOrder(f.staff.id, o.id, [
      { catalogProductId: f.catalog.id, quantity: 2 },
    ]);
    expect((await service.products(f.staff.id))[0]).toMatchObject({
      stock: 5,
      inventoryValue: 2500,
      price: 900,
    });
  });

  it('跨店不能确认收货、撤回备货或申报他店商品', async () => {
    const a = await fixture(),
      b = await fixture();
    const o = await a.request(2);
    await expect(
      service.receiveStockOrder(b.staff.id, o.id, [
        { catalogProductId: a.catalog.id, quantity: 2 },
      ]),
    ).rejects.toThrow('备货单不存在');
    await expect(
      service.cancelStockOrder(o.id, { staffId: b.staff.id }, '撤回'),
    ).rejects.toThrow('无权');
    const p = (await service.products(a.staff.id))[0];
    await expect(
      service.createReport(b.staff.id, {
        requestId: randomUUID(),
        kind: 'stocktake',
        reason: '越权盘点',
        items: [
          {
            nightProductId: p.id,
            quantity: 2,
            inventoryVersion: p.inventoryVersion,
          },
        ],
      }),
    ).rejects.toThrow('不属于本店');
  });

  it('下单到送达持续占额度，取消恢复原货值，送达释放且重试不重复处理', async () => {
    const f = await fixture();
    await f.receive(3);
    const user = await db.user.create({
      data: {
        campusId: f.campus.id,
        nickname: '库存销售验收用户',
        phone: randomUUID(),
      },
    });
    const address = await db.address.create({
      data: {
        userId: user.id,
        campusId: f.campus.id,
        campusName: f.campus.name,
        buildingId: f.building.id,
        buildingName: f.building.name,
        floor: 1,
        room: '101',
        contactName: '验收',
        phone: user.phone,
      },
    });
    await db.nightStore.update({
      where: { id: f.store.id },
      data: { status: 'open' },
    });
    const payments = {
      registerNightPaymentHandler: jest.fn(),
    } as unknown as PaymentsService;
    const orders = new NightOrderService(db, payments);
    const p = (await service.products(f.staff.id))[0];
    const a = await orders.submitOrder(user.id, {
      storeId: f.store.id,
      addressId: address.id,
      items: [{ productId: p.id, quantity: 1 }],
    });
    expect((await service.summary(f.store.id)).usedQuota).toBe(1500);
    await db.product.update({
      where: { id: f.catalog.id },
      data: { price: 900 },
    });
    await orders.closePendingPayment(a.id, '取消');
    await orders.closePendingPayment(a.id, '重试');
    expect((await service.products(f.staff.id))[0]).toMatchObject({
      stock: 3,
      inventoryValue: 1500,
    });
    const b = await orders.submitOrder(user.id, {
      storeId: f.store.id,
      addressId: address.id,
      items: [{ productId: p.id, quantity: 1 }],
    });
    await orders.applyNightOrderPaid(b.orderNo);
    await orders.acceptOrder(f.staff.id, f.store.id, b.id);
    expect((await service.summary(f.store.id)).usedQuota).toBe(1500);
    await orders.deliverOrder(f.staff.id, f.store.id, b.id, {
      images: ['https://example.com/proof.jpg'],
    });
    await orders.deliverOrder(f.staff.id, f.store.id, b.id, {
      images: ['https://example.com/proof.jpg'],
    });
    expect((await service.summary(f.store.id)).usedQuota).toBe(1000);
    expect((await service.products(f.staff.id))[0]).toMatchObject({
      stock: 2,
      inventoryValue: 1000,
    });
  });

  it('提交预占额度及仓库库存，审批沿用预留，实收才增加楼栋库存', async () => {
    const order = await service.createStockOrder(staffId, {
      requestId: 'first-stock-request',
      items: [{ catalogProductId: catalogId, quantity: 20 }],
    });
    expect(order.status).toBe('requested');
    expect((await service.summary(storeId)).usedQuota).toBe(10000);
    expect((await service.products(staffId))[0].stock).toBe(0);
    expect((await service.stockPool(staffId))[0].warehouseAvailable).toBe(80);
    await service.reviewStockOrder('test-admin', order.id, true, '同意');
    expect((await service.stockPool(staffId))[0].warehouseAvailable).toBe(80);
    await service.shipStockOrder('test-admin', order.id);
    await service.receiveStockOrder(staffId, order.id, [
      { catalogProductId: catalogId, quantity: 18 },
    ]);
    expect((await service.products(staffId))[0].stock).toBe(18);
    expect((await service.summary(storeId)).usedQuota).toBe(10000);
    const reports = await service.reports(storeId);
    expect(reports[0].kind).toBe('receipt-shortage');
    await service.reviewReport(
      'test-admin',
      reports[0].id,
      true,
      '确认少收两件',
    );
    expect((await service.summary(storeId)).usedQuota).toBe(9000);
    expect((await service.products(staffId))[0].stock).toBe(18);
  });

  it('未送达退款不回库会转报损继续占额度；回库退款恢复原货值且不能重复回库', async () => {
    const f = await fixture();
    await f.receive(3);
    const user = await db.user.create({
      data: {
        campusId: f.campus.id,
        nickname: '退款库存验收',
        phone: randomUUID(),
      },
    });
    const address = await db.address.create({
      data: {
        userId: user.id,
        campusId: f.campus.id,
        campusName: f.campus.name,
        buildingId: f.building.id,
        buildingName: f.building.name,
        floor: 1,
        room: '101',
        contactName: '验收',
        phone: user.phone,
      },
    });
    await db.nightStore.update({
      where: { id: f.store.id },
      data: { status: 'open' },
    });
    const payments = {
      registerNightPaymentHandler: jest.fn(),
      applyWechatRefund: jest
        .fn()
        .mockResolvedValue({ refundId: 'test-refund', status: 'SUCCESS' }),
    } as unknown as PaymentsService;
    const orders = new NightOrderService(db, payments);
    const p = (await service.products(f.staff.id))[0];
    const a = await orders.submitOrder(user.id, {
      storeId: f.store.id,
      addressId: address.id,
      items: [{ productId: p.id, quantity: 1 }],
    });
    await orders.applyNightOrderPaid(a.orderNo);
    await orders.adminRefund('test-admin', a.id, {
      restock: false,
      refundDeliveryFee: true,
      reason: '未送达货物损坏',
    });
    expect((await service.summary(f.store.id)).usedQuota).toBe(1500);
    const report = (await service.reports(f.store.id))[0];
    expect(report.kind).toBe('order-loss');
    await service.reviewReport('test-admin', report.id, true, '确认损耗');
    expect((await service.summary(f.store.id)).usedQuota).toBe(1000);
    const b = await orders.submitOrder(user.id, {
      storeId: f.store.id,
      addressId: address.id,
      items: [{ productId: p.id, quantity: 1 }],
    });
    await orders.applyNightOrderPaid(b.orderNo);
    await orders.adminRefund('test-admin', b.id, {
      restock: true,
      refundDeliveryFee: true,
      reason: '完整退货',
    });
    expect((await orders.adminRefund('test-admin', b.id, { restock: true, refundDeliveryFee: true, reason: '重试' })).refundStatus).toBe('succeeded');
    expect(payments.applyWechatRefund).toHaveBeenCalledTimes(2);
    expect((await service.products(f.staff.id))[0]).toMatchObject({
      stock: 2,
      inventoryValue: 1000,
    });
    expect((await service.summary(f.store.id)).usedQuota).toBe(1000);
  });

  async function refundFixture(deposit = 50000) {
    const f = await fixture(deposit);
    await f.receive(3);
    await db.campus.update({ where: { id: f.campus.id }, data: { nightDeliveryFee: 200 } });
    const user = await db.user.create({ data: { campusId: f.campus.id, nickname: '退款状态验收', phone: randomUUID() } });
    const address = await db.address.create({ data: { userId: user.id, campusId: f.campus.id, campusName: f.campus.name, buildingId: f.building.id, buildingName: f.building.name, floor: 1, room: '101', contactName: '验收', phone: user.phone } });
    await db.nightStore.update({ where: { id: f.store.id }, data: { status: 'open' } });
    const apply = jest.fn().mockResolvedValue({ refundId: 'isolated-refund', status: 'SUCCESS' });
    const query = jest.fn().mockResolvedValue({ refundId: 'isolated-refund', status: 'SUCCESS' });
    const orders = new NightOrderService(db, { registerNightPaymentHandler: jest.fn(), applyWechatRefund: apply, queryWechatRefund: query } as unknown as PaymentsService);
    const p = (await service.products(f.staff.id))[0];
    const coupon = await db.coupon.create({ data: { campusId: f.campus.id, businessType: 'night', name: '退款验收券', amount: 100, threshold: 0, status: 'active', perUserLimit: 0 } });
    const held = await db.userCoupon.create({ data: { userId: user.id, couponId: coupon.id } });
    const order = await orders.submitOrder(user.id, { storeId: f.store.id, addressId: address.id, couponId: held.id, items: [{ productId: p.id, quantity: 1 }] });
    await orders.applyNightOrderPaid(order.orderNo);
    const resources = async () => ({ product: await db.nightProduct.findUniqueOrThrow({ where: { id: p.id } }), coupon: await db.userCoupon.findUniqueOrThrow({ where: { id: held.id } }), quota: await service.summary(f.store.id), commission: await db.nightCommissionTxn.aggregate({ where: { orderId: order.id }, _sum: { amount: true } }) });
    return { ...f, user, address, product: p, coupon, held, order, orders, apply, query, resources };
  }

  it('IKYYIS 同楼日夜分人，白天下单、自提、任务、佣金和底薪按实际职责归属', async () => {
    const f = await refundFixture();
    await db.staff.update({ where: { id: f.staff.id }, data: { dayDuty: false } });
    await db.nightStore.update({ where: { id: f.store.id }, data: { status: 'closed' } });
    await db.campus.update({ where: { id: f.campus.id }, data: {
      manualClosed: false, closeStart: '00:00', closeEnd: '00:00',
      deliveryThreshold: 0, deliveryFeeInstant: 100, buildingManagerBaseSalary: 30000,
    } });
    const business = new BusinessService(db);
    const fulfillment = new FulfillmentService(db);
    const admin = new AdminService(db, business);
    const commissions = new CommissionService(db);
    const request = { addressId: f.address.id, deliveryMode: 'instant' as const };
    const orderDayGoods = async () => {
      await db.cartItem.create({ data: { userId: f.user.id, productId: f.warehouse.id, quantity: 1 } });
      const quote = await business.checkout(f.user.id, f.campus.id, request);
      const order = await business.createOrder(f.user.id, f.campus.id, request);
      await business.pay(f.user.id, order.id);
      await business.outbound(order.id, '测试出库');
      return { quote, order: await db.order.findUniqueOrThrow({ where: { id: order.id } }) };
    };
    const pickup = await orderDayGoods();
    expect(pickup.quote.managerTip).toBeTruthy();
    expect(pickup.order.package).toMatchObject({ lastMileMode: 'customer-pickup' });

    const day = await db.staff.create({ data: {
      campusId: f.campus.id, role: 'building-manager', roleText: '白天楼长', staffNo: randomUUID(),
      name: '白天负责人', building: f.building.name, buildingId: f.building.id, onTimeRate: 100, income: 0,
    } });
    const managed = await orderDayGoods();
    expect(managed.quote.managerTip).toBeUndefined();
    expect(managed.order.package).toMatchObject({ lastMileMode: 'building-manager' });
    expect((await fulfillment.tasks(day.id)).map(task => task.orderId)).toEqual([managed.order.id]);
    expect(await fulfillment.tasks(f.staff.id)).toEqual([]);
    await expect(fulfillment.updateTask(f.staff.id, `task-building-manager-${managed.order.id}`, 'receive'))
      .rejects.toThrow('未负责白天配送');
    await db.$transaction(async tx => {
      expect(await commissions.recordForDelivered(tx, pickup.order)).toBe(0);
      expect(await commissions.recordForDelivered(tx, managed.order)).toBe(1);
    });
    expect(await db.commission.findMany({ where: { orderId: managed.order.id }, select: { staffId: true, amount: true } }))
      .toEqual([{ staffId: day.id, amount: 100 }]);
    expect((await db.nightCommissionTxn.findMany({ where: { orderId: f.order.id } })).map(row => row.managerStaffId))
      .toEqual([f.staff.id, f.staff.id]);
    expect(await admin.settlements(f.campus.id)).toEqual([
      expect.objectContaining({ staffId: day.id, baseSalary: 30000, commissionTotal: 100 }),
    ]);
    expect((await fulfillment.commissions(f.staff.id)).baseSalary).toBe(0);
    await db.bmBill.create({ data: { campusId: f.campus.id, staffId: f.staff.id, period: '2025-01',
      baseSalary: 20000, commissionTotal: 0, adjustment: 0, payable: 20000, status: 'paid' } });
    expect((await fulfillment.commissions(f.staff.id, '2025-01')).baseSalary).toBe(20000);
    expect(await admin.settlements(f.campus.id, '2025-01')).toEqual([
      expect.objectContaining({ staffId: f.staff.id, baseSalary: 20000, status: 'paid' }),
    ]);
  });

  it('IKYYIS 同楼服务号和订阅提醒按订单业务与门店找人，旧收件人不能接收夜单', async () => {
    const f = await refundFixture();
    await db.staff.update({ where: { id: f.staff.id }, data: { dayDuty: false, openid: randomUUID() } });
    const day = await db.staff.create({ data: {
      campusId: f.campus.id, role: 'building-manager', roleText: '白天楼长', staffNo: randomUUID(),
      name: '白天负责人', building: f.building.name, buildingId: f.building.id, onTimeRate: 100, income: 0,
    } });
    const order = await db.order.create({ data: {
      campusId: f.campus.id, userId: f.user.id, orderNo: randomUUID(), status: 'first-mile', statusText: '配送中',
      address: { buildingId: f.building.id, buildingName: f.building.name, room: '101' }, deliveryMode: 'instant',
      items: [], productAmount: 500, totalQuantity: 1, deliveryThreshold: 0, deliveryFee: 0,
      discount: 0, payableAmount: 500, estimatedArrival: '', timeline: [],
    } });
    const push = new NotificationsService(db);
    const channels = push as unknown as Record<'deliveryWechatConfig' | 'gzhConfig' | 'resolveStaffGzhOpenid' |
      'sendGzhTemplate' | 'sendStaffSubscribe', jest.Mock>;
    jest.spyOn(channels, 'deliveryWechatConfig').mockResolvedValue({ appId: 'test-app', brandName: '验收' });
    const config = jest.spyOn(channels, 'gzhConfig').mockResolvedValue({ appId: 'test-gzh' });
    jest.spyOn(channels, 'resolveStaffGzhOpenid').mockImplementation(async id => id);
    const gzh = jest.spyOn(channels, 'sendGzhTemplate').mockResolvedValue(undefined);
    const sub = jest.spyOn(channels, 'sendStaffSubscribe').mockResolvedValue(undefined);
    await push.notifyManagerOnArrive(order.id);
    expect(gzh.mock.calls.map(args => args[0])).toEqual([day.id]);
    expect(sub).not.toHaveBeenCalled();
    await db.staff.update({ where: { id: day.id }, data: { openid: randomUUID() } });
    config.mockResolvedValueOnce(null);
    await push.notifyManagersOnDepart(order.id);
    expect(sub.mock.calls.map(args => args[0])).toEqual([day.id]);
    gzh.mockClear();
    sub.mockClear();
    const payload = { orderId: f.order.id, orderNo: f.order.orderNo, campusId: f.campus.id,
      buildingName: f.building.name, amountFen: 500, staffId: f.staff.id };
    await push.notifyNightManagerNewOrder({ ...payload, staffId: day.id });
    expect(gzh).not.toHaveBeenCalled();
    expect(sub).not.toHaveBeenCalled();
    await push.notifyNightManagerNewOrder(payload);
    await push.notifyNightManagerAfterSale(f.order.id);
    expect(gzh.mock.calls.map(args => args[0])).toEqual([f.staff.id, f.staff.id]);
    expect(sub.mock.calls.map(args => args[0])).toEqual([f.staff.id]);
  });

  it('IKVQC3 用户我的订单跨日汇总本人日夜单，场次关闭仍可读，不能混入他人订单', async () => {
    const a = await refundFixture(), b = await refundFixture();
    const old = new Date(Date.now() - 86400000);
    await db.nightOrder.update({ where: { id: a.order.id }, data: { createdAt: old } });
    const day = await db.order.create({ data: {
      campusId: a.campus.id, userId: a.user.id, orderNo: `BCQ-USER-UNIFIED-${randomUUID()}`,
      status: 'last-mile', statusText: '楼长配送中', paidAt: new Date(), address: { buildingName: a.building.name, room: '101' },
      deliveryMode: 'instant', items: [{ product: { id: a.warehouse.id, name: '白天商品', image: '', price: 500 }, quantity: 1 }],
      productAmount: 500, totalQuantity: 1, deliveryThreshold: 0, deliveryFee: 0, discount: 0, payableAmount: 500, estimatedArrival: '', timeline: [],
    } });
    await db.campus.update({ where: { id: a.campus.id }, data: { nightEnabled: false, manualClosed: false } });
    const service = new UserOrdersService(new BusinessService(db), a.orders, db);
    const result = await service.list(a.user.id);
    expect(result.errors).toEqual([]); expect(result.total).toBe(2);
    expect(result.items.map(r => r.key)).toEqual(expect.arrayContaining([`day:${day.id}`, `night:${a.order.id}`]));
    expect(result.items.some(r => r.id === b.order.id)).toBe(false);
    expect((await service.list(a.user.id, 'night', 'delivering')).items.map(r => r.id)).toEqual([a.order.id]);
    expect((await service.list(b.user.id)).items.some(r => r.id === a.order.id || r.id === day.id)).toBe(false);
  });

  it('收入汇总独立于分页，超过100条不漏记，历史月份/状态和日期图表按同一口径', async () => {
    const f = await refundFixture();
    const month = nightBusinessDate(new Date(), '00:00', '23:59').slice(0, 7);
    const reporting = new NightReportingService(db);
    await db.nightCommissionTxn.createMany({ data: Array.from({ length: 120 }, (_, index) => ({ orderId: f.order.id, storeId: f.store.id, managerStaffId: f.staff.id, type: 'commission', amount: 1, status: index < 110 ? 'pending' : index < 115 ? 'settled' : 'estimated', createdAt: new Date(month + '-01T12:00:00+08:00') })) });
    const a = await reporting.income(f.staff.id, { nightStartAt: '00:00', nightEndAt: '23:59' }, { month, pageSize: '20' });
    expect(a).toMatchObject({ total: 122, page: 1, pageSize: 20, summary: { commission: { estimated: 85, pending: 110, settled: 5 }, deliveryFee: { estimated: 200, pending: 0, settled: 0 } } });
    expect(a.items).toHaveLength(20);
    expect(a.days.reduce((sum, day) => sum + day.commission + day.deliveryFee, 0)).toBe(115);
    const pending = await reporting.income(f.staff.id, { nightStartAt: '00:00', nightEndAt: '23:59' }, { month, status: 'pending', page: '6', pageSize: '20' });
    expect(pending.total).toBe(110); expect(pending.items).toHaveLength(10); expect(pending.summary).toEqual(a.summary);
    const empty = await reporting.income(f.staff.id, { nightStartAt: '00:00', nightEndAt: '23:59' }, { month: '2020-01' });
    expect(empty.total).toBe(0); expect(empty.days).toEqual([]);
    await expect(reporting.income(f.staff.id, { nightStartAt: '00:00', nightEndAt: '23:59' }, { month: '2026-13' })).rejects.toThrow('月份');
  });

  it('首页销售额排除配送费并扣已成功商品退款，真实收入只计待结算和已结算', async () => {
    const f = await refundFixture();
    const rider = new NightRiderService(db, f.orders);
    let dash = await rider.dashboard(f.staff.id);
    expect(dash).toMatchObject({ todaySales: 400, monthSales: 400, todayIncome: 0, monthIncome: 0 });
    expect(dash).toMatchObject(await rider.stockQuota(f.store.id));
    await f.orders.acceptOrder(f.staff.id, f.store.id, f.order.id);
    await f.orders.deliverOrder(f.staff.id, f.store.id, f.order.id, { images: ['http://localhost:3150/api/v1/uploads/local-proof.jpg'] });
    dash = await rider.dashboard(f.staff.id);
    expect(dash).toMatchObject({ todayIncome: 280, monthIncome: 280 });
    await f.orders.adminRefund('isolated-admin', f.order.id, { restock: true, refundDeliveryFee: false, reason: '商品退回保留配送费' });
    dash = await rider.dashboard(f.staff.id);
    expect(dash).toMatchObject({ todaySales: 0, monthSales: 0, todayIncome: 200, monthIncome: 200 });
    const detail = await rider.storeOrderDetail(f.staff.id, f.order.id);
    expect(detail.refund?.status).toBe('succeeded');
    expect(await rider.orderEarning(f.staff.id, f.order.id)).toMatchObject({ commissionBase: 0, commission: 0, deliveryFee: 200, total: 200 });
    const admin = new NightAdminService(db, {} as PaymentsService, f.orders);
    expect((await admin.stores(f.campus.id))[0]).toMatchObject({ todaySales: 0 });
  });

  it('楼长开店或恢复不能用旧快照覆盖后台并发停业，经营动作写完整审计', async () => {
    for (const action of ['open', 'resume'] as const) {
      const f = await fixture();
      await f.receive(1);
      if (action === 'resume') await db.nightStore.update({ where: { id: f.store.id }, data: { status: 'paused' } });
      const orders = new NightOrderService(db, { registerNightPaymentHandler: jest.fn() } as unknown as PaymentsService);
      const inventory = new NightInventoryService(db);
      const lock = inventory.lockStore.bind(inventory);
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      jest.spyOn(inventory, 'lockStore').mockImplementationOnce(async (tx, id, owner) => { entered(); await gate; return lock(tx, id, owner); });
      const rider = new NightRiderService(db, orders, inventory);
      const changing = action === 'open' ? rider.openStore(f.staff.id) : rider.resumeStore(f.staff.id);
      await started;
      try { await new NightAdminService(db, {} as PaymentsService, orders).updateStore('isolated-admin', f.store.id, { status: 'suspended' }); }
      finally { release(); }
      await expect(changing).rejects.toThrow('平台停业');
      expect((await db.nightStore.findUniqueOrThrow({ where: { id: f.store.id } })).status).toBe('suspended');
      await db.nightStore.update({ where: { id: f.store.id }, data: { status: 'closed' } });
      await rider.openStore(f.staff.id); await rider.pauseStore(f.staff.id); await rider.resumeStore(f.staff.id); await rider.closeStore(f.staff.id); await rider.closeStore(f.staff.id);
      expect((await db.auditLog.findMany({ where: { entityId: f.store.id, action: { startsWith: 'night.store.' }, operator: f.staff.id }, orderBy: { createdAt: 'asc' } })).map(row => row.action)).toEqual(['night.store.open', 'night.store.pause', 'night.store.resume', 'night.store.close']);
    }
  }, 60000);

  it('备货和申报超过500条、库存流水超过200条仍可分页；状态筛选先于分页且记录按楼长隔离', async () => {
    const f = await fixture();
    await f.receive(1);
    const product = (await service.products(f.staff.id))[0];
    const lines = [{ catalogProductId: f.catalog.id, warehouseProductId: f.warehouse.id, name: f.catalog.name, price: 500, quantity: 1 }];
    await db.nightStockOrder.createMany({ data: Array.from({ length: 510 }, (_, index) => ({ storeId: f.store.id, managerStaffId: f.staff.id, requestId: `page-stock-${index}`, status: 'cancelled', items: lines, totalValue: 500, heldValue: 0 })) });
    const stock = await service.stockOrdersPage(f.store.id, f.staff.id, 'cancelled', '11', '50');
    expect(stock).toMatchObject({ total: 510, page: 11 }); expect(stock.items).toHaveLength(10);
    expect(await service.stockOrdersPage(f.store.id, 'other-staff', 'cancelled', '1', '50')).toMatchObject({ total: 0 });
    await db.nightInventoryReport.createMany({ data: Array.from({ length: 510 }, (_, index) => ({ storeId: f.store.id, managerStaffId: f.staff.id, requestId: `page-report-${index}`, kind: 'loss', status: 'rejected', heldValue: 0, reason: '已驳回历史记录分页容量夹具', items: [{ nightProductId: product.id, name: product.name, quantity: 1, delta: -1, value: 500, unitValue: 500, bookQuantity: 1 }] })) });
    const reports = await service.reportsPage(f.store.id, f.staff.id, '11', '50');
    expect(reports.total).toBe(510); expect(reports.items).toHaveLength(10);
    expect(await service.reportsPage(f.store.id, 'other-staff', '1', '50')).toMatchObject({ total: 0 });
    expect(await service.campusStockOrders(f.campus.id, 'cancelled')).toHaveLength(510);
    expect(await service.campusReports(f.campus.id, 'rejected')).toHaveLength(510);
    const before = await db.nightStockTxn.count({ where: { storeId: f.store.id } });
    await db.nightStockTxn.createMany({ data: Array.from({ length: 220 }, (_, index) => ({ storeId: f.store.id, nightProductId: product.id, type: 'adjust', delta: index % 2 ? -1 : 1, afterStock: index % 2 ? 1 : 2, remark: '历史库存流水容量夹具：成对增减净额0' })) });
    const txns = await service.transactionsPage(f.store.id, product.id, '3', '100');
    expect(txns.total).toBe(before + 220); expect(txns.items).toHaveLength(before + 20);
    expect(await service.transactionsPage('other-store', product.id, '1', '100')).toMatchObject({ total: 0 });
    expect(await service.summary(f.store.id)).toMatchObject({ stockValue: 500, reservedValue: 0 });
  }, 40000);

  it('结算批次超过1000条仍完整聚合，冲减不丢失；并发重复标记打款只留一份记录', async () => {
    const f = await refundFixture();
    const batch = `BATCH-PAGING-${randomUUID()}`;
    await db.nightCommissionTxn.createMany({ data: Array.from({ length: 1205 }, (_, index) => ({ orderId: f.order.id, storeId: f.store.id, managerStaffId: f.staff.id, type: index < 1200 ? 'commission' : 'deliveryFee', amount: index === 0 ? -1 : index < 1200 ? 1 : 20, status: 'settled', settleBatch: batch, remark: '长备注'.repeat(166) })) });
    expect((await f.orders.settlements(f.campus.id)).find(row => row.batch === batch)).toMatchObject({ txnCount: 1205, commissionTotal: 1198, deliveryFeeTotal: 100, markedPaid: false });
    const attempts = await Promise.allSettled([f.orders.markBatchPaid(batch, 'isolated-admin', '已核实本机模拟人工回单'), f.orders.markBatchPaid(batch, 'isolated-admin', '重复点击'), f.orders.markBatchPaid(batch, 'isolated-admin', '网络重试')]);
    const results = attempts.map(attempt => { if (attempt.status === 'rejected') throw attempt.reason; return attempt.value; });
    expect(results.filter(row => !row.alreadyPaid)).toHaveLength(1);
    const records = await db.nightCommissionTxn.findMany({ where: { settleBatch: batch }, select: { remark: true } });
    expect(records.every(row => row.remark.length <= 500 && row.remark.split(' | 已打款 ').length === 2)).toBe(true);
    expect(await db.auditLog.count({ where: { entityId: batch, action: 'night.settlement.markPaid' } })).toBe(1);
    expect((await f.orders.settlements(f.campus.id)).find(row => row.batch === batch)).toMatchObject({ txnCount: 1205, commissionTotal: 1198, deliveryFeeTotal: 100, markedPaid: true });
    expect(await f.orders.settlements('foreign-campus')).toEqual([]);
  }, 40000);

  it('用户订单和后台订单数据库分页越过100条，筛选不泄露他人订单且保留订单校区客服', async () => {
    const f = await refundFixture();
    const original = await db.nightOrder.findUniqueOrThrow({ where: { id: f.order.id } });
    await db.campus.update({ where: { id: f.campus.id }, data: { servicePhone: '4000000001', showDeliveryContacts: false } });
    // 列表容量夹具：已关闭且已释放资源，不产生库存或资金流水。
    await db.nightOrder.createMany({ data: Array.from({ length: 120 }, (_, index) => ({ ...original, couponSnapshot: Prisma.DbNull, items: original.items as Prisma.InputJsonValue, address: original.address as Prisma.InputJsonValue, timeline: original.timeline as Prisma.InputJsonValue, id: randomUUID(), orderNo: `PAGE-${randomUUID()}`, requestId: null, requestHash: null, couponId: null, status: 'cancelled', statusText: '已取消', paidAt: null, quotaHeld: 0, inventoryRestocked: true, createdAt: new Date(Date.now() - index * 1000) })) });
    const a = await f.orders.myOrdersPage(f.user.id, 'all', '1', '20');
    const b = await f.orders.myOrdersPage(f.user.id, 'all', '6', '20');
    const c = await f.orders.myOrdersPage(f.user.id, 'all', '7', '20');
    expect(a.total).toBe(121); expect(b.items).toHaveLength(20); expect(c.items).toHaveLength(1);
    expect(new Set([...a.items, ...b.items, ...c.items].map(row => row.id)).size).toBe(41);
    expect(await f.orders.myOrdersPage(f.user.id, 'pending-accept', '1', '20')).toMatchObject({ total: 1 });
    expect(await f.orders.myOrdersPage('foreign-user', 'all', '1', '20')).toMatchObject({ total: 0 });
    expect(await f.orders.adminOrdersPage(f.campus.id, { status: 'cancelled' }, '6', '20')).toMatchObject({ total: 120, items: expect.arrayContaining([expect.objectContaining({ status: 'cancelled' })]) });
    const own = await f.orders.myOrder(f.user.id, f.order.id);
    expect(own.support?.phone).toBe('4000000001');
    expect(own.deliveryContact).toBeNull();
  }, 40000);

  it('押金账本超过100笔仍可分页查询，类型筛选和楼长归属一致', async () => {
    const f = await fixture(13000);
    await db.nightDepositTxn.createMany({ data: Array.from({ length: 130 }, () => ({ storeId: f.store.id, type: 'deposit', amount: 100, payOrderNo: randomUUID() })) });
    const page = await service.depositTransactions(f.store.id, '7', '20', 'deposit');
    expect(page).toMatchObject({ total: 130, page: 7, pageSize: 20 }); expect(page.items).toHaveLength(10);
    expect(await service.depositTransactions(f.store.id, '1', '20', 'refund')).toMatchObject({ total: 0 });
    expect(await new NightRiderService(db, {} as NightOrderService).depositDetail(f.staff.id, '7', '20')).toMatchObject({ staffId: f.staff.id, storeId: f.store.id, total: 130, txns: page.items.map(row => expect.objectContaining({ id: row.id })) });
  });

  it('下单请求并发重试只建一单扣一次库存，复用标识改内容拒绝，金额变化要求重确认', async () => {
    const f = await refundFixture();
    const dto = { requestId: randomUUID(), storeId: f.store.id, addressId: f.address.id, expectedProductAmount: 500, expectedDeliveryFee: 200, items: [{ productId: f.product.id, quantity: 1 }] };
    const results = await Promise.all([f.orders.submitOrder(f.user.id, dto), f.orders.submitOrder(f.user.id, dto), f.orders.submitOrder(f.user.id, dto)]);
    expect(new Set(results.map(r => r.id)).size).toBe(1);
    expect((await f.resources()).product.stock).toBe(1);
    await expect(f.orders.submitOrder(f.user.id, { ...dto, items: [{ productId: f.product.id, quantity: 2 }] })).rejects.toThrow('请求标识');
    await expect(f.orders.submitOrder(f.user.id, { ...dto, requestId: randomUUID(), expectedProductAmount: 499 })).rejects.toThrow('价格或配送费已变化');
    expect(await db.nightOrder.count({ where: { storeId: f.store.id } })).toBe(2);
  });

  it('夜宵券只抵适用商品且不抵配送费；范围不可跨校区，发放后不可缩改', async () => {
    const f = await refundFixture();
    const admin = new AdminService(db, new BusinessService(db));
    const foreign = await fixture();
    await expect(admin.createCoupon({ name: '非法范围', businessType: 'night', amount: 100, threshold: 0, nightProductIds: [foreign.catalog.id] }, 'isolated-admin', f.campus.id)).rejects.toThrow('本校区夜宵商品库');
    const coupon = await admin.createCoupon({ name: '适用商品券', businessType: 'night', amount: 1000, threshold: 500, nightProductIds: [f.catalog.id] }, 'isolated-admin', f.campus.id);
    const held = await f.orders.claimNightCoupon(f.user.id, coupon.id, f.campus.id);
    await expect(admin.updateCoupon(coupon.id, { nightProductIds: [] }, 'isolated-admin', f.campus.id)).rejects.toThrow('不可修改');
    // 暂停发放不撤销已经领取的资产。
    await admin.updateCoupon(coupon.id, { status: 'paused' }, 'isolated-admin', f.campus.id);
    const order = await f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, couponId: held.id, items: [{ productId: f.product.id, quantity: 1 }] });
    expect(order).toMatchObject({ productAmount: 500, couponDiscount: 500, deliveryFee: 200, payableAmount: 200 });
    const mismatch = await admin.createCoupon({ name: '不适用商品券', businessType: 'night', amount: 100, threshold: 0, nightProductIds: [foreign.catalog.id] }, 'isolated-admin', foreign.campus.id);
    const wrong = await db.userCoupon.create({ data: { userId: f.user.id, couponId: mismatch.id } });
    await expect(f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, couponId: wrong.id, items: [{ productId: f.product.id, quantity: 1 }] })).rejects.toThrow('当前校区');
  });

  it('同校区但购物车无券适用商品时不得抵扣', async () => {
    const f = await refundFixture();
    const other = await db.product.create({ data: { campusId: f.campus.id, categoryId: f.catalog.categoryId, name: '另一个夜宵商品', subtitle: '', price: 200, originalPrice: 200, stock: 0, nightCatalog: true, tag: '', image: '', weight: 0 } });
    const coupon = await db.coupon.create({ data: { campusId: f.campus.id, name: '限定另一个商品', businessType: 'night', status: 'active', amount: 100, threshold: 0, nightProductIds: [other.id] } });
    const held = await f.orders.claimNightCoupon(f.user.id, coupon.id, f.campus.id);
    await expect(f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, couponId: held.id, items: [{ productId: f.product.id, quantity: 1 }] })).rejects.toThrow('门槛');
    expect((await f.resources()).product.stock).toBe(2);
  });

  it('校区换类后后台、楼长、顾客看到同一分类，夜宵编辑旧表单仍可独立改售价', async () => {
    const f = await refundFixture();
    const category = await db.category.create({ data: { campusId: f.campus.id, name: '饮品专区' } });
    const admin = new NightAdminService(db, {} as PaymentsService, f.orders);
    const campusAdmin = new AdminService(db, new BusinessService(db));
    const promo = await db.promotion.create({ data: { productId: f.catalog.id, type: 'seckill', price: 350, startsAt: new Date(), endsAt: new Date(Date.now() + 60000) } });
    const beforeOrder = await db.nightOrder.findUniqueOrThrow({ where: { id: f.order.id } });
    const warehouse = await campusAdmin.updateProduct(f.warehouse.id, { categoryId: category.id }, 'isolated-admin', f.campus.id);
    await expect(admin.updateCatalogProduct('isolated-admin', f.catalog.id, { retailUnit: '  ' })).rejects.toThrow('零售单位');
    const updated = await admin.updateCatalogProduct('isolated-admin', f.catalog.id, { categoryId: f.catalog.categoryId, retailUnit: '听', price: 700, originalPrice: 0, subtitle: '独立夜宵规格' });
    expect(updated).toMatchObject({ categoryId: category.id, retailUnit: '听', price: 700, originalPrice: 0 });
    expect(await service.catalog(f.campus.id, undefined, { categoryId: f.catalog.categoryId })).toEqual([]);
    expect(await service.catalog(f.campus.id, undefined, { categoryId: category.id })).toMatchObject([{ id: f.catalog.id, categoryName: category.name }]);
    expect(await service.campusProducts(f.campus.id, { categoryId: category.id })).toMatchObject([{ categoryName: category.name }]);
    expect(await service.stockPool(f.staff.id)).toMatchObject([{ categoryName: category.name }]);
    expect(await service.products(f.staff.id)).toMatchObject([{ categoryName: category.name }]);
    expect(await new NightUserService(db, f.orders).storeProducts(f.campus.id, f.store.id)).toMatchObject([{ categoryId: category.id, categoryName: category.name }]);
    expect(await campusAdmin.promotions(f.campus.id, undefined, category.id, 'night')).toMatchObject([{ id: promo.id }]);
    expect(await db.product.findUniqueOrThrow({ where: { id: f.warehouse.id } })).toEqual(warehouse);
    expect((await f.resources()).product).toMatchObject({ stock: 2, inventoryValue: 1000 });
    const afterOrder = await db.nightOrder.findUniqueOrThrow({ where: { id: f.order.id } });
    expect(afterOrder.items).toEqual(beforeOrder.items);
    expect(afterOrder.productAmount).toBe(beforeOrder.productAmount);
  });

  it('手动补充商品匹配条码时采用校区分类，新品必须选择本校区分类，未关联历史商品仍可编辑', async () => {
    const f = await fixture();
    const other = await fixture();
    const admin = new NightAdminService(db, {} as PaymentsService, {} as NightOrderService);
    const barcode = randomUUID();
    const body = { campusId: f.campus.id, name: '手工新增饮品', price: 650 };
    await expect(admin.createCatalogProduct('管理员', body)).rejects.toThrow('分类');
    await expect(admin.createCatalogProduct('管理员', { ...body, categoryId: other.warehouse.categoryId })).rejects.toThrow('分类');
    const manual = await admin.createCatalogProduct('管理员', { ...body, categoryId: f.warehouse.categoryId });
    const existing = await db.product.update({ where: { id: manual.warehouseProductId! }, data: { barcode } });
    expect(existing).toMatchObject({ categoryId: manual.categoryId, status: 'off-sale' });
    await db.product.update({ where: { id: manual.id }, data: { warehouseProductId: null } });
    const linked = await admin.createCatalogProduct('管理员', { ...body, barcode });
    expect(linked).toMatchObject({ categoryId: existing.categoryId, warehouseProductId: existing.id });
    expect(await service.campusCatalogCandidates(f.campus.id, { barcode })).toMatchObject({
      total: 1, items: [{ id: existing.id, alreadyAdded: true }],
    });
    expect(await service.campusCatalogCandidates(f.campus.id, { barcode: barcode.slice(0, -1) })).toMatchObject({ total: 0 });
    await expect(admin.updateCatalogProduct('管理员', manual.id, { categoryId: other.warehouse.categoryId })).rejects.toThrow('分类');
    const category = await db.category.create({ data: { campusId: f.campus.id, name: '独立新品分类' } });
    expect(await admin.updateCatalogProduct('管理员', manual.id, { categoryId: category.id })).toMatchObject({ categoryId: category.id });
  });

  it('领券并发不突破每人限领和模板总量；允许多张时可领取到限额', async () => {
    const f = await refundFixture();
    const coupon = await db.coupon.create({ data: { campusId: f.campus.id, name: '限量券', businessType: 'night', status: 'active', amount: 100, threshold: 0, total: 2, perUserLimit: 2 } });
    await Promise.all(Array.from({ length: 5 }, () => f.orders.claimNightCoupon(f.user.id, coupon.id, f.campus.id)));
    expect(await db.userCoupon.count({ where: { userId: f.user.id, couponId: coupon.id } })).toBe(2);
    expect((await db.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).claimed).toBe(2);
    const other = await db.user.create({ data: { campusId: f.campus.id, nickname: '第二名用户', phone: randomUUID() } });
    await expect(f.orders.claimNightCoupon(other.id, coupon.id, f.campus.id)).rejects.toThrow('领完');
    expect((await f.orders.nightCoupons(f.user.id, f.campus.id)).claimable.some(c => c.id === coupon.id)).toBe(false);
  });

  it('零元订单直接内部确认而不调用支付渠道，取消恢复库存和券且无需资金退款', async () => {
    const f = await refundFixture();
    await db.campus.update({ where: { id: f.campus.id }, data: { nightDeliveryFee: 0 } });
    const coupon = await db.coupon.create({ data: { campusId: f.campus.id, name: '零元验收券', businessType: 'night', status: 'active', amount: 500, threshold: 0 } });
    const held = await f.orders.claimNightCoupon(f.user.id, coupon.id, f.campus.id);
    const order = await f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, couponId: held.id, items: [{ productId: f.product.id, quantity: 1 }] });
    expect(order).toMatchObject({ payableAmount: 0, status: 'pending-accept' });
    expect(order.paidAt).toBeTruthy();
    const result = await f.orders.cancelByUser(f.user.id, order.id, '零元取消');
    expect(result).toMatchObject({ status: 'cancelled', refund: { status: 'succeeded', amount: 0 } });
    expect(f.apply).not.toHaveBeenCalled();
    expect((await db.userCoupon.findUniqueOrThrow({ where: { id: held.id } })).status).toBe('released');
    expect((await f.resources()).product.stock).toBe(2);
  });

  it('商品全被券抵扣时，单退配送费与整单商品回库是不同的业务操作', async () => {
    const f = await refundFixture();
    const make = async () => {
      const coupon = await db.coupon.create({ data: { campusId: f.campus.id, name: '商品全抵券', businessType: 'night', status: 'active', amount: 500, threshold: 0 } });
      const held = await f.orders.claimNightCoupon(f.user.id, coupon.id, f.campus.id);
      const order = await f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, couponId: held.id, items: [{ productId: f.product.id, quantity: 1 }] });
      await f.orders.applyNightOrderPaid(order.orderNo);
      return { order, held };
    };
    const a = await make();
    await f.orders.adminRefund('isolated-admin', a.order.id, { productRefund: 0, refundDeliveryFee: true, restock: false, reason: '仅配送费补偿' });
    expect((await f.orders.myOrder(f.user.id, a.order.id)).status).toBe('pending-accept');
    expect((await db.userCoupon.findUniqueOrThrow({ where: { id: a.held.id } })).status).toBe('used');
    expect((await f.resources()).product.stock).toBe(1);
    const b = await make();
    const result = await f.orders.adminRefund('isolated-admin', b.order.id, { restock: true, refundDeliveryFee: false, reason: '商品退回保留配送费，无资金退款' });
    expect(result).toMatchObject({ refundStatus: 'succeeded', refundAmount: 0 });
    expect((await f.orders.myOrder(f.user.id, b.order.id)).status).toBe('refunded');
    expect((await db.userCoupon.findUniqueOrThrow({ where: { id: b.held.id } })).status).toBe('released');
    expect((await f.resources()).product.stock).toBe(1);
    expect(f.apply).toHaveBeenCalledTimes(1);
  }, 40000); // 两条完整下单/退款链路，远程测试库耗时独立于单次API时延。

  it('退款PROCESSING不回库不退券不冲佣金；查单成功后只结算一次', async () => {
    const f = await refundFixture();
    f.apply.mockResolvedValue({ refundId: 'isolated-refund', status: 'PROCESSING' });
    f.query.mockResolvedValue({ refundId: 'isolated-refund', status: 'PROCESSING' });
    const result = await f.orders.cancelByUser(f.user.id, f.order.id, '用户取消');
    expect(result).toMatchObject({ status: 'cancelling', refund: { status: 'processing', amount: 600 } });
    let r = await f.resources();
    expect(r.product).toMatchObject({ stock: 2, inventoryValue: 1000 });
    expect(r.coupon.status).toBe('used');
    expect(r.commission._sum.amount).toBe(280);
    expect(r.quota.usedQuota).toBe(1500);
    await expect(f.orders.acceptOrder(f.staff.id, f.store.id, f.order.id)).rejects.toThrow('退款');
    const retry = await f.orders.cancelByUser(f.user.id, f.order.id, '网络恢复后重复取消');
    expect(retry.status).toBe('cancelling');
    expect(f.apply).toHaveBeenCalledTimes(1);
    f.query.mockResolvedValue({ refundId: 'isolated-refund', status: 'SUCCESS' });
    expect((await f.orders.cancelByUser(f.user.id, f.order.id, '再次查单')).status).toBe('cancelled');
    expect((await f.orders.cancelByUser(f.user.id, f.order.id, '已取消重复点击')).status).toBe('cancelled');
    await f.orders.reconcilePendingRefunds();
    r = await f.resources();
    expect(r.product).toMatchObject({ stock: 3, inventoryValue: 1500 });
    expect(r.coupon.status).toBe('released');
    expect(r.commission._sum.amount).toBe(0);
    expect(f.apply).toHaveBeenCalledTimes(1);
    expect((await f.orders.myOrder(f.user.id, f.order.id)).refund?.status).toBe('succeeded');
    expect(await db.nightStockTxn.count({ where: { refId: f.order.id, type: 'refundBack' } })).toBe(1);
  });

  it('用户店铺三态与许可一致：窗外或未开通休息，窗口内营业优先于白天', async () => {
    const f = await refundFixture();
    const users = new NightUserService(db, f.orders);
    expect((await users.storeDetail(f.campus.id, f.store.id)).state).toBe('open');
    const before = (await f.resources()).product.stock;
    const now = beijingMinutes();
    const clock = (n: number) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
    await db.campus.update({ where: { id: f.campus.id }, data: { nightStartAt: clock((now + 60) % 1440), nightEndAt: clock((now + 120) % 1440) } });
    expect((await users.storeDetail(f.campus.id, f.store.id))).toMatchObject({ state: 'resting', storeStatus: 'open', session: { inNightSession: false } });
    await expect(f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 1 }] })).rejects.toThrow();
    expect((await f.resources()).product.stock).toBe(before);
    await db.campus.update({ where: { id: f.campus.id }, data: { nightStartAt: clock((now + 1080) % 1440), nightEndAt: clock((now + 360) % 1440), nightEnabled: false } });
    await expect(users.storeDetail(f.campus.id, f.store.id)).rejects.toThrow('夜宵店不存在');
    expect((await users.stores(f.campus.id)).stores).toEqual([]);
    await db.campus.update({ where: { id: f.campus.id }, data: { nightEnabled: true, manualClosed: false, closeStart: '00:00', closeEnd: '00:00' } });
    expect((await users.storeDetail(f.campus.id, f.store.id)).state).toBe('open');
    await db.nightStore.update({ where: { id: f.store.id }, data: { managerStaffId: null } });
    expect((await users.storeDetail(f.campus.id, f.store.id)).state).toBe('no-manager');
  }, 40000);

  it('支付先于未支付取消落账时返回真实已支付状态，重新确认退款才释放资源', async () => {
    const f = await refundFixture();
    const pending = await f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 1 }] });
    const originalClose = f.orders.closePendingPayment.bind(f.orders);
    jest.spyOn(f.orders, 'closePendingPayment').mockImplementationOnce(async (id, reason) => {
      await f.orders.applyNightOrderPaid(pending.orderNo, 'WX_CANCEL_RACE_LOCAL');
      return originalClose(id, reason);
    });
    const controller = new NightUserController(new NightUserService(db, f.orders));
    const req = { user: { id: f.user.id } } as Parameters<NightUserController['cancel']>[0];
    const result = await controller.cancel(req, pending.id, { reason: '未支付时点击取消' });
    expect(result).toMatchObject({ message: '订单状态已更新，请核对', data: { status: 'pending-accept' } });
    expect(f.apply).not.toHaveBeenCalled();
    expect((await f.resources()).product.stock).toBe(1);
    expect(await db.nightRefund.count({ where: { orderId: pending.id } })).toBe(0);
    expect(await db.nightCommissionTxn.count({ where: { orderId: pending.id } })).toBe(2);
    const cancelled = await controller.cancel(req, pending.id, { reason: '确认已支付订单原路退款' });
    expect(cancelled).toMatchObject({ message: '订单已取消', data: { status: 'cancelled', refund: { status: 'succeeded' } } });
    await controller.cancel(req, pending.id, { reason: '重复点击' });
    expect(f.apply).toHaveBeenCalledTimes(1);
    expect((await f.resources()).product.stock).toBe(2);
    expect(await db.nightStockTxn.count({ where: { refId: pending.id, type: 'refundBack' } })).toBe(1);
  }, 40000);

  it('已支付取消退款后重复支付回调不误转异常；超时关闭后真正晚到账可整单退款', async () => {
    const f = await refundFixture();
    await f.orders.cancelByUser(f.user.id, f.order.id, '取消');
    await f.orders.applyNightOrderPaid(f.order.orderNo, 'WX_DUPLICATE');
    expect((await f.orders.myOrder(f.user.id, f.order.id)).status).toBe('cancelled');
    expect((await f.resources()).product.stock).toBe(3);
    const pending = await f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 1 }] });
    await f.orders.closePendingPayment(pending.id, '支付超时');
    await f.orders.applyNightOrderPaid(pending.orderNo, 'WX_LATE');
    expect((await f.orders.myOrder(f.user.id, pending.id)).status).toBe('exception');
    await f.orders.adminRefund('isolated-admin', pending.id, { restock: false, refundDeliveryFee: true, reason: '关闭后晚到账原路退回' });
    expect((await f.orders.myOrder(f.user.id, pending.id)).refund?.status).toBe('succeeded');
    expect((await f.resources()).product.stock).toBe(3);
    expect(await db.nightCommissionTxn.count({ where: { orderId: pending.id } })).toBe(0);
  });

  it('售后完整说明与凭证留痕，进行中暂缓结算，驳回后恢复资格且防重复审核', async () => {
    const f = await refundFixture();
    await f.orders.acceptOrder(f.staff.id, f.store.id, f.order.id);
    await f.orders.deliverOrder(f.staff.id, f.store.id, f.order.id, { images: ['http://localhost:3150/api/v1/uploads/local-proof.jpg'] });
    const body = { type: 'missing', description: '用户反馈少了一件，请核查送达照片和完整商品数量。', images: ['http://localhost:3150/api/v1/uploads/after-sale.jpg'] };
    await f.orders.applyAfterSale(f.user.id, f.order.id, body);
    const timeline = (await f.orders.myOrder(f.user.id, f.order.id)).timeline;
    expect(Array.isArray(timeline)).toBe(true);
    expect((Array.isArray(timeline) ? timeline : []).find(t => typeof t === 'object' && t !== null && !Array.isArray(t) && t.key === 'after-sale')).toMatchObject({ description: 'missing：' + body.description, images: body.images });
    expect((await f.orders.settleBatch(f.campus.id)).txnCount).toBe(0);
    await f.orders.rejectAfterSale('isolated-admin', f.order.id, '已核对照片和数量，确认全部送达');
    expect((await f.orders.settleBatch(f.campus.id)).txnCount).toBe(2);
    await expect(f.orders.rejectAfterSale('isolated-admin', f.order.id, '重复审核')).rejects.toThrow('状态已变化');
  });

  it('后台夜宵商品详情和推荐设置传到用户端，保存白天推荐不会清除夜宵推荐', async () => {
    const f = await refundFixture();
    const admin = new NightAdminService(db, {} as PaymentsService, f.orders);
    await admin.updateCatalogProduct('isolated-admin', f.catalog.id, {
      images: ['http://localhost:3150/api/v1/uploads/front.jpg', 'http://localhost:3150/api/v1/uploads/back.jpg'],
      description: '独立夜宵介绍\n保留多行内容', featured: true, featuredSort: 3,
    });
    const customer = new NightUserService(db, f.orders);
    // 主档推荐不能覆盖楼长货架推荐，白天保存也不能修改楼长设置。
    expect((await customer.storeProducts(f.campus.id, f.store.id))[0].featured).toBe(false);
    await db.nightProduct.update({ where: { id: f.product.id }, data: { featured: true, featuredSort: 3 } });
    expect((await customer.storeProducts(f.campus.id, f.store.id))[0]).toMatchObject({ description: '独立夜宵介绍\n保留多行内容', images: expect.arrayContaining(['http://localhost:3150/api/v1/uploads/back.jpg']), featured: true });
    await new AdminService(db, new BusinessService(db)).saveFeatured([], f.campus.id);
    expect((await customer.storeProducts(f.campus.id, f.store.id))[0].featured).toBe(true);
    expect((await db.product.findUniqueOrThrow({ where: { id: f.warehouse.id } })).description).not.toBe('独立夜宵介绍\n保留多行内容');
  });

  it('夜宵按本楼起送价核对券前商品小计，差一分拦截，达标订单可幂等重试', async () => {
    const f = await refundFixture();
    const customer = new NightUserService(db, f.orders);
    const manager = new NightRiderService(db, f.orders);
    const neighbor = await db.building.create({ data: { campusId: f.campus.id, name: '隔壁楼', nightDeliveryThreshold: 650 } });
    const neighborStore = await db.nightStore.create({ data: { campusId: f.campus.id, buildingId: neighbor.id } });
    const held = await db.userCoupon.create({ data: { userId: f.user.id, couponId: f.coupon.id } });
    const dto = { requestId: randomUUID(), storeId: f.store.id, addressId: f.address.id, couponId: held.id, items: [{ productId: f.product.id, quantity: 1 }] };
    await manager.setDeliveryThreshold(f.staff.id, f.campus.id, f.store.id, 501);
    await expect(manager.setDeliveryThreshold(f.staff.id, f.campus.id, neighborStore.id, 0)).rejects.toThrow('经营资格已变化');
    expect((await db.building.findUniqueOrThrow({ where: { id: neighbor.id } })).nightDeliveryThreshold).toBe(650);
    expect(await customer.storeDetail(f.campus.id, f.store.id)).toMatchObject({ nightDeliveryThreshold: 501 });
    await expect(f.orders.submitOrder(f.user.id, dto)).rejects.toThrow('还差 ¥0.01');
    expect((await f.resources()).product.stock).toBe(2);
    expect((await db.userCoupon.findUniqueOrThrow({ where: { id: held.id } })).status).toBe('claimed');
    await manager.setDeliveryThreshold(f.staff.id, f.campus.id, f.store.id, 500);
    const order = await f.orders.submitOrder(f.user.id, dto);
    expect(order).toMatchObject({ productAmount: 500, couponDiscount: 100, deliveryFee: 200 });
    await manager.setDeliveryThreshold(f.staff.id, f.campus.id, f.store.id, 1000);
    expect((await f.orders.submitOrder(f.user.id, dto)).id).toBe(order.id);
  });

  it('夜宵限时特惠按服务端活动价展示和锁单，不能叠券，过期恢复原价并拒绝旧金额', async () => {
    const f = await refundFixture();
    const promotion = await db.promotion.create({ data: { productId: f.catalog.id, type: 'clearance', price: 300, startsAt: new Date(Date.now() - 60000), endsAt: new Date(Date.now() + 60000) } });
    const admin = new AdminService(db, new BusinessService(db));
    expect(await admin.promotions(f.campus.id, undefined, undefined, 'day')).toEqual([]);
    expect(await admin.promotions(f.campus.id, undefined, undefined, 'night')).toHaveLength(1);
    const customer = new NightUserService(db, f.orders);
    expect((await customer.storeProducts(f.campus.id, f.store.id))[0]).toMatchObject({ price: 300, originalPrice: 500 });
    await db.building.update({ where: { id: f.building.id }, data: { nightDeliveryThreshold: 301 } });
    await expect(f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 1 }] })).rejects.toThrow('还差 ¥0.01');
    await db.building.update({ where: { id: f.building.id }, data: { nightDeliveryThreshold: 300 } });
    await expect(f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, couponId: f.held.id, items: [{ productId: f.product.id, quantity: 1 }] })).rejects.toThrow('不可叠加');
    const order = await f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, expectedProductAmount: 300, items: [{ productId: f.product.id, quantity: 1 }] });
    expect(order).toMatchObject({ productAmount: 300, payableAmount: 500, items: [expect.objectContaining({ price: 300, promotionId: promotion.id })] });
    await f.orders.applyNightOrderPaid(order.orderNo);
    expect((await new NightReportingService(db).income(f.staff.id, { nightStartAt: '00:00', nightEndAt: '23:59' })).summary).toMatchObject({ commission: { estimated: 140 }, deliveryFee: { estimated: 400 } });
    await db.promotion.update({ where: { id: promotion.id }, data: { endsAt: new Date(Date.now() - 1) } });
    expect((await customer.storeProducts(f.campus.id, f.store.id))[0].price).toBe(500);
    await expect(f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, expectedProductAmount: 300, items: [{ productId: f.product.id, quantity: 1 }] })).rejects.toThrow('价格或配送费已变化');
  });

  it('夜宵秒杀独立于原价渠道，每单1件，过期不能伪装成原价继续结算', async () => {
    const f = await refundFixture();
    const promotion = await db.promotion.create({ data: { productId: f.catalog.id, type: 'seckill', price: 200, startsAt: new Date(Date.now() - 60000), endsAt: new Date(Date.now() + 60000) } });
    const product = (await new NightUserService(db, f.orders).storeProducts(f.campus.id, f.store.id))[0];
    expect(product).toMatchObject({ price: 500, seckill: { id: promotion.id, price: 200 } });
    await expect(f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 2, asSeckill: true, promotionId: promotion.id }] })).rejects.toThrow('每单限购1件');
    const requestId = randomUUID();
    const order = await f.orders.submitOrder(f.user.id, { requestId, storeId: f.store.id, addressId: f.address.id, expectedProductAmount: 200, items: [{ productId: f.product.id, quantity: 1, asSeckill: true, promotionId: promotion.id }] });
    expect(order).toMatchObject({ productAmount: 200, items: [expect.objectContaining({ asSeckill: true, promotionId: promotion.id })] });
    await f.orders.applyNightOrderPaid(order.orderNo);
    expect(await f.orders.cancelByUser(f.user.id, order.id)).toMatchObject({ refund: { status: 'succeeded', amount: 400 } });
    expect((await f.resources()).product).toMatchObject({ stock: 2, inventoryValue: 1000 });
    const normal = await f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, expectedProductAmount: 1000, items: [{ productId: f.product.id, quantity: 2, asSeckill: false }] });
    expect(normal.productAmount).toBe(1000);
    await f.orders.cancelByUser(f.user.id, normal.id);
    await db.promotion.update({ where: { id: promotion.id }, data: { endsAt: new Date(Date.now() - 1) } });
    await expect(f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 1, asSeckill: true, promotionId: promotion.id }] })).rejects.toThrow('秒杀活动未开始或已结束');
    const next = await db.promotion.create({ data: { productId: f.catalog.id, type: 'seckill', price: 200, startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 60000) } });
    await expect(f.orders.submitOrder(f.user.id, { requestId, storeId: f.store.id, addressId: f.address.id, expectedProductAmount: 200, items: [{ productId: f.product.id, quantity: 1, asSeckill: true, promotionId: next.id }] })).rejects.toThrow('已用于其他内容');
    await expect(f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 1, asSeckill: true, promotionId: promotion.id }] })).rejects.toThrow('秒杀活动已变化');
  });

  it('白天购物车的单品与整袋入口拒绝其他校区和夜宵主档，旧脏行不会出现在当前车里', async () => {
    const f = await fixture(), foreign = await fixture();
    await db.campus.updateMany({ where: { id: { in: [f.campus.id, foreign.campus.id] } }, data: { manualClosed: false, closeStart: '00:00', closeEnd: '00:00' } });
    const user = await db.user.create({ data: { campusId: f.campus.id, nickname: '购物车渠道边界验收', phone: randomUUID() } });
    const business = new BusinessService(db);
    await business.setCartItem(user.id, f.warehouse.id, 1);
    await expect(business.updateCart(user.id, { items: [{ productId: foreign.warehouse.id, quantity: 1 }] })).rejects.toThrow('当前校区');
    await expect(business.setCartItem(user.id, foreign.warehouse.id, 1)).rejects.toThrow('当前校区');
    await db.product.update({ where: { id: f.catalog.id }, data: { stock: 100 } });
    await expect(business.updateCart(user.id, { items: [{ productId: f.catalog.id, quantity: 1 }] })).rejects.toThrow('渠道');
    await db.cartItem.create({ data: { userId: user.id, productId: foreign.warehouse.id, quantity: 1 } });
    expect((await business.cart(user.id)).items.map(line => line.product.id)).toEqual([f.warehouse.id]);
  });

  it('日夜注册券由同一幂等发券内核发放，礼包列表仅展示本渠道且保留触发类型', async () => {
    const f = await fixture();
    const user = await db.user.create({ data: { campusId: f.campus.id, nickname: '新人礼包渠道验收', phone: '13800009912' } });
    const coupons = [];
    for (const businessType of ['day', 'night']) coupons.push(await db.coupon.create({ data: { campusId: f.campus.id, businessType, name: `${businessType}新人券`, amount: 100, threshold: 0, trigger: 'signup', status: 'active', total: 10 } }));
    const business = new BusinessService(db);
    expect((await business.grantSignupCoupons(user.id, f.campus.id)).granted).toBe(2);
    expect((await business.grantSignupCoupons(user.id, f.campus.id)).granted).toBe(0);
    const day = await business.coupons(user.id, f.campus.id);
    const night = await new NightOrderService(db, { registerNightPaymentHandler() {} } as unknown as PaymentsService).nightCoupons(user.id, f.campus.id);
    expect(day.mine.map(row => row.couponId)).toEqual([coupons[0].id]);
    expect(night.mine.map(row => row.couponId)).toEqual([coupons[1].id]);
    expect(night.mine[0].coupon.trigger).toBe('signup');
  });

  it('用户切换校区后，日夜历史订单客服与福利群仍取原订单校区', async () => {
    const f = await refundFixture(), other = await fixture();
    await db.campus.update({ where: { id: f.campus.id }, data: { servicePhone: '13800009910', serviceQrcode: '/original-support.png', afterSalesGroupQrcode: '/original-group.png', groupQrcodeTip: '原校区福利群' } });
    await db.campus.update({ where: { id: other.campus.id }, data: { servicePhone: '13800009911', afterSalesGroupQrcode: '/wrong-group.png' } });
    // Historical read fixture: this test checks ownership/context, not payment settlement.
    const day = await db.order.create({ data: { campusId: f.campus.id, userId: f.user.id, orderNo: `SUPPORT-${randomUUID()}`, status: 'paid', statusText: '待接单', items: [], address: {}, deliveryMode: 'instant', productAmount: 500, totalQuantity: 1, deliveryThreshold: 0, deliveryFee: 0, discount: 0, payableAmount: 500, estimatedArrival: '', timeline: [] } });
    await db.user.update({ where: { id: f.user.id }, data: { campusId: other.campus.id } });
    const business = new BusinessService(db);
    const dayView = await business.order(f.user.id, day.id);
    const nightView = await f.orders.myOrder(f.user.id, f.order.id);
    for (const view of [dayView, nightView]) expect(view.support).toMatchObject({ phone: '13800009910', qrcode: '/original-support.png', groupQrcode: '/original-group.png', groupTip: '原校区福利群' });
    await expect(business.order('foreign-user', day.id)).rejects.toThrow();
    await expect(f.orders.myOrder('foreign-user', f.order.id)).rejects.toThrow();
  });

  it('夜宵周期限购按商品主档跨价格身份计件，并发待付占额、取消释放且不串白天订单', async () => {
    const f = await refundFixture();
    await db.product.update({ where: { id: f.catalog.id }, data: { purchaseLimit: 'weekly', purchaseLimitQty: 2 } });
    const submit = () => f.orders.submitOrder(f.user.id, { storeId: f.store.id, addressId: f.address.id, items: [{ productId: f.product.id, quantity: 1 }] });
    const results = await Promise.allSettled([submit(), submit()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const winner = results.find(result => result.status === 'fulfilled');
    if (!winner || winner.status !== 'fulfilled') throw new Error('缺少成功订单');
    await f.orders.cancelByUser(f.user.id, winner.value.id);
    const retried = await submit();
    expect(retried.status).toBe('pending-payment');
    // Deadline alone is not release: the closing transaction must first restore resources.
    await db.nightOrder.update({ where: { id: retried.id }, data: { timeoutAt: new Date(Date.now() - 1000), createdAt: new Date('2020-01-01T00:00:00Z') } });
    await expect(submit()).rejects.toThrow('限购数量');
    await f.orders.applyNightOrderPaid(retried.orderNo);
    await expect(submit()).rejects.toThrow('限购数量');
    expect((await db.nightProduct.findUniqueOrThrow({ where: { id: f.product.id } })).stock).toBe(1);
  });

  it('日夜运营内容在后台创建后按渠道展示，旧内容默认白天且拒绝非法渠道', async () => {
    const f = await fixture();
    const admin = new AdminService(db, new BusinessService(db));
    const business = new BusinessService(db);
    const dayBanner = await admin.createBanner({ title: '白天公告图', color: 'green' }, f.staff.id, f.campus.id);
    const nightBanner = await admin.createBanner({ title: '夜宵公告图', color: 'dark', businessType: 'night' }, f.staff.id, f.campus.id);
    const window = { campusId: f.campus.id, startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 60_000).toISOString() };
    await admin.createNotice({ ...window, content: '白天店公告' }, f.staff.id, f.campus.id);
    await admin.createNotice({ ...window, businessType: 'night', content: '夜宵店公告' }, f.staff.id, f.campus.id);
    const nightCategory = await db.category.create({ data: { campusId: f.campus.id, name: `夜首页分类-${Date.now()}` } });
    // IKTZ7J 道哥 2026-11-09：首页日夜同构——夜渠道返回真实推荐（夜主档），
    // 日夜互不混入（替代旧「夜渠道恒空」断言）
    const nightMaster = await db.product.create({ data: { campusId: f.campus.id, categoryId: nightCategory.id, name: '夜主档推荐验收', subtitle: '', price: 800, originalPrice: 800, stock: 9, tag: '', image: '', weight: 0, nightCatalog: true } });
    const dayProduct = await db.product.create({ data: { campusId: f.campus.id, categoryId: f.catalog.categoryId, name: '白天首页商品验收', subtitle: '', price: 700, originalPrice: 700, stock: 20, tag: '', image: '', weight: 0 } });
    const [day, night] = await Promise.all([business.home(f.campus.id), business.home(f.campus.id, 'night')]);
    expect(day.notice).toBe('白天店公告'); expect(night.notice).toBe('夜宵店公告');
    expect(night.hotProducts.map(row => row.id)).toContain(nightMaster.id);
    expect(night.hotProducts.map(row => row.id)).not.toContain(dayProduct.id);
    expect(day.hotProducts.map(row => row.id)).toContain(dayProduct.id);
    expect(day.hotProducts.map(row => row.id)).not.toContain(nightMaster.id);
    expect(day.banners.map(row => row.id)).toEqual([dayBanner.id]);
    expect(night.banners.map(row => row.id)).toEqual([nightBanner.id]);
    // IKTZ7J：夜渠道未配 banner 时回落白天 banner（视觉与白天一致）
    await db.banner.update({ where: { id: nightBanner.id }, data: { status: 'inactive' } });
    expect((await business.home(f.campus.id, 'night')).banners.map(row => row.id)).toEqual([dayBanner.id]);
    expect((await admin.banners(f.campus.id, undefined, undefined, 'night')).map(row => row.id)).toEqual([nightBanner.id]);
    await expect(business.home(f.campus.id, 'invalid')).rejects.toThrow('业务类型不正确');
    await expect(admin.updateBanner(nightBanner.id, { title: '越校区' }, f.staff.id, 'foreign-campus')).rejects.toThrow('Banner 不存在');
  });

  it('白天支付只消费本订单商品数量，保留后加商品，旧购物车写入不能复活已购数量', async () => {
    const f = await fixture();
    await db.campus.update({ where: { id: f.campus.id }, data: { manualClosed: false, closeStart: '00:00', closeEnd: '00:00', deliveryThreshold: 0, deliveryFeeInstant: 0 } });
    const user = await db.user.create({ data: { campusId: f.campus.id, nickname: '支付清车边界验收', phone: '13800009901' } });
    const address = await db.address.create({ data: { userId: user.id, campusId: f.campus.id, campusName: f.campus.name, buildingId: f.building.id, buildingName: f.building.name, floor: 1, room: '101', contactName: '测试', phone: user.phone } });
    const laterProduct = await db.product.create({ data: { campusId: f.campus.id, categoryId: f.catalog.categoryId, name: '后加商品', subtitle: '', price: 700, originalPrice: 700, stock: 20, tag: '', image: '', weight: 0 } });
    const business = new BusinessService(db);
    await db.product.update({ where: { id: f.warehouse.id }, data: { purchaseLimit: 'once', purchaseLimitQty: 2 } });
    await expect(business.setCartItem(user.id, f.warehouse.id, 3)).rejects.toThrow('限购');
    await business.setCartItem(user.id, f.warehouse.id, 1);
    const order = await business.createOrder(user.id, f.campus.id, { addressId: address.id, deliveryMode: 'instant' });
    const beforePayment = await business.updateCart(user.id, { items: [{ productId: f.warehouse.id, quantity: 2 }, { productId: laterProduct.id, quantity: 1 }] });
    await business.pay(user.id, order.id);
    expect(await db.notification.findFirst({ where: { userId: user.id, orderId: order.id, businessType: 'day' } })).toMatchObject({ content: '订单已进入校园仓，仓储人员即将开始拣货。' });
    const afterPayment = await business.cart(user.id);
    expect(afterPayment.totalQuantity).toBe(2);
    expect(afterPayment.items.find(line => line.product.id === f.warehouse.id)?.quantity).toBe(1);
    expect(afterPayment.items.find(line => line.product.id === laterProduct.id)?.quantity).toBe(1);
    await expect(business.updateCart(user.id, { expectedVersion: beforePayment.version, items: [{ productId: f.warehouse.id, quantity: 2 }, { productId: laterProduct.id, quantity: 1 }] })).rejects.toThrow('购物车已变化');
    await business.pay(user.id, order.id);
    expect((await business.cart(user.id)).totalQuantity).toBe(2);
    expect((await db.product.findUniqueOrThrow({ where: { id: f.warehouse.id } })).stock).toBe(99);
  });

  it('售后列表按用户隔离、全额申请排除券和配送费，撤销与审核只有一方成功', async () => {
    const f = await refundFixture();
    await f.orders.acceptOrder(f.staff.id, f.store.id, f.order.id);
    await f.orders.deliverOrder(f.staff.id, f.store.id, f.order.id, { images: ['http://localhost:3150/api/v1/uploads/proof.jpg'] });
    const request = { type: 'missing', description: '收货时发现商品缺失，请核查处理。', images: ['http://localhost:3150/api/v1/uploads/after-sale.jpg'] };
    await expect(f.orders.applyAfterSale(f.user.id, f.order.id, { ...request, productIds: ['foreign-product'] })).rejects.toThrow('不属于本订单');
    await f.orders.applyAfterSale(f.user.id, f.order.id, request);
    const records = await f.orders.myAfterSales(f.user.id, '1', '20');
    expect(records.total).toBe(1);
    expect(records.refundedAmount).toBe(0);
    expect(records.items[0].timeline).toEqual(expect.arrayContaining([expect.objectContaining({ requestedAmount: 400 })]));
    expect((await f.orders.myAfterSales('foreign-user')).total).toBe(0);
    const outcomes = await Promise.allSettled([
      f.orders.withdrawAfterSale(f.user.id, f.order.id),
      f.orders.rejectAfterSale('isolated-admin', f.order.id, '审核已核对'),
    ]);
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const final = await f.orders.myOrder(f.user.id, f.order.id);
    expect(['withdrawn', 'rejected']).toContain(final.afterSaleStatus);
    expect(final.refund).toBeNull();
    expect(f.apply).not.toHaveBeenCalled();
  });

  it('明确拒绝退款保留原订单和资源，同一退款号重试成功', async () => {
    const f = await refundFixture();
    f.apply.mockRejectedValueOnce(new HttpException('微信支付未配置', 501));
    const first = await f.orders.cancelByUser(f.user.id, f.order.id, '取消验收');
    expect(first).toMatchObject({ status: 'pending-accept', refund: { status: 'failed' } });
    expect((await f.resources()).coupon.status).toBe('used');
    expect((await f.resources()).product.stock).toBe(2);
    await f.orders.cancelByUser(f.user.id, f.order.id, '再次提交');
    expect(f.apply.mock.calls[0][3]).toBe(f.apply.mock.calls[1][3]);
    expect((await f.orders.myOrder(f.user.id, f.order.id)).status).toBe('cancelled');
    expect((await f.resources()).product.stock).toBe(3);
  });

  it('网络结果未知不伪成功，重复并发申请只调用一次网关并保持原退款号', async () => {
    const f = await refundFixture();
    f.apply.mockRejectedValue(new WechatRefundOutcomeUnknownError());
    f.query.mockResolvedValue({ status: 'PROCESSING', refundId: 'isolated-refund' });
    const results = await Promise.all([f.orders.cancelByUser(f.user.id, f.order.id, '取消'), f.orders.cancelByUser(f.user.id, f.order.id, '取消')]);
    expect(results.every(r => r.status === 'cancelling')).toBe(true);
    expect(f.apply).toHaveBeenCalledTimes(1);
    expect((await f.resources()).product.stock).toBe(2);
    f.query.mockResolvedValue({ status: 'SUCCESS', refundId: 'isolated-refund' });
    await f.orders.reconcilePendingRefunds();
    expect((await f.resources()).product.stock).toBe(3);
    expect(await db.nightRefund.count({ where: { orderId: f.order.id } })).toBe(1);
  });

  it('退款查单404不当成拒绝；超过保护期后用原单号恢复未发送/断线请求，仍只回库一次', async () => {
    const f = await refundFixture();
    f.apply.mockRejectedValueOnce(new WechatRefundOutcomeUnknownError());
    f.query.mockResolvedValue({ status: 'NOTFOUND' });
    await f.orders.cancelByUser(f.user.id, f.order.id, '取消');
    await f.orders.reconcilePendingRefunds();
    expect((await f.orders.myOrder(f.user.id, f.order.id)).refund?.status).toBe('unknown');
    expect((await f.resources()).product.stock).toBe(2);
    expect(f.apply).toHaveBeenCalledTimes(1);
    await db.nightRefund.update({ where: { orderId: f.order.id }, data: { createdAt: new Date(Date.now() - 120000), leaseUntil: null } });
    await f.orders.reconcilePendingRefunds();
    expect(f.apply).toHaveBeenCalledTimes(2);
    expect(f.apply.mock.calls[0][3]).toBe(f.apply.mock.calls[1][3]);
    expect((await f.resources()).product.stock).toBe(3);
    expect((await f.orders.myOrder(f.user.id, f.order.id)).refund?.status).toBe('succeeded');
  });

  it('未知退款原单号重发遇到本地配置故障仍保持占用，不冒充已明确拒绝', async () => {
    const f = await refundFixture();
    f.apply.mockRejectedValueOnce(new WechatRefundOutcomeUnknownError());
    f.query.mockResolvedValue({ status: 'NOTFOUND' });
    await f.orders.cancelByUser(f.user.id, f.order.id, '取消');
    await db.nightRefund.update({ where: { orderId: f.order.id }, data: { createdAt: new Date(Date.now() - 120000) } });
    f.apply.mockRejectedValue(new HttpException('微信支付未配置', 501));
    await f.orders.reconcilePendingRefunds();
    expect((await f.orders.myOrder(f.user.id, f.order.id)).status).toBe('cancelling');
    expect((await f.resources()).product.stock).toBe(2);
    expect((await f.resources()).coupon.status).toBe('used');
    f.query.mockResolvedValue({ status: 'SUCCESS', refundId: 'isolated-refund' });
    await f.orders.reconcilePendingRefunds();
  });

  it('送达后退款回库先预留历史货值，退款失败释放预留但不改变已售库存', async () => {
    const f = await refundFixture(1500);
    await f.orders.acceptOrder(f.staff.id, f.store.id, f.order.id);
    await f.orders.deliverOrder(f.staff.id, f.store.id, f.order.id, { images: ['http://localhost:3150/uploads/isolated-proof.jpg'] });
    expect((await f.resources()).quota.usableQuota).toBe(500);
    f.apply.mockResolvedValue({ status: 'PROCESSING', refundId: 'isolated-refund' });
    await f.orders.adminRefund('isolated-admin', f.order.id, { restock: true, reason: '送达退货' });
    expect((await f.resources()).quota).toMatchObject({ usableQuota: 0, refundReservedValue: 500 });
    await expect(f.request(1)).rejects.toThrow('额度');
    f.query.mockResolvedValue({ status: 'CLOSED' });
    await f.orders.reconcilePendingRefunds();
    const r = await f.resources();
    expect(r.quota).toMatchObject({ usableQuota: 500, refundReservedValue: 0 });
    expect(r.product.stock).toBe(2);
    expect((await f.orders.myOrder(f.user.id, f.order.id)).status).toBe('completed');
  });

  it('跨期退款冲佣金进入下期待结算，不改已出账批次；商品全退可保留配送费', async () => {
    const f = await refundFixture();
    await f.orders.acceptOrder(f.staff.id, f.store.id, f.order.id);
    await f.orders.deliverOrder(f.staff.id, f.store.id, f.order.id, { images: ['http://localhost:3150/uploads/isolated-proof.jpg'] });
    const batch = await f.orders.settleBatch(f.campus.id);
    expect(batch.commissionTotal).toBe(80);
    expect(batch.deliveryFeeTotal).toBe(200);
    const result = await f.orders.adminRefund('isolated-admin', f.order.id, { restock: true, reason: '商品退回保留配送费', refundDeliveryFee: false });
    expect(result).toMatchObject({ refundStatus: 'succeeded', refundAmount: 400, fullRefund: false });
    const rows = await db.nightCommissionTxn.findMany({ where: { orderId: f.order.id } });
    expect(rows.filter(r => r.settleBatch === batch.batch).reduce((n, r) => n + r.amount, 0)).toBe(280);
    expect(rows.find(r => r.amount < 0)).toMatchObject({ amount: -80, status: 'pending', settleBatch: null });
    expect((await f.resources()).coupon.status).toBe('released');
    expect((await f.resources()).product.stock).toBe(3);
    const next = await f.orders.settleBatch(f.campus.id);
    expect(next.commissionTotal).toBe(-80);
    expect(next.deliveryFeeTotal).toBe(0);
    expect((await f.orders.myOrder(f.user.id, f.order.id)).statusText).toBe('商品已退款，配送费保留');
  });

  it('部分商品退款不回库且金额不越界，恢复进行中订单并按净基数冲佣金', async () => {
    const f = await refundFixture();
    await expect(f.orders.adminRefund('isolated-admin', f.order.id, { productRefund: 401, restock: false, reason: '越界' })).rejects.toThrow('金额');
    await expect(f.orders.adminRefund('isolated-admin', f.order.id, { productRefund: 100, restock: true, reason: '部分回库' })).rejects.toThrow('不能自动回库');
    expect((await f.orders.adminRefund('isolated-admin', f.order.id, { productRefund: 100, restock: false, reason: '部分赔付' })).refundStatus).toBe('succeeded');
    expect((await f.orders.myOrder(f.user.id, f.order.id)).status).toBe('pending-accept');
    expect((await f.resources()).commission._sum.amount).toBe(260);
    expect((await f.resources()).product.stock).toBe(2);
    await f.orders.acceptOrder(f.staff.id, f.store.id, f.order.id);
  });

  it('退押渠道调用不占数据库锁，保留额度立即阻止备货和判责扣除，确认后仅记一次账', async () => {
    const f = await fixture(50000);
    await db.nightDepositTxn.create({
      data: {
        storeId: f.store.id,
        type: 'deposit',
        amount: 50000,
        payOrderNo: randomUUID(),
      },
    });
    let entered!: () => void, release!: () => void;
    const enteredPayment = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const paymentGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const payments = {
      applyWechatRefund: jest.fn().mockImplementation(async () => {
        entered();
        await paymentGate;
        return { refundId: 'test-deposit-refund', status: 'SUCCESS' };
      }),
    } as unknown as PaymentsService;
    const admin = new NightAdminService(db, payments, {} as NightOrderService);
    const refund = admin.refundDeposit('test-admin', f.store.id, {
      requestId: 'deposit-refund-concurrent',
      amount: 50000,
      reason: '退出验收',
    });
    await enteredPayment;
    try {
      expect(await service.summary(f.store.id)).toMatchObject({ deposit: 50000, usedQuota: 50000, depositRefundReservedValue: 50000 });
      await expect(f.request(1)).rejects.toThrow('押金额度不足');
      await expect(admin.deductDeposit('test-admin', f.store.id, { amount: 1, reason: '并发扣除' })).rejects.toThrow('超过押金余额');
    } finally {
      release();
    }
    await refund;
    await admin.refundDeposit('test-admin', f.store.id, { requestId: 'deposit-refund-concurrent', amount: 50000 });
    expect(payments.applyWechatRefund).toHaveBeenCalledTimes(1);
    expect(await service.summary(f.store.id)).toMatchObject({
      deposit: 0,
      usedQuota: 0,
    });
  });

  it('退押PROCESSING保留余额和额度，重复查单成功只落一次退款流水', async () => {
    const f = await fixture(50000);
    await db.nightDepositTxn.create({ data: { storeId: f.store.id, type: 'deposit', amount: 50000, payOrderNo: randomUUID() } });
    const payments = { applyWechatRefund: jest.fn().mockResolvedValue({ status: 'PROCESSING', refundId: 'deposit-processing' }), queryWechatRefund: jest.fn().mockResolvedValue({ status: 'SUCCESS', refundId: 'deposit-processing' }) } as unknown as PaymentsService;
    const admin = new NightAdminService(db, payments, {} as NightOrderService);
    expect(await admin.refundDeposit('test-admin', f.store.id, { requestId: 'deposit-processing', amount: 50000 })).toMatchObject({ refunded: 0, pending: 50000, deposit: 50000 });
    expect(await db.nightDepositTxn.count({ where: { storeId: f.store.id, type: 'refund' } })).toBe(0);
    expect(await service.summary(f.store.id)).toMatchObject({ deposit: 50000, usableQuota: 0 });
    await expect(admin.refundDeposit('test-admin', f.store.id, { requestId: 'deposit-second-request', amount: 1 })).rejects.toThrow('退押处理中');
    await expect(admin.refundDeposit('test-admin', f.store.id, { requestId: 'deposit-processing', amount: 100 })).rejects.toThrow('原申请金额');
    await admin.syncDepositRefund(f.store.id, 'deposit-processing');
    await admin.syncDepositRefund(f.store.id, 'deposit-processing');
    expect(await db.nightDepositTxn.count({ where: { storeId: f.store.id, type: 'refund' } })).toBe(1);
    expect(await service.summary(f.store.id)).toMatchObject({ deposit: 0, usedQuota: 0 });
    expect(await admin.depositRefunds(f.store.id, '1', '1')).toMatchObject({ total: 1, items: [{ refunded: 50000, pending: 0 }] });
  }, 40000);

  it('退押明确失败不记账，同申请重试复用原退款号；缺原缴款和超额请求拒绝', async () => {
    const f = await fixture(50000);
    const payments = { applyWechatRefund: jest.fn().mockRejectedValueOnce(new HttpException('微信支付未配置', 501)).mockResolvedValue({ status: 'SUCCESS', refundId: 'deposit-retry' }) } as unknown as PaymentsService;
    const admin = new NightAdminService(db, payments, {} as NightOrderService);
    await expect(admin.refundDeposit('test-admin', f.store.id, { requestId: 'deposit-invalid', amount: 50001 })).rejects.toThrow('可退押金余额');
    await expect(admin.refundDeposit('test-admin', f.store.id, { requestId: 'deposit-invalid', amount: 50000 })).rejects.toThrow('原缴款');
    await db.nightDepositTxn.create({ data: { storeId: f.store.id, type: 'deposit', amount: 50000, payOrderNo: randomUUID() } });
    expect(await admin.refundDeposit('test-admin', f.store.id, { requestId: 'deposit-failed-retry', amount: 50000 })).toMatchObject({ failed: 50000, deposit: 50000, pending: 0 });
    expect(await service.summary(f.store.id)).toMatchObject({ usableQuota: 50000 });
    expect(await admin.refundDeposit('test-admin', f.store.id, { requestId: 'deposit-failed-retry', amount: 50000 })).toMatchObject({ refunded: 50000, deposit: 0 });
    const mock = payments.applyWechatRefund as jest.Mock;
    expect(mock.mock.calls[0][3]).toBe(mock.mock.calls[1][3]);
    expect(await db.nightDepositTxn.count({ where: { storeId: f.store.id, type: 'refund' } })).toBe(1);
  }, 40000);

  it('退押网络未知及404不释放额度，重放原申请后确认成功；按多笔实缴分配且历史可分页', async () => {
    const f = await fixture(100000);
    for (let i = 0; i < 2; i++) await db.nightDepositTxn.create({ data: { storeId: f.store.id, type: 'deposit', amount: 50000, payOrderNo: randomUUID() } });
    const payments = { applyWechatRefund: jest.fn().mockRejectedValue(new WechatRefundOutcomeUnknownError()), queryWechatRefund: jest.fn().mockResolvedValue({ status: 'NOTFOUND' }) } as unknown as PaymentsService;
    const admin = new NightAdminService(db, payments, {} as NightOrderService);
    expect(await admin.refundDeposit('test-admin', f.store.id, { requestId: 'deposit-unknown-recover', amount: 75000 })).toMatchObject({ pending: 75000, deposit: 100000, allocations: [{ amount: 50000 }, { amount: 25000 }] });
    await admin.syncDepositRefund(f.store.id, 'deposit-unknown-recover');
    expect(await service.summary(f.store.id)).toMatchObject({ depositRefundReservedValue: 75000, usableQuota: 25000 });
    await db.nightDepositRefund.updateMany({ where: { storeId: f.store.id }, data: { createdAt: new Date(Date.now() - 120000), leaseUntil: null } });
    (payments.applyWechatRefund as jest.Mock).mockResolvedValue({ status: 'SUCCESS', refundId: 'deposit-recovered' });
    expect(await admin.syncDepositRefund(f.store.id, 'deposit-unknown-recover')).toMatchObject({ refunded: 75000, pending: 0, deposit: 25000 });
    const mock = payments.applyWechatRefund as jest.Mock;
    // 数据库可按任意顺序返回分配项，每笔原缴款仍须重用自己的渠道退款号。
    for (const original of mock.mock.calls.slice(0, 2)) expect(mock.mock.calls.slice(2).find(call => call[0] === original[0])?.[3]).toBe(original[3]);
    expect(await admin.refundDeposit('test-admin', f.store.id, { requestId: 'deposit-last-quarter', amount: 25000 })).toMatchObject({ refunded: 25000, deposit: 0, allocations: [{ amount: 25000 }] });
    expect(await admin.depositRefunds(f.store.id, '2', '1')).toMatchObject({ total: 2, items: [{ requestId: 'deposit-unknown-recover' }] });
  }, 40000);

  it('店内报损先冻结可售数量且不释放额度，审核通过才确认损耗', async () => {
    const product = (await service.products(staffId))[0];
    const report = await service.createReport(staffId, {
      requestId: 'first-store-loss',
      kind: 'loss',
      reason: '包装破损',
      items: [
        {
          nightProductId: product.id,
          quantity: 3,
          inventoryVersion: product.inventoryVersion,
        },
      ],
    });
    expect((await service.products(staffId))[0]).toMatchObject({
      stock: 15,
      frozenStock: 3,
    });
    expect((await service.summary(storeId)).usedQuota).toBe(9000);
    await service.reviewReport('test-admin', report.id, true, '确认破损');
    expect((await service.products(staffId))[0]).toMatchObject({
      stock: 15,
      frozenStock: 0,
    });
    expect((await service.summary(storeId)).usedQuota).toBe(7500);
  });

  it('校区商品导入复用共享仓，默认下架，重复导入沿用原夜宵商品', async () => {
    const f = await fixture();
    const legacyCategory = await db.category.create({
      data: { campusId: 'campus-official', name: `仓库商品旧分类-${randomUUID()}` },
    });
    const day = await db.product.create({
      data: {
        campusId: f.campus.id,
        categoryId: legacyCategory.id,
        name: '校区自采无条码饼干',
        subtitle: '原味 40g',
        image: '/products/biscuit.png',
        images: ['/products/biscuit-detail.png'],
        description: '本校区编辑的商品介绍',
        retailUnit: '袋',
        wholesaleUnit: '箱',
        unitsPerCase: 24,
        price: 899,
        originalPrice: 1299,
        stock: 37,
        status: 'off-sale',
        procurementMode: 'LOCAL',
        localPurchasePrice: 300,
        featured: true,
        purchaseLimit: 'once',
        tag: '',
        weight: 40,
      },
    });

    const candidates = await service.campusCatalogCandidates(f.campus.id);
    expect(candidates.source).toBe('campus');
    expect(candidates.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: day.id, alreadyAdded: false, availableStock: 37 }),
      expect.objectContaining({ id: f.warehouse.id, alreadyAdded: true }),
    ]));

    const result = await service.importCampusCatalog('test-admin', f.campus.id, [
      day.id,
      f.warehouse.id,
    ]);
    expect(result).toMatchObject({ importedCount: 1, skippedCount: 1 });
    const [id] = result.importedProductIds;
    const [row] = await service.catalog(f.campus.id, undefined, { source: 'campus' });
    expect(row).toMatchObject({
      id,
      source: 'campus',
      warehouseProductId: day.id,
      warehouseAvailable: 37,
      categoryName: legacyCategory.name,
      name: '校区自采无条码饼干',
      subtitle: '原味 40g',
      image: '/products/biscuit.png',
      images: ['/products/biscuit-detail.png'],
      description: '本校区编辑的商品介绍',
      retailUnit: '袋',
      price: 899,
      originalPrice: 0,
      status: 'off-sale',
      featured: false,
      purchaseLimit: 'none',
    });
    expect(row.categoryId).not.toBe(legacyCategory.id);
    expect((await new BusinessService(db).categories(f.campus.id)).map(category => category.name))
      .not.toContain(legacyCategory.name);
    expect((await service.catalog(f.campus.id, undefined, { source: 'manual' })).map(item => item.id))
      .toEqual([f.catalog.id]);
    expect(await service.products(f.staff.id)).toEqual([]);

    const admin = new NightAdminService(db, {} as PaymentsService, {} as NightOrderService);
    await admin.updateCatalogProduct('test-admin', id, { price: 999, status: 'on-sale' });
    expect(await service.importCampusCatalog('test-admin', f.campus.id, [day.id]))
      .toMatchObject({ importedCount: 0, skippedCount: 1 });
    expect(await service.stockPool(f.staff.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ catalogProductId: id, price: 999, warehouseAvailable: 37 }),
    ]));
  });

  it('全量同步覆盖超过100种本校在售实物，并发同步只新增一次且保留旧夜价和库存', async () => {
    const f = await fixture();
    const other = await fixture();
    const base = {
      campusId: f.campus.id, categoryId: f.warehouse.categoryId, name: '待同步饮料',
      subtitle: '', image: '', price: 360, originalPrice: 420, stock: 7, tag: '', weight: 0,
    };
    const goods = Array.from({ length: 105 }, (_, index) => ({
      ...base, id: randomUUID(), name: `待同步饮料-${index}`, stock: index,
    }));
    await db.product.createMany({ data: [
      ...goods,
      { ...base, status: 'off-sale' },
      { ...base, catalogScope: 'org' },
      { ...base, catalogScope: 'platform' },
      { ...base, campusId: other.campus.id, categoryId: other.warehouse.categoryId },
    ] });
    await db.product.update({ where: { id: f.catalog.id }, data: { price: 700, status: 'on-sale' } });
    const sync = () => service.syncOnSaleCampusCatalog('批量同步验收', f.campus.id);
    const runs = await Promise.all([sync(), sync()]);
    expect(runs.map(result => result.importedCount).sort((a, b) => a - b)).toEqual([0, 105]);
    expect(runs.map(result => result.skippedCount).sort((a, b) => a - b)).toEqual([1, 106]);

    const added = await db.product.findMany({
      where: { campusId: f.campus.id, nightImportedFromCampus: true },
    });
    expect(added).toHaveLength(goods.length);
    expect(new Set(added.map(row => row.warehouseProductId))).toEqual(new Set(goods.map(row => row.id)));
    expect(added.every(row => row.nightCatalog && row.status === 'off-sale' && row.price === 360 &&
      row.categoryId === f.warehouse.categoryId && row.stock === 0)).toBe(true);
    expect(await db.product.findUniqueOrThrow({ where: { id: f.catalog.id } }))
      .toMatchObject({ price: 700, status: 'on-sale', warehouseProductId: f.warehouse.id });
    const warehouses = await db.product.findMany({ where: { id: { in: goods.map(row => row.id) } } });
    expect(new Map(warehouses.map(row => [row.id, row.stock]))).toEqual(new Map(goods.map(row => [row.id, row.stock])));
    expect(await db.nightProduct.count({ where: { storeId: f.store.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { campusId: f.campus.id, action: 'night.catalog.import' } })).toBe(105);
  });

  it('夜宵批量上下架只处理选中主档，重试跳过，货架和备货可见性跟随主档', async () => {
    const f = await fixture();
    const admin = new NightAdminService(db, {} as PaymentsService, {} as NightOrderService);
    const users = new NightUserService(db, {} as NightOrderService);
    const base = {
      campusId: f.campus.id, categoryId: f.catalog.categoryId, name: '另一种夜宵',
      subtitle: '', image: '', price: 900, originalPrice: 950, stock: 0, tag: '', weight: 0, nightCatalog: true,
    };
    const second = await db.product.create({ data: { ...base, status: 'off-sale' } });
    const unselected = await db.product.create({ data: base });
    await db.nightProduct.createMany({ data: [
      { storeId: f.store.id, catalogProductId: f.catalog.id, onShelf: true, stock: 3 },
      { storeId: f.store.id, catalogProductId: second.id, onShelf: false, stock: 2 },
    ] });
    const ids = [f.catalog.id, second.id, f.catalog.id];
    const change = (status: 'on-sale' | 'off-sale') => admin.batchCatalogStatus('上下架验收', f.campus.id, ids, status);
    expect(await change('off-sale')).toMatchObject({ updatedCount: 1, skippedCount: 1 });
    expect(await users.storeProducts(f.campus.id, f.store.id)).toHaveLength(0);
    expect((await service.stockPool(f.staff.id)).map(row => row.catalogProductId)).toEqual([unselected.id]);
    expect(await change('on-sale')).toMatchObject({ updatedCount: 2, skippedCount: 0 });
    expect(await change('on-sale')).toMatchObject({ updatedCount: 0, skippedCount: 2 });
    expect(await users.storeProducts(f.campus.id, f.store.id))
      .toMatchObject([{ catalogProductId: f.catalog.id, price: f.catalog.price, stock: 3 }]);
    expect((await service.stockPool(f.staff.id)).find(row => row.catalogProductId === second.id))
      .toMatchObject({ onShelf: false, stock: 2, price: 900 });
    expect(await db.product.findUniqueOrThrow({ where: { id: f.warehouse.id } }))
      .toMatchObject({ stock: f.warehouse.stock, status: 'on-sale', price: f.warehouse.price });
    expect(await db.auditLog.count({ where: { campusId: f.campus.id, operator: '上下架验收' } })).toBe(3);
  });

  it('夜宵批量上架遇到异校主档、白天实物、已删除或零夜价商品时整批保留下架', async () => {
    const f = await fixture();
    const other = await fixture();
    const admin = new NightAdminService(db, {} as PaymentsService, {} as NightOrderService);
    await db.product.update({ where: { id: f.catalog.id }, data: { status: 'off-sale' } });
    const noPrice = await db.product.create({ data: {
      campusId: f.campus.id, categoryId: f.catalog.categoryId, nightCatalog: true, nightImportedFromCampus: true,
      name: '待定价商品', subtitle: '', image: '', price: 0, originalPrice: 0, stock: 0, tag: '', weight: 0, status: 'off-sale',
    } });
    for (const id of [other.catalog.id, f.warehouse.id, randomUUID(), noPrice.id]) {
      await expect(admin.batchCatalogStatus('上架验收', f.campus.id, [f.catalog.id, id], 'on-sale')).rejects.toThrow();
      expect((await db.product.findUniqueOrThrow({ where: { id: f.catalog.id } })).status).toBe('off-sale');
    }
    for (const selection of [[], Array.from({ length: 501 }, () => randomUUID())]) {
      await expect(admin.batchCatalogStatus('上架验收', f.campus.id, selection, 'on-sale')).rejects.toThrow('500');
    }
    expect(await db.auditLog.count({ where: { campusId: f.campus.id, operator: '上架验收' } })).toBe(0);
  });

  it('夜宵批量权限沿用原导入和编辑授权，已有只读菜单及撤销权限的菜单仍只读', async () => {
    const sync = 'POST /admin/night/catalog/sync-on-sale';
    const batch = 'POST /admin/night/catalog/batch-status';
    const add = 'POST /admin/night/catalog/import';
    const edit = 'PATCH /admin/night/catalog/:id';
    const read = 'GET /admin/night/catalog';
    const sql = readFileSync(resolve(__dirname, '../../prisma/migrations/20261130170000_night_catalog_bulk_permissions/migration.sql'), 'utf8');
    const scenarios = [
      { before: [add, edit], after: [add, edit, sync, batch] },
      { before: [add], after: [add, sync] },
      { before: [edit], after: [edit, batch] },
      { before: [read], after: [read] },
      { before: [], after: [] },
    ];
    await db.$transaction(async tx => {
      const menus = await Promise.all(scenarios.map(({ before }) => tx.adminMenu.create({
        data: { code: randomUUID(), name: '批量权限验收', type: 2, perms: before.map(route => ` ${route} `).join(',') },
      })));
      const state = await tx.rbacState.findUniqueOrThrow({ where: { id: 'global' } });
      await tx.$executeRawUnsafe(sql);
      await tx.$executeRawUnsafe(sql);
      for (const [index, menu] of menus.entries()) {
        const row = await tx.adminMenu.findUniqueOrThrow({ where: { id: menu.id } });
        expect(row.perms.split(',').map(route => route.trim()).filter(Boolean).sort()).toEqual([...scenarios[index].after].sort());
      }
      expect((await tx.rbacState.findUniqueOrThrow({ where: { id: state.id } })).version).toBe(state.version + 1);
      await tx.adminMenu.deleteMany({ where: { id: { in: menus.map(row => row.id) } } });
    });
  });

  it('校区商品导入排除异校区和夜宵主档，混入其它商品时整批拒绝', async () => {
    const f = await fixture();
    const other = await fixture();
    const day = await db.product.create({
      data: {
        campusId: f.campus.id,
        categoryId: f.warehouse.categoryId,
        name: '校区导入校验饮料',
        barcode: 'IKYP57-LOCAL',
        subtitle: '',
        image: '',
        price: 500,
        originalPrice: 500,
        stock: 5,
        tag: '',
        weight: 0,
      },
    });
    const candidates = await service.campusCatalogCandidates(f.campus.id, {
      keyword: 'IKYP57-LOCAL',
      categoryId: day.categoryId,
      pageSize: '1',
    });
    expect(candidates).toMatchObject({ total: 1, items: [{ id: day.id }] });
    const all = await service.campusCatalogCandidates(f.campus.id);
    expect(all.items.map(item => item.id)).not.toContain(other.warehouse.id);
    expect(all.items.map(item => item.id)).not.toContain(f.catalog.id);

    await expect(service.importCampusCatalog('test-admin', f.campus.id, [
      day.id,
      other.warehouse.id,
      f.catalog.id,
    ])).rejects.toThrow('包含不属于本校区的可导入商品');
    const after = await service.campusCatalogCandidates(f.campus.id);
    expect(after.items.find(item => item.id === day.id)?.alreadyAdded).toBe(false);
  });

  it('官方导入复用白天实物库存；后续总部到货只增加共享实物行，不误加夜宵副本', async () => {
    const store = await db.nightStore.findUniqueOrThrow({
      where: { id: storeId },
    });
    const officialCampus = await db.campus.upsert({
      where: { id: 'campus-official' },
      update: {},
      create: {
        id: 'campus-official',
        name: '官方库',
        shortName: '官方',
        warehouseName: '资料库',
        status: 'official',
      },
    });
    const category = await db.category.create({
      data: { campusId: officialCampus.id, name: `官方验收-${Date.now()}` },
    });
    const official = await db.product.create({
      data: {
        campusId: officialCampus.id,
        catalogScope: 'platform',
        categoryId: category.id,
        name: '官方验收饼干',
        subtitle: '',
        price: 300,
        originalPrice: 500,
        stock: 0,
        tag: '',
        image: '',
        weight: 0,
        barcode: `BC-${Date.now()}`,
      },
    });
    const localCategory = await db.category.findFirstOrThrow({
      where: { campusId: store.campusId },
    });
    const day = await db.product.create({
      data: {
        campusId: store.campusId,
        categoryId: localCategory.id,
        name: '白天饼干',
        subtitle: '',
        price: 450,
        originalPrice: 500,
        stock: 37,
        tag: '',
        image: '',
        weight: 0,
        barcode: official.barcode,
        sourceProductId: official.id,
      },
    });
    const result = await service.importCatalog('test-admin', store.campusId, [
      official.id,
    ]);
    expect(result.importedCount).toBe(1);
    const catalog = await service.catalog(store.campusId);
    expect(
      catalog.find((p) => p.sourceProductId === official.id),
    ).toMatchObject({
      warehouseProductId: day.id,
      categoryId: day.categoryId,
      warehouseAvailable: 37,
      status: 'off-sale',
    });
    expect(await db.category.count({ where: { campusId: day.campusId, name: category.name } })).toBe(0);
    const admin = new AdminService(db, new BusinessService(db));
    const synced = await admin.pullUpstream(day.id, 'test-admin', day.campusId);
    const syncedCategory = await db.category.findUniqueOrThrow({ where: { id: synced.categoryId } });
    expect(syncedCategory).toMatchObject({ campusId: day.campusId, name: category.name });
    expect(await service.catalog(day.campusId, undefined, { categoryId: syncedCategory.id }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ warehouseProductId: day.id })]));
    expect(
      (await service.importCatalog('test-admin', store.campusId, [official.id]))
        .importedCount,
    ).toBe(0);
    expect(
      (await service.catalog(store.campusId)).find(
        (p) => p.sourceProductId === official.id,
      )?.warehouseAvailable,
    ).toBe(37);
    const batch = await db.restockBatch.create({
      data: {
        name: '共享仓验收',
        startAt: new Date(),
        endAt: new Date(Date.now() + 3600000),
        createdBy: 'test-admin',
      },
    });
    const restock = await db.restockOrder.create({
      data: {
        batchId: batch.id,
        campusId: store.campusId,
        status: 'shipped',
        items: {
          create: { productId: official.id, cases: 2, unitsPerCase: 6 },
        },
      },
    });
    await db.restockShipment.create({
      data: {
        orderId: restock.id,
        batchId: batch.id,
        campusId: store.campusId,
        shippedBy: 'test-admin',
        items: {
          create: {
            productId: official.id,
            cases: 2,
            unitsPerCase: 6,
            costPerCase: 300,
            wholesalePerCase: 500,
          },
        },
      },
    });
    await admin.confirmRestockReceipt(restock.id, 'test-admin', store.campusId);
    expect(
      (await service.catalog(store.campusId)).find(
        (p) => p.sourceProductId === official.id,
      )?.warehouseAvailable,
    ).toBe(49);
    expect(
      (await admin.inventory(store.campusId)).find((p) => p.id === day.id)
        ?.availableStock,
    ).toBe(49);
  });

  it('夜宵导入候选覆盖历史官方行，排除组织行与已导入（IKTVVJ）', async () => {
    const officialCampus = await db.campus.upsert({
      where: { id: 'campus-official' },
      update: {},
      create: {
        id: 'campus-official',
        name: '官方库',
        shortName: '官方',
        warehouseName: '资料库',
        status: 'official',
      },
    });
    const category = await db.category.create({
      data: { campusId: officialCampus.id, name: `官方候选-${Date.now()}` },
    });
    const base = {
      campusId: officialCampus.id,
      categoryId: category.id,
      subtitle: '',
      price: 300,
      originalPrice: 500,
      stock: 0,
      tag: '',
      image: '',
      weight: 0,
    };
    // 历史行：catalogScope 缺省（IKKRMW 字段落地前的存量口径=默认 'campus'）
    const legacy = await db.product.create({
      data: {
        ...base,
        name: `历史候选饼干-${Date.now()}`,
        barcode: `LG-${Date.now()}`,
      },
    });
    officialFixtureIds.push(legacy.id);
    // 组织目录行：落同一伪校区，候选必须排除
    const foreignOfficial = await db.product.create({
      data: {
        ...base,
        catalogScope: 'org',
        organizationId: 'org-candidate-check',
        name: `组织行-${Date.now()}`,
        barcode: `ORG-${Date.now()}`,
      },
    });
    officialFixtureIds.push(foreignOfficial.id);
    const listed = await service.catalogCandidates();
    expect(listed.map((p) => p.name)).toContain(legacy.name);
    expect(listed.some((p) => p.name.startsWith('组织行-'))).toBe(false);
    // IKTWMM：类别服务端真实过滤 + 行带类别名（选择器聚合下拉数据源）
    expect(listed.find((p) => p.id === legacy.id)?.category?.name).toBe(
      category.name,
    );
    // IKTWMM 道哥 2026-11-09：候选行带售价；无 cost.read 剔除成本字段
    expect(
      listed.find((p) => p.id === legacy.id)?.price,
    ).toBe(300);
    const stripped = await service.catalogCandidates(
      undefined,
      undefined,
      undefined,
      false,
    );
    expect(stripped.find((p) => p.id === legacy.id)?.price).toBe(300);
    const strippedRow = stripped.find((p) => p.id === legacy.id);
    expect(strippedRow && 'wholesalePrice' in strippedRow).toBe(false);
    const otherCategory = await db.category.create({
      data: { campusId: officialCampus.id, name: `官方候选乙-${Date.now()}` },
    });
    const other = await db.product.create({
      data: {
        ...base,
        categoryId: otherCategory.id,
        name: `历史候选汽水-${Date.now()}`,
        barcode: `LG2-${Date.now()}`,
      },
    });
    officialFixtureIds.push(other.id);
    expect(
      (await service.catalogCandidates(undefined, undefined, category.id)).map(
        (p) => p.id,
      ),
    ).toContain(legacy.id);
    expect(
      (
        await service.catalogCandidates(undefined, undefined, category.id)
      ).map((p) => p.id),
    ).not.toContain(other.id);
    // 已导入排除：本校区导入后候选不再出现；不带校区上下文仍可见
    const store = await db.nightStore.findUniqueOrThrow({
      where: { id: storeId },
    });
    // 猜中组织商品 ID 也不能绕过候选接口直接导入；混合批次全回滚。
    await expect(service.importCatalog('test-admin', store.campusId, [legacy.id, foreignOfficial.id])).rejects.toThrow('包含无效');
    expect(await db.product.count({ where: { campusId: store.campusId, nightCatalog: true, sourceProductId: legacy.id } })).toBe(0);
    expect(listed.find(p => p.id === legacy.id)?.categoryId).toBe(category.id);
    await service.importCatalog('test-admin', store.campusId, [legacy.id]);
    expect(
      (await service.catalogCandidates(undefined, store.campusId)).map(
        (p) => p.id,
      ),
    ).not.toContain(legacy.id);
    expect(
      (await service.catalogCandidates()).map((p) => p.id),
    ).toContain(legacy.id);
  });

  it('楼长推荐排序（IKTU033）：楼栋行 featured 优先于主档运营推荐位', async () => {
    const store = await db.nightStore.findUniqueOrThrow({
      where: { id: storeId },
    });
    const cat = await db.category.findFirstOrThrow({
      where: { campusId: store.campusId },
    });
    const mk = (name: string) =>
      db.product.create({
        data: {
          campusId: store.campusId,
          categoryId: cat.id,
          name,
          subtitle: '',
          price: 500,
          originalPrice: 500,
          stock: 0,
          nightCatalog: true,
          tag: '',
          image: '',
          weight: 0,
        },
      });
    const mA = await mk('排序商品甲-主档推荐');
    const mB = await mk('排序商品乙-楼长推荐');
    const rowA = await db.nightProduct.create({
      data: { storeId, catalogProductId: mA.id, onShelf: true },
    });
    const rowB = await db.nightProduct.create({
      data: { storeId, catalogProductId: mB.id, onShelf: true },
    });
    // 主档运营推荐位给甲；楼长只推荐乙 → 乙排前（楼栋行优先于主档位）
    await db.product.update({
      where: { id: mA.id },
      data: { featured: true, featuredSort: 1 },
    });
    const rider = new NightRiderService(db, {} as NightOrderService);
    await rider.setProductFeatured(staffId, rowB.id, true, 1);
    const users = new NightUserService(db, {} as NightOrderService);
    const rows = await users.storeProducts(store.campusId, storeId);
    expect(rows.map((r) => r.id).indexOf(rowB.id)).toBeLessThan(
      rows.map((r) => r.id).indexOf(rowA.id),
    );
    expect(
      rows.find((r) => r.id === rowB.id),
    ).toMatchObject({ featured: true, featuredSort: 1 });
    // 取消推荐 → 回落主档位之后
    await rider.setProductFeatured(staffId, rowB.id, false);
    const rowsAfter = await users.storeProducts(store.campusId, storeId);
    expect(rowsAfter.map((r) => r.id).indexOf(rowA.id)).toBeLessThan(
      rowsAfter.map((r) => r.id).indexOf(rowB.id),
    );
  });
});
