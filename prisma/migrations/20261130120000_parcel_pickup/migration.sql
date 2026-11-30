-- AlterTable
ALTER TABLE "User" ADD COLUMN     "phoneVerificationSource" TEXT,
ADD COLUMN     "phoneVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "verifiedPhone" TEXT;

-- CreateTable
CREATE TABLE "ParcelConfig" (
    "campusId" TEXT NOT NULL,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "platform" JSONB NOT NULL DEFAULT '{}',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ParcelConfig_pkey" PRIMARY KEY ("campusId")
);

-- CreateTable
CREATE TABLE "ParcelRunner" (
    "userId" TEXT NOT NULL,
    "agreedAt" TIMESTAMP(3),

    CONSTRAINT "ParcelRunner_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "ParcelBinding" (
    "campusId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "buildingId" TEXT NOT NULL,

    CONSTRAINT "ParcelBinding_pkey" PRIMARY KEY ("campusId","userId")
);

-- CreateTable
CREATE TABLE "ParcelOrder" (
    "id" TEXT NOT NULL,
    "buyerId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "runnerId" TEXT,
    "custodianId" TEXT,
    "handoffTo" TEXT,
    "campusId" TEXT NOT NULL,
    "stationId" TEXT NOT NULL,
    "buildingId" TEXT NOT NULL,
    "stationName" TEXT NOT NULL,
    "buildingName" TEXT NOT NULL,
    "size" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "point" TEXT NOT NULL,
    "requirement" TEXT NOT NULL,
    "fee" INTEGER NOT NULL,
    "discount" INTEGER NOT NULL,
    "tip" INTEGER NOT NULL DEFAULT 0,
    "reward" INTEGER NOT NULL,
    "couponId" TEXT,
    "snapshot" JSONB NOT NULL,
    "pickupCode" TEXT NOT NULL,
    "pickupName" TEXT NOT NULL,
    "pickupPhone" TEXT NOT NULL,
    "pickupScreenshot" TEXT,
    "contactName" TEXT NOT NULL,
    "contactPhone" TEXT NOT NULL,
    "floor" TEXT NOT NULL,
    "room" TEXT NOT NULL,
    "receiptCode" TEXT NOT NULL,
    "codeFailures" INTEGER NOT NULL DEFAULT 0,
    "codeBlockedUntil" TIMESTAMP(3),
    "pickupPhoto" TEXT,
    "deliveryPhoto" TEXT,
    "status" TEXT NOT NULL,
    "issueStatus" TEXT,
    "issueAt" TIMESTAMP(3),
    "issueReason" TEXT,
    "issueRespondedAt" TIMESTAMP(3),
    "issuePlanAt" TIMESTAMP(3),
    "needsHandoffAt" TIMESTAMP(3),
    "effectiveAt" TIMESTAMP(3),
    "payBy" TIMESTAMP(3) NOT NULL,
    "acceptBy" TIMESTAMP(3),
    "acceptedAt" TIMESTAMP(3),
    "pickupBy" TIMESTAMP(3),
    "pickedAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ParcelOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParcelEvent" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParcelEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParcelPhoto" (
    "id" TEXT NOT NULL,
    "orderId" TEXT,
    "actorId" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "content" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParcelPhoto_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParcelCouponTemplate" (
    "id" TEXT NOT NULL,
    "campusId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "minSpend" INTEGER NOT NULL,
    "stock" INTEGER NOT NULL,
    "issued" INTEGER NOT NULL DEFAULT 0,
    "perUser" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "public" BOOLEAN NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParcelCouponTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParcelVoucher" (
    "id" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "campusId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "minSpend" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "campusCouponBps" INTEGER NOT NULL,
    "platformCouponBps" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'available',
    "orderId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParcelVoucher_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParcelTrade" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "campusId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "merchantId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "transactionId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "nextCheckAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ParcelTrade_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParcelRefundLine" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "tradeId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "cumulative" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'requested',
    "gatewayId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextCheckAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ParcelRefundLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParcelFinanceState" (
    "orderId" TEXT NOT NULL,
    "campusId" TEXT NOT NULL,
    "targets" JSONB NOT NULL,
    "requestedRefund" INTEGER NOT NULL DEFAULT 0,
    "campusCost" INTEGER NOT NULL DEFAULT 0,
    "platformCost" INTEGER NOT NULL DEFAULT 0,
    "returnVoucher" BOOLEAN NOT NULL DEFAULT false,
    "review" TEXT,
    "frozenUntil" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ParcelFinanceState_pkey" PRIMARY KEY ("orderId")
);

-- CreateTable
CREATE TABLE "ParcelPosting" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "campusId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "payee" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "eligibleAt" TIMESTAMP(3),
    "billId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParcelPosting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParcelBill" (
    "id" TEXT NOT NULL,
    "campusId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "payee" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "carryIn" INTEGER NOT NULL,
    "carryOut" INTEGER NOT NULL,
    "payable" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "reference" TEXT,
    "actor" TEXT,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParcelBill_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParcelPayeeBalance" (
    "campusId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "payee" TEXT NOT NULL,
    "balance" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ParcelPayeeBalance_pkey" PRIMARY KEY ("campusId","role","payee")
);

-- CreateIndex
CREATE INDEX "ParcelOrder_campusId_status_acceptBy_idx" ON "ParcelOrder"("campusId", "status", "acceptBy");

-- CreateIndex
CREATE INDEX "ParcelOrder_runnerId_status_idx" ON "ParcelOrder"("runnerId", "status");

-- CreateIndex
CREATE INDEX "ParcelOrder_buyerId_createdAt_idx" ON "ParcelOrder"("buyerId", "createdAt");

-- CreateIndex
CREATE INDEX "ParcelOrder_handoffTo_idx" ON "ParcelOrder"("handoffTo");

-- CreateIndex
CREATE INDEX "ParcelOrder_status_payBy_idx" ON "ParcelOrder"("status", "payBy");

-- CreateIndex
CREATE UNIQUE INDEX "ParcelOrder_buyerId_requestId_key" ON "ParcelOrder"("buyerId", "requestId");

-- CreateIndex
CREATE INDEX "ParcelEvent_orderId_createdAt_idx" ON "ParcelEvent"("orderId", "createdAt");

-- CreateIndex
CREATE INDEX "ParcelPhoto_orderId_idx" ON "ParcelPhoto"("orderId");

-- CreateIndex
CREATE INDEX "ParcelCouponTemplate_campusId_active_endsAt_idx" ON "ParcelCouponTemplate"("campusId", "active", "endsAt");

-- CreateIndex
CREATE INDEX "ParcelVoucher_userId_campusId_status_idx" ON "ParcelVoucher"("userId", "campusId", "status");

-- CreateIndex
CREATE INDEX "ParcelVoucher_templateId_userId_idx" ON "ParcelVoucher"("templateId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "ParcelTrade_transactionId_key" ON "ParcelTrade"("transactionId");

-- CreateIndex
CREATE INDEX "ParcelTrade_status_nextCheckAt_idx" ON "ParcelTrade"("status", "nextCheckAt");

-- CreateIndex
CREATE UNIQUE INDEX "ParcelTrade_orderId_kind_amount_key" ON "ParcelTrade"("orderId", "kind", "amount");

-- CreateIndex
CREATE INDEX "ParcelRefundLine_status_nextCheckAt_idx" ON "ParcelRefundLine"("status", "nextCheckAt");

-- CreateIndex
CREATE INDEX "ParcelRefundLine_orderId_idx" ON "ParcelRefundLine"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "ParcelRefundLine_tradeId_cumulative_key" ON "ParcelRefundLine"("tradeId", "cumulative");

-- CreateIndex
CREATE INDEX "ParcelFinanceState_campusId_review_idx" ON "ParcelFinanceState"("campusId", "review");

-- CreateIndex
CREATE INDEX "ParcelPosting_orderId_billId_idx" ON "ParcelPosting"("orderId", "billId");

-- CreateIndex
CREATE INDEX "ParcelPosting_campusId_role_payee_eligibleAt_idx" ON "ParcelPosting"("campusId", "role", "payee", "eligibleAt");

-- CreateIndex
CREATE INDEX "ParcelPosting_billId_idx" ON "ParcelPosting"("billId");

-- CreateIndex
CREATE INDEX "ParcelBill_campusId_createdAt_idx" ON "ParcelBill"("campusId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ParcelBill_campusId_role_payee_period_key" ON "ParcelBill"("campusId", "role", "payee", "period");

-- AddForeignKey
ALTER TABLE "ParcelEvent" ADD CONSTRAINT "ParcelEvent_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "ParcelOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ParcelPhoto" ADD CONSTRAINT "ParcelPhoto_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "ParcelOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Register new menus on existing installations; role assignments stay with administrators.
INSERT INTO "AdminMenu" ("id","code","name","type","parentId","perms","path","viewPath","icon","orderNum","updatedAt")
SELECT 'ikyycn-parcel/Console', 'parcel/Console', '快递代拿', 1, p.id, 'GET /admin/parcel/config,GET /admin/parcel/orders,GET /admin/parcel/orders/:id,GET /admin/parcel/photos/:id,GET /admin/parcel/runners,GET /admin/parcel/coupons,GET /admin/parcel/bills,GET /admin/parcel/stats', '/parcel', 'parcel/Console', 'orders', 15, CURRENT_TIMESTAMP FROM "AdminMenu" p WHERE p.code='g.ops'
ON CONFLICT ("code") DO NOTHING;
INSERT INTO "AdminMenu" ("id","code","name","type","parentId","perms","path","viewPath","icon","orderNum","updatedAt")
SELECT 'ikyycn-parcel.settings', 'parcel.settings', '代拿校区设置', 2, p.id, 'PUT /admin/parcel/config', '', '', '', 1, CURRENT_TIMESTAMP FROM "AdminMenu" p WHERE p.code='parcel/Console'
ON CONFLICT ("code") DO NOTHING;
INSERT INTO "AdminMenu" ("id","code","name","type","parentId","perms","path","viewPath","icon","orderNum","updatedAt")
SELECT 'ikyycn-parcel.platform', 'parcel.platform', '代拿平台配置', 2, p.id, 'PUT /admin/parcel/platform', '', '', '', 2, CURRENT_TIMESTAMP FROM "AdminMenu" p WHERE p.code='parcel/Console'
ON CONFLICT ("code") DO NOTHING;
INSERT INTO "AdminMenu" ("id","code","name","type","parentId","perms","path","viewPath","icon","orderNum","updatedAt")
SELECT 'ikyycn-parcel.dispatch', 'parcel.dispatch', '代拿调度及异常', 2, p.id, 'POST /admin/parcel/orders/:id/action,POST /admin/parcel/orders/:id/photos', '', '', '', 3, CURRENT_TIMESTAMP FROM "AdminMenu" p WHERE p.code='parcel/Console'
ON CONFLICT ("code") DO NOTHING;
INSERT INTO "AdminMenu" ("id","code","name","type","parentId","perms","path","viewPath","icon","orderNum","updatedAt")
SELECT 'ikyycn-parcel.coupons', 'parcel.coupons', '代拿发券', 2, p.id, 'POST /admin/parcel/coupons,POST /admin/parcel/coupons/:id/issue,POST /admin/parcel/coupons/:id/stop,POST /admin/parcel/coupons/:id/stock', '', '', '', 4, CURRENT_TIMESTAMP FROM "AdminMenu" p WHERE p.code='parcel/Console'
ON CONFLICT ("code") DO NOTHING;
INSERT INTO "AdminMenu" ("id","code","name","type","parentId","perms","path","viewPath","icon","orderNum","updatedAt")
SELECT 'ikyycn-parcel.pay', 'parcel.pay', '代拿周账付款', 2, p.id, 'POST /admin/parcel/bills/:id/pay', '', '', '', 5, CURRENT_TIMESTAMP FROM "AdminMenu" p WHERE p.code='parcel/Console'
ON CONFLICT ("code") DO NOTHING;
UPDATE "RbacState" SET "version"="version"+1 WHERE "id"='global';
