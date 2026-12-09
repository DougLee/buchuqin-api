import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { ParcelFinanceService } from './parcel-finance.service';
import { ParcelConfigService } from './parcel-config.service';
import { ParcelOrdersService } from './parcel-orders.service';
import { ParcelTimeoutService } from './parcel-timeout.service';
import { ParcelAdminService } from './parcel-admin.service';
import { ParcelPhotosService } from './parcel-photos.service';
import { PaymentsService } from '../payments/payments.service';
import sharp from 'sharp';

describe('用户端快递代拿订单和实物交接', () => {
  const db = new PrismaService(),
    config = new ParcelConfigService(db);
  const finance = new ParcelFinanceService(db, {
    registerParcelHandler: () => undefined,
  } as unknown as PaymentsService);
  const orders = new ParcelOrdersService(db, config, finance),
    admin = new ParcelAdminService(db, orders, config, finance),
    photos = new ParcelPhotosService(db);
  const campusId = 'parcel-qa-' + randomUUID();
  const buyer = campusId + '-buyer',
    first = campusId + '-a',
    second = campusId + '-b',
    buildingId = campusId + '-building';
  const split = {
    runner: { kind: 'bps', value: 6000 },
    station: { kind: 'bps', value: 1000 },
    campus: { kind: 'bps', value: 2000 },
    platform: { kind: 'bps', value: 1000 },
  };
  const sizes = ['small', 'medium', 'large'];
  const platform = {
    enabled: true,
    campusCouponBps: 7000,
    platformCouponBps: 3000,
    splits: {
      s: Object.fromEntries(
        sizes.map((x) => [x, { downstairs: split, room: split }]),
      ),
    },
  };
  const clock = (offset: number) =>
    new Date(Date.now() + 8 * 3600000 + offset * 60000)
      .toISOString()
      .slice(11, 16);
  const settings = {
    openAt: clock(-120),
    closeAt: clock(150),
    pickupMinutes: 15,
    limit: 3,
    tips: [100],
    responseMinutes: 10,
    planMinutes: 20,
    handoffMinutes: 30,
    primaryContact: '13800000000',
    backupContact: '13800000001',
    stations: [
      {
        id: 's',
        name: '测试站',
        enabled: true,
        payee: campusId + 'station',
        openAt: clock(-120),
        cutoffAt: clock(60),
        closeAt: clock(120),
      },
    ],
    buildings: [
      {
        id: buildingId,
        downstairs: true,
        room: true,
        point: '东门',
        freeAccess: false,
      },
    ],
    prices: Object.fromEntries(
      sizes.map((x) => [x, { downstairs: 300, room: 500 }]),
    ),
  };
  let couponTemplate: string, file: Express.Multer.File;
  beforeAll(async () => {
    await db.campus.create({
      data: {
        id: campusId,
        name: '快递验收',
        shortName: '测试',
        warehouseName: '测试仓',
      },
    });
    await db.building.create({
      data: { id: buildingId, name: '3号楼', campusId },
    });
    for (const id of [buyer, first, second])
      await db.user.create({
        data: {
          id,
          nickname: id,
          phone: '13800000000',
          verifiedPhone: '13800000000',
          phoneVerificationSource: 'wechat',
          phoneVerifiedAt: new Date(),
          campusId,
        },
      });
    for (const userId of [first, second]) {
      await db.parcelRunner.create({ data: { userId, agreedAt: new Date() } });
      await db.address.create({
        data: {
          userId,
          campusId,
          campusName: '快递验收',
          buildingId,
          buildingName: '3号楼',
          floor: 3,
          room: '301',
          contactName: userId,
          phone: '13800000000',
          isDefault: true,
        },
      });
    }
    await admin.save(campusId, 'settings', settings, 'ops');
    await admin.save(campusId, 'platform', platform, 'platform');
    const t = await finance.createCoupon(campusId, {
      name: '覆盖试点服务费',
      amount: 500,
      minSpend: 0,
      stock: 20,
      perUser: 20,
      startsAt: new Date(Date.now() - 1000).toISOString(),
      endsAt: new Date(Date.now() + 86400000).toISOString(),
      public: true,
    });
    couponTemplate = t.id;
    const buffer = await sharp({
      create: { width: 10, height: 10, channels: 3, background: '#abc' },
    })
      .jpeg()
      .toBuffer();
    file = { buffer, size: buffer.length } as Express.Multer.File;
  });
  const base = (mode = 'downstairs') => ({
    requestId: randomUUID(),
    stationId: 's',
    buildingId,
    size: 'small',
    mode,
    quotedFee: mode === 'room' ? 500 : 300,
    pickupName: '甲',
    pickupCode: 'QA-123',
    contactName: '乙',
    contactPhone: '13800000000',
    room: '302',
    floor: '3',
    authorized: true,
  });
  async function free(mode = 'downstairs') {
    const c = await finance.claim(buyer, campusId, couponTemplate);
    return orders.create(campusId, buyer, { ...base(mode), couponId: c.id });
  }
  it('提交幂等、锁价、待支付不进大厅，关业务释放未付单且保留已生效单', async () => {
    const b = base();
    const [a, again] = await Promise.all([
      orders.create(campusId, buyer, b),
      orders.create(campusId, buyer, b),
    ]);
    expect(a.id).toBe(again.id);
    const id = String(a.id);
    expect(
      (await orders.hall(campusId, first, {})).list.some((o) => o.id === id),
    ).toBe(false);
    const waiting = await free();
    const changed = {
      ...settings,
      prices: { ...settings.prices, small: { downstairs: 600, room: 700 } },
    };
    await admin.save(campusId, 'settings', changed, 'ops');
    expect(
      (await db.parcelOrder.findUniqueOrThrow({ where: { id } })).fee,
    ).toBe(300);
    await expect(orders.create(campusId, buyer, base())).rejects.toThrow(
      '价格已调整',
    );
    await admin.save(
      campusId,
      'platform',
      { ...platform, enabled: false },
      'ops',
    );
    expect((await orders.detail(campusId, buyer, id)).status).toBe('closed');
    expect(
      (await orders.mutate(campusId, first, String(waiting.id), 'accept', {}))
        .status,
    ).toBe('accepted');
    await admin.action(campusId, String(waiting.id), 'ops', {
      action: 'terminate',
      cause: 'before_pickup',
      reason: '核实未取件',
    });
    await admin.save(campusId, 'settings', settings, 'ops');
    await admin.save(campusId, 'platform', platform, 'ops');
  });
  it('送到寝室订单仅同楼栋可见且可接单，外楼同学只能看楼下单并拦截越权接单', async () => {
    const otherBuildingId = campusId + '-other-building';
    const outsider = campusId + '-outsider';
    await db.building.create({
      data: { id: otherBuildingId, name: '9号楼', campusId },
    });
    await db.user.create({
      data: {
        id: outsider,
        nickname: outsider,
        phone: '13800000009',
        verifiedPhone: '13800000009',
        phoneVerificationSource: 'wechat',
        phoneVerifiedAt: new Date(),
        campusId,
      },
    });
    await db.parcelRunner.create({
      data: { userId: outsider, agreedAt: new Date() },
    });
    await db.address.create({
      data: {
        userId: outsider,
        campusId,
        campusName: '快递验收',
        buildingId: otherBuildingId,
        buildingName: '9号楼',
        floor: 2,
        room: '201',
        contactName: outsider,
        phone: '13800000009',
        isDefault: true,
      },
    });
    const roomOrder = await free('room');
    const downstairsOrder = await free('downstairs');
    const outsiderHall = await orders.hall(campusId, outsider, {});
    expect(outsiderHall.list.some((o) => o.id === roomOrder.id)).toBe(false);
    expect(outsiderHall.list.some((o) => o.id === downstairsOrder.id)).toBe(
      true,
    );
    await expect(
      orders.detail(campusId, outsider, String(roomOrder.id)),
    ).rejects.toThrow('不在可见范围');
    await expect(
      orders.mutate(campusId, outsider, String(roomOrder.id), 'accept', {
        canEnter: true,
      }),
    ).rejects.toThrow('同楼栋');

    const sameBuildingHall = await orders.hall(campusId, first, {});
    expect(sameBuildingHall.list.some((o) => o.id === roomOrder.id)).toBe(true);

    await orders.mutate(campusId, buyer, String(roomOrder.id), 'cancel', {});
    await orders.mutate(
      campusId,
      buyer,
      String(downstairsOrder.id),
      'cancel',
      {},
    );
  });
  it('寝室单同楼栋可见，抢单需确认入楼，脱敏大厅、WebP现场凭证、转派确认与核码结算', async () => {
    const { id: raw } = await free('room'),
      id = String(raw);
    const hall = await orders.detail(campusId, first, id);
    expect(hall).not.toHaveProperty('pickupCode');
    expect(hall).not.toHaveProperty('receiptCode');
    await expect(
      orders.mutate(campusId, first, id, 'accept', { canEnter: false }),
    ).rejects.toThrow('上楼条件');
    await orders.mutate(campusId, first, id, 'accept', { canEnter: true });
    await expect(
      orders.mutate(campusId, buyer, id, 'cancel', {}),
    ).rejects.toThrow();
    await expect(
      orders.mutate(campusId, first, id, 'pickup', { photo: 'missing' }),
    ).rejects.toThrow();
    const photo = await photos.upload(first, id, 'pickup', file);
    await orders.mutate(campusId, first, id, 'pickup', { photo: photo.id });
    await admin.action(campusId, id, 'ops', {
      action: 'assign',
      runnerId: second,
      reason: '双方同意转派',
    });
    await expect(
      orders.mutate(campusId, second, id, 'handoff-accept', {
        canEnter: true,
        received: true,
      }),
    ).rejects.toThrow('实物交接');
    const transfer = await photos.upload(first, id, 'handoff', file);
    await orders.mutate(campusId, first, id, 'handoff-ready', {
      photo: transfer.id,
    });
    await orders.mutate(campusId, second, id, 'handoff-accept', {
      canEnter: true,
      received: true,
    });
    expect(await orders.detail(campusId, first, id)).not.toHaveProperty(
      'pickupCode',
    );
    await expect(
      photos.read(photo.id, { orderId: id, actorId: first }),
    ).rejects.toThrow();
    const proof = await photos.upload(second, id, 'delivery', file);
    await orders.mutate(campusId, second, id, 'deliver', { photo: proof.id });
    const d = await orders.detail(campusId, buyer, id);
    await expect(
      orders.mutate(campusId, second, id, 'verify', { code: 'bad' }),
    ).rejects.toThrow('收货码');
    await Promise.all([
      orders.mutate(campusId, second, id, 'verify', { code: d.receiptCode }),
      orders.mutate(campusId, buyer, id, 'confirm', {}),
    ]);
    const closed = await db.parcelOrder.findUniqueOrThrow({ where: { id } });
    expect(closed.status).toBe('completed');
    expect(
      await db.parcelPosting.count({
        where: { orderId: id, role: 'runner', payee: second, amount: 300 },
      }),
    ).toBe(1);
    const stream = await photos.read(proof.id, { orderId: id, actorId: buyer });
    expect(stream).toBeTruthy();
    expect(stream.getHeaders().type).toBe('image/webp');
  });
  it('已送达后运营接管：旧凭证归档，实物重交接、重新送达后才可签收，收益仅记最终配送人', async () => {
    const id = String((await free()).id);
    const row = () => db.parcelOrder.findUniqueOrThrow({ where: { id } });
    const action = (actor: string, name: string, body = {}) =>
      orders.mutate(campusId, actor, id, name, body);
    const operate = (name: string, body = {}) =>
      admin.action(campusId, id, 'ops', {
        action: name,
        reason: '核实实物',
        ...body,
      });
    const timeout = new ParcelTimeoutService(db, orders);
    const ageDelivery = () =>
      db.parcelOrder.update({
        where: { id },
        data: { deliveredAt: new Date(Date.now() - 25 * 3600000) },
      });

    await action(first, 'accept');
    const pickup = await photos.upload(first, id, 'pickup', file);
    await action(first, 'pickup', { photo: pickup.id });
    const oldPhoto = await photos.upload(first, id, 'delivery', file);
    await action(first, 'deliver', { photo: oldPhoto.id });
    await action(buyer, 'report', { reason: '未收到包裹' });
    await ageDelivery();
    await timeout.sweep(campusId);
    expect((await row()).status).toBe('delivered');

    await operate('takeover', {
      place: '校区服务台',
      reference: '保管人双方当场核对',
    });
    expect(await row()).toMatchObject({
      status: 'delivering',
      runnerId: null,
      custodianId: 'ops',
      deliveredAt: null,
      deliveryPhoto: null,
      receiptRemindedAt: null,
      pickupPhoto: pickup.id,
      issueStatus: 'open',
    });
    expect(
      (
        await db.parcelFinanceState.findUniqueOrThrow({
          where: { orderId: id },
        })
      ).review,
    ).toContain('履约异常');
    const history = await admin.detail(campusId, id);
    expect(history.events.find((e) => e.kind === 'takeover')?.note).toContain(
      oldPhoto.id,
    );
    expect(history.photos.map((p) => p.id)).toContain(oldPhoto.id);
    expect((await orders.detail(campusId, buyer, id)).actions).not.toContain(
      'confirm',
    );
    await expect(action(buyer, 'confirm')).rejects.toThrow('请先实际交付');
    await expect(operate('confirm')).rejects.toThrow('实际交付');

    await operate('assign', { runnerId: second });
    await expect(
      action(second, 'handoff-accept', { received: true }),
    ).rejects.toThrow('实物交接');
    await operate('handoff-ready', { reference: '服务台当面交接' });
    await action(second, 'handoff-accept', { received: true });
    expect(await row()).toMatchObject({
      status: 'delivering',
      runnerId: second,
      custodianId: second,
    });
    await expect(operate('confirm')).rejects.toThrow('重新送达');
    await expect(action(buyer, 'confirm')).rejects.toThrow('请先实际交付');
    await expect(
      action(second, 'verify', { code: (await row()).receiptCode }),
    ).rejects.toThrow('请先实际交付');
    await expect(
      action(second, 'deliver', { photo: oldPhoto.id }),
    ).rejects.toThrow('现场照片');
    await expect(
      action(first, 'deliver', { photo: oldPhoto.id }),
    ).rejects.toThrow('当前接单人');

    const proof = await photos.upload(second, id, 'delivery', file);
    await action(second, 'deliver', { photo: proof.id });
    expect(await row()).toMatchObject({
      status: 'delivered',
      deliveryPhoto: proof.id,
    });
    await ageDelivery();
    await timeout.sweep(campusId);
    expect((await row()).status).toBe('delivered');
    await Promise.all([action(buyer, 'confirm'), operate('confirm')]);
    expect(await row()).toMatchObject({
      status: 'completed',
      runnerId: second,
    });
    expect(
      await db.parcelPosting.findMany({
        where: { orderId: id, role: 'runner' },
        select: { payee: true, amount: true },
      }),
    ).toEqual([{ payee: second, amount: 180 }]);
    expect(
      await db.parcelEvent.count({ where: { orderId: id, kind: 'deliver' } }),
    ).toBe(2);
  }, 90000);
  it('原配送人再次接回实物时须重新拍照，不能重复使用上轮本人拍摄的送达凭证', async () => {
    const id = String((await free()).id);
    await orders.mutate(campusId, first, id, 'accept', {});
    const pickup = await photos.upload(first, id, 'pickup', file);
    await orders.mutate(campusId, first, id, 'pickup', { photo: pickup.id });
    const old = await photos.upload(first, id, 'delivery', file);
    await orders.mutate(campusId, first, id, 'deliver', { photo: old.id });
    await admin.action(campusId, id, 'ops', {
      action: 'takeover',
      place: '服务台',
      reason: '收回包裹',
      reference: '线下登记',
    });
    await admin.action(campusId, id, 'ops', {
      action: 'assign',
      runnerId: first,
      reason: '原配送人已返回',
    });
    await admin.action(campusId, id, 'ops', {
      action: 'handoff-ready',
      reason: '交给原配送人',
      reference: '线下登记',
    });
    await orders.mutate(campusId, first, id, 'handoff-accept', {
      received: true,
    });
    await expect(
      orders.mutate(campusId, first, id, 'deliver', { photo: old.id }),
    ).rejects.toThrow('现场照片');
    const fresh = await photos.upload(first, id, 'delivery', file);
    await orders.mutate(campusId, first, id, 'deliver', { photo: fresh.id });
    const result = await admin.action(campusId, id, 'ops', {
      action: 'confirm',
      reason: '电话核实消费者本人收到',
    });
    expect(result).toMatchObject({
      status: 'completed',
      runnerId: first,
      deliveryPhoto: fresh.id,
    });
  }, 60000);
  it('第10分钟出现自愿加价，原期限到时无人接单自动关单并退回原券', async () => {
    const service = new ParcelTimeoutService(db, orders);
    const waiting = await free();
    const id = String(waiting.id);
    expect(waiting.actions).not.toContain('tip');
    const now = Date.now();
    const acceptBy = new Date(now + 5 * 60000);
    await db.parcelOrder.update({
      where: { id },
      data: { effectiveAt: new Date(now - 10 * 60000), acceptBy },
    });
    expect((await orders.detail(campusId, buyer, id)).actions).toContain('tip');
    await service.sweep(campusId);
    await service.sweep(campusId);
    expect(
      await db.parcelEvent.count({
        where: { orderId: id, kind: 'tip-reminder' },
      }),
    ).toBe(1);
    expect(
      (await db.parcelOrder.findUniqueOrThrow({ where: { id } })).acceptBy,
    ).toEqual(acceptBy);
    await db.parcelOrder.update({
      where: { id },
      data: {
        effectiveAt: new Date(now - 16 * 60000),
        acceptBy: new Date(now - 60000),
      },
    });
    await service.sweep(campusId);
    await service.sweep(campusId);
    const closed = await db.parcelOrder.findUniqueOrThrow({ where: { id } });
    expect(closed.status).toBe('closed');
    expect(
      (
        await db.parcelVoucher.findUniqueOrThrow({
          where: { id: closed.couponId! },
        })
      ).status,
    ).toBe('available');
    await expect(
      orders.mutate(campusId, first, id, 'accept', {}),
    ).rejects.toThrow();
  });
  it('增加发券总量保留已领计数，重复提交只留一次调整记录', async () => {
    const before = await db.parcelCouponTemplate.findUniqueOrThrow({
      where: { id: couponTemplate },
    });
    const stock = before.stock + 3;
    await Promise.all(
      [1, 2].map(() =>
        finance.changeStock(campusId, couponTemplate, stock, 'ops'),
      ),
    );
    const after = await db.parcelCouponTemplate.findUniqueOrThrow({
      where: { id: couponTemplate },
    });
    expect(after.stock).toBe(stock);
    expect(after.issued).toBe(before.issued);
    expect(
      await db.auditLog.count({
        where: {
          campusId,
          entityId: couponTemplate,
          action: 'parcel.coupon.stock',
        },
      }),
    ).toBe(1);
    await expect(
      finance.changeStock(campusId, couponTemplate, before.stock, 'ops'),
    ).rejects.toThrow();
    await expect(
      finance.changeStock(campusId + 'other', couponTemplate, stock + 1, 'ops'),
    ).rejects.toThrow();
  });
  it('抢单与取消互斥，重复请求不会让已关闭的订单重新接单', async () => {
    const id = String((await free()).id);
    const result = await Promise.allSettled([
      orders.mutate(campusId, first, id, 'accept', {}),
      orders.mutate(campusId, buyer, id, 'cancel', {}),
    ]);
    expect(result.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const o = await db.parcelOrder.findUniqueOrThrow({ where: { id } });
    expect(['closed', 'accepted']).toContain(o.status);
  });
  it('不设置营业时间时仅通过开关控制营业与打烊，取件截止按接单时限计算', async () => {
    const simpleSettings = {
      ...settings,
      open: true,
      openAt: undefined,
      closeAt: undefined,
      stations: settings.stations.map(({ openAt, cutoffAt, closeAt, ...st }) => st),
    };
    await admin.save(campusId, 'settings', simpleSettings, 'admin');
    const opened = await config.entry(buyer, campusId);
    expect(opened.enabled).toBe(true);
    expect(opened.open).toBe(true);
    expect(opened.service.openAt).toBeUndefined();
    const q = await orders.quote(campusId, buyer, {
      stationId: 's',
      buildingId,
      size: 'small',
      mode: 'downstairs',
    });
    expect(q.fee).toBe(300);

    await admin.save(campusId, 'settings', { ...simpleSettings, open: false }, 'admin');
    const closed = await config.entry(buyer, campusId);
    expect(closed.enabled).toBe(true);
    expect(closed.open).toBe(false);
    await expect(
      orders.quote(campusId, buyer, {
        stationId: 's',
        buildingId,
        size: 'small',
        mode: 'downstairs',
      }),
    ).rejects.toThrow('当前时段暂不接新单');

    await admin.save(campusId, 'settings', settings, 'admin');
  });
  it('送达满24小时无异议自动确认收货并触发结算', async () => {
    const id = String((await free()).id);
    await orders.mutate(campusId, first, id, 'accept', {});
    const pickup = await photos.upload(first, id, 'pickup', file);
    await orders.mutate(campusId, first, id, 'pickup', { photo: pickup.id });
    const delivery = await photos.upload(first, id, 'delivery', file);
    await orders.mutate(campusId, first, id, 'deliver', { photo: delivery.id });
    await db.parcelOrder.update({
      where: { id },
      data: { deliveredAt: new Date(Date.now() - 25 * 3600000) },
    });
    const timeout = new ParcelTimeoutService(db, orders);
    await timeout.sweep(campusId);
    const done = await db.parcelOrder.findUniqueOrThrow({ where: { id } });
    expect(done.status).toBe('completed');
    expect(
      await db.parcelEvent.count({
        where: { orderId: id, kind: 'auto-confirm' },
      }),
    ).toBe(1);
    expect(
      await db.parcelPosting.count({
        where: { orderId: id, role: 'runner', payee: first },
      }),
    ).toBe(1);
  });
  afterAll(async () => {
    const where = { campusId },
      ids = (
        await db.parcelOrder.findMany({ where, select: { id: true } })
      ).map((o) => o.id),
      byOrders = { orderId: { in: ids } };
    await db.auditLog.deleteMany({ where });
    await db.parcelEvent.deleteMany({ where: byOrders });
    await db.parcelPhoto.deleteMany({ where: byOrders });
    await db.parcelFinanceState.deleteMany({ where });
    await db.parcelPosting.deleteMany({ where });
    await db.parcelOrder.deleteMany({ where });
    await db.parcelVoucher.deleteMany({ where });
    await db.parcelCouponTemplate.deleteMany({ where });
    await db.parcelConfig.deleteMany({ where });
    await db.parcelBinding.deleteMany({ where });
    const userIds = (
      await db.user.findMany({ where, select: { id: true } })
    ).map((u) => u.id);
    await db.parcelRunner.deleteMany({
      where: { userId: { in: userIds } },
    });
    await db.notification.deleteMany({
      where: { userId: { in: userIds } },
    });
    await db.address.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.building.deleteMany({ where });
    await db.campus.deleteMany({ where: { id: campusId } });
    await db.$disconnect();
  });
});
