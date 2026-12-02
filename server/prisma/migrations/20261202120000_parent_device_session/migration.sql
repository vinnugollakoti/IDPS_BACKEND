CREATE TABLE "ParentDeviceSession" (
  "tokenHash" TEXT PRIMARY KEY,
  "userId" INTEGER NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "ParentDeviceSession_userId_idx" ON "ParentDeviceSession"("userId");
ALTER TABLE "ParentDeviceSession" ENABLE ROW LEVEL SECURITY;
