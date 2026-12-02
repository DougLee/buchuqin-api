ALTER TABLE "ParcelFinanceState"
  ADD COLUMN "pendingRefundPayer" TEXT,
  ADD COLUMN "pendingRefundGoodwill" BOOLEAN,
  ADD COLUMN "pendingIndependentIssue" BOOLEAN NOT NULL DEFAULT false;

-- Prior versions persisted the pending amount, but neither payer nor goodwill.
-- Keep both unknown. Retain unresolved physical reports when old rows cannot
-- distinguish the allocation task from the customer's current complaint.
WITH unresolved AS (
  SELECT DISTINCT ON (s."orderId") s."orderId", e.note
  FROM "ParcelFinanceState" s
  JOIN "ParcelOrder" o ON o.id = s."orderId" AND o."issueStatus" = 'open'
  JOIN "ParcelEvent" e ON e."orderId" = o.id
    AND e.kind IN ('report', 'receipt-reminder', 'pickup-overdue', 'takeover')
  WHERE s."pendingAllocation" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "ParcelEvent" resolved WHERE resolved."orderId" = o.id
      AND resolved.kind IN ('resolve', 'closed') AND resolved."createdAt" >= e."createdAt"
  )
  ORDER BY s."orderId", e."createdAt" DESC, e.id DESC
), retained AS (
  UPDATE "ParcelFinanceState" s SET "pendingIndependentIssue" = true
  FROM unresolved u WHERE s."orderId" = u."orderId" RETURNING s."orderId"
)
UPDATE "ParcelOrder" o SET "issueReason" = u.note
FROM unresolved u JOIN retained r ON r."orderId" = u."orderId"
WHERE o.id = u."orderId" AND u.note <> ''
  AND (o."issueReason" IS NULL OR o."issueReason" LIKE '部分退款涉及两笔交易，待核原服务费及加价退款分配：%');
