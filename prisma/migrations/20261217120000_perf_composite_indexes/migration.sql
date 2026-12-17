-- Batch 1 P0 性能优化：为核心高频查询表补齐复合二级索引（纯 CREATE INDEX IF NOT EXISTS，无表结构变更）

CREATE INDEX IF NOT EXISTS "Address_userId_isDefault_idx" ON "Address"("userId", "isDefault");
CREATE INDEX IF NOT EXISTS "Address_buildingId_idx" ON "Address"("buildingId");

CREATE INDEX IF NOT EXISTS "AfterSale_userId_createdAt_idx" ON "AfterSale"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "AfterSale_orderId_idx" ON "AfterSale"("orderId");

CREATE INDEX IF NOT EXISTS "AuditLog_campusId_createdAt_idx" ON "AuditLog"("campusId", "createdAt");
CREATE INDEX IF NOT EXISTS "AuditLog_action_createdAt_idx" ON "AuditLog"("action", "createdAt");
CREATE INDEX IF NOT EXISTS "AuditLog_entityType_entityId_idx" ON "AuditLog"("entityType", "entityId");

CREATE INDEX IF NOT EXISTS "Banner_campusId_businessType_placement_status_sort_idx" ON "Banner"("campusId", "businessType", "placement", "status", "sort");

CREATE INDEX IF NOT EXISTS "BmBill_campusId_period_idx" ON "BmBill"("campusId", "period");

CREATE INDEX IF NOT EXISTS "Building_campusId_status_idx" ON "Building"("campusId", "status");

CREATE INDEX IF NOT EXISTS "Commission_staffId_period_idx" ON "Commission"("staffId", "period");
CREATE INDEX IF NOT EXISTS "Commission_staffId_createdAt_idx" ON "Commission"("staffId", "createdAt");
CREATE INDEX IF NOT EXISTS "Commission_campusId_period_idx" ON "Commission"("campusId", "period");

CREATE INDEX IF NOT EXISTS "Coupon_campusId_businessType_status_idx" ON "Coupon"("campusId", "businessType", "status");

CREATE INDEX IF NOT EXISTS "DeliverySlot_campusId_available_idx" ON "DeliverySlot"("campusId", "available");

CREATE INDEX IF NOT EXISTS "DispatchInvitation_staffId_status_idx" ON "DispatchInvitation"("staffId", "status");

CREATE INDEX IF NOT EXISTS "InventoryTxn_productId_createdAt_idx" ON "InventoryTxn"("productId", "createdAt");
CREATE INDEX IF NOT EXISTS "InventoryTxn_type_createdAt_idx" ON "InventoryTxn"("type", "createdAt");

CREATE INDEX IF NOT EXISTS "LeaveRequest_staffId_status_idx" ON "LeaveRequest"("staffId", "status");

CREATE INDEX IF NOT EXISTS "NightOrder_status_timeoutAt_idx" ON "NightOrder"("status", "timeoutAt");
CREATE INDEX IF NOT EXISTS "NightOrder_afterSaleStatus_createdAt_idx" ON "NightOrder"("afterSaleStatus", "createdAt");
CREATE INDEX IF NOT EXISTS "NightOrder_couponId_idx" ON "NightOrder"("couponId");

CREATE INDEX IF NOT EXISTS "NightStore_campusId_status_idx" ON "NightStore"("campusId", "status");
CREATE INDEX IF NOT EXISTS "NightStore_managerStaffId_idx" ON "NightStore"("managerStaffId");

CREATE INDEX IF NOT EXISTS "Notification_userId_businessType_read_createdAt_idx" ON "Notification"("userId", "businessType", "read", "createdAt");

CREATE INDEX IF NOT EXISTS "Order_campusId_status_createdAt_idx" ON "Order"("campusId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "Order_campusId_status_paidAt_idx" ON "Order"("campusId", "status", "paidAt");
CREATE INDEX IF NOT EXISTS "Order_userId_createdAt_idx" ON "Order"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "Order_riderId_status_idx" ON "Order"("riderId", "status");
CREATE INDEX IF NOT EXISTS "Order_status_createdAt_idx" ON "Order"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "Order_couponId_idx" ON "Order"("couponId");

CREATE INDEX IF NOT EXISTS "ParcelOrder_status_pickupBy_idx" ON "ParcelOrder"("status", "pickupBy");
CREATE INDEX IF NOT EXISTS "ParcelOrder_status_deliveredAt_idx" ON "ParcelOrder"("status", "deliveredAt");
CREATE INDEX IF NOT EXISTS "ParcelOrder_campusId_status_effectiveAt_idx" ON "ParcelOrder"("campusId", "status", "effectiveAt");

CREATE INDEX IF NOT EXISTS "Product_campusId_nightCatalog_status_categoryId_idx" ON "Product"("campusId", "nightCatalog", "status", "categoryId");
CREATE INDEX IF NOT EXISTS "Product_campusId_nightCatalog_status_featured_featuredSort_idx" ON "Product"("campusId", "nightCatalog", "status", "featured", "featuredSort");
CREATE INDEX IF NOT EXISTS "Product_campusId_sourceProductId_idx" ON "Product"("campusId", "sourceProductId");
CREATE INDEX IF NOT EXISTS "Product_organizationId_catalogScope_idx" ON "Product"("organizationId", "catalogScope");
CREATE INDEX IF NOT EXISTS "Product_categoryId_idx" ON "Product"("categoryId");

CREATE INDEX IF NOT EXISTS "Refund_userId_createdAt_idx" ON "Refund"("userId", "createdAt");

CREATE INDEX IF NOT EXISTS "Staff_campusId_dayDuty_status_idx" ON "Staff"("campusId", "dayDuty", "status");
CREATE INDEX IF NOT EXISTS "Staff_campusId_buildingId_idx" ON "Staff"("campusId", "buildingId");
CREATE INDEX IF NOT EXISTS "Staff_unionId_idx" ON "Staff"("unionId");

CREATE INDEX IF NOT EXISTS "User_campusId_createdAt_idx" ON "User"("campusId", "createdAt");
CREATE INDEX IF NOT EXISTS "User_phone_idx" ON "User"("phone");

CREATE INDEX IF NOT EXISTS "UserCoupon_userId_status_idx" ON "UserCoupon"("userId", "status");
CREATE INDEX IF NOT EXISTS "UserCoupon_couponId_status_idx" ON "UserCoupon"("couponId", "status");
CREATE INDEX IF NOT EXISTS "UserCoupon_userId_couponId_idx" ON "UserCoupon"("userId", "couponId");
