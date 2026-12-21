CREATE TABLE "SchoolHoliday" (
  "date" DATE PRIMARY KEY,
  "reason" TEXT NOT NULL,
  "createdById" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "broadcastId" INTEGER NOT NULL,
  "claimedAt" TIMESTAMP(3),
  "accepted" INTEGER,
  "failed" INTEGER
);
CREATE UNIQUE INDEX "SchoolHoliday_broadcastId_key" ON "SchoolHoliday"("broadcastId");
ALTER TABLE "SchoolHoliday" ENABLE ROW LEVEL SECURITY;
