import { randomUUID } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { ParcelLedger, parcelWeek } from './parcel-finance-ledger';

class BillLedger extends ParcelLedger {
  settle() {
    return this.matureAndBill();
  }
}

describe('周账银行实付与同收款方差额', () => {
  jest.setTimeout(90_000);
  const db = new PrismaService();
  const ledger = new BillLedger(db);
  const campusId = 'spec-parcel-bill-' + randomUUID();
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
  const originalPeriod = parcelWeek(daysAgo(28)).period;
  const bankPeriod = parcelWeek(daysAgo(9)).period;
  const createBill = (payee: string, payable: number) =>
    db.parcelBill.create({
      data: {
        campusId,
        role: 'station',
        payee,
        period: originalPeriod,
        payable,
        issuedPayable: payable,
        amount: payable,
        carryIn: 0,
        carryOut: 0,
        status: 'payable',
      },
    });
  const record = (
    id: string,
    status: 'paid' | 'processing' | 'failed',
    actualAmount: number,
    expectedPayable: number,
    reconciled = false,
    reference = '测试银行凭证',
    attemptId = 'first-attempt',
  ) =>
    ledger.recordPayment(campusId, id, '测试财务', reference, status, {
      attemptId,
      actualAmount,
      expectedPayable,
      reconciled,
    });

  afterAll(async () => {
    try {
      await db.auditLog.deleteMany({ where: { campusId } });
      await db.parcelPayeeBalance.deleteMany({ where: { campusId } });
      await db.parcelBill.deleteMany({ where: { campusId } });
      await db.parcelPosting.deleteMany({ where: { campusId } });
      await db.parcelFinanceState.deleteMany({ where: { campusId } });
      await db.parcelOrder.deleteMany({ where: { campusId } });
    } finally {
      await db.$disconnect();
    }
  });

  it('100元线下已转、60元订单争议。登记40元账面与100元实付，在后期仅抵回60元', async () => {
    const payee = randomUUID();
    const original = await createBill(payee, 10_000);
    const order = await db.parcelOrder.create({
      data: {
        campusId,
        buyerId: 'buyer',
        requestId: randomUUID(),
        stationId: 'station',
        stationName: '驿站',
        buildingId: 'building',
        buildingName: '楼栋',
        size: 'small',
        mode: 'downstairs',
        point: '门口',
        requirement: '',
        fee: 6000,
        discount: 0,
        reward: 0,
        snapshot: { stationPayee: payee },
        pickupCode: '',
        pickupName: '',
        pickupPhone: '',
        contactName: '',
        contactPhone: '',
        floor: '',
        room: '',
        receiptCode: '',
        status: 'completed',
        payBy: daysAgo(30),
      },
    });
    await db.parcelPosting.create({
      data: {
        campusId,
        role: 'station',
        payee,
        orderId: order.id,
        amount: 6000,
        reason: '订单收益',
        eligibleAt: daysAgo(30),
        billId: original.id,
      },
    });
    await db.$transaction((tx) => ledger.hold(tx, order, '测试争议'));
    await expect(
      record(original.id, 'paid', 10000, 10000),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      await db.parcelBill.findUniqueOrThrow({ where: { id: original.id } }),
    ).toMatchObject({ status: 'payable', payable: 4000, transferAmount: null });
    const attempts = await Promise.all([
      record(original.id, 'paid', 10000, 10000, true),
      record(original.id, 'paid', 10000, 10000, true),
    ]);
    expect(attempts.map((bill) => bill.transferAmount)).toEqual([10000, 10000]);
    expect(
      await db.auditLog.count({
        where: { campusId, entityId: original.id, action: 'parcel.bill.paid' },
      }),
    ).toBe(1);
    await expect(
      record(original.id, 'paid', 4000, 4000, true),
    ).rejects.toThrow();
    await db.parcelBill.update({
      where: { id: original.id },
      data: { transferRecordedAt: daysAgo(9) },
    });
    await Promise.all([ledger.settle(), ledger.settle()]);
    const adjustment = await db.parcelBill.findFirstOrThrow({
      where: { campusId, payee, period: bankPeriod },
    });
    expect(adjustment).toMatchObject({
      role: 'station',
      payable: 0,
      amount: -6000,
      carryOut: -6000,
      status: 'no_payment',
    });
    const originalAfter = await db.parcelBill.findUniqueOrThrow({
      where: { id: original.id },
    });
    expect(originalAfter).toMatchObject({
      status: 'paid',
      payable: 4000,
      transferAmount: 10000,
      differenceBillId: adjustment.id,
    });
    const list = await ledger.bills(campusId);
    expect(
      list.list.find((b) => b.id === adjustment.id)?.differenceSources,
    ).toEqual([{ id: original.id, period: originalPeriod, amount: -6000 }]);
  });

  it('多个转账失败可以使用相同查询凭据，旧页面的回写不改变新尝试', async () => {
    const bill = await createBill(randomUUID(), 900);
    for (const attempt of ['A', 'B']) {
      await record(
        bill.id,
        'processing',
        900,
        900,
        false,
        '测试转账-' + attempt,
        attempt,
      );
      if (attempt === 'B') {
        await expect(
          record(bill.id, 'paid', 900, 900, true, '旧A回包', 'A'),
        ).rejects.toThrow('付款尝试已变化');
        await expect(
          record(bill.id, 'failed', 0, 900, false, '银行核对未到账', 'A'),
        ).rejects.toThrow('付款尝试已变化');
      }
      const failed = await record(
        bill.id,
        'failed',
        0,
        900,
        false,
        '银行核对未到账',
        attempt,
      );
      expect(failed).toMatchObject({
        status: 'payable',
        transferAmount: 0,
        transferAttemptId: attempt,
      });
    }
    await expect(
      record(bill.id, 'processing', 900, 900, false, '测试转账-A', 'A'),
    ).rejects.toThrow('尝试已结束');
    expect(
      await db.auditLog.count({
        where: { entityId: bill.id, action: 'parcel.bill.failed' },
      }),
    ).toBe(2);
  });

  it('历史已付账经原流水补核一次，保留原付款日并按补核周结转', async () => {
    const bill = await createBill(randomUUID(), 10_000);
    const originalDate = daysAgo(31);
    await db.parcelBill.update({
      where: { id: bill.id },
      data: {
        amount: 4000,
        payable: 4000,
        status: 'paid',
        paidAt: originalDate,
        actor: '旧操作员',
        reference: '旧凭证',
        transferAmount: null,
      },
    });
    await expect(
      record(bill.id, 'processing', 10_000, 4000, true),
    ).rejects.toThrow('不能登记付款');
    await expect(record(bill.id, 'paid', 10_000, 4000)).rejects.toMatchObject({
      status: 409,
    });
    const corrected = await record(bill.id, 'paid', 10_000, 4000, true);
    expect(corrected).toMatchObject({
      paidAt: originalDate,
      actor: '旧操作员',
      status: 'paid',
      transferAmount: 10_000,
    });
    expect(corrected.transferRecordedAt!.getTime()).toBeGreaterThan(
      daysAgo(1).getTime(),
    );
    await record(bill.id, 'paid', 10_000, 4000, true);
    expect(
      await db.auditLog.count({
        where: { entityId: bill.id, action: 'parcel.bill.paid' },
      }),
    ).toBe(1);
    await ledger.settle();
    expect(
      await db.parcelBill.count({ where: { campusId, payee: bill.payee } }),
    ).toBe(1);
  });
  it('少付可单独补出后期账单，核实失败的转账不计差额；账面已减至零仍可补录', async () => {
    const payee = randomUUID();
    const bill = await createBill(payee, 2000);
    await expect(
      ledger.recordPayment(campusId, bill.id, 'ops', '缺金额'),
    ).rejects.toThrow('银行流水金额');
    await record(bill.id, 'processing', 2000, 2000);
    await record(bill.id, 'failed', 0, 2000, false, '核实未到账');
    await record(bill.id, 'failed', 0, 2000, false, '核实未到账');
    expect(
      await db.parcelBill.findUniqueOrThrow({ where: { id: bill.id } }),
    ).toMatchObject({
      status: 'payable',
      transferAmount: 0,
      differenceBillId: null,
    });
    await expect(
      record(
        bill.id,
        'paid',
        1500,
        2000,
        false,
        '第二次转账',
        'second-attempt',
      ),
    ).rejects.toMatchObject({
      status: 409,
    });
    await record(
      bill.id,
      'paid',
      1500,
      2000,
      true,
      '真实支付15元的流水',
      'second-attempt',
    );
    await db.parcelBill.update({
      where: { id: bill.id },
      data: { transferRecordedAt: daysAgo(9) },
    });
    await ledger.settle();
    const next = await db.parcelBill.findFirstOrThrow({
      where: { campusId, payee, period: bankPeriod },
    });
    expect(next).toMatchObject({
      amount: 500,
      payable: 500,
      status: 'payable',
    });

    const zero = await createBill(randomUUID(), 800);
    await db.parcelBill.update({
      where: { id: zero.id },
      data: { amount: 0, payable: 0, status: 'no_payment' },
    });
    await record(zero.id, 'processing', 800, 800, true);
    const paid = await record(zero.id, 'paid', 800, 0);
    expect(paid).toMatchObject({
      payable: 0,
      transferAmount: 800,
      status: 'paid',
    });
    const neverPayable = await createBill(randomUUID(), 0);
    await expect(record(neverPayable.id, 'paid', 800, 0, true)).rejects.toThrow(
      '不能登记付款',
    );
  });
});
