-- Add nullable stock balance snapshots to InventoryTxn (metadata-only, safe online migration).
ALTER TABLE "InventoryTxn"
  ADD COLUMN IF NOT EXISTS "afterStock" INTEGER,
  ADD COLUMN IF NOT EXISTS "afterActualStock" INTEGER;
