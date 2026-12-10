-- 跑腿服务组织级/校区级双开关（对齐夜宵经营 nightEnabled 双层授权）
ALTER TABLE "Organization" ADD COLUMN IF NOT EXISTS "parcelEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Campus" ADD COLUMN IF NOT EXISTS "parcelEnabled" BOOLEAN NOT NULL DEFAULT false;

-- 回填存量已开放跑腿服务的校区与所属组织，保证升级零中断
UPDATE "Campus" c
SET "parcelEnabled" = true
FROM "ParcelConfig" pc
WHERE pc."campusId" = c.id
  AND (pc.platform->>'enabled')::boolean IS TRUE;

UPDATE "Organization" o
SET "parcelEnabled" = true
FROM "Campus" c
WHERE c."organizationId" = o.id
  AND c."parcelEnabled" = true;
