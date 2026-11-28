-- IKYP6O：标识提交时预留库存的新单，存量单沿用审核预留口径。
ALTER TABLE "NightStockOrder" ADD COLUMN IF NOT EXISTS "reservedOnRequest" BOOLEAN NOT NULL DEFAULT false;
