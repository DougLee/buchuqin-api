import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { PrismaService } from '../database/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { ParcelAdminService } from './parcel-admin.service';
import { ParcelConfigService } from './parcel-config.service';
import { ParcelFinanceService } from './parcel-finance.service';
import { ParcelOrdersService } from './parcel-orders.service';
import { ParcelPhotosService } from './parcel-photos.service';
import { ParcelTimeoutService } from './parcel-timeout.service';

describe('校园跑腿核心全链路与权限校验', () => {
  const db = new PrismaService();
  const config = new ParcelConfigService(db);
  const finance = new ParcelFinanceService(db, {
    registerParcelHandler: () => undefined,
  } as unknown as PaymentsService);
  const orders = new ParcelOrdersService(db, config, finance);
  const admin = new ParcelAdminService(db, orders, config, finance);
  const photos = new ParcelPhotosService(db);
  const timeouts = new ParcelTimeoutService(db, orders);

  const campusId = 'parcel-qa-' + randomUUID();
  const buyer = campusId + '-buyer';
  const runner = campusId + '-runner';
  const outsider = campusId + '-outsider';
  const buildingId = campusId + '-b1';
  const otherBuildingId = campusId + '-b2';
  const split = {
    runner: { kind: 'bps' as const, value: 7000 },
    station: { kind: 'bps' as const, value: 0 },
    campus: { kind: 'bps' as const, value: 2000 },
    platform: { kind: 'bps' as const, value: 1000 },
  };
  const platform = {
    enabled: true,
    campusCouponBps: 7000,
    platformCouponBps: 3000,
    defaultSplit: split,
  };
  const settings = {
    open: true,
    pickupMinutes: 45,
    limit: 5,
    stations: [{ id: 's1', name: '南门驿站', enabled: true }],
    prices: {
      small: { downstairs: 200, room: 300 },
      medium: { downstairs: 300, room: 400 },
      large: { downstairs: 500, room: 600 },
    },
  };
  let couponTemplate: string;
  let file: Express.Multer.File;

  beforeAll(async () => {
    await db.campus.create({ data: { id: campusId, name: '跑腿测试校区', shortName: '测试', warehouseName: '测试仓' } });
    await db.building.createMany({
      data: [
        { id: buildingId, name: '西区5栋', campusId },
        { id: otherBuildingId, name: '西区9栋', campusId },
      ],
    });
    for (const [idx, id] of [buyer, runner, outsider].entries()) {
      const p = `1380000000${idx}`;
      await db.user.create({
        data: {
          id,
          nickname: id,
          phone: p,
          verifiedPhone: p,
          phoneVerificationSource: 'wechat',
          phoneVerifiedAt: new Date(),
          campusId,
        },
      });
    }
    for (const userId of [runner, outsider]) {
      await db.parcelRunner.create({ data: { userId, agreedAt: new Date() } });
    }
    await db.address.createMany({
      data: [
        { userId: runner, campusId, campusName: '跑腿测试校区', buildingId, buildingName: '西区5栋', floor: 3, room: '301', contactName: '跑腿员', phone: '13800000001', isDefault: true },
        { userId: outsider, campusId, campusName: '跑腿测试校区', buildingId: otherBuildingId, buildingName: '西区9栋', floor: 2, room: '201', contactName: '外楼同学', phone: '13800000002', isDefault: true },
      ],
    });
    await admin.save(campusId, 'settings', settings, 'ops');
    await admin.save(campusId, 'platform', platform, 'platform');
    const t = await finance.createCoupon(campusId, {
      name: '全额测试券',
      amount: 600,
      minSpend: 0,
      stock: 20,
      perUser: 20,
      startsAt: new Date(Date.now() - 1000).toISOString(),
      endsAt: new Date(Date.now() + 86400000).toISOString(),
      public: true,
    });
    couponTemplate = t.id;
    const buffer = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#abc' } }).jpeg().toBuffer();
    file = { buffer, size: buffer.length } as Express.Multer.File;
  });

  const base = (mode: 'downstairs' | 'room' = 'downstairs') => ({
    requestId: randomUUID(),
    stationId: 's1',
    buildingId,
    size: 'small',
    mode,
    quotedFee: mode === 'room' ? 300 : 200,
    pickupName: '甲',
    pickupCode: 'QA-123',
    contactName: '乙',
    contactPhone: '13800000000',
    room: '302',
    floor: '3',
    authorized: true,
  });

  async function free(mode: 'downstairs' | 'room' = 'downstairs') {
    const c = await finance.claim(buyer, campusId, couponTemplate);
    return orders.create(campusId, buyer, { ...base(mode), couponId: c.id });
  }

  it('提交幂等、锁价、待支付不进大厅，关业务自动释放待支付单', async () => {
    const b = base();
    const [a, again] = await Promise.all([orders.create(campusId, buyer, b), orders.create(campusId, buyer, b)]);
    expect(a.id).toBe(again.id);
    expect((await orders.hall(campusId, runner, {})).list.some((o) => o.id === a.id)).toBe(false);
    await admin.save(campusId, 'platform', { ...platform, enabled: false }, 'ops');
    expect((await orders.detail(campusId, buyer, String(a.id))).status).toBe('closed');
    await admin.save(campusId, 'platform', platform, 'ops');
  });

  it('抢单大厅展示他栋寝室单且可接置顶、他栋置灰禁接，同时拦截越权接单', async () => {
    const roomOrder = await free('room');
    const downstairsOrder = await free('downstairs');
    const outsiderHall = await orders.hall(campusId, outsider, {});
    const outsiderDownstairs = outsiderHall.list.find((o) => o.id === downstairsOrder.id);
    const outsiderRoom = outsiderHall.list.find((o) => o.id === roomOrder.id);
    expect(outsiderDownstairs?.canAccept).toBe(true);
    expect(outsiderDownstairs?.actions).toEqual(['accept']);
    expect(outsiderRoom?.canAccept).toBe(false);
    expect(outsiderRoom?.actions).toEqual([]);
    // Accessible orders rank before inaccessible other-building room orders
    expect(outsiderHall.list.findIndex((o) => o.id === downstairsOrder.id)).toBeLessThan(
      outsiderHall.list.findIndex((o) => o.id === roomOrder.id),
    );
    const outsiderDetail = await orders.detail(campusId, outsider, String(roomOrder.id));
    expect(outsiderDetail.canAccept).toBe(false);
    expect(outsiderDetail.actions).toEqual([]);
    expect(outsiderDetail).not.toHaveProperty('pickupCode');
    expect(outsiderDetail).not.toHaveProperty('room');
    await expect(orders.mutate(campusId, outsider, String(roomOrder.id), 'accept', { canEnter: true })).rejects.toThrow('同楼栋');

    const sameHall = await orders.hall(campusId, runner, {});
    const sameRoom = sameHall.list.find((o) => o.id === roomOrder.id);
    expect(sameRoom?.canAccept).toBe(true);
    expect(sameRoom?.actions).toEqual(['accept']);
    await orders.mutate(campusId, buyer, String(roomOrder.id), 'cancel', {});
    await orders.mutate(campusId, buyer, String(downstairsOrder.id), 'cancel', {});
  });

  it('全链路闭环：抢单、WebP取件与交付凭证、收货码核销、收益入账与超管可见收货码', async () => {
    const { id: raw } = await free('room');
    const id = String(raw);
    const hallDetail = await orders.detail(campusId, runner, id);
    expect(hallDetail).not.toHaveProperty('pickupCode');
    expect(hallDetail).not.toHaveProperty('receiptCode');

    const opsDetail = await admin.detail(campusId, id, false);
    expect(opsDetail).not.toHaveProperty('receiptCode');
    const superDetail = await admin.detail(campusId, id, true);
    expect(superDetail.receiptCode).toMatch(/^\d{6}$/);

    await expect(orders.mutate(campusId, runner, id, 'accept', { canEnter: false })).rejects.toThrow('上楼条件');
    await orders.mutate(campusId, runner, id, 'accept', { canEnter: true });

    // Buyer can see runner info & phone while order is in progress
    const buyerLive = await orders.detail(campusId, buyer, id);
    expect(buyerLive.runnerInfo?.name).toBeTruthy();
    expect(buyerLive.runnerInfo?.phone).toMatch(/^1\d{10}$/);
    expect(buyerLive).toHaveProperty('serviceQrcode');

    const pickupPhoto = await photos.upload(runner, id, 'pickup', file);
    await orders.mutate(campusId, runner, id, 'pickup', { photo: pickupPhoto.id });
    const deliveryPhoto = await photos.upload(runner, id, 'delivery', file);
    await orders.mutate(campusId, runner, id, 'deliver', { photo: deliveryPhoto.id });

    await expect(orders.mutate(campusId, runner, id, 'verify', { code: '000000' })).rejects.toThrow('收货码');
    await orders.mutate(campusId, runner, id, 'verify', { code: superDetail.receiptCode });

    const done = await db.parcelOrder.findUniqueOrThrow({ where: { id } });
    expect(done.status).toBe('completed');
    // Runner phone is hidden once completed
    const buyerDone = await orders.detail(campusId, buyer, id);
    expect(buyerDone.runnerInfo?.name).toBeTruthy();
    expect(buyerDone.runnerInfo?.phone).toBe('');
    expect(await db.parcelPosting.count({ where: { orderId: id, role: 'runner', payee: runner, amount: 210 } })).toBe(1);
    const stream = await photos.read(deliveryPhoto.id, { orderId: id, actorId: buyer });
    expect(stream.getHeaders().type).toBe('image/webp');
  });

  it('送达满 24 小时无异议自动确认收货并入账', async () => {
    const id = String((await free()).id);
    await orders.mutate(campusId, runner, id, 'accept', {});
    const p1 = await photos.upload(runner, id, 'pickup', file);
    await orders.mutate(campusId, runner, id, 'pickup', { photo: p1.id });
    const p2 = await photos.upload(runner, id, 'delivery', file);
    await orders.mutate(campusId, runner, id, 'deliver', { photo: p2.id });
    await db.parcelOrder.update({ where: { id }, data: { deliveredAt: new Date(Date.now() - 25 * 3600000) } });
    await timeouts.sweep(campusId);
    expect((await db.parcelOrder.findUniqueOrThrow({ where: { id } })).status).toBe('completed');
  });

  it('接单3分钟内买家可直接取消退券，超时后拦截；跑腿员可退回大厅且每日限2次', async () => {
    const o1 = await free();
    const id1 = String(o1.id);
    await orders.mutate(campusId, runner, id1, 'accept', {});
    expect((await orders.detail(campusId, buyer, id1)).actions).toContain('cancel');
    await orders.mutate(campusId, buyer, id1, 'cancel', {});
    expect((await db.parcelOrder.findUniqueOrThrow({ where: { id: id1 } })).status).toBe('closed');
    expect((await db.parcelVoucher.findUniqueOrThrow({ where: { id: String(o1.couponId) } })).status).toBe('available');

    const id2 = String((await free()).id);
    await orders.mutate(campusId, runner, id2, 'accept', {});
    await db.parcelOrder.update({ where: { id: id2 }, data: { acceptedAt: new Date(Date.now() - 4 * 60000) } });
    expect((await orders.detail(campusId, buyer, id2)).actions).not.toContain('cancel');
    await expect(orders.mutate(campusId, buyer, id2, 'cancel', {})).rejects.toThrow('超过3分钟');

    // Runner releases twice (within limit), third release blocked
    await orders.mutate(campusId, runner, id2, 'release', { reason: '临时有事' });
    expect((await db.parcelOrder.findUniqueOrThrow({ where: { id: id2 } })).status).toBe('waiting');
    await orders.mutate(campusId, runner, id2, 'accept', {});
    await orders.mutate(campusId, runner, id2, 'release', {});
    await orders.mutate(campusId, runner, id2, 'accept', {});
    await expect(orders.mutate(campusId, runner, id2, 'release', {})).rejects.toThrow('上限');
    await admin.action(campusId, id2, 'ops', { action: 'terminate', reason: '清理' });
  });

  it('取件首次超时自动退回大厅，二次超时自动关单退款', async () => {
    const id = String((await free()).id);
    await orders.mutate(campusId, runner, id, 'accept', {});
    await db.parcelOrder.update({ where: { id }, data: { pickupBy: new Date(Date.now() - 60000) } });
    await timeouts.sweep(campusId);
    const after1 = await db.parcelOrder.findUniqueOrThrow({ where: { id } });
    expect(after1.status).toBe('waiting');
    expect(after1.runnerId).toBeNull();

    await orders.mutate(campusId, runner, id, 'accept', {});
    await db.parcelOrder.update({ where: { id }, data: { pickupBy: new Date(Date.now() - 60000) } });
    await timeouts.sweep(campusId);
    const after2 = await db.parcelOrder.findUniqueOrThrow({ where: { id } });
    expect(after2.status).toBe('closed');
  });

  it('接单超过买家介入超时(默认30分钟)未取件，买家可强制退回大厅或直接取消退款', async () => {
    const id1 = String((await free()).id);
    await orders.mutate(campusId, runner, id1, 'accept', {});
    await db.parcelOrder.update({ where: { id: id1 }, data: { acceptedAt: new Date(Date.now() - 31 * 60000) } });
    const d1 = await orders.detail(campusId, buyer, id1);
    expect(d1.actions).toContain('requeue');
    expect(d1.actions).toContain('cancel');

    await orders.mutate(campusId, buyer, id1, 'requeue', {});
    const afterRequeue = await db.parcelOrder.findUniqueOrThrow({ where: { id: id1 } });
    expect(afterRequeue.status).toBe('waiting');
    expect(afterRequeue.runnerId).toBeNull();
    await orders.mutate(campusId, buyer, id1, 'cancel', {});

    const o2 = await free();
    const id2 = String(o2.id);
    await orders.mutate(campusId, runner, id2, 'accept', {});
    await db.parcelOrder.update({ where: { id: id2 }, data: { acceptedAt: new Date(Date.now() - 31 * 60000) } });
    await orders.mutate(campusId, buyer, id2, 'cancel', {});
    expect((await db.parcelOrder.findUniqueOrThrow({ where: { id: id2 } })).status).toBe('closed');
    expect((await db.parcelVoucher.findUniqueOrThrow({ where: { id: String(o2.couponId) } })).status).toBe('available');
  });

  it('大厅等待超过专职超时时间后，自动派单给校区专职跑腿员（含送到寝室单）', async () => {
    const runnerUser = await db.user.findUniqueOrThrow({ where: { id: runner }, select: { phone: true } });
    await admin.save(
      campusId,
      'settings',
      {
        ...settings,
        autoAssignMinutes: 15,
        dedicatedRunners: [{ phone: runnerUser.phone, enabled: true, buildingIds: [] }],
      },
      'ops',
    );
    const idRoom = String((await free('room')).id);
    await db.parcelOrder.update({
      where: { id: idRoom },
      data: { effectiveAt: new Date(Date.now() - 20 * 60000) },
    });
    await timeouts.sweep(campusId);
    const assigned = await db.parcelOrder.findUniqueOrThrow({ where: { id: idRoom } });
    expect(assigned.status).toBe('accepted');
    expect(assigned.runnerId).toBe(runner);
    expect(await db.parcelEvent.count({ where: { orderId: idRoom, kind: 'auto-assign' } })).toBe(1);

    // 买家超时强退后，不应再把同一单自动派回给刚刚失约的同一个专职
    await db.parcelOrder.update({ where: { id: idRoom }, data: { acceptedAt: new Date(Date.now() - 31 * 60000) } });
    await orders.mutate(campusId, buyer, idRoom, 'requeue', {});
    await db.parcelEvent.updateMany({
      where: { orderId: idRoom, kind: 'buyer-timeout-release' },
      data: { createdAt: new Date(Date.now() - 20 * 60000) },
    });
    await timeouts.sweep(campusId);
    const afterRequeueSweep = await db.parcelOrder.findUniqueOrThrow({ where: { id: idRoom } });
    expect(afterRequeueSweep.status).toBe('waiting');
    expect(afterRequeueSweep.runnerId).toBeNull();

    await admin.action(campusId, idRoom, 'ops', { action: 'terminate', reason: '清理' });
    await admin.save(campusId, 'settings', settings, 'ops');
  });

  it('单笔最多支持10个取件码按件独立选规格计费，取件需上传1张全景图+每件面单照', async () => {
    const items = [
      { size: 'small' as const, code: '11-1-101' },
      { size: 'small' as const, code: '11-1-102' },
      { size: 'large' as const, code: '22-3-305' },
    ];
    // 超过 10 件拒绝报价
    await expect(
      orders.quote(campusId, buyer, {
        stationId: 's1',
        buildingId,
        mode: 'downstairs',
        items: Array.from({ length: 11 }, (_, i) => ({ size: 'small', code: `C-${i}` })),
      }),
    ).rejects.toThrow(/最多支持/);

    // 报价 = 200 + 200 + 500 = 900；叠加 1000 分券时实付钳制为 0
    const bigTpl = await finance.createCoupon(campusId, {
      name: '大额满减券',
      amount: 1000,
      minSpend: 0,
      stock: 5,
      perUser: 5,
      startsAt: new Date(Date.now() - 1000).toISOString(),
      endsAt: new Date(Date.now() + 86400000).toISOString(),
      public: true,
    });
    const bigVoucher = await finance.claim(buyer, campusId, bigTpl.id);
    const q = await orders.quote(campusId, buyer, {
      stationId: 's1',
      buildingId,
      mode: 'downstairs',
      items,
      couponId: bigVoucher.id,
    });
    expect(q.fee).toBe(900);
    expect(q.packageCount).toBe(3);
    expect(q.payable).toBe(0);

    const created = await orders.create(campusId, buyer, {
      ...base('downstairs'),
      size: 'large',
      quotedFee: 900,
      items,
      pickupCode: '11-1-101 / 11-1-102 / 22-3-305',
      couponId: bigVoucher.id,
    });
    const id = String(created.id);
    expect(created.status).toBe('waiting');

    const hallList = (await orders.hall(campusId, runner, {})).list;
    const hallRow = hallList.find((o) => o.id === id);
    expect(hallRow?.packageCount).toBe(3);
    expect(hallRow?.packageSizes).toEqual(['small', 'small', 'large']);

    await orders.mutate(campusId, runner, id, 'accept', {});
    // 多件订单补正取件码应同步更新 packages[i].code 与 pickupCode
    await orders.mutate(campusId, buyer, id, 'correct', {
      packageCodes: ['11-1-101', '11-1-999', '22-3-305'],
    });
    const correctedDetail = await orders.detail(campusId, runner, id);
    expect(correctedDetail.packages?.map((p) => p.code)).toEqual(['11-1-101', '11-1-999', '22-3-305']);
    expect(correctedDetail.pickupCode).toContain('11-1-999');

    const pOverview = (await photos.upload(runner, id, 'pickup', file)).id;
    const pWay0 = (await photos.upload(runner, id, 'pickup', file)).id;
    const pWay1 = (await photos.upload(runner, id, 'pickup', file)).id;
    const pWay2 = (await photos.upload(runner, id, 'pickup', file)).id;

    // 缺少第 3 件面单照应拒绝
    await expect(
      orders.mutate(campusId, runner, id, 'pickup', {
        photos: [
          { kind: 'overview', photoId: pOverview },
          { kind: 'waybill', photoId: pWay0, packageIndex: 0 },
          { kind: 'waybill', photoId: pWay1, packageIndex: 1 },
        ],
      }),
    ).rejects.toThrow(/全景图|面单/);

    // 缺少全景图应拒绝
    await expect(
      orders.mutate(campusId, runner, id, 'pickup', {
        photos: [
          { kind: 'waybill', photoId: pWay0, packageIndex: 0 },
          { kind: 'waybill', photoId: pWay1, packageIndex: 1 },
          { kind: 'waybill', photoId: pWay2, packageIndex: 2 },
        ],
      }),
    ).rejects.toThrow(/全景图/);

    // 拍齐 1 张全景图 + 3 张面单照成功进入配送中
    await orders.mutate(campusId, runner, id, 'pickup', {
      photos: [
        { kind: 'overview', photoId: pOverview },
        { kind: 'waybill', photoId: pWay0, packageIndex: 0 },
        { kind: 'waybill', photoId: pWay1, packageIndex: 1 },
        { kind: 'waybill', photoId: pWay2, packageIndex: 2 },
      ],
    });
    const buyerDetail = await orders.detail(campusId, buyer, id);
    expect(buyerDetail.status).toBe('delivering');
    expect(buyerDetail.packageCount).toBe(3);
    expect(buyerDetail.packages?.map((p) => p.code)).toEqual(['11-1-101', '11-1-999', '22-3-305']);
    expect(buyerDetail.pickupPhotos).toHaveLength(4);

    const adminDetail = await admin.detail(campusId, id);
    expect(adminDetail.pickupPhotos).toHaveLength(4);
    expect(adminDetail.packages).toHaveLength(3);

    await admin.action(campusId, id, 'ops', { action: 'terminate', reason: '清理' });
  });

  it('加急配送费每单固定计收、券仅抵扣基础费、100%归跑腿员且大厅置顶，大厅三态tab正常脱敏', async () => {
    await admin.save(campusId, 'settings', { ...settings, urgentFee: 200 }, 'ops');
    const c = await finance.claim(buyer, campusId, couponTemplate); // 600分全额券
    const items = [
      { size: 'small' as const, code: 'U-001' },
      { size: 'small' as const, code: 'U-002' },
    ];
    // 基础费 400 + 加急 200；券只能抵扣基础费 400，仍需实付 200 加急费
    const q = await orders.quote(campusId, buyer, {
      stationId: 's1',
      buildingId,
      mode: 'downstairs',
      items,
      urgent: true,
      couponId: c.id,
    });
    expect(q.fee).toBe(400);
    expect(q.urgent).toBe(true);
    expect(q.urgentFee).toBe(200);
    expect(q.discount).toBe(400);
    expect(q.payable).toBe(200);

    const created = await orders.create(campusId, buyer, {
      ...base('downstairs'),
      quotedFee: 400,
      quotedUrgentFee: 200,
      items,
      urgent: true,
      couponId: c.id,
    });
    const urgentId = String(created.id);
    // 实付 200 > 0，创建后为待支付（非免支付）
    expect(created.status).toBe('pending_payment');
    expect(created.tip).toBe(200);
    // 基础跑腿分成 400*70% = 280，加上 100% 加急费 200 = 480
    expect(created.reward).toBe(480);

    // 模拟支付成功进入大厅，同时建一笔普通免支付单对比排序
    await db.parcelOrder.update({
      where: { id: urgentId },
      data: { status: 'waiting', effectiveAt: new Date(), acceptBy: new Date(Date.now() + 3600000) },
    });
    const normal = await free('downstairs');
    const normalId = String(normal.id);

    const waitingHall = await orders.hall(campusId, runner, { tab: 'waiting' });
    expect(waitingHall.list.findIndex((o) => o.id === urgentId)).toBeLessThan(
      waitingHall.list.findIndex((o) => o.id === normalId),
    );

    // 接单、取件、交付、完结 → 跑腿员入账应含 100% 加急费（480分）
    await orders.mutate(campusId, runner, urgentId, 'accept', {});
    const hallAll = await orders.hall(campusId, outsider, { tab: 'all' });
    const waitingIdx = hallAll.list.findIndex((o) => o.id === normalId);
    const takenIdx = hallAll.list.findIndex((o) => o.id === urgentId);
    expect(waitingIdx).toBeGreaterThanOrEqual(0);
    expect(takenIdx).toBeGreaterThan(waitingIdx);
    const takenRow = hallAll.list[takenIdx]!;
    expect(takenRow.taken).toBe(true);
    expect(takenRow.canAccept).toBe(false);
    expect(takenRow.actions).toEqual([]);
    expect(takenRow).not.toHaveProperty('pickupCode');
    expect(takenRow).not.toHaveProperty('room');

    const acceptedOnly = await orders.hall(campusId, outsider, { tab: 'accepted' });
    expect(acceptedOnly.list.some((o) => o.id === urgentId)).toBe(true);
    expect(acceptedOnly.list.every((o) => o.taken === true)).toBe(true);

    // 兼容线上老版小程序：未传 tab 默认仅返回 waiting，避免老端把已接单误显为「仅本栋可接」
    const legacyDefault = await orders.hall(campusId, outsider, {});
    expect(legacyDefault.list.some((o) => o.id === normalId)).toBe(true);
    expect(legacyDefault.list.some((o) => o.id === urgentId)).toBe(false);
    expect(legacyDefault.list.every((o) => o.taken === false)).toBe(true);

    const pO = (await photos.upload(runner, urgentId, 'pickup', file)).id;
    const pW0 = (await photos.upload(runner, urgentId, 'pickup', file)).id;
    const pW1 = (await photos.upload(runner, urgentId, 'pickup', file)).id;
    await orders.mutate(campusId, runner, urgentId, 'pickup', {
      photos: [
        { kind: 'overview', photoId: pO },
        { kind: 'waybill', photoId: pW0, packageIndex: 0 },
        { kind: 'waybill', photoId: pW1, packageIndex: 1 },
      ],
    });
    const pD = (await photos.upload(runner, urgentId, 'delivery', file)).id;
    await orders.mutate(campusId, runner, urgentId, 'deliver', { photo: pD });
    await orders.mutate(campusId, buyer, urgentId, 'confirm', {});
    expect(await db.parcelPosting.count({ where: { orderId: urgentId, role: 'runner', payee: runner, amount: 480 } })).toBe(1);

    await orders.mutate(campusId, buyer, normalId, 'cancel', {});
    await admin.save(campusId, 'settings', settings, 'ops');
  });

  it('专职人员按性别和负责楼栋匹配自动派单（男栋派男专职、女栋派女专职、限定楼栋仅派本楼寝室单）', async () => {
    const maleBld = campusId + '-male-b';
    const femaleBld = campusId + '-female-b';
    await db.building.createMany({
      data: [
        { id: maleBld, name: '男生1栋', campusId, gender: 'male' },
        { id: femaleBld, name: '女生2栋', campusId, gender: 'female' },
      ],
    });
    const runnerUser = await db.user.findUniqueOrThrow({ where: { id: runner }, select: { phone: true } });
    const outsiderUser = await db.user.findUniqueOrThrow({ where: { id: outsider }, select: { phone: true } });
    await admin.save(
      campusId,
      'settings',
      {
        ...settings,
        autoAssignMinutes: 10,
        dedicatedRunners: [
          { phone: runnerUser.phone, gender: 'male', enabled: true, buildingIds: [maleBld] },
          { phone: outsiderUser.phone, gender: 'female', enabled: true, buildingIds: [femaleBld] },
        ],
      },
      'ops',
    );
    const c1 = await finance.claim(buyer, campusId, couponTemplate);
    const maleOrder = await orders.create(campusId, buyer, { ...base('room'), buildingId: maleBld, couponId: c1.id });
    const c2 = await finance.claim(buyer, campusId, couponTemplate);
    const femaleOrder = await orders.create(campusId, buyer, { ...base('room'), buildingId: femaleBld, couponId: c2.id });
    await db.parcelOrder.updateMany({
      where: { id: { in: [String(maleOrder.id), String(femaleOrder.id)] } },
      data: { effectiveAt: new Date(Date.now() - 15 * 60000) },
    });
    await timeouts.sweep(campusId);
    const mAfter = await db.parcelOrder.findUniqueOrThrow({ where: { id: String(maleOrder.id) } });
    const fAfter = await db.parcelOrder.findUniqueOrThrow({ where: { id: String(femaleOrder.id) } });
    expect(mAfter.runnerId).toBe(runner);
    expect(fAfter.runnerId).toBe(outsider);

    await admin.action(campusId, String(maleOrder.id), 'ops', { action: 'terminate', reason: '清理' });
    await admin.action(campusId, String(femaleOrder.id), 'ops', { action: 'terminate', reason: '清理' });
    await admin.save(campusId, 'settings', settings, 'ops');
  });

  it('管理员可手动指派与改派专职跑腿员，同时拦截非专职/下单人本人/已取件订单', async () => {
    await admin.save(
      campusId,
      'settings',
      {
        ...settings,
        dedicatedRunners: [
          { userId: runner, phone: '13800000002', name: '专职甲', gender: 'male', enabled: true, buildingIds: [buildingId] },
          { userId: outsider, phone: '13800000003', name: '专职乙', gender: 'female', enabled: true, buildingIds: [] },
        ],
      },
      'ops',
    );
    const created = await free('downstairs');
    const id = String(created.id);

    // 列表和详情均返回本校区启用的专职列表及实时在途单数
    const listed = await admin.list(campusId, {});
    expect(listed.dedicatedRunners.map((r) => r.userId)).toEqual(
      expect.arrayContaining([runner, outsider]),
    );

    // 拦截：下单人本人、非专职账号
    await expect(
      admin.action(campusId, id, 'ops', { action: 'assign-runner', runnerId: buyer }),
    ).rejects.toThrow('下单人本人');
    await expect(
      admin.action(campusId, id, 'ops', { action: 'assign-runner', runnerId: 'not-a-dedicated-runner' }),
    ).rejects.toThrow('专职跑腿员');

    // 正常指派待接单订单给专职甲（不填 reason 也可成功）
    const assigned = await admin.action(campusId, id, 'ops', {
      action: 'assign-runner',
      runnerId: runner,
    });
    expect(assigned.status).toBe('accepted');
    expect(assigned.runnerId).toBe(runner);
    expect(assigned.events.some((e) => e.kind === 'admin-assign')).toBe(true);
    expect(assigned.dedicatedRunners.find((r) => r.userId === runner)?.activeCount).toBeGreaterThanOrEqual(1);

    // 拦截：重复指派给当前接单人
    await expect(
      admin.action(campusId, id, 'ops', { action: 'assign-runner', runnerId: runner }),
    ).rejects.toThrow('当前接单人');

    // 正常改派未取件订单给专职乙
    const reassigned = await admin.action(campusId, id, 'ops', {
      action: 'assign-runner',
      runnerId: outsider,
      reason: '高峰调度改派',
    });
    expect(reassigned.status).toBe('accepted');
    expect(reassigned.runnerId).toBe(outsider);

    // 已取件（delivering）后不可再指派
    const pO = (await photos.upload(outsider, id, 'pickup', file)).id;
    const pW = (await photos.upload(outsider, id, 'pickup', file)).id;
    await orders.mutate(campusId, outsider, id, 'pickup', {
      photos: [
        { kind: 'overview', photoId: pO, packageIndex: 0 },
        { kind: 'waybill', photoId: pW, packageIndex: 0 },
      ],
    });
    await expect(
      admin.action(campusId, id, 'ops', { action: 'assign-runner', runnerId: runner }),
    ).rejects.toThrow('仅待接单或待取件');

    await admin.action(campusId, id, 'ops', { action: 'terminate', reason: '清理' });
    await admin.save(campusId, 'settings', settings, 'ops');
  });

  it('送到寝室超时先提示切楼下并自动退差额；取件规格不符加价需买家同意并支付差额后方可取件；姓名脱敏与接单筛选生效', async () => {
    // 1. 姓名脱敏规则：二字末位打*，三字中间打*，四字保留首尾
    const { id: roomOrderId } = await orders.create(campusId, buyer, {
      ...base(),
      mode: 'room',
      size: 'small',
      quotedFee: 300,
      floor: '3',
      room: '302',
      contactName: '张小明',
    });
    // 写入一笔已支付基础交易模拟微信支付成功（300分 = small/room）
    await db.parcelTrade.create({
      data: {
        id: 'PFT_DOWN_' + Date.now(),
        orderId: roomOrderId,
        campusId,
        kind: 'base',
        amount: 300,
        status: 'paid',
        merchantId: 'mch-test',
        appId: 'app-test',
        transactionId: 'wx-test-down-' + Date.now(),
        expiresAt: new Date(Date.now() + 600000),
      },
    });
    await db.parcelOrder.update({
      where: { id: roomOrderId },
      data: {
        status: 'waiting',
        effectiveAt: new Date(),
        acceptBy: new Date(Date.now() - 1000),
      },
    });

    // 首次超时不直接关单，而是留在大厅并标记 roomDowngradeSuggested=true
    await timeouts.sweep(campusId);
    const prompted = await orders.detail(campusId, buyer, roomOrderId);
    expect(prompted.status).toBe('waiting');
    expect(prompted.mode).toBe('room');
    expect(prompted.roomDowngradeSuggested).toBe(true);
    expect(prompted.downgradeRefundPreview).toBe(100); // 300 -> 200 退 100 分
    expect(prompted.actions).toContain('downgrade-downstairs');

    // 买家同意切换送到楼下 → 自动退差额 100 分，费用改为 200 分
    const downgraded = await orders.mutate(campusId, buyer, roomOrderId, 'downgrade-downstairs', {});
    expect(downgraded.mode).toBe('downstairs');
    expect(downgraded.fee).toBe(200);
    expect(downgraded.roomDowngradeSuggested).toBe(false);
    expect(downgraded.downgradedFromRoom).toBe(true);
    const refundLines = await db.parcelRefundLine.findMany({ where: { orderId: roomOrderId } });
    expect(refundLines.reduce((s, r) => s + r.amount, 0)).toBe(100);

    // 2. 跑腿员接单后，查看脱敏收货人姓名（张小明 -> 张*明），并测试接单列表多维筛选
    await orders.mutate(campusId, runner, roomOrderId, 'accept', { canEnter: false });
    const runnerView = await orders.detail(campusId, runner, roomOrderId);
    expect(runnerView.contactName).toBe('张*明');
    expect(runnerView.contactMask).toBe('张*明');
    expect(runnerView.actions).toContain('request-surcharge');

    const downstairsList = await orders.list(runner, campusId, {
      role: 'runner',
      mode: 'downstairs',
      urgent: 'false',
    });
    expect(downstairsList.list.some((x) => x.id === roomOrderId)).toBe(true);
    const urgentOnlyList = await orders.list(runner, campusId, {
      role: 'runner',
      urgent: 'true',
    });
    expect(urgentOnlyList.list.some((x) => x.id === roomOrderId)).toBe(false);

    // 3. 跑腿员发现货物为大件（200 -> 500，需补差 300 分）拍证明照片并发起加价
    const scPhotoId = (await photos.upload(runner, roomOrderId, 'surcharge', file)).id;
    const afterReq = await orders.mutate(campusId, runner, roomOrderId, 'request-surcharge', {
      targetSizes: ['large'],
      reason: '实际为大纸箱，超过小件规格',
      photos: [scPhotoId],
    });
    expect(afterReq.surcharge?.status).toBe('pending');
    expect(afterReq.surcharge?.amount).toBe(300);
    expect(afterReq.surcharge?.photos).toEqual([scPhotoId]);
    expect(afterReq.actions).not.toContain('pickup');
    expect(afterReq.actions).toContain('cancel-surcharge');
    // 买家有权查看加价证明照片
    await expect(
      photos.read(scPhotoId, { actorId: buyer, orderId: roomOrderId }),
    ).resolves.toBeDefined();

    // 加价待支付期间，拦截直接取件
    const pO = (await photos.upload(runner, roomOrderId, 'pickup', file)).id;
    const pW = (await photos.upload(runner, roomOrderId, 'pickup', file)).id;
    await expect(
      orders.mutate(campusId, runner, roomOrderId, 'pickup', {
        photos: [
          { kind: 'overview', photoId: pO, packageIndex: 0 },
          { kind: 'waybill', photoId: pW, packageIndex: 0 },
        ],
      }),
    ).rejects.toThrow('待消费者同意并支付差额');

    // 买家看到待支付差额操作，创建加价交易并模拟微信支付回调成功
    const buyerView = await orders.detail(campusId, buyer, roomOrderId);
    expect(buyerView.actions).toContain('pay-surcharge');
    expect(buyerView.actions).toContain('reject-surcharge');
    const scTradeId = 'PFS_TEST_' + Date.now();
    await db.parcelTrade.create({
      data: {
        id: scTradeId,
        orderId: roomOrderId,
        campusId,
        kind: 'surcharge:' + buyerView.surcharge!.id,
        amount: 300,
        status: 'pending',
        merchantId: 'mch-test',
        appId: 'app-test',
        expiresAt: new Date(Date.now() + 600000),
      },
    });
    await finance.onPaid({
      out_trade_no: scTradeId,
      transaction_id: 'wx-test-sc-' + Date.now(),
      amount: { total: 300 },
      mchid: 'mch-test',
      appid: 'app-test',
    });

    // 补差完成后：规格升级为 large，服务费升级为 500，解锁取件进入配送中
    const unlocked = await orders.detail(campusId, runner, roomOrderId);
    expect(unlocked.size).toBe('large');
    expect(unlocked.fee).toBe(500);
    expect(unlocked.surcharge?.status).toBe('paid');
    expect(unlocked.actions).toContain('pickup');
    expect(unlocked.actions).not.toContain('request-surcharge');
    await expect(
      orders.mutate(campusId, runner, roomOrderId, 'request-surcharge', {
        targetSizes: ['large'],
        extraAmount: 100,
        reason: '重复加价测试',
      }),
    ).rejects.toThrow('无需重复发起');
    const picked = await orders.mutate(campusId, runner, roomOrderId, 'pickup', {
      photos: [
        { kind: 'overview', photoId: pO, packageIndex: 0 },
        { kind: 'waybill', photoId: pW, packageIndex: 0 },
      ],
    });
    expect(picked.status).toBe('delivering');

    await admin.action(campusId, roomOrderId, 'ops', { action: 'terminate', reason: '清理' });
  });

  afterAll(async () => {
    const where = { campusId };
    const ids = (await db.parcelOrder.findMany({ where, select: { id: true } })).map((o) => o.id);
    const byOrders = { orderId: { in: ids } };
    const userIds = (await db.user.findMany({ where, select: { id: true } })).map((u) => u.id);
    await db.auditLog.deleteMany({ where });
    await db.parcelEvent.deleteMany({ where: byOrders });
    await db.parcelPhoto.deleteMany({ where: byOrders });
    await db.parcelRefundLine.deleteMany({ where: byOrders });
    await db.parcelTrade.deleteMany({ where: byOrders });
    await db.parcelFinanceState.deleteMany({ where });
    await db.parcelPosting.deleteMany({ where });
    await db.parcelOrder.deleteMany({ where });
    await db.parcelVoucher.deleteMany({ where });
    await db.parcelCouponTemplate.deleteMany({ where });
    await db.parcelConfig.deleteMany({ where });
    await db.parcelRunner.deleteMany({ where: { userId: { in: userIds } } });
    await db.notification.deleteMany({ where: { userId: { in: userIds } } });
    await db.address.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.building.deleteMany({ where });
    await db.campus.deleteMany({ where: { id: campusId } });
    await db.$disconnect();
  });
});
