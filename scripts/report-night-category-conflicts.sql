-- Remaining night category assignments requiring review after IKYXZJ.
SELECT n."campusId", n.id AS "nightCatalogId", n.name, nc.name AS "nightCategory",
       n."warehouseProductId", wc.name AS "warehouseCategory",
       CASE WHEN w.id IS NULL THEN '缺少本校区实物关联' ELSE '分类待核对' END AS reason
FROM "Product" n
JOIN "Category" nc ON nc.id = n."categoryId"
LEFT JOIN "Product" w ON w.id = n."warehouseProductId" AND w."campusId" = n."campusId" AND NOT w."nightCatalog"
LEFT JOIN "Category" wc ON wc.id = w."categoryId"
WHERE n."nightCatalog" AND (w.id IS NULL OR nc."campusId" <> n."campusId" OR nc.name <> wc.name)
ORDER BY n."campusId", n.name, n.id;
