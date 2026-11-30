-- Extend the same menu grants that already allow the corresponding single operation.
WITH routes(previous, additional) AS (
  VALUES ('POST /admin/night/catalog/import', 'POST /admin/night/catalog/sync-on-sale'),
         ('PATCH /admin/night/catalog/:id', 'POST /admin/night/catalog/batch-status')
), additions AS (
  SELECT m.id, string_agg(r.additional, ',' ORDER BY r.additional) AS perms
  FROM "AdminMenu" m
  JOIN routes r ON r.previous = ANY(regexp_split_to_array(btrim(m.perms, E' \t\n\r'), '\s*,\s*'))
  WHERE NOT (r.additional = ANY(regexp_split_to_array(btrim(m.perms, E' \t\n\r'), '\s*,\s*')))
  GROUP BY m.id
), changed AS (
  UPDATE "AdminMenu" m
  SET perms = concat_ws(',', m.perms, a.perms), "updatedAt" = CURRENT_TIMESTAMP
  FROM additions a WHERE a.id = m.id
  RETURNING m.id
)
UPDATE "RbacState" SET version = version + 1, "updatedAt" = CURRENT_TIMESTAMP
WHERE id = 'global' AND EXISTS (SELECT 1 FROM changed);
