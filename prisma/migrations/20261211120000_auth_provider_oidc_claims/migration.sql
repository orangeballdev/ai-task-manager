-- AlterTable
ALTER TABLE "AuthProvider" ADD COLUMN "emailClaim" TEXT;
ALTER TABLE "AuthProvider" ADD COLUMN "nameClaim" TEXT;
ALTER TABLE "AuthProvider" ADD COLUMN "requireVerifiedEmail" BOOLEAN NOT NULL DEFAULT true;
