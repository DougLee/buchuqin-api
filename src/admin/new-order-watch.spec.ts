import { AdminService } from './admin.service';

describe('AdminService.newOrderWatch', () => {
  it('returns todayPaid along with day, nightAfterSale, night, and parcel refund watermarks scoped by campus', async () => {
    const db = {
      order: {
        count: jest.fn().mockResolvedValue(3),
        findFirst: jest.fn().mockResolvedValue({
          id: 'ord-1',
          orderNo: 'BCQ202612100001',
          payableAmount: 1800,
        }),
      },
      refund: {
        count: jest.fn().mockResolvedValue(2),
        findFirst: jest.fn().mockResolvedValue({
          id: 'ref-day-1',
          amount: 1200,
          order: { orderNo: 'BCQ202612100002' },
        }),
      },
      nightOrder: {
        count: jest.fn().mockResolvedValue(1),
        findFirst: jest.fn().mockResolvedValue({
          id: 'night-ord-1',
          orderNo: 'N202612100003',
          payableAmount: 2500,
        }),
      },
      nightRefund: {
        count: jest.fn().mockResolvedValue(1),
        findFirst: jest.fn().mockResolvedValue({
          id: 'night-ref-1',
          totalAmount: 900,
          order: { orderNo: 'N202612100004' },
        }),
      },
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ count: 2 }])
        .mockResolvedValueOnce([
          { id: 'parcel-ref-1', orderNo: 'test-1210-01', amount: 400 },
        ]),
    };

    const service = new (AdminService as unknown as new (d: unknown) => AdminService)(db);
    const res = await service.newOrderWatch('campus-hbut');

    expect(res).toEqual({
      todayPaid: 3,
      latest: { id: 'ord-1', orderNo: 'BCQ202612100001', payableAmount: 1800 },
      refunds: {
        day: {
          count: 2,
          latest: { id: 'ref-day-1', orderNo: 'BCQ202612100002', amount: 1200 },
        },
        nightAfterSale: {
          count: 1,
          latest: { id: 'night-ord-1', orderNo: 'N202612100003', amount: 2500 },
        },
        night: {
          count: 1,
          latest: { id: 'night-ref-1', orderNo: 'N202612100004', amount: 900 },
        },
        parcel: {
          count: 2,
          latest: { id: 'parcel-ref-1', orderNo: 'test-1210-01', amount: 400 },
        },
      },
    });
    expect(db.refund.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ order: { campusId: 'campus-hbut' } }),
      }),
    );
    expect(db.nightOrder.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          afterSaleStatus: 'requested',
          store: { campusId: 'campus-hbut' },
        }),
      }),
    );
    expect(db.nightRefund.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ store: { campusId: 'campus-hbut' } }),
      }),
    );
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('handles empty refund channels and unscoped HQ queries cleanly', async () => {
    const db = {
      order: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      refund: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      nightOrder: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      nightRefund: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ count: 0 }])
        .mockResolvedValueOnce([]),
    };

    const service = new (AdminService as unknown as new (d: unknown) => AdminService)(db);
    const res = await service.newOrderWatch('');

    expect(res).toEqual({
      todayPaid: 0,
      latest: null,
      refunds: {
        day: { count: 0, latest: null },
        nightAfterSale: { count: 0, latest: null },
        night: { count: 0, latest: null },
        parcel: { count: 0, latest: null },
      },
    });
    expect(db.refund.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { createdAt: { gte: expect.any(Date) } },
      }),
    );
  });
});
