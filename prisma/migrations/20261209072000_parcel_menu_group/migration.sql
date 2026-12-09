-- 跑腿服务菜单组（g.parcel）：参考夜宵经营（g.night）拆分为独立菜单组，排在夜宵经营下边
-- 目录排序：g.ops=1 g.wh=2 g.supply=3 g.mkt=4 g.org=5 g.night=6 g.parcel=7 g.fin=8 g.sys=9
DO $$
DECLARE
  g_parcel_id  TEXT;
  old_id       TEXT;
  orders_id    TEXT;
  settings_id  TEXT;
  coupons_id   TEXT;
  finance_id   TEXT;
BEGIN
  -- 1. 调整目录排序，为 g.parcel=7 腾出紧跟 g.night=6 之后的位置
  UPDATE "AdminMenu" SET "orderNum" = 6, "updatedAt" = CURRENT_TIMESTAMP WHERE "code" = 'g.night' AND "orderNum" <> 6;
  UPDATE "AdminMenu" SET "orderNum" = 8, "updatedAt" = CURRENT_TIMESTAMP WHERE "code" = 'g.fin'   AND "orderNum" <> 8;
  UPDATE "AdminMenu" SET "orderNum" = 9, "updatedAt" = CURRENT_TIMESTAMP WHERE "code" = 'g.sys'   AND "orderNum" <> 9;

  -- 2. 创建目录：g.parcel 跑腿服务（type 0）
  IF NOT EXISTS (SELECT 1 FROM "AdminMenu" WHERE "code" = 'g.parcel') THEN
    INSERT INTO "AdminMenu" ("id", "code", "name", "type", "perms", "path", "viewPath", "icon", "orderNum", "isShow", "status", "updatedAt")
    VALUES ('g-parcel-20261209', 'g.parcel', '跑腿服务', 0, '', '', '', '', 7, true, 'active', CURRENT_TIMESTAMP);
  ELSE
    UPDATE "AdminMenu" SET "name" = '跑腿服务', "orderNum" = 7, "updatedAt" = CURRENT_TIMESTAMP WHERE "code" = 'g.parcel';
  END IF;
  SELECT "id" INTO g_parcel_id FROM "AdminMenu" WHERE "code" = 'g.parcel';

  -- 3. 创建 4 个子页面菜单（跑腿订单 / 跑腿配置 / 跑腿优惠券 / 跑腿结算）
  IF NOT EXISTS (SELECT 1 FROM "AdminMenu" WHERE "code" = 'parcel-orders') THEN
    INSERT INTO "AdminMenu" ("id", "code", "parentId", "name", "type", "perms", "path", "viewPath", "icon", "orderNum", "isShow", "status", "updatedAt")
    VALUES ('parcel-orders-20261209', 'parcel-orders', g_parcel_id, '跑腿订单', 1,
      'GET /admin/parcel/orders,GET /admin/parcel/orders/:id,GET /admin/parcel/photos/:id',
      '/parcel-orders', 'parcel-orders', 'orders', 1, true, 'active', CURRENT_TIMESTAMP);
  END IF;
  SELECT "id" INTO orders_id FROM "AdminMenu" WHERE "code" = 'parcel-orders';

  IF NOT EXISTS (SELECT 1 FROM "AdminMenu" WHERE "code" = 'parcel-settings') THEN
    INSERT INTO "AdminMenu" ("id", "code", "parentId", "name", "type", "perms", "path", "viewPath", "icon", "orderNum", "isShow", "status", "updatedAt")
    VALUES ('parcel-settings-20261209', 'parcel-settings', g_parcel_id, '跑腿配置', 1,
      'GET /admin/parcel/config',
      '/parcel-settings', 'parcel-settings', 'campus', 2, true, 'active', CURRENT_TIMESTAMP);
  END IF;
  SELECT "id" INTO settings_id FROM "AdminMenu" WHERE "code" = 'parcel-settings';

  IF NOT EXISTS (SELECT 1 FROM "AdminMenu" WHERE "code" = 'parcel-coupons') THEN
    INSERT INTO "AdminMenu" ("id", "code", "parentId", "name", "type", "perms", "path", "viewPath", "icon", "orderNum", "isShow", "status", "updatedAt")
    VALUES ('parcel-coupons-20261209', 'parcel-coupons', g_parcel_id, '跑腿优惠券', 1,
      'GET /admin/parcel/coupons',
      '/parcel-coupons', 'parcel-coupons', 'marketing', 3, true, 'active', CURRENT_TIMESTAMP);
  END IF;
  SELECT "id" INTO coupons_id FROM "AdminMenu" WHERE "code" = 'parcel-coupons';

  IF NOT EXISTS (SELECT 1 FROM "AdminMenu" WHERE "code" = 'parcel-finance') THEN
    INSERT INTO "AdminMenu" ("id", "code", "parentId", "name", "type", "perms", "path", "viewPath", "icon", "orderNum", "isShow", "status", "updatedAt")
    VALUES ('parcel-finance-20261209', 'parcel-finance', g_parcel_id, '跑腿结算', 1,
      'GET /admin/parcel/bills,GET /admin/parcel/stats',
      '/parcel-finance', 'parcel-finance', 'finance', 4, true, 'active', CURRENT_TIMESTAMP);
  END IF;
  SELECT "id" INTO finance_id FROM "AdminMenu" WHERE "code" = 'parcel-finance';

  -- 4. 将已有按钮权限迁移挂到各自新页面下（缺失则补建）
  IF EXISTS (SELECT 1 FROM "AdminMenu" WHERE "code" = 'parcel.dispatch') THEN
    UPDATE "AdminMenu" SET "parentId" = orders_id, "name" = '跑腿订单处理', "perms" = 'POST /admin/parcel/orders/:id/action', "orderNum" = 1, "updatedAt" = CURRENT_TIMESTAMP WHERE "code" = 'parcel.dispatch';
  ELSE
    INSERT INTO "AdminMenu" ("id", "code", "parentId", "name", "type", "perms", "path", "viewPath", "icon", "orderNum", "isShow", "status", "updatedAt")
    VALUES ('parcel-dispatch-20261209', 'parcel.dispatch', orders_id, '跑腿订单处理', 2, 'POST /admin/parcel/orders/:id/action', '', '', '', 1, true, 'active', CURRENT_TIMESTAMP);
  END IF;

  IF EXISTS (SELECT 1 FROM "AdminMenu" WHERE "code" = 'parcel.settings') THEN
    UPDATE "AdminMenu" SET "parentId" = settings_id, "name" = '跑腿校区设置', "orderNum" = 1, "updatedAt" = CURRENT_TIMESTAMP WHERE "code" = 'parcel.settings';
  ELSE
    INSERT INTO "AdminMenu" ("id", "code", "parentId", "name", "type", "perms", "path", "viewPath", "icon", "orderNum", "isShow", "status", "updatedAt")
    VALUES ('parcel-settings-btn-20261209', 'parcel.settings', settings_id, '跑腿校区设置', 2, 'PUT /admin/parcel/config', '', '', '', 1, true, 'active', CURRENT_TIMESTAMP);
  END IF;

  IF EXISTS (SELECT 1 FROM "AdminMenu" WHERE "code" = 'parcel.platform') THEN
    UPDATE "AdminMenu" SET "parentId" = settings_id, "name" = '跑腿平台配置', "orderNum" = 2, "updatedAt" = CURRENT_TIMESTAMP WHERE "code" = 'parcel.platform';
  ELSE
    INSERT INTO "AdminMenu" ("id", "code", "parentId", "name", "type", "perms", "path", "viewPath", "icon", "orderNum", "isShow", "status", "updatedAt")
    VALUES ('parcel-platform-btn-20261209', 'parcel.platform', settings_id, '跑腿平台配置', 2, 'PUT /admin/parcel/platform', '', '', '', 2, true, 'active', CURRENT_TIMESTAMP);
  END IF;

  IF EXISTS (SELECT 1 FROM "AdminMenu" WHERE "code" = 'parcel.coupons') THEN
    UPDATE "AdminMenu" SET "parentId" = coupons_id, "name" = '跑腿发券', "orderNum" = 1, "updatedAt" = CURRENT_TIMESTAMP WHERE "code" = 'parcel.coupons';
  ELSE
    INSERT INTO "AdminMenu" ("id", "code", "parentId", "name", "type", "perms", "path", "viewPath", "icon", "orderNum", "isShow", "status", "updatedAt")
    VALUES ('parcel-coupons-btn-20261209', 'parcel.coupons', coupons_id, '跑腿发券', 2, 'POST /admin/parcel/coupons,POST /admin/parcel/coupons/:id/issue,POST /admin/parcel/coupons/:id/stop,POST /admin/parcel/coupons/:id/stock', '', '', '', 1, true, 'active', CURRENT_TIMESTAMP);
  END IF;

  IF EXISTS (SELECT 1 FROM "AdminMenu" WHERE "code" = 'parcel.pay') THEN
    UPDATE "AdminMenu" SET "parentId" = finance_id, "name" = '跑腿周账付款', "orderNum" = 1, "updatedAt" = CURRENT_TIMESTAMP WHERE "code" = 'parcel.pay';
  ELSE
    INSERT INTO "AdminMenu" ("id", "code", "parentId", "name", "type", "perms", "path", "viewPath", "icon", "orderNum", "isShow", "status", "updatedAt")
    VALUES ('parcel-pay-btn-20261209', 'parcel.pay', finance_id, '跑腿周账付款', 2, 'POST /admin/parcel/bills/:id/pay', '', '', '', 1, true, 'active', CURRENT_TIMESTAMP);
  END IF;

  -- 5. 将原拥有 parcel/Console 权限的角色无缝迁移到新菜单组及 4 个子页面，再移除旧单页菜单
  SELECT "id" INTO old_id FROM "AdminMenu" WHERE "code" = 'parcel/Console';
  IF old_id IS NOT NULL THEN
    INSERT INTO "AdminRoleMenu" ("id", "roleId", "menuId")
    SELECT 'arm-' || r."roleId" || '-' || m.code, r."roleId", m.id
    FROM "AdminRoleMenu" r
    CROSS JOIN (
      SELECT "id", "code" FROM "AdminMenu"
      WHERE "code" IN ('g.parcel', 'parcel-orders', 'parcel-settings', 'parcel-coupons', 'parcel-finance')
    ) m
    WHERE r."menuId" = old_id
    ON CONFLICT ("roleId", "menuId") DO NOTHING;

    DELETE FROM "AdminRoleMenu" WHERE "menuId" = old_id;
    DELETE FROM "AdminMenu" WHERE "id" = old_id;
  END IF;

  -- 6. 刷新前端权限与菜单缓存版本
  UPDATE "RbacState" SET "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = 'global';
END $$;
