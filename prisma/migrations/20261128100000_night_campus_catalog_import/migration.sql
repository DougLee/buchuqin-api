-- IKYP57：区分校区商品导入、历史官方导入和手动建档。
ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "nightImportedFromCampus" BOOLEAN NOT NULL DEFAULT false;
