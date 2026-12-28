import { Prisma } from '@prisma/client';

export interface ProductStockSnapshot {
  stock: number;
  lockedStock: number;
  nightReservedStock: number;
}

export function actualStockOf(snap: ProductStockSnapshot): number {
  return (
    Number(snap.stock) +
    Number(snap.lockedStock) +
    Number(snap.nightReservedStock)
  );
}

/**
 * 统一写入总仓出入库流水并落变动后结存快照（可售 + 实物）。
 * 调用方须先在事务内完成 Product 更新（持有行锁），再调用本函数以保证
 * 流水顺序与结存快照在高并发下严格一致。
 */
export async function recordInventoryTxn(
  tx: Prisma.TransactionClient,
  params: {
    productId: string;
    type: string;
    delta: number;
    reason: string;
    operator: string;
    snapshot?: ProductStockSnapshot | null;
    afterStock?: number | null;
    afterActualStock?: number | null;
  },
) {
  const afterStock =
    params.afterStock !== undefined
      ? params.afterStock
      : params.snapshot
        ? Number(params.snapshot.stock)
        : null;
  const afterActualStock =
    params.afterActualStock !== undefined
      ? params.afterActualStock
      : params.snapshot
        ? actualStockOf(params.snapshot)
        : null;
  return tx.inventoryTxn.create({
    data: {
      productId: params.productId,
      type: params.type,
      delta: params.delta,
      afterStock,
      afterActualStock,
      reason: params.reason,
      operator: params.operator,
    },
  });
}
