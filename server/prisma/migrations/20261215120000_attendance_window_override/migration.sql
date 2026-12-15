CREATE TYPE "AttendancePeriod" AS ENUM ('AM', 'PM');

CREATE TABLE "AttendanceWindowOverride" (
    "date" DATE NOT NULL,
    "period" "AttendancePeriod" NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "openedById" INTEGER NOT NULL,
    "closedAt" TIMESTAMP(3),
    "closedById" INTEGER,
    CONSTRAINT "AttendanceWindowOverride_pkey" PRIMARY KEY ("date"),
    CONSTRAINT "AttendanceWindowOverride_valid_expiry" CHECK ("expiresAt" > "openedAt")
);
