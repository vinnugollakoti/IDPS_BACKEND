-- Earlier deployments had these ledger prerequisites outside migration history.
ALTER TYPE "FeeType" ADD VALUE IF NOT EXISTS 'BOOKS_UNIFORM';
ALTER TYPE "FeeType" ADD VALUE IF NOT EXISTS 'REGISTRATION';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'DIRECTOR';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'CHAIRMAN';
CREATE TABLE IF NOT EXISTS "AuditLog" (
  "id" SERIAL PRIMARY KEY,
  "action" TEXT NOT NULL,
  "tag" TEXT NOT NULL,
  "details" TEXT NOT NULL,
  "entityType" TEXT,
  "entityId" TEXT,
  "performedById" INTEGER NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "performedByRole" "Role" NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "AuditLog_performedById_idx" ON "AuditLog"("performedById");
CREATE INDEX IF NOT EXISTS "AuditLog_tag_idx" ON "AuditLog"("tag");
CREATE INDEX IF NOT EXISTS "AuditLog_action_idx" ON "AuditLog"("action");
CREATE INDEX IF NOT EXISTS "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");
