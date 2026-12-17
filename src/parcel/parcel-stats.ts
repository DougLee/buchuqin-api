import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { DAY_MS, parseBeijingDateStart } from '../common/time';
import { modes, sizes, requireThat } from './parcel-rules';

function dateBoundary(value: string | undefined, end = false) {
  if (!value) return undefined;
  requireThat(/^\d{4}-\d{2}-\d{2}$/.test(value), '日期格式错误');
  const date = parseBeijingDateStart(value);
  requireThat(Number.isFinite(+date), '日期无效');
  return end ? new Date(+date + DAY_MS) : date;
}
export async function parcelStats(
  db: PrismaService,
  campusId: string,
  q: Record<string, string>,
) {
  const from = dateBoundary(q.from),
    to = dateBoundary(q.to, true);
  requireThat(!from || !to || from < to, '起止日期无效');
  const filters = [Prisma.sql`o."campusId"=${campusId}`];
  if (q.size) {
    requireThat(
      sizes.some((s) => s === q.size),
      '规格无效',
    );
    filters.push(Prisma.sql`o.size=${q.size}`);
  }
  if (q.mode) {
    requireThat(
      modes.some((m) => m === q.mode),
      '配送方式无效',
    );
    filters.push(Prisma.sql`o.mode=${q.mode}`);
  }
  const period = (timestamp: Prisma.Sql) => {
    const terms = [...filters];
    if (from) terms.push(Prisma.sql`${timestamp} >= ${from}`);
    if (to) terms.push(Prisma.sql`${timestamp} < ${to}`);
    return Prisma.join(terms, ' AND ');
  };
  const [rows, refunds] = await Promise.all([
    db.$queryRaw<
      Record<string, number | null>[]
    >`SELECT count(*)::int AS effective,
      count(o."acceptedAt")::int AS accepted,count(o."completedAt")::int AS completed,
      count(o."issueAt")::int AS issues,count(*) FILTER (WHERE o.status NOT IN ('closed','completed'))::int AS "inProgress",
      count(*) FILTER (WHERE o.snapshot->>'originalFee'=o.snapshot->>'originalDiscount')::int AS "zeroOrders",
      count(o."couponId") FILTER (WHERE o.status <> 'closed')::int AS "couponCount",
      coalesce(sum(o.discount) FILTER (WHERE o.status <> 'closed'),0)::float AS "couponDiscount",
      round(avg(EXTRACT(EPOCH FROM o."completedAt"-o."effectiveAt")/60)::numeric,1)::float AS "avgMinutes",
      coalesce(sum((o.snapshot->>'originalDiscount')::integer),0)::float AS "originalDiscount",
      coalesce(sum(f."campusCost"),0)::float AS "campusCost",coalesce(sum(f."platformCost"),0)::float AS "platformCost",
      coalesce(sum((f.targets->>'runner')::integer),0)::float AS runner,coalesce(sum((f.targets->>'station')::integer),0)::float AS station,
      coalesce(sum((f.targets->>'campus')::integer),0)::float AS campus,coalesce(sum((f.targets->>'platform')::integer),0)::float AS platform
      FROM "ParcelOrder" o LEFT JOIN "ParcelFinanceState" f ON f."orderId"=o.id WHERE o."effectiveAt" IS NOT NULL AND ${period(Prisma.sql`o."effectiveAt"`)}`,
    db.$queryRaw<
      { refunded: number; refundAmount: number }[]
    >`SELECT COUNT(DISTINCT r."orderId")::int AS refunded, COALESCE(SUM(r.amount),0)::float AS "refundAmount" FROM "ParcelRefundLine" r JOIN "ParcelOrder" o ON o.id=r."orderId" WHERE r.status='succeeded' AND ${period(Prisma.sql`r."updatedAt"`)}`,
  ]);
  const { runner, station, campus, platform, ...summary } = rows[0];
  return {
    ...summary,
    ...refunds[0],
    net: { runner, station, campus, platform },
    asOf: new Date(),
  };
}
