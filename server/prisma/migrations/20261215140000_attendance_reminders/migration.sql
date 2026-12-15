CREATE TYPE "AttendanceReminderKind" AS ENUM ('OPEN', 'REMINDER', 'CLOSED');

CREATE TABLE "AttendanceReminder" (
    "id" TEXT NOT NULL,
    "period" "AttendancePeriod" NOT NULL,
    "kind" "AttendanceReminderKind" NOT NULL,
    "manual" BOOLEAN NOT NULL DEFAULT false,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "validUntil" TIMESTAMP(3) NOT NULL,
    "closesAt" TIMESTAMP(3) NOT NULL,
    "claimedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "accepted" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "AttendanceReminder_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AttendanceReminder_claimedAt_dueAt_idx" ON "AttendanceReminder"("claimedAt", "dueAt");
