-- Store parcel photos as WebP objects in COS; retain nullable content for legacy rows & local tests.
ALTER TABLE "ParcelPhoto"
  ADD COLUMN IF NOT EXISTS "storageKey" TEXT,
  ADD COLUMN IF NOT EXISTS "mime" TEXT NOT NULL DEFAULT 'image/jpeg';

ALTER TABLE "ParcelPhoto"
  ALTER COLUMN "content" DROP NOT NULL;

ALTER TABLE "ParcelPhoto"
  ALTER COLUMN "mime" SET DEFAULT 'image/webp';
