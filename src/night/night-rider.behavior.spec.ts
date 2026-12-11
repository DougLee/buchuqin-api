import { NightRiderService } from './night-rider.service';
import { NightOrderService } from './night-order.service';
import { PrismaService } from '../database/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { validateSync } from 'class-validator';
import { NightDeliveryThresholdDto } from './night.dto';

describe('配送端夜宵经营边界（内存测试，不连接数据库）', () => {
  const campus = {
    id: 'campus',
    organizationId: 'org',
    name: '测试校区',
    closeStart: '00:00',
    closeEnd: '00:00',
    manualClosed: false,
    nightEnabled: true,
    nightStartAt: '23:00',
    nightEndAt: '02:00',
  };
  const staff = {
    id: 'staff',
    campusId: 'campus',
    role: 'building-manager',
    campus,
  };
  const store = {
    id: 'store',
    status: 'closed',
    campusId: 'campus',
    managerStaffId: 'staff',
    buildingId: 'building-a',
    deposit: 50000,
    campus,
  };
  const mocked = () => {
    const db = {
      organization: { findUnique: jest.fn().mockResolvedValue({ nightEnabled: true, status: 'active' }) },
      campus: { findUnique: jest.fn().mockResolvedValue(campus) },
      nightOpeningRequest: { findFirst: jest.fn().mockResolvedValue(null) },
      staff: { findUnique: jest.fn().mockResolvedValue(staff) },
      nightStore: {
        findFirst: jest.fn().mockResolvedValue(store),
        findUnique: jest.fn().mockResolvedValue(store),
      },
      nightProduct: {
        findMany: jest.fn(),
        update: jest.fn(),
        upsert: jest.fn(),
      },
      product: { findMany: jest.fn().mockResolvedValue([{ id: 'a' }]) },
      nightStockOrder: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      },
      $queryRaw: jest.fn(),
      $transaction: jest.fn(),
    };
    db.$transaction.mockImplementation((work) => work(db));
    return db;
  };
  afterEach(() => jest.useRealTimers());

  it('正式楼长只修改仍由本人负责的同校区门店所属楼栋', async () => {
    const base = mocked();
    const db = { ...base,
      building: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ nightDeliveryThreshold: 1050 }),
        update: jest.fn().mockResolvedValue({ nightDeliveryThreshold: 0 }),
      },
      auditLog: { create: jest.fn() },
    };
    db.$transaction.mockImplementation(work => work(db));
    const service = new NightRiderService(db as unknown as PrismaService, {} as NightOrderService);
    await expect(service.setDeliveryThreshold('staff', 'other-campus', 'store', 0)).rejects.toThrow('本校区');
    await expect(service.setDeliveryThreshold('former-manager', 'campus', 'store', 0)).rejects.toThrow('经营资格已变化');
    expect(db.building.update).not.toHaveBeenCalled();
    await expect(service.setDeliveryThreshold('staff', 'campus', 'store', 0)).resolves.toEqual({ nightDeliveryThreshold: 0 });
    expect(db.building.update).toHaveBeenCalledWith({
      where: { id: 'building-a', campusId: 'campus' }, select: { nightDeliveryThreshold: true }, data: { nightDeliveryThreshold: 0 },
    });
    expect(db.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      operator: 'staff', entityId: 'store', before: { nightDeliveryThreshold: 1050 }, after: { nightDeliveryThreshold: 0 },
    }) });
  });

  it('楼长起送价请求只接受数据库范围内的非负整数分', () => {
    for (const amount of [0, 1088, 2_147_483_647])
      expect(validateSync(Object.assign(new NightDeliveryThresholdDto(), { nightDeliveryThreshold: amount }))).toHaveLength(0);
    for (const amount of [-1, 1.5, null, '100', 2_147_483_648])
      expect(validateSync(Object.assign(new NightDeliveryThresholdDto(), { nightDeliveryThreshold: amount }))).not.toHaveLength(0);
  });

  it('押金档位由服务端校验，选择1500元档只收当前余额到目标档的差额', async () => {
    const db = {
      campus: {
        findUnique: jest.fn().mockResolvedValue({ nightEnabled: true, organizationId: 'org' }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ nightDeposit: 50000 }),
      },
      organization: { findUnique: jest.fn().mockResolvedValue({ nightEnabled: true, status: 'active' }) },
      nightStore: { findUnique: jest.fn().mockResolvedValue(store) },
      $queryRaw: jest.fn(),
      $transaction: jest.fn(),
      nightDepositRefund: { count: jest.fn().mockResolvedValue(0) },
      nightDepositOrder: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn(),
        create: jest
          .fn()
          .mockImplementation(({ data }) => ({ ...data, id: 'intent', createdAt: new Date() })),
      },
    };
    db.$transaction.mockImplementation(work => work(db));
    const payments = {
      registerNightPaymentHandler: jest.fn(),
      nightPrepay: jest.fn().mockResolvedValue({}),
      nightDepositRoute: jest.fn().mockResolvedValue({ payMerchantId: 'merchant', payAppId: 'delivery-app' }),
    };
    const service = new NightOrderService(
      db as unknown as PrismaService,
      payments as unknown as PaymentsService,
    );
    const result = await service.initiateDepositPay(
      'store',
      'campus',
      'openid',
      'delivery-app',
      150000,
    );
    expect(result.amount).toBe(100000);
    expect(payments.nightPrepay.mock.calls[0][0].payerAppId).toBe(
      'delivery-app',
    );
    await expect(
      service.initiateDepositPay(
        'store',
        'campus',
        'openid',
        'delivery-app',
        70000,
      ),
    ).rejects.toThrow('请选择有效的押金档位');
    expect(payments.nightPrepay).toHaveBeenCalledTimes(1);
  });

  it('交接先取得门店锁时，旧楼长不能通过配送端发起押金缴纳', async () => {
    const db = mocked();
    Object.assign(db.staff, { findUniqueOrThrow: jest.fn().mockResolvedValue({ openid: 'payer' }) });
    db.nightStore.findUnique.mockResolvedValue({ ...store, managerStaffId: 'successor' });
    const payments = { registerNightPaymentHandler: jest.fn(), nightPrepay: jest.fn() };
    const orders = new NightOrderService(db as unknown as PrismaService, payments as unknown as PaymentsService);
    const rider = new NightRiderService(db as unknown as PrismaService, orders);
    await expect(rider.initiateDepositPay(staff.id, 100000)).rejects.toThrow('经营资格已变化');
    expect(db.$queryRaw).toHaveBeenCalled();
    expect(payments.nightPrepay).not.toHaveBeenCalled();
  });

  it('白天、夜宵和空档状态互斥，跨午夜夜宵正常展示', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-06T16:30:00Z'));
    const db = mocked();
    const service = new NightRiderService(
      db as unknown as PrismaService,
      {} as NightOrderService,
    );
    expect((await service.businessContext('staff')).mode).toBe('day');
    db.nightStore.findFirst.mockResolvedValue({ ...store, status: 'open' });
    db.staff.findUnique.mockResolvedValue({
      ...staff,
      campus: { ...campus, manualClosed: true },
    });
    expect((await service.businessContext('staff')).mode).toBe('night');
    jest.setSystemTime(new Date('2026-11-06T12:00:00Z'));
    expect((await service.businessContext('staff')).mode).toBe('rest');
  });

  it('仅负责夜店的正式楼长打烊时也直接进入夜宵工作台，解除指派后失去经营资格', async () => {
    const db = mocked();
    db.staff.findUnique.mockResolvedValue({ ...staff, dayDuty: false });
    const service = new NightRiderService(db as unknown as PrismaService, {} as NightOrderService);
    expect(await service.businessContext('staff')).toMatchObject({
      mode: 'night', dayDuty: false, canManageNightStore: true, canSwitchWorkspace: false,
    });
    db.nightStore.findFirst.mockResolvedValue(null);
    expect(await service.businessContext('staff')).toMatchObject({
      mode: 'rest', dayDuty: false, canManageNightStore: false, canSwitchWorkspace: false,
    });
  });

  it('同一楼长调楼或交接夜店时，业务上下文返回当前负责范围', async () => {
    const db = mocked();
    const service = new NightRiderService(db as unknown as PrismaService, {} as NightOrderService);
    db.staff.findUnique.mockResolvedValue({ ...staff, buildingId: 'building-a' });
    expect(await service.businessContext(staff.id)).toMatchObject({
      staffId: staff.id, campusId: campus.id, buildingId: 'building-a', nightStoreId: store.id,
    });
    db.staff.findUnique.mockResolvedValue({ ...staff, buildingId: 'building-b' });
    db.nightStore.findFirst.mockResolvedValue(null);
    expect(await service.businessContext(staff.id)).toMatchObject({
      staffId: staff.id, campusId: campus.id, buildingId: 'building-b', nightStoreId: null,
    });
  });

  it('已绑店正式楼长在校区未开通时也无切换资格，开通后白天仍可备货', async () => {
    const db = mocked();
    const service = new NightRiderService(db as unknown as PrismaService, {} as NightOrderService);
    db.staff.findUnique.mockResolvedValue({ ...staff, campus: { ...campus, nightEnabled: false } });
    db.campus.findUnique.mockResolvedValue({ ...campus, nightEnabled: false });
    expect(await service.businessContext('staff')).toMatchObject({ nightEnabled: false, hasNightStore: true, canSwitchWorkspace: false });
    db.staff.findUnique.mockResolvedValue(staff);
    db.campus.findUnique.mockResolvedValue(campus);
    expect(await service.businessContext('staff')).toMatchObject({ nightEnabled: true, canSwitchWorkspace: true });
  });

  it('未绑定夜宵店的员工在白天闭店后只能休息', async () => {
    const db = mocked();
    db.staff.findUnique.mockResolvedValue({
      ...staff,
      campus: { ...campus, manualClosed: true },
    });
    db.nightStore.findFirst.mockResolvedValue(null);
    const service = new NightRiderService(
      db as unknown as PrismaService,
      {} as NightOrderService,
    );
    expect((await service.businessContext('staff')).mode).toBe('rest');
  });

  it.each(['building-manager', 'intern-building-manager', 'fulltime-rider', 'parttime-rider'])('切换资格由服务端员工角色与绑定决定：%s', async (role) => {
    const db = mocked();
    db.staff.findUnique.mockResolvedValue({ ...staff, role });
    const service = new NightRiderService(db as unknown as PrismaService, {} as NightOrderService);
    expect(await service.businessContext('staff')).toMatchObject({ staffId: staff.id, staffRole: role, canSwitchWorkspace: role === 'building-manager' });
    if (!role.includes('manager')) expect(db.nightStore.findFirst).not.toHaveBeenCalled();
    db.nightStore.findFirst.mockResolvedValue(null);
    expect((await service.businessContext('staff')).canSwitchWorkspace).toBe(false);
  });

  it('送达原子完成并保存照片；售后进行中不提前解冻佣金', async () => {
    const db = {
      $queryRaw: jest.fn(),
      nightStore: { findUnique: jest.fn().mockResolvedValue(store) },
      nightOrder: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'order',
          storeId: 'store',
          managerStaffId: 'staff',
          status: 'delivering',
          timeline: [],
          userId: 'user',
          orderNo: 'YX1',
          afterSaleStatus: 'requested',
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      nightCommissionTxn: { updateMany: jest.fn() },
      notification: { create: jest.fn() },
      $transaction: jest.fn(),
    };
    db.$transaction.mockImplementation((work) => work(db));
    const service = new NightOrderService(
      db as unknown as PrismaService,
      { registerNightPaymentHandler: jest.fn() } as unknown as PaymentsService,
    );
    await service.deliverOrder('staff', 'store', 'order', {
      images: ['https://example.com/proof.jpg'],
    });
    const data = db.nightOrder.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe('completed');
    expect(data.completedAt).toBeInstanceOf(Date);
    expect(data.timeline[0].proof.images).toEqual([
      'https://example.com/proof.jpg',
    ]);
    expect(db.nightCommissionTxn.updateMany).not.toHaveBeenCalled();
    await expect(
      service.deliverOrder('other', 'store', 'order', {
        images: ['https://example.com/proof.jpg'],
      }),
    ).rejects.toThrow('经营资格已变化');
  });
});
