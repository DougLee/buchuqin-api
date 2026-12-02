import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { ParcelLedger } from './parcel-finance-ledger';

class Earnings extends ParcelLedger {}

describe('个人订单收益和每周收款', () => {
  const db = new PrismaService();
  const ledger = new Earnings(db);
  const campusId = 'spec-earnings-' + randomUUID(),
    runner = randomUUID();
  it('同账两单仅记一次真实到账，补款周账关联原账，未知实付与其他收款方隔离', async () => {
    const id = randomUUID(),
      next = randomUUID(),
      historic = randomUUID(),
      other = randomUUID();
    const base = {
      campusId,
      payee: runner,
      role: 'runner',
      amount: 2000,
      payable: 2000,
      carryIn: 0,
      carryOut: 0,
      status: 'paid',
      paidAt: new Date(),
      reference: 'private-bank-reference',
      actor: 'private-operator',
    };
    await db.parcelBill.createMany({
      data: [
        {
          ...base,
          id,
          period: '2026-11-02',
          transferAmount: 1500,
          differenceBillId: next,
        },
        {
          ...base,
          id: next,
          period: '2026-11-16',
          amount: 500,
          payable: 500,
          transferAmount: 500,
        },
        { ...base, id: historic, period: '2026-10-19', transferAmount: null },
        {
          ...base,
          id: other,
          period: '2026-10-26',
          payee: 'different-' + runner,
          differenceBillId: next,
          transferAmount: 100,
        },
        {
          ...base,
          period: '2026-10-26',
          role: 'station',
          differenceBillId: next,
          transferAmount: 50,
        },
      ],
    });
    await db.parcelPosting.createMany({
      data: [800, 1200].map((amount) => ({
        campusId,
        payee: runner,
        role: 'runner',
        orderId: randomUUID(),
        reason: '订单收益',
        amount,
        billId: id,
      })),
    });
    const orders = await ledger.earnings(runner);
    expect(orders.total).toBe(2);
    expect(
      orders.list.map((p) => p.amount).sort((a, b) => Number(a) - Number(b)),
    ).toEqual([800, 1200]);
    for (const order of orders.list) {
      expect(order).toMatchObject({
        billId: id,
        billPeriod: '2026-11-02',
        status: 'unknown',
      });
      expect(order).not.toHaveProperty('transferAmount');
    }
    const statements = await ledger.earnings(runner, 1, 'bills');
    expect(statements.total).toBe(3);
    expect(statements.list.map((b) => b.id)).toEqual([next, id, historic]);
    expect(statements.list[0]).toMatchObject({
      payable: 500,
      transferAmount: 500,
      differenceSources: [{ period: '2026-11-02', amount: 500 }],
    });
    expect(statements.list[1]).toMatchObject({
      payable: 2000,
      transferAmount: 1500,
      differencePeriod: '2026-11-16',
    });
    expect(statements.list[2]).toMatchObject({
      transferAmount: null,
      differencePeriod: null,
    });
    for (const bill of statements.list) {
      for (const key of [
        'reference',
        'actor',
        'transferAttemptId',
        'payee',
        'orderId',
      ])
        expect(bill).not.toHaveProperty(key);
    }
    expect((await ledger.earnings(runner, 2, 'bills')).list).toEqual([]);
  }, 30000);

  afterAll(async () => {
    try {
      await db.parcelPosting.deleteMany({ where: { campusId } });
      await db.parcelBill.deleteMany({ where: { campusId } });
    } finally {
      await db.$disconnect();
    }
  });
});
