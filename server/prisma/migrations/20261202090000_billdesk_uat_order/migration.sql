CREATE TABLE "BillDeskUatOrder" (
 "id" TEXT PRIMARY KEY, "traceId" TEXT NOT NULL UNIQUE, "requestTime" TEXT NOT NULL,
 "feeId" INTEGER NOT NULL REFERENCES "Fee"(id), "reservedFeeId" INTEGER UNIQUE,
 "studentId" INTEGER NOT NULL, "parentUserId" INTEGER NOT NULL,
 "amount" DECIMAL(10,2) NOT NULL CHECK ("amount" >= 1), "merchantId" TEXT NOT NULL,
 "status" TEXT NOT NULL DEFAULT 'PENDING', "reason" TEXT, "transactionId" TEXT,
 "nextCheck" TIMESTAMP(3), "checkoutHash" TEXT UNIQUE, "checkoutUntil" TIMESTAMP(3), "checkoutData" JSONB,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "BillDeskUatOrder_nextCheck_idx" ON "BillDeskUatOrder" ("nextCheck");
CREATE INDEX "BillDeskUatOrder_feeId_createdAt_idx" ON "BillDeskUatOrder" ("feeId","createdAt");
ALTER TABLE "BillDeskUatOrder" ENABLE ROW LEVEL SECURITY;
