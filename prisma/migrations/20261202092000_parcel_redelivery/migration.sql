ALTER TABLE "ParcelOrder" ADD COLUMN "receiptRemindedAt" TIMESTAMP(3);

-- The old takeover kept the previous delivery active even after the parcel changed hands.
-- Preserve its proof in the audit trail before reopening those uncompleted deliveries.
WITH affected AS (
  SELECT o.id, o."deliveryPhoto", o."deliveredAt",
         (SELECT e.id FROM "ParcelEvent" e WHERE e."orderId" = o.id AND e.kind = 'takeover'
          ORDER BY e."createdAt" DESC, e.id DESC LIMIT 1) AS takeover
  FROM "ParcelOrder" o
  WHERE o."pickedAt" IS NOT NULL AND o."deliveredAt" IS NOT NULL
    AND (o.status = 'delivering' OR (o.status = 'delivered' AND o."runnerId" IS NULL))
), archive AS (
  UPDATE "ParcelEvent" e
  SET note = concat_ws(' · ', e.note, '原送达时间 ' || a."deliveredAt"::text, '原送达凭证 ' || a."deliveryPhoto")
  FROM affected a WHERE e.id = a.takeover
  RETURNING e."orderId"
)
UPDATE "ParcelOrder" o
SET status = 'delivering', "deliveredAt" = NULL, "deliveryPhoto" = NULL
FROM archive a WHERE o.id = a."orderId";

UPDATE "ParcelOrder" o
SET "receiptRemindedAt" = (
  SELECT max(e."createdAt") FROM "ParcelEvent" e
  WHERE e."orderId" = o.id AND e.kind = 'receipt-reminder' AND e."createdAt" >= o."deliveredAt"
)
WHERE o.status = 'delivered' AND o."deliveredAt" IS NOT NULL;
