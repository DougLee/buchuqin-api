import { randomUUID } from 'node:crypto';
import { AdminController } from '../admin/admin.controller';
import { AdminService } from '../admin/admin.service';
import { RbacService } from '../admin/rbac/rbac.service';
import { AuthRequest } from '../auth/jwt-auth.guard';
import { BusinessService } from '../business/business.service';
import { PrismaService } from '../database/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { NightAdminService } from './night-admin.service';
import { NightAdminController } from './night-admin.controller';
import { NightInventoryService } from './night-inventory.service';
import { NightOrderService } from './night-order.service';

const integration =
  process.env.NIGHT_STOCK_INTEGRATION === '1' ? describe : describe.skip;
integration('白天与夜店负责人（独立 PostgreSQL）', () => {
  const db = new PrismaService();
  const admin = new AdminService(db, new BusinessService(db));
  const rbac = new RbacService(db);
  const controller = new AdminController(admin, rbac);
  const night = new NightAdminService(
    db,
    {} as PaymentsService,
    {} as NightOrderService,
  );
  const staffData = () => ({
    staffNo: randomUUID(),
    name: '楼长',
    role: 'building-manager',
  });

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL || '');
    if (
      !url.pathname.endsWith('_spec') ||
      !url.searchParams.get('schema')?.startsWith('night_stock_')
    )
      throw Error('仅允许独立测试schema');
  });
  afterAll(() => db.$disconnect());

  async function fixture() {
    const org = await db.organization.create({
      data: { name: randomUUID(), nightEnabled: true },
    });
    const campus = await db.campus.create({
      data: {
        name: randomUUID(),
        shortName: '校区',
        warehouseName: '仓',
        organizationId: org.id,
        nightEnabled: true,
      },
    });
    const building = await db.building.create({
      data: { campusId: campus.id, name: 'A座' },
    });
    const store = await night.createStore('operator', {
      campusId: campus.id,
      buildingId: building.id,
      commissionRate: 0,
    });
    return { campus, building, store };
  }

  it('同一楼栋由白天和夜店两名楼长分别负责，并发写入时白天只录入一名正式楼长', async () => {
    const { campus, building, store } = await fixture();
    const attempts = await Promise.allSettled(
      [1, 2].map(() =>
        admin.createStaff(
          { ...staffData(), buildingId: building.id },
          'operator',
          campus.id,
        ),
      ),
    );
    expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.filter((a) => a.status === 'rejected')).toHaveLength(1);
    const nightStaff = await admin.createStaff(
      { ...staffData(), dayDuty: false, nightStoreId: store.id },
      'operator',
      campus.id,
    );
    expect(nightStaff).toMatchObject({
      buildingId: null,
      dayDuty: false,
      dutyReviewPending: false,
    });
    expect(
      (await admin.staff(campus.id, undefined, undefined, 'night')).map(
        (s) => s.id,
      ),
    ).toEqual([nightStaff.id]);
    expect(
      await admin.staff(campus.id, undefined, undefined, 'day'),
    ).toHaveLength(1);
    const intern = await admin.createStaff(
      {
        ...staffData(),
        role: 'intern-building-manager',
        buildingId: building.id,
      },
      'operator',
      campus.id,
    );
    const [dayStaff] = await admin.staff(campus.id, undefined, undefined, 'day');
    expect(await admin.buildings(campus.id)).toMatchObject([
      { id: building.id, dayManager: { id: dayStaff.id, name: dayStaff.name } },
    ]);
    await admin.deleteStaff(dayStaff.id, 'operator', campus.id);
    expect(await admin.buildings(campus.id)).toMatchObject([
      { id: building.id, dayManager: null, staffName: intern.name },
    ]);
    await expect(
      night.updateStore('operator', store.id, { managerStaffId: intern.id }),
    ).rejects.toThrow('正式楼长');
    await expect(
      admin.createStaff(
        { ...staffData(), dayDuty: false, nightStoreId: store.id },
        'operator',
        campus.id,
      ),
    ).rejects.toThrow('已有负责人');
    expect(await db.staff.count({ where: { campusId: campus.id } })).toBe(3);
  });

  it('员工页与门店页同时指派同一家空店，只有先完成的指派生效', async () => {
    const { campus, building, store } = await fixture();
    const secondBuilding = await db.building.create({
      data: { name: 'B座', campusId: campus.id },
    });
    const secondStore = await night.createStore('operator', { buildingId: secondBuilding.id, commissionRate: 0 });
    const first = await admin.createStaff({ ...staffData(), buildingId: building.id }, 'operator', campus.id);
    const second = await admin.createStaff({ ...staffData(), dayDuty: false, nightStoreId: secondStore.id }, 'operator', campus.id);
    await night.updateStore('operator', secondStore.id, { managerStaffId: null });
    const results = await Promise.allSettled([
      admin.updateStaff(first.id, { nightStoreId: store.id, expectedNightStoreId: null }, 'operator', campus.id),
      night.updateStore('operator', store.id, { managerStaffId: second.id, expectedManagerStaffId: null }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const owner = results[0].status === 'fulfilled' ? first : second;
    expect(await db.nightStore.findUniqueOrThrow({ where: { id: store.id } }))
      .toMatchObject({ managerStaffId: owner.id });
    expect((await admin.staff(campus.id, undefined, undefined, owner.dayDuty ? 'both' : 'night'))
      .filter(row => row.nightStores.length).map(row => row.id))
      .toEqual([owner.id]);
  });

  it('两个交接入口核对微信押金，未定保留、成功只入账一次，已终结可交接', async () => {
    const { campus, building, store } = await fixture();
    const staff = await admin.createStaff({ ...staffData(), buildingId: building.id, nightStoreId: store.id }, 'operator', campus.id);
    const payments = {
      registerNightPaymentHandler() {},
      nightTradeState: jest.fn(),
      closeWechatOrder: jest.fn(),
    };
    const orders = new NightOrderService(db, payments as unknown as PaymentsService);
    const employeeAdmin = new AdminService(db, new BusinessService(db), undefined, undefined, undefined, undefined, rbac, orders);
    const shopAdmin = new NightAdminService(db, payments as unknown as PaymentsService, orders);
    const releaseViaStaff = () => employeeAdmin.updateStaff(staff.id,
      { nightStoreId: null, expectedNightStoreId: store.id }, 'operator', campus.id);
    const releaseViaStore = () => shopAdmin.updateStore('operator', store.id,
      { managerStaffId: null, expectedManagerStaffId: staff.id });
    const payment = await db.nightDepositOrder.create({
      data: { storeId: store.id, outTradeNo: randomUUID(), amount: 100, targetTier: 100, payMerchantId: 'test-merchant', status: 'closed' },
    });
    payments.nightTradeState.mockResolvedValue({ tradeState: 'USERPAYING' });
    await expect(releaseViaStaff()).rejects.toThrow('押金单');
    expect(payments.nightTradeState).toHaveBeenCalledWith(payment.outTradeNo, campus.id, 'test-merchant');
    payments.nightTradeState.mockRejectedValueOnce(new Error('微信查询超时'));
    await expect(releaseViaStore()).rejects.toThrow('押金单');
    expect(payments.closeWechatOrder).not.toHaveBeenCalled();
    payments.nightTradeState.mockResolvedValue({ tradeState: 'SUCCESS', transactionId: 'original-payment' });
    await expect(releaseViaStore()).rejects.toThrow('结清押金');
    await orders.depositPayStatus(store.id, campus.id, payment.outTradeNo);
    expect(await db.nightDepositTxn.count({ where: { storeId: store.id, payOrderNo: payment.outTradeNo } })).toBe(1);
    expect((await db.nightStore.findUniqueOrThrow({ where: { id: store.id } })).deposit).toBe(100);
    await db.nightStore.update({ where: { id: store.id }, data: { deposit: 0 } });
    const expired = await db.nightDepositOrder.create({
      data: { storeId: store.id, outTradeNo: randomUUID(), amount: 100, targetTier: 100, payMerchantId: 'test-merchant',
        createdAt: new Date(Date.now() - 86_400_000), status: 'closed' },
    });
    payments.nightTradeState.mockResolvedValueOnce({ tradeState: 'NOTPAY' }).mockResolvedValueOnce({ tradeState: 'CLOSED' });
    await releaseViaStaff();
    expect(payments.closeWechatOrder).toHaveBeenCalledWith({ campusId: campus.id, orderNo: expired.outTradeNo }, 'test-merchant');
    expect((await db.nightDepositOrder.findUniqueOrThrow({ where: { id: expired.id } })).status).toBe('gateway-closed');
    expect((await db.nightStore.findUniqueOrThrow({ where: { id: store.id } })).managerStaffId).toBeNull();
  });

  it('微信无订单时只释放原商户已确认且超过支付窗口的单据', async () => {
    const { campus, building, store } = await fixture();
    const staff = await admin.createStaff({ ...staffData(), buildingId: building.id, nightStoreId: store.id }, 'operator', campus.id);
    const gateway = { registerNightPaymentHandler() {}, nightTradeState: jest.fn().mockResolvedValue({ tradeState: 'NOTFOUND' }) };
    const orders = new NightOrderService(db, gateway as unknown as PaymentsService);
    const scoped = new NightAdminService(db, gateway as unknown as PaymentsService, orders);
    const release = () => scoped.updateStore('operator', store.id, { managerStaffId: null, expectedManagerStaffId: staff.id });
    const payment = await db.nightDepositOrder.create({
      data: { storeId: store.id, outTradeNo: randomUUID(), amount: 100, targetTier: 100, payMerchantId: 'test-merchant' },
    });
    await expect(release()).rejects.toThrow('押金单');
    await db.nightDepositOrder.update({ where: { id: payment.id }, data: { createdAt: new Date(Date.now() - 86_400_000), payMerchantId: null } });
    await expect(release()).rejects.toThrow('押金单');
    await db.nightDepositOrder.update({ where: { id: payment.id }, data: { payMerchantId: 'test-merchant' } });
    await release();
    expect((await db.nightDepositOrder.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('gateway-closed');
    await expect(orders.applyNightDepositPaid(payment.outTradeNo, 'conflicting-notice')).rejects.toThrow('终态冲突');
    expect((await db.nightStore.findUniqueOrThrow({ where: { id: store.id } })).deposit).toBe(0);
  });

  it('已完成订单仍有售后或未确定退款时保留原负责人', async () => {
    const { campus, building, store } = await fixture();
    const staff = await admin.createStaff({ ...staffData(), buildingId: building.id, nightStoreId: store.id }, 'operator', campus.id);
    const user = await db.user.create({ data: { campusId: campus.id, nickname: '验收', phone: randomUUID() } });
    const order = await db.nightOrder.create({ data: {
      orderNo: randomUUID(), storeId: store.id, managerStaffId: staff.id, userId: user.id, businessDate: '2026-11-30',
      status: 'completed', statusText: '已完成', items: [], address: {}, timeline: [], productAmount: 100, payableAmount: 100, commissionRate: 0,
      afterSaleStatus: 'requested',
    } });
    const release = () => night.updateStore('operator', store.id, { managerStaffId: null, expectedManagerStaffId: staff.id });
    await expect(release()).rejects.toThrow('订单售后');
    await db.nightOrder.update({ where: { id: order.id }, data: { afterSaleStatus: null } });
    await db.nightRefund.create({ data: {
      orderId: order.id, storeId: store.id, outRefundNo: randomUUID(), kind: 'admin', status: 'unknown', originalStatus: 'completed',
      productAmount: 100, deliveryFeeAmount: 0, totalAmount: 100, restock: false, fullProductRefund: true, reason: '验收', operatorId: 'operator',
    } });
    await expect(release()).rejects.toThrow('订单售后');
    await db.nightRefund.update({ where: { orderId: order.id }, data: { status: 'failed' } });
    await release();
  });

  it('两个入口共享约束，交接后专职楼长进入待分配，过期页面不能覆盖当前负责人', async () => {
    const { campus, building, store } = await fixture();
    const dayStaff = await admin.createStaff(
      { ...staffData(), buildingId: building.id },
      'operator',
      campus.id,
    );
    const former = await admin.createStaff(
      { ...staffData(), dayDuty: false, nightStoreId: store.id },
      'operator',
      campus.id,
    );
    const payment = await db.nightDepositOrder.create({
      data: {
        storeId: store.id,
        outTradeNo: randomUUID(),
        amount: 100,
        targetTier: 100,
      },
    });
    await expect(
      night.updateStore('operator', store.id, { managerStaffId: dayStaff.id }),
    ).rejects.toThrow('押金单');
    await db.nightDepositOrder.update({
      where: { id: payment.id },
      data: { status: 'closed' },
    });
    await expect(
      night.updateStore('operator', store.id, { managerStaffId: dayStaff.id }),
    ).rejects.toThrow('押金单');
    await db.nightDepositOrder.update({
      where: { id: payment.id },
      data: { status: 'paid' },
    });
    await db.nightStore.update({
      where: { id: store.id },
      data: { deposit: 100 },
    });
    await expect(
      night.updateStore('operator', store.id, { managerStaffId: dayStaff.id }),
    ).rejects.toThrow('结清押金');
    await expect(
      admin.deleteStaff(former.id, 'operator', campus.id),
    ).rejects.toThrow('清算');
    await expect(
      admin.updateStaff(
        former.id,
        { role: 'fulltime-rider' },
        'operator',
        campus.id,
      ),
    ).rejects.toThrow('交接夜店');
    await db.nightStore.update({
      where: { id: store.id },
      data: { deposit: 0 },
    });
    await night.updateStore('operator', store.id, {
      managerStaffId: dayStaff.id,
      expectedManagerStaffId: former.id,
    });
    await expect(
      night.updateStore('operator', store.id, {
        managerStaffId: null,
        expectedManagerStaffId: former.id,
      }),
    ).rejects.toThrow('请刷新');
    await expect(
      admin.updateStaff(
        former.id,
        { nightStoreId: null, expectedNightStoreId: store.id },
        'operator',
        campus.id,
      ),
    ).rejects.toThrow('请刷新');
    await expect(
      admin.updateStaff(former.id, { name: '待分配' }, 'operator', campus.id),
    ).resolves.toMatchObject({ dayDuty: false, buildingId: null });
    const both = await admin.staff(campus.id, undefined, undefined, 'both');
    expect(both).toHaveLength(1);
    expect(both[0]).toMatchObject({
      id: dayStaff.id,
      dutyReviewPending: false,
      nightStores: [{ id: store.id, building: { name: building.name } }],
    });
    const otherBuilding = await db.building.create({
      data: { name: 'B座', campusId: campus.id },
    });
    await expect(
      night.createStore('operator', {
        buildingId: otherBuilding.id,
        managerStaffId: dayStaff.id,
        commissionRate: 0,
      }),
    ).rejects.toThrow('已绑定其他夜店');
    expect(
      await db.nightStore.count({ where: { buildingId: otherBuilding.id } }),
    ).toBe(0);
  });

  it('待核对兼任可确认；普通资料保存不会提前清除，确认不影响实际绑定', async () => {
    const { campus, building, store } = await fixture();
    const staff = await admin.createStaff(
      { ...staffData(), buildingId: building.id, nightStoreId: store.id },
      'operator',
      campus.id,
    );
    await db.staff.update({
      where: { id: staff.id },
      data: { dutyReviewPending: true },
    });
    await admin.updateStaff(
      staff.id,
      { phone: '13800000000' },
      'operator',
      campus.id,
    );
    expect(
      (
        await admin.staff(campus.id, undefined, undefined, 'both', 'pending')
      ).map((s) => s.id),
    ).toEqual([staff.id]);
    await admin.updateStaff(
      staff.id,
      { confirmDuties: true, expectedDayBuildingId: building.id, expectedDayDuty: true, expectedNightStoreId: store.id },
      'operator',
      campus.id,
    );
    expect(
      await admin.staff(campus.id, undefined, undefined, undefined, 'pending'),
    ).toHaveLength(0);
    expect(
      await db.nightStore.findUniqueOrThrow({ where: { id: store.id } }),
    ).toMatchObject({ managerStaffId: staff.id });
  });

  it('日夜分工同时改为同栋即完成核对，旧页面不能覆盖已变化的楼栋、职责或门店', async () => {
    const { campus, building, store } = await fixture();
    const staff = await admin.createStaff(
      { ...staffData(), buildingId: building.id, nightStoreId: store.id }, 'operator', campus.id,
    );
    await db.staff.update({ where: { id: staff.id }, data: { dutyReviewPending: true } });
    const replacement = await db.building.create({ data: { campusId: campus.id, name: 'B座' } });
    const replacementStore = await night.createStore('operator', { buildingId: replacement.id, commissionRate: 0 });
    const stale = {
      confirmDuties: true, expectedDayBuildingId: building.id,
      expectedDayDuty: true, expectedNightStoreId: store.id,
    };
    await expect(admin.updateStaff(staff.id, { buildingId: replacement.id }, 'operator', campus.id))
      .rejects.toThrow('楼栋一致');
    expect(await admin.updateStaff(staff.id, { buildingId: replacement.id, nightStoreId: replacementStore.id }, 'operator', campus.id))
      .toMatchObject({ dutyReviewPending: false, buildingId: replacement.id });
    await expect(admin.updateStaff(staff.id, stale, 'operator', campus.id)).rejects.toThrow('重新核对');
    await admin.updateStaff(staff.id, { dayDuty: false }, 'operator', campus.id);
    await expect(admin.updateStaff(staff.id, { ...stale, expectedDayBuildingId: null }, 'operator', campus.id))
      .rejects.toThrow('重新核对');
    await expect(admin.updateStaff(staff.id, {
      dayDuty: true, buildingId: replacement.id, expectedDayDuty: false, expectedDayBuildingId: null, expectedNightStoreId: store.id,
    }, 'operator', campus.id)).rejects.toThrow('请刷新');
    expect(await db.staff.findUniqueOrThrow({ where: { id: staff.id } })).toMatchObject({ dayDuty: false, buildingId: null });
  });

  it('跨栋兼任在人员与门店入口都被拒绝，历史跨栋可保留资料并调整为同栋', async () => {
    const { campus, building, store } = await fixture();
    const other = await db.building.create({ data: { campusId: campus.id, name: 'B座' } });
    const profile = staffData();
    await expect(admin.createStaff({ ...profile, buildingId: other.id, nightStoreId: store.id }, 'operator', campus.id))
      .rejects.toThrow('楼栋一致');
    expect(await db.staff.count({ where: { staffNo: profile.staffNo } })).toBe(0);
    const staff = await admin.createStaff({ ...profile, buildingId: other.id }, 'operator', campus.id);
    await expect(admin.updateStaff(staff.id, { nightStoreId: store.id }, 'operator', campus.id)).rejects.toThrow('楼栋一致');
    await expect(night.updateStore('operator', store.id, { managerStaffId: staff.id })).rejects.toThrow('楼栋一致');
    const third = await db.building.create({ data: { campusId: campus.id, name: 'C座' } });
    await expect(night.createStore('operator', { buildingId: third.id, commissionRate: 0, managerStaffId: staff.id }))
      .rejects.toThrow('楼栋一致');
    expect(await db.nightStore.count({ where: { buildingId: third.id } })).toBe(0);

    await db.nightStore.update({ where: { id: store.id }, data: { managerStaffId: staff.id } });
    await db.staff.update({ where: { id: staff.id }, data: { dutyReviewPending: true } });
    const expected = { expectedDayDuty: true, expectedDayBuildingId: other.id, expectedNightStoreId: store.id };
    await expect(admin.updateStaff(staff.id, { name: '历史楼长', buildingId: other.id, nightStoreId: store.id }, 'operator', campus.id))
      .resolves.toMatchObject({ name: '历史楼长', buildingId: other.id, dutyReviewPending: true });
    await expect(admin.updateStaff(staff.id, { confirmDuties: true, ...expected }, 'operator', campus.id)).rejects.toThrow('楼栋一致');
    await expect(night.updateStore('operator', store.id, { managerStaffId: staff.id, commissionRate: 2 })).resolves.toMatchObject({ managerStaffId: staff.id });
    await expect(admin.updateStaff(staff.id, { buildingId: building.id, ...expected }, 'operator', campus.id))
      .resolves.toMatchObject({ buildingId: building.id, dutyReviewPending: false });
    expect(await db.nightStore.findUniqueOrThrow({ where: { id: store.id } })).toMatchObject({ managerStaffId: staff.id });
  });

  it('白天订单未完禁止撤出负责楼栋，完结后可改仅夜；错误校区店铺导致整次员工修改回滚', async () => {
    const { campus, building, store } = await fixture();
    const other = await fixture();
    const staff = await admin.createStaff(
      { ...staffData(), buildingId: building.id, nightStoreId: store.id },
      'operator',
      campus.id,
    );
    const user = await db.user.create({
      data: { campusId: campus.id, nickname: '顾客', phone: randomUUID() },
    });
    const order = await db.order.create({
      data: {
        campusId: campus.id,
        userId: user.id,
        orderNo: randomUUID(),
        status: 'first-mile',
        statusText: '配送中',
        address: { buildingName: building.name },
        deliveryMode: 'instant',
        items: [],
        productAmount: 1,
        totalQuantity: 1,
        deliveryThreshold: 0,
        deliveryFee: 0,
        discount: 0,
        payableAmount: 1,
        estimatedArrival: '',
        timeline: [],
      },
    });
    await expect(
      admin.updateStaff(staff.id, { dayDuty: false }, 'operator', campus.id),
    ).rejects.toThrow('白天订单');
    await db.order.update({
      where: { id: order.id },
      data: { status: 'completed' },
    });
    await expect(
      admin.updateStaff(
        staff.id,
        { dayDuty: false, nightStoreId: other.store.id },
        'operator',
        campus.id,
      ),
    ).rejects.toThrow('本校区无此夜店');
    expect(
      await db.staff.findUniqueOrThrow({ where: { id: staff.id } }),
    ).toMatchObject({ dayDuty: true, buildingId: building.id });
    expect(
      await db.nightStore.findUniqueOrThrow({ where: { id: store.id } }),
    ).toMatchObject({ managerStaffId: staff.id });
    await expect(
      admin.updateStaff(staff.id, { dayDuty: false }, 'operator', campus.id),
    ).resolves.toMatchObject({ dayDuty: false, buildingId: null });
    await expect(
      admin.updateStaff(
        staff.id,
        { campusId: other.campus.id },
        'operator',
        campus.id,
      ),
    ).rejects.toThrow('原校区夜店');
  });

  it('员工写权限不能代替夜店写权限，校区级夜店写权限不能被平台员工写权限放大', async () => {
    const { campus, building, store } = await fixture();
    const other = await fixture();
    const staff = await admin.createStaff(
      { ...staffData(), buildingId: building.id },
      'operator',
      campus.id,
    );
    const req = {
      user: { id: 'operator' },
      query: {},
      rbac: {
        super: false,
        platform: true,
        campusId: other.campus.id,
        campuses: [other.campus.id],
        patterns: new Set<string>(),
        platformPatterns: new Set<string>(),
      },
    };
    await expect(
      controller.updateStaff(req as unknown as AuthRequest, staff.id, {
        nightStoreId: store.id,
      }),
    ).rejects.toThrow('无该操作权限');
    req.rbac.patterns.add('PATCH /admin/night/stores/:id');
    await expect(
      controller.updateStaff(req as unknown as AuthRequest, staff.id, {
        nightStoreId: store.id,
      }),
    ).rejects.toThrow('员工不存在');
    await expect(
      controller.updateStaff(req as unknown as AuthRequest, staff.id, {
        campusId: campus.id,
        nightStoreId: store.id,
      }),
    ).rejects.toThrow('无该校区夜店负责人管理权限');
    expect(
      await db.nightStore.findUniqueOrThrow({ where: { id: store.id } }),
    ).toMatchObject({ managerStaffId: null });

    const storeController = new NightAdminController(night, rbac, new NightInventoryService(db));
    req.rbac.platform = false;
    req.rbac.campuses.push(campus.id);
    await expect(storeController.updateStore(req as unknown as AuthRequest, store.id, { managerStaffId: staff.id }))
      .rejects.toThrow('无该校区夜店负责人管理权限');
    req.rbac.campusId = campus.id;
    await expect(storeController.updateStore(req as unknown as AuthRequest, store.id, { managerStaffId: staff.id }))
      .resolves.toMatchObject({ data: { managerStaffId: staff.id } });
  });
});
