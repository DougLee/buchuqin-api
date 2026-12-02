ALTER TABLE "ParcelBill"
  ADD COLUMN "issuedPayable" INTEGER,
  ADD COLUMN "transferAmount" INTEGER,
  ADD COLUMN "transferAttemptId" TEXT,
  ADD COLUMN "transferRecordedAt" TIMESTAMP(3),
  ADD COLUMN "differenceBillId" TEXT;

-- Original weekly postings matured before the bill was created. Subsequent
-- negative postings on that bill represent reductions of its original payable.
UPDATE "ParcelBill" b
SET "issuedPayable" = b.payable + COALESCE((
  SELECT SUM(-p.amount)::integer FROM "ParcelPosting" p
  WHERE p."billId" = b.id AND p.amount < 0 AND p."createdAt" >= b."createdAt"
), 0);

-- An old receipt attached after a reduction does not prove how much the
-- bank transferred. Keep the original status, date and evidence for review.
UPDATE "ParcelBill"
SET "transferAmount" = payable,
    "transferRecordedAt" = CASE WHEN status = 'paid' THEN "paidAt" END
WHERE status IN ('paid', 'processing') AND "issuedPayable" = payable;

-- Existing unsettled payments already have a distinct immutable bill ID.
UPDATE "ParcelBill" SET "transferAttemptId" = id WHERE status='processing';

CREATE INDEX "ParcelBill_status_differenceBillId_transferRecordedAt_idx"
  ON "ParcelBill"("status", "differenceBillId", "transferRecordedAt");
