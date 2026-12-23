BEGIN;
-- Legacy inbox rows included browser returns; never assume they came via webhook.
ALTER TABLE "BillDeskWebhookEvent" ADD COLUMN "verifiedWebhook" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BillDeskUatOrder"
  ADD COLUMN "channel" TEXT NOT NULL DEFAULT 'web',
  ADD COLUMN "purpose" TEXT NOT NULL DEFAULT 'School fees',
  ADD COLUMN "authStatus" TEXT,
  ADD COLUMN "transactionDate" TIMESTAMP(3),
  ADD COLUMN "errorDescription" TEXT,
  ADD COLUMN "webhookConfirmedAt" TIMESTAMP(3);
CREATE TABLE "BillDeskExchange" (
  "id" TEXT PRIMARY KEY, "orderId" TEXT NOT NULL, "source" TEXT NOT NULL,
  "requestTime" TEXT, "requestBody" TEXT, "responseBody" TEXT,
  "httpStatus" INTEGER, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "BillDeskExchange_orderId_createdAt_idx" ON "BillDeskExchange" ("orderId", "createdAt");
ALTER TABLE "BillDeskExchange" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "BillDeskExchange" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON "BillDeskExchange" FROM anon; END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON "BillDeskExchange" FROM authenticated; END IF;
END $$;
COMMIT;
