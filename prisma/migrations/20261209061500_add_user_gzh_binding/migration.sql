-- AlterTable: add User.unionId for C-end WeChat Official Account (服务号) binding
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "unionId" TEXT;
CREATE INDEX IF NOT EXISTS "User_unionId_idx" ON "User"("unionId");

-- CreateTable: UserGzhBinding
CREATE TABLE IF NOT EXISTS "UserGzhBinding" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "gzhAppId" TEXT NOT NULL,
    "gzhOpenid" TEXT NOT NULL,
    "unionId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserGzhBinding_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "UserGzhBinding_userId_gzhAppId_key" ON "UserGzhBinding"("userId", "gzhAppId");
CREATE UNIQUE INDEX IF NOT EXISTS "UserGzhBinding_gzhAppId_gzhOpenid_key" ON "UserGzhBinding"("gzhAppId", "gzhOpenid");
CREATE INDEX IF NOT EXISTS "UserGzhBinding_unionId_gzhAppId_idx" ON "UserGzhBinding"("unionId", "gzhAppId");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'UserGzhBinding_userId_fkey'
    ) THEN
        ALTER TABLE "UserGzhBinding" ADD CONSTRAINT "UserGzhBinding_userId_fkey"
            FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
