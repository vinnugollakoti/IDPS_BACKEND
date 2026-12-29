BEGIN;
ALTER TABLE "Payment" ADD COLUMN "importKey" TEXT;
CREATE UNIQUE INDEX "Payment_importKey_key" ON "Payment"("importKey");
CREATE TABLE "FeeWrite" (
  "key" TEXT PRIMARY KEY,
  "fingerprint" TEXT NOT NULL,
  "entityId" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "FeeReceipt" (
  "paymentId" INTEGER NOT NULL REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "revision" INTEGER NOT NULL,
  "snapshot" JSONB NOT NULL,
  "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("paymentId","revision")
);
COMMIT;
