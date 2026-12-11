-- 既有校区及楼栋继续沿用无起送门槛的夜宵规则。
ALTER TABLE "Campus" ADD COLUMN "nightDeliveryThreshold" INTEGER NOT NULL DEFAULT 0
  CHECK ("nightDeliveryThreshold" >= 0);
ALTER TABLE "Building" ADD COLUMN "nightDeliveryThreshold" INTEGER NOT NULL DEFAULT 0
  CHECK ("nightDeliveryThreshold" >= 0);
