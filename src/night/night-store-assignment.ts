import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { assertNightEnabled } from '../common/night-access';
import type { NightInventoryService } from './night-inventory.service';

type Tx = Prisma.TransactionClient;

class UnresolvedDeposit extends BadRequestException {
  constructor(
    readonly storeId: string,
    readonly campusId: string,
  ) {
    super('有尚未确认支付结果的押金单，请待微信支付完成或关闭后重试交接');
  }
}

/** Query the gateway only for an otherwise authorized transfer, outside assignment locks.
 * A retry rechecks the store, staff and balance, including any newly arrived payment. */
export async function withDepositReview<T>(
  write: () => Promise<T>,
  orders?: {
    reconcileStoreDeposits(storeId: string, campusId: string): Promise<void>;
  },
): Promise<T> {
  const checked = new Set<string>();
  for (;;) {
    try {
      return await write();
    } catch (error) {
      if (
        !(error instanceof UnresolvedDeposit) ||
        !orders?.reconcileStoreDeposits ||
        checked.has(error.storeId)
      )
        throw error;
      checked.add(error.storeId);
      await orders.reconcileStoreDeposits(error.storeId, error.campusId);
    }
  }
}

// Staff and night-store admin forms edit the same assignments. Lock before reading
// either binding so concurrent transfers, deletes and role changes see one another.
export async function lockManagerAssignments(
  tx: Tx,
  mode: 'read' | 'write' = 'write',
) {
  const key = 'staff-manager-assignments';
  if (mode === 'read')
    await tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${key}))::text`;
  else await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))::text`;
}

export function assertSameDutyBuilding(
  staff: { dayDuty: boolean; buildingId: string | null },
  nightBuildingId: string,
) {
  if (staff.dayDuty && staff.buildingId !== nightBuildingId)
    throw new BadRequestException(
      '兼任楼长的白天负责楼栋必须与夜店所在楼栋一致',
    );
}

export async function setNightStoreManager(
  tx: Tx,
  inventory: NightInventoryService,
  storeId: string,
  campusId: string,
  managerId: string | null,
  allowReplacement: boolean,
  expectedManagerId?: string | null,
) {
  const store = await inventory.lockStore(tx, storeId);
  if (store.campusId !== campusId)
    throw new NotFoundException('本校区无此夜店');
  if (
    expectedManagerId !== undefined &&
    store.managerStaffId !== expectedManagerId
  )
    throw new ConflictException('该夜店负责人已变更，请刷新后重试');
  if (store.managerStaffId === managerId) return;
  if (managerId) {
    await assertNightEnabled(tx, campusId);
    const staff = await tx.staff.findFirst({
      where: {
        id: managerId,
        campusId,
        role: 'building-manager',
        status: { not: 'deleted' },
      },
      select: { id: true, buildingId: true, dayDuty: true },
    });
    if (!staff)
      throw new BadRequestException('夜店负责人须为本校区在职正式楼长');
    if (store.managerStaffId && !allowReplacement)
      throw new BadRequestException('该夜店已有负责人，请从夜宵店铺办理交接');
    const existing = await tx.nightStore.findFirst({
      where: { managerStaffId: managerId, id: { not: storeId } },
      select: { id: true },
    });
    if (existing)
      throw new BadRequestException('该楼长已绑定其他夜店，请先办理交接');
    assertSameDutyBuilding(staff, store.buildingId);
  }
  const [quota, stock, stockOrders, reports, orders, depositPayments] =
    await Promise.all([
      inventory.summary(storeId, tx),
      tx.nightProduct.count({
        where: {
          storeId,
          OR: [{ stock: { gt: 0 } }, { frozenStock: { gt: 0 } }],
        },
      }),
      tx.nightStockOrder.count({
        where: {
          storeId,
          status: { in: ['requested', 'approved', 'shipped'] },
        },
      }),
      tx.nightInventoryReport.count({ where: { storeId, status: 'pending' } }),
      tx.nightOrder.count({
        where: {
          storeId,
          OR: [
            {
              status: {
                in: [
                  'pending-payment',
                  'pending-accept',
                  'delivering',
                  'delivered',
                  'cancelling',
                ],
              },
            },
            { afterSaleStatus: { in: ['requested', 'refund-processing'] } },
            {
              refund: {
                is: {
                  status: {
                    in: ['requested', 'submitting', 'processing', 'unknown'],
                  },
                },
              },
            },
          ],
        },
      }),
      // Local 'closed' only means a new tier superseded the intent; a payment callback can still arrive.
      tx.nightDepositOrder.count({
        where: { storeId, status: { in: ['pending', 'closed'] } },
      }),
    ]);
  if (depositPayments) throw new UnresolvedDeposit(storeId, campusId);
  if (
    quota.usedQuota ||
    stock ||
    stockOrders ||
    reports ||
    orders ||
    (store.managerStaffId && store.deposit > 0)
  )
    throw new BadRequestException(
      '请先清点库存、结清押金、处理未完备货、订单售后和盘点报损，再交接楼长',
    );
  await tx.nightStore.update({
    where: { id: store.id },
    data: { managerStaffId: managerId },
  });
  const changedStaff = [store.managerStaffId, managerId].filter(
    (id): id is string => id !== null,
  );
  await tx.staff.updateMany({
    where: { id: { in: changedStaff }, dutyReviewPending: true },
    data: { dutyReviewPending: false },
  });
}
