-- Existing lines used their primary key as the merchant refund number.
ALTER TABLE "ParcelRefundLine"
  ADD COLUMN "merchantRefundNo" TEXT,
  ADD COLUMN "gatewayStatus" TEXT;

CREATE UNIQUE INDEX "ParcelRefundLine_merchantRefundNo_key"
  ON "ParcelRefundLine" ("merchantRefundNo");
