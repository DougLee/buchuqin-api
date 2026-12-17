import type { Prisma } from '@prisma/client';

export interface AdvisoryLockOptions {
  /** Use PostgreSQL `hashtextextended(key, 0)` (64-bit) instead of `hashtext(key)` (32-bit). */
  extended?: boolean;
  /** Acquire a shared lock (`pg_advisory_xact_lock_shared`) instead of an exclusive lock. */
  shared?: boolean;
}

/**
 * Acquire a PostgreSQL transaction-scoped advisory lock (`pg_advisory_xact_lock`).
 *
 * Supported key modes (preserving exact PostgreSQL lock keys):
 * - Numeric lock ID: `advisoryLock(tx, 728281001)` -> `pg_advisory_xact_lock(728281001)`
 * - Numeric namespace + numeric key: `advisoryLock(tx, ns, id)` -> `pg_advisory_xact_lock(ns, id)`
 * - Numeric namespace + string key: `advisoryLock(tx, ns, key)` -> `pg_advisory_xact_lock(ns, hashtext(key))`
 * - String key: `advisoryLock(tx, 'night-catalog-', campusId)` -> `pg_advisory_xact_lock(hashtext('night-catalog-' + campusId))`
 *   (pass `{ extended: true }` for `hashtextextended(fullKey, 0)`).
 */
export async function advisoryLock(
  tx: Prisma.TransactionClient,
  namespace: number | string,
  key?: string | number,
  opts?: AdvisoryLockOptions,
): Promise<void> {
  const shared = opts?.shared === true;
  if (typeof namespace === 'number') {
    if (key === undefined) {
      if (shared) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${namespace})`;
      } else {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${namespace})`;
      }
      return;
    }
    if (typeof key === 'number') {
      if (shared) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${namespace}, ${key})`;
      } else {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${namespace}, ${key})`;
      }
      return;
    }
    if (shared) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${namespace}, hashtext(${key}))`;
    } else {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${namespace}, hashtext(${key}))`;
    }
    return;
  }

  const fullKey = key === undefined ? namespace : `${namespace}${key}`;
  if (opts?.extended) {
    if (shared) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${fullKey}, 0))`;
    } else {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${fullKey}, 0))`;
    }
    return;
  }
  if (shared) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${fullKey}))`;
  } else {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${fullKey}))`;
  }
}
