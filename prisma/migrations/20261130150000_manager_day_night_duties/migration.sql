BEGIN;

-- Existing accounts retain their day access and payroll pending campus review.
ALTER TABLE "Staff" ADD COLUMN IF NOT EXISTS "dayDuty" BOOLEAN NOT NULL DEFAULT true;

-- Seed once on existing deployments. Re-running the migration must never reopen a
-- confirmed assignment. A schema created by db push already has this column and
-- therefore contains no pre-migration staff to classify.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = '"Staff"'::regclass AND attname = 'dutyReviewPending' AND NOT attisdropped
  ) THEN
    ALTER TABLE "Staff" ADD COLUMN "dutyReviewPending" BOOLEAN NOT NULL DEFAULT false;
    UPDATE "Staff" AS staff SET "dutyReviewPending" = true
      WHERE staff.role = 'building-manager' AND staff.status <> 'deleted' AND staff."dayDuty"
        AND EXISTS (
          SELECT 1 FROM "NightStore" AS store
          WHERE store."managerStaffId" = staff.id AND store."campusId" = staff."campusId"
        );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "Staff_active_day_manager_building_key"
  ON "Staff" ("buildingId")
  WHERE role = 'building-manager' AND status <> 'deleted' AND "dayDuty" AND "buildingId" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "NightStore_assigned_manager_key"
  ON "NightStore" ("managerStaffId") WHERE "managerStaffId" IS NOT NULL;

COMMIT;
