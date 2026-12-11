import 'reflect-metadata';
import { NotificationsService } from './notifications.service';
import type { PrismaService } from '../database/prisma.service';

/** 楼长交接提醒双通道路由（IKXOTD）：服务号优先（绑定表+垫片），
 *  失败/未绑定回退订阅消息；组织未配 gzh 时维持现状。 */
describe('楼长推送服务号通道（IKXOTD）', () => {
  const makeDb = (gzhReady: boolean) => {
    const orgRow = gzhReady
      ? {
          id: 'org-x',
          name: '测试组织',
          shortName: '测试',
          wxAppId: 'wx-user-app',
          wxSecret: 'sec-user',
          deliveryWxAppId: 'wx-delivery-app',
          deliveryWxSecret: 'sec-dl',
          deliveryNotifyTemplateId: 'tmpl-delivery',
          gzhAppId: 'wx-gzh-app',
          gzhSecret: 'sec-gzh',
          gzhToken: 'tok',
          gzhTemplateId: 'tmpl-gzh',
        }
      : {
          id: 'org-x',
          name: '测试组织',
          shortName: '测试',
          wxAppId: 'wx-user-app',
          wxSecret: 'sec-user',
          deliveryWxAppId: 'wx-delivery-app',
          deliveryWxSecret: 'sec-dl',
          deliveryNotifyTemplateId: 'tmpl-delivery',
          gzhAppId: null,
          gzhSecret: null,
          gzhToken: null,
          gzhTemplateId: null,
        };
    return {
      order: {
        findUnique: jest.fn().mockResolvedValue({
          campusId: 'campus-1',
          address: { buildingId: 'b1', buildingName: '学子楼', room: '302' },
          orderNo: 'BCQTEST01',
          payableAmount: 1800,
        }),
      },
      campus: { findUnique: jest.fn().mockResolvedValue({ organizationId: 'org-x' }) },
      organization: { findUnique: jest.fn().mockResolvedValue(orgRow) },
      staff: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'm1', role: 'building-manager', openid: 'oSub', gzhOpenid: 'oLegacy' },
        ]),
        update: jest.fn().mockResolvedValue({}),
      },
    } as unknown as PrismaService;
  };

  const makeService = (db: PrismaService) => new NotificationsService(db);

  const runArrive = async (svc: NotificationsService) =>
    svc.notifyManagerOnArrive('order-1');

  it('有服务号绑定：走服务号模板，不发订阅消息', async () => {
    const db = makeDb(true);
    const svc = makeService(db);
    const resolve = jest
      .spyOn(svc as unknown as { resolveStaffGzhOpenid: jest.Mock }, 'resolveStaffGzhOpenid')
      .mockResolvedValue('oBinding');
    const gzh = jest
      .spyOn(svc as unknown as { sendGzhTemplate: jest.Mock }, 'sendGzhTemplate')
      .mockResolvedValue(undefined);
    const sub = jest
      .spyOn(svc as unknown as { sendStaffSubscribe: jest.Mock }, 'sendStaffSubscribe')
      .mockResolvedValue('ok');
    await runArrive(svc);
    expect(resolve).toHaveBeenCalledWith('m1', 'wx-gzh-app', 'oLegacy');
    expect(gzh).toHaveBeenCalledWith(
      'oBinding',
      expect.objectContaining({
        character_string2: { value: 'BCQTEST01' },
        thing4: { value: '学子楼 302' },
      }),
      expect.objectContaining({ appId: 'wx-gzh-app' }),
      'wx-delivery-app',
      'pages/task/detail?id=task-building-manager-order-1',
      // 道哥 2026-12-08：成功留痕用的场景标签（到楼下）
      { scene: 'manager-arrive', staffId: 'm1', orderId: 'order-1' },
    );
    expect(sub).not.toHaveBeenCalled();
  });

  it('配送中提醒与到楼下用不同的场景标签，便于按场景筛日志', async () => {
    const svc = makeService(makeDb(true));
    jest
      .spyOn(svc as unknown as { resolveStaffGzhOpenid: jest.Mock }, 'resolveStaffGzhOpenid')
      .mockResolvedValue('oBinding');
    const gzh = jest
      .spyOn(svc as unknown as { sendGzhTemplate: jest.Mock }, 'sendGzhTemplate')
      .mockResolvedValue(undefined);
    await svc.notifyManagersOnDepart('order-1');
    expect(gzh.mock.calls[0][5]).toEqual({
      scene: 'manager-depart',
      staffId: 'm1',
      orderId: 'order-1',
    });
  });

  /**
   * 道哥 2026-12-08：成功也记日志。背景——此前只有失败才留痕，排查「大雄
   * 服务号推送没有了」时日志里 0 条，无法区分「都成功了」和「根本没触发」
   * （实测通道正常）。这里不走 fetch 桩之外的真实网络，直接驱动私有方法并
   * 断言 logger 调用。
   */
  describe('服务号发送成功留痕', () => {
    const originalFetch = global.fetch;
    afterEach(() => {
      global.fetch = originalFetch;
      jest.restoreAllMocks();
    });

    const call = async (svc: NotificationsService, sendReply: unknown) => {
      // 两次请求：先取 access_token，再发模板消息。按 URL 区分应答。
      global.fetch = jest.fn(async (input: unknown) =>
        new Response(
          JSON.stringify(
            String(input).includes('stable_token')
              ? { access_token: 'offline-token', expires_in: 7200 }
              : sendReply,
          ),
          { status: 200 },
        ),
      ) as typeof fetch;
      await svc['sendGzhTemplate'](
        'oGzhOpenidForTest',
        { thing4: { value: 'x' } },
        { appId: 'wx-gzh-app', secret: 's', token: 't', templateId: 'tmpl' },
        'wx-delivery-app',
        'pages/tasks/index',
        { scene: 'night-new-order', staffId: 'staff-9', orderId: 'order-7' },
      );
    };

    it('发送成功：记一条 INFO，含场景/员工/订单/openid 前缀/msgid', async () => {
      const svc = makeService(makeDb(true));
      const info = jest
        .spyOn((svc as unknown as { logger: { log: jest.Mock } }).logger, 'log')
        .mockImplementation(() => undefined);
      await call(svc, { errcode: 0, errmsg: 'ok', msgid: '4816817379500474000' });
      expect(info).toHaveBeenCalledTimes(1);
      const line = info.mock.calls[0][0] as string;
      expect(line).toContain('服务号消息已发送');
      expect(line).toContain('scene=night-new-order');
      expect(line).toContain('staff=staff-9');
      expect(line).toContain('order=order-7');
      expect(line).toContain('msgid=4816817379500474000');
      // openid 只留前缀，不把整串写进日志
      expect(line).toContain('oGzhOpen');
      expect(line).not.toContain('oGzhOpenidForTest');
    });

    it('微信返回错误：不记成功日志，原样抛错交给调用方回退', async () => {
      const svc = makeService(makeDb(true));
      const info = jest
        .spyOn((svc as unknown as { logger: { log: jest.Mock } }).logger, 'log')
        .mockImplementation(() => undefined);
      await expect(call(svc, { errcode: 40003, errmsg: 'invalid openid' })).rejects.toThrow(
        'gzh send 40003 invalid openid',
      );
      expect(info).not.toHaveBeenCalled();
    });
  });

  it('无绑定：回退订阅消息（现状行为）', async () => {
    const db = makeDb(true);
    const svc = makeService(db);
    jest
      .spyOn(svc as unknown as { resolveStaffGzhOpenid: jest.Mock }, 'resolveStaffGzhOpenid')
      .mockResolvedValue(null);
    const gzh = jest
      .spyOn(svc as unknown as { sendGzhTemplate: jest.Mock }, 'sendGzhTemplate')
      .mockResolvedValue(undefined);
    const sub = jest
      .spyOn(svc as unknown as { sendStaffSubscribe: jest.Mock }, 'sendStaffSubscribe')
      .mockResolvedValue('ok');
    await runArrive(svc);
    expect(gzh).not.toHaveBeenCalled();
    expect(sub).toHaveBeenCalledWith('m1', 'oSub', expect.anything(), expect.anything(), 'pages/task/detail?id=task-building-manager-order-1');
  });

  it('服务号发送失败：warn 后订阅消息兜底', async () => {
    const db = makeDb(true);
    const svc = makeService(db);
    jest
      .spyOn(svc as unknown as { resolveStaffGzhOpenid: jest.Mock }, 'resolveStaffGzhOpenid')
      .mockResolvedValue('oBinding');
    jest
      .spyOn(svc as unknown as { sendGzhTemplate: jest.Mock }, 'sendGzhTemplate')
      .mockRejectedValue(new Error('43004 非关注用户'));
    const sub = jest
      .spyOn(svc as unknown as { sendStaffSubscribe: jest.Mock }, 'sendStaffSubscribe')
      .mockResolvedValue('ok');
    await runArrive(svc);
    expect(sub).toHaveBeenCalled();
  });

  it('企微到楼提醒只投递给该员工单独绑定的账号', async () => {
    const env = { ...process.env };
    Object.assign(process.env, {
      WECOM_CORPID: 'test-corp', WECOM_CORPSECRET: 'offline', WECOM_AGENTID: '1',
      WECOM_TEST_USERID: 'unrelated', WECOM_STAFF_USERIDS: JSON.stringify({ day: 'day-wecom', multi: 'a|b', all: '@all' }),
    });
    const send = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'offline' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: 0 })));
    try {
      const service = makeService(makeDb(false));
      for (const id of ['unbound', 'multi', 'all']) await service.wecomToStaff(id, '到楼');
      expect(send).not.toHaveBeenCalled();
      await service.wecomToStaff('day', '到楼');
      expect(send).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toMatchObject({ touser: 'day-wecom' });
    } finally {
      send.mockRestore();
      for (const key of ['WECOM_CORPID', 'WECOM_CORPSECRET', 'WECOM_AGENTID', 'WECOM_TEST_USERID', 'WECOM_STAFF_USERIDS']) {
        if (env[key] === undefined) delete process.env[key];
        else process.env[key] = env[key];
      }
    }
  });

  it('组织未配 gzh 四项：不查绑定，直接订阅消息（现状零变化）', async () => {
    const db = makeDb(false);
    const svc = makeService(db);
    const resolve = jest
      .spyOn(svc as unknown as { resolveStaffGzhOpenid: jest.Mock }, 'resolveStaffGzhOpenid');
    const sub = jest
      .spyOn(svc as unknown as { sendStaffSubscribe: jest.Mock }, 'sendStaffSubscribe')
      .mockResolvedValue('ok');
    await runArrive(svc);
    expect(resolve).not.toHaveBeenCalled();
    expect(sub).toHaveBeenCalled();
  });
});
