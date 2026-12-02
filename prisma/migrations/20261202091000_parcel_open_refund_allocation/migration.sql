ALTER TABLE "ParcelFinanceState" ADD COLUMN "pendingAllocation" INTEGER;

-- Older versions stored the pending cumulative amount only in the review text.
UPDATE "ParcelFinanceState"
SET "pendingAllocation" = substring(review from '：([0-9]+)分$')::integer
WHERE review ~ '^部分退款涉及两笔交易，待核原服务费及加价退款分配：[0-9]+分$';

UPDATE "ParcelOrder" o
SET "issueStatus" = 'open',
    "issueReason" = s.review,
    "issueAt" = CASE WHEN o."issueStatus" = 'open' THEN COALESCE(o."issueAt", s."updatedAt") ELSE s."updatedAt" END,
    "issueRespondedAt" = CASE WHEN o."issueStatus" = 'open' THEN o."issueRespondedAt" END,
    "issuePlanAt" = CASE WHEN o."issueStatus" = 'open' THEN o."issuePlanAt" END
FROM "ParcelFinanceState" s
WHERE s."orderId" = o.id AND s."pendingAllocation" IS NOT NULL;

-- Requalify any unbilled historical postings only after the open case is resolved.
UPDATE "ParcelPosting" p SET "eligibleAt" = NULL
FROM "ParcelOrder" o
WHERE p."orderId" = o.id AND o."issueStatus" = 'open'
  AND p."eligibleAt" IS NOT NULL AND p."billId" IS NULL;
