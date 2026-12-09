import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { ParcelLedger } from './parcel-finance-ledger';

class Earnings extends ParcelLedger {}

describe('个人订单收益与周账单分页', () => {
  const db = new PrismaService();
  const ledger = new Earnings(db);
  const campusId = 'spec-earnings-' + randomUUID();
  const runner = randomUUID();

  it('按订单和按周账单分别查询个人收益，不泄露内部凭证字段', async () => {
    const billId = randomUUID();
    await db.parcelBill.create({
      data: {
        id: billId,
        campusId,
        payee: runner,
        role: 'runner',
        period: '2026-12-07',
        amount: 2000,
        payable: 2000,
        carryIn: 0,
        carryOut: 0,
        status: 'paid',
        paidAt: new Date(),
        transferAmount: 2000,
        reference: 'private-bank-ref',
        actor: 'ops',
      },
    });
    await db.parcelPosting.createMany({
      data: [800, 1200].map((amount) => ({
        campusId,
        payee: runner,
        role: 'runner',
        orderId: randomUUID(),
        reason: '订单完成结算',
        amount,
        billId,
      })),
    });

    const orders = await ledger.earnings(runner);
    expect(orders.summary.settled).toBe(2000);
    expect(orders.total).toBe(2);
    expect(orders.list.map((p) => p.amount).sort((a, b) => a - b)).toEqual([800, 1200]);
    expect(orders.list.every((p) => p.status === 'paid' && p.billPeriod === '2026-12-07')).toBe(true);

    const bills = await ledger.earnings(runner, 1, 'bills');
    expect(bills.total).toBe(1);
    expect(bills.list[0]).toMatchObject({ id: billId, payable: 2000, status: 'paid' });
    expect(bills.list[0]).not.toHaveProperty('reference');
    expect(bills.list[0]).not.toHaveProperty('actor');
  });

  afterAll(async () => {
    await db.parcelPosting.deleteMany({ where: { campusId } });
    await db.parcelBill.deleteMany({ where: { campusId } });
    await db.$disconnect();
  });
});
