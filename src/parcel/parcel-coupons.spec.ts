import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../database/prisma.service';
import { ParcelCouponService } from './parcel-finance-coupons';

function createMockDb() {
  const templates = new Map<string, any>();
  const vouchers: any[] = [];
  const audits: any[] = [];
  const users: any[] = [];
  const buildings: any[] = [];

  const db: any = {
    building: {
      findFirst: jest.fn(async ({ where }: any) =>
        buildings.find((b) => b.id === where.id && b.campusId === where.campusId) ?? null,
      ),
    },
    user: {
      findMany: jest.fn(async ({ where }: any) => {
        return users
          .filter((u) => {
            if (where.campusId && u.campusId !== where.campusId) return false;
            if (where.id?.in) return where.id.in.includes(u.id);
            if (where.OR) {
              return where.OR.some((cond: any) => {
                if (cond.phone?.in) return cond.phone.in.includes(u.phone);
                if (cond.verifiedPhone?.in) return cond.verifiedPhone.in.includes(u.verifiedPhone);
                return false;
              });
            }
            if (where.addresses?.some) {
              const cond = where.addresses.some;
              return (u.addresses ?? []).some(
                (a: any) =>
                  a.buildingId === cond.buildingId &&
                  (cond.floor === undefined || a.floor === cond.floor) &&
                  (!cond.room?.in || cond.room.in.includes(a.room)),
              );
            }
            return true;
          })
          .map((u) => ({ id: u.id }));
      }),
    },
    parcelConfig: {
      findUnique: jest.fn(async () => ({
        platform: { campusCouponBps: 7000, platformCouponBps: 3000 },
      })),
    },
    parcelCouponTemplate: {
      findUnique: jest.fn(async ({ where }: any) => templates.get(where.id) ?? null),
      update: jest.fn(async ({ where, data }: any) => {
        const t = templates.get(where.id);
        t.issued += data.issued.increment;
        return t;
      }),
    },
    parcelVoucher: {
      findMany: jest.fn(async ({ where }: any) =>
        vouchers
          .filter((v) => v.templateId === where.templateId && where.userId.in.includes(v.userId))
          .map((v) => ({ userId: v.userId })),
      ),
      createMany: jest.fn(async ({ data }: any) => {
        for (const row of data) vouchers.push({ id: `v-${vouchers.length + 1}`, ...row });
        return { count: data.length };
      }),
    },
    auditLog: {
      create: jest.fn(async ({ data }: any) => {
        audits.push(data);
        return data;
      }),
    },
    $queryRaw: jest.fn(async () => [{ id: 'tpl-1' }]),
    $transaction: jest.fn(async (fn: any) => fn(db)),
  };

  return { db: db as PrismaService, templates, vouchers, audits, users, buildings };
}

describe('ParcelCouponService.issueCoupon', () => {
  const future = new Date(Date.now() + 86_400_000);
  const past = new Date(Date.now() - 86_400_000);

  function seed(ctx: ReturnType<typeof createMockDb>) {
    ctx.buildings.push({ id: 'b-1', campusId: 'c-1' }, { id: 'b-other', campusId: 'c-2' });
    ctx.users.push(
      {
        id: 'u-1',
        campusId: 'c-1',
        phone: '13800000001',
        verifiedPhone: null,
        addresses: [{ buildingId: 'b-1', floor: 6, room: '612' }],
      },
      {
        id: 'u-2',
        campusId: 'c-1',
        phone: '',
        verifiedPhone: '13800000002',
        addresses: [{ buildingId: 'b-1', floor: 6, room: '613' }],
      },
      {
        id: 'u-3',
        campusId: 'c-1',
        phone: '13800000003',
        verifiedPhone: null,
        addresses: [{ buildingId: 'b-1', floor: 7, room: '701' }],
      },
      {
        id: 'u-other',
        campusId: 'c-2',
        phone: '13800000001',
        verifiedPhone: null,
        addresses: [{ buildingId: 'b-other', floor: 6, room: '612' }],
      },
    );
    ctx.templates.set('tpl-1', {
      id: 'tpl-1',
      campusId: 'c-1',
      name: '跑腿体验券',
      amount: 200,
      minSpend: 0,
      stock: 5,
      issued: 0,
      perUser: 2,
      active: true,
      startsAt: past,
      endsAt: future,
      public: false,
    });
  }

  it('issues by phones (matching both phone and verifiedPhone) scoped to campus and respects perUser', async () => {
    const ctx = createMockDb();
    seed(ctx);
    const svc = new ParcelCouponService(ctx.db);

    const first = await svc.issueCoupon(
      'c-1',
      'tpl-1',
      { phones: ['13800000001', '13800000002'], count: 2 },
      'admin-1',
    );
    expect(first).toEqual({
      issued: 4,
      targets: ['u-1', 'u-2'],
      skipped: 0,
      templateId: 'tpl-1',
    });
    expect(ctx.vouchers).toHaveLength(4);
    expect(ctx.templates.get('tpl-1').issued).toBe(4);
    expect(ctx.audits).toHaveLength(1);

    // Second issue for same phones + one new phone skips saturated users and grants only u-3
    const second = await svc.issueCoupon(
      'c-1',
      'tpl-1',
      { phones: ['13800000001', '13800000003'], count: 1 },
      'admin-1',
    );
    expect(second).toEqual({
      issued: 1,
      targets: ['u-3'],
      skipped: 1,
      templateId: 'tpl-1',
    });
    expect(ctx.templates.get('tpl-1').issued).toBe(5);
  });

  it('issues by buildingId + floor + roomNos and blocks cross-campus buildings', async () => {
    const ctx = createMockDb();
    seed(ctx);
    const svc = new ParcelCouponService(ctx.db);

    await expect(
      svc.issueCoupon('c-1', 'tpl-1', { buildingId: 'b-other' }, 'admin-1'),
    ).rejects.toThrow(BadRequestException);

    const res = await svc.issueCoupon(
      'c-1',
      'tpl-1',
      { buildingId: 'b-1', floor: 6, roomNos: ['612'], count: 1 },
      'admin-1',
    );
    expect(res).toEqual({
      issued: 1,
      targets: ['u-1'],
      skipped: 0,
      templateId: 'tpl-1',
    });
  });

  it('rejects when remaining stock is insufficient or targets match nobody', async () => {
    const ctx = createMockDb();
    seed(ctx);
    const svc = new ParcelCouponService(ctx.db);

    await expect(
      svc.issueCoupon('c-1', 'tpl-1', { phones: ['13999999999'] }, 'admin-1'),
    ).rejects.toThrow('定向条件未匹配到任何用户');

    // 3 users × 2 each = 6 > stock 5
    await expect(
      svc.issueCoupon('c-1', 'tpl-1', { buildingId: 'b-1', count: 2 }, 'admin-1'),
    ).rejects.toThrow('超过优惠券剩余额度');

    await expect(
      svc.issueCoupon('c-1', 'missing-tpl', { userId: 'u-1' }, 'admin-1'),
    ).rejects.toThrow(NotFoundException);
  });
});
