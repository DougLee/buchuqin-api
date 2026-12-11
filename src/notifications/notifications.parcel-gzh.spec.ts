import { NotificationsService } from './notifications.service';
import type { PrismaService } from '../database/prisma.service';

describe('NotificationsService.notifyParcelOrderProgress 3-tier fallback', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  const baseOrder = {
    id: 'ttt-1211-01',
    campusId: 'campus-hbut',
    buyerId: 'buyer-1',
    stationName: '菜鸟南门驿站',
    buildingName: '西区 5 栋',
    fee: 200,
    discount: 0,
  };

  function makeService() {
    const db = {
      campus: {
        findUnique: jest.fn().mockResolvedValue({ organizationId: 'org-a' }),
      },
      organization: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'org-a',
          wxAppId: 'wxc814687e5ae26924',
          gzhAppId: null,
          gzhSecret: null,
          gzhToken: null,
          gzhTemplateId: null,
        }),
      },
      userGzhBinding: {
        findUnique: jest.fn().mockResolvedValue({ gzhOpenid: 'og-openid-1' }),
      },
    };
    return new NotificationsService(db as unknown as PrismaService);
  }

  beforeEach(() => {
    process.env.WX_GZH_APPID = 'wxf8064977bebdbd4f';
    process.env.WX_GZH_SECRET = 'sec-gzh';
    process.env.WX_GZH_TOKEN = 'tok-gzh';
    process.env.WX_GZH_TEMPLATE_ID = 'tmpl-42995';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('falls back from detail page (40165) to orders page', async () => {
    const calls: Array<Record<string, unknown>> = [];
    global.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      if (s.includes('stable_token') || s.includes('cgi-bin/token')) {
        return { json: async () => ({ access_token: 'tok', expires_in: 7200 }) } as Response;
      }
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      calls.push(body);
      if (calls.length === 1) {
        return { json: async () => ({ errcode: 40165, errmsg: 'invalid weapp pagepath' }) } as Response;
      }
      return { json: async () => ({ errcode: 0, errmsg: 'ok' }) } as Response;
    }) as typeof fetch;

    const svc = makeService();
    await svc.notifyParcelOrderProgress(baseOrder, 'accepted');

    expect(calls).toHaveLength(2);
    expect(calls[0].miniprogram).toEqual({
      appid: 'wxc814687e5ae26924',
      pagepath: 'pages/parcel/detail?id=ttt-1211-01',
    });
    expect(calls[1].miniprogram).toEqual({
      appid: 'wxc814687e5ae26924',
      pagepath: 'pages/orders/index',
    });
  });

  it('falls back to plain template card when mini-program is unlinked', async () => {
    const calls: Array<Record<string, unknown>> = [];
    global.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      if (s.includes('stable_token') || s.includes('cgi-bin/token')) {
        return { json: async () => ({ access_token: 'tok', expires_in: 7200 }) } as Response;
      }
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      calls.push(body);
      if (calls.length <= 2) {
        return { json: async () => ({ errcode: 40013, errmsg: 'invalid appid' }) } as Response;
      }
      return { json: async () => ({ errcode: 0, errmsg: 'ok' }) } as Response;
    }) as typeof fetch;

    const svc = makeService();
    await svc.notifyParcelOrderProgress(baseOrder, 'picked_up');

    expect(calls).toHaveLength(3);
    expect(calls[2].miniprogram).toBeUndefined();
  });

  it('stops immediately on 43004 (unsubscribed) without fallback retries', async () => {
    const calls: Array<Record<string, unknown>> = [];
    global.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      if (s.includes('stable_token') || s.includes('cgi-bin/token')) {
        return { json: async () => ({ access_token: 'tok', expires_in: 7200 }) } as Response;
      }
      calls.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      return { json: async () => ({ errcode: 43004, errmsg: 'require subscribe' }) } as Response;
    }) as typeof fetch;

    const svc = makeService();
    await svc.notifyParcelOrderProgress(baseOrder, 'delivered');

    expect(calls).toHaveLength(1);
  });
});
