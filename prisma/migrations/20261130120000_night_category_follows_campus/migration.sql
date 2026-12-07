-- The warehouse SKU is the source for a linked night product's category.
CREATE INDEX IF NOT EXISTS "Product_warehouseProductId_idx" ON "Product" ("warehouseProductId");

-- Some historical warehouse SKUs still reference the platform category. Keep the
-- night category campus-local; a missing local alias starts hidden on day shelves.
CREATE OR REPLACE FUNCTION night_local_warehouse_category(source_id text, target_campus text)
RETURNS text LANGUAGE plpgsql AS $fn$
DECLARE source_category "Category"%ROWTYPE; local_id text; BEGIN
  SELECT * INTO STRICT source_category FROM "Category" WHERE id = source_id;
  IF source_category."campusId" = target_campus THEN
    RETURN source_id;
  END IF;
  SELECT id INTO local_id FROM "Category"
    WHERE "campusId" = target_campus AND name = source_category.name;
  IF local_id IS NULL THEN
    INSERT INTO "Category" (id, "campusId", name, hidden)
      VALUES (gen_random_uuid()::text, target_campus, source_category.name, true)
      ON CONFLICT ("campusId", name) DO UPDATE SET name = EXCLUDED.name
      RETURNING id INTO local_id;
  END IF;
  RETURN local_id;
END;
$fn$;

-- This lock serializes import/link creation with a concurrent warehouse category
-- change. FOR KEY SHARE would allow a non-key category update to slip through.
CREATE OR REPLACE FUNCTION night_inherit_category_on_link() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE source_id text; BEGIN
  -- Older API instances can still send a category when saving a night price.
  -- Accept a category-only change solely when it aligns with the warehouse.
  -- A plain SELECT avoids locking the parent after the child was already locked.
  IF TG_OP = 'UPDATE' AND NEW."warehouseProductId" IS NOT DISTINCT FROM OLD."warehouseProductId"
      AND NEW."campusId" = OLD."campusId" AND OLD."nightCatalog" THEN
    IF NEW."categoryId" <> OLD."categoryId" THEN
      SELECT w."categoryId" INTO source_id FROM "Product" w
        WHERE w.id = NEW."warehouseProductId" AND w."campusId" = NEW."campusId" AND NOT w."nightCatalog";
      IF NOT FOUND THEN
        -- Treat an existing invalid link as unlinked until the operator repairs it.
        IF NOT EXISTS (SELECT 1 FROM "Category" WHERE id = NEW."categoryId" AND "campusId" = NEW."campusId") THEN
          RAISE EXCEPTION '分类不存在或不属于该校区' USING ERRCODE = '23514';
        END IF;
      ELSIF NOT EXISTS (
        SELECT 1 FROM "Category" source JOIN "Category" local ON local.name = source.name
        WHERE source.id = source_id AND local.id = NEW."categoryId" AND local."campusId" = NEW."campusId"
      ) THEN
        NEW."categoryId" := OLD."categoryId";
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  SELECT w."categoryId" INTO source_id FROM "Product" w
    WHERE w.id = NEW."warehouseProductId" AND w."campusId" = NEW."campusId"
      AND NOT w."nightCatalog" FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION '夜店商品必须关联本校区的实物商品' USING ERRCODE = '23514';
  END IF;
  NEW."categoryId" := night_local_warehouse_category(source_id, NEW."campusId");
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE TRIGGER night_inherit_category_on_link
BEFORE INSERT OR UPDATE OF "warehouseProductId", "campusId", "nightCatalog", "categoryId" ON "Product"
FOR EACH ROW WHEN (NEW."nightCatalog" AND NEW."warehouseProductId" IS NOT NULL)
EXECUTE FUNCTION night_inherit_category_on_link();

CREATE OR REPLACE FUNCTION night_follow_warehouse_category() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN
  -- Existing intentional mismatches stay available for explicit review.
  UPDATE "Product" n SET
    "categoryId" = night_local_warehouse_category(NEW."categoryId", NEW."campusId"),
    "updatedAt" = CURRENT_TIMESTAMP
  WHERE n."warehouseProductId" = NEW.id AND n."nightCatalog" AND n."campusId" = NEW."campusId"
    AND (n."categoryId" = OLD."categoryId" OR EXISTS (
      SELECT 1 FROM "Category" source JOIN "Category" local ON local.name = source.name
      WHERE source.id = OLD."categoryId" AND source."campusId" <> NEW."campusId"
        AND local.id = n."categoryId" AND local."campusId" = NEW."campusId"
    ));
  RETURN NULL;
END;
$fn$;

CREATE OR REPLACE TRIGGER night_follow_warehouse_category
AFTER UPDATE OF "categoryId" ON "Product"
FOR EACH ROW WHEN (NOT NEW."nightCatalog" AND NEW."categoryId" IS DISTINCT FROM OLD."categoryId")
EXECUTE FUNCTION night_follow_warehouse_category();

-- Repair only the default night category, with a verified physical SKU link.
UPDATE "Product" n SET
  "categoryId" = night_local_warehouse_category(w."categoryId", n."campusId"),
  "updatedAt" = CURRENT_TIMESTAMP
FROM "Product" w JOIN "Category" source ON source.id = w."categoryId", "Category" fallback
WHERE n."nightCatalog" AND NOT w."nightCatalog"
  AND n."warehouseProductId" = w.id AND n."campusId" = w."campusId"
  AND fallback.id = n."categoryId" AND fallback."campusId" = n."campusId"
  AND fallback.name = '夜宵专供' AND source.name <> fallback.name;
