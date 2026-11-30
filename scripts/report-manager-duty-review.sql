-- Run before rollout to identify current double assignments and confirm actual duties with each campus.
SELECT s."campusId", s.id AS "staffId", s.name, s.building AS "dayBuilding",
       n.id AS "nightStoreId", b.name AS "nightBuilding"
FROM "Staff" s JOIN "NightStore" n ON n."managerStaffId" = s.id
JOIN "Building" b ON b.id = n."buildingId"
WHERE s.role = 'building-manager' AND s.status <> 'deleted'
ORDER BY s."campusId", s.name, b.name;
