import { Prisma } from "../generated/prisma/client";
import type { ReminderEvent } from "./attendanceReminderSchedule";

type ReminderDb = Pick<Prisma.TransactionClient, "$executeRaw" | "$queryRaw">;
type DeliveryTotals = { accepted: number; failed: number };

// Use the migrated table directly so a code-only PM2 deployment does not
// depend on a newly generated model delegate for this queue.
export async function enqueueAttendanceReminders(db: ReminderDb, events: ReminderEvent[]) {
  if (!events.length) return;
  const values = events.map(event => Prisma.sql`(
    ${event.id}, CAST(${event.period} AS "AttendancePeriod"), CAST(${event.kind} AS "AttendanceReminderKind"),
    ${event.manual}, CAST(${event.dueAt.toISOString()} AS timestamp), CAST(${event.validUntil.toISOString()} AS timestamp),
    CAST(${event.closesAt.toISOString()} AS timestamp)
  )`);
  await db.$executeRaw`
    INSERT INTO "AttendanceReminder" ("id", "period", "kind", "manual", "dueAt", "validUntil", "closesAt")
    VALUES ${Prisma.join(values)}
    ON CONFLICT ("id") DO NOTHING
  `;
}

export async function rescheduleAttendanceClose(db: ReminderDb, open: ReminderEvent, close: ReminderEvent) {
  const at = close.dueAt.toISOString();
  await db.$executeRaw`
    UPDATE "AttendanceReminder" SET "validUntil" = CAST(${at} AS timestamp)
    WHERE "id" = ${open.id} AND "claimedAt" IS NULL
  `;
  await enqueueAttendanceReminders(db, [close]);
  await db.$executeRaw`
    UPDATE "AttendanceReminder" SET "dueAt" = CAST(${at} AS timestamp),
      "validUntil" = CAST(${close.validUntil.toISOString()} AS timestamp), "closesAt" = CAST(${at} AS timestamp)
    WHERE "id" = ${close.id} AND "claimedAt" IS NULL
  `;
}

export function pendingAttendanceReminders(db: ReminderDb, now: Date) {
  const at = now.toISOString();
  return db.$queryRaw<ReminderEvent[]>`
    SELECT "id", "period"::text, "kind"::text, "manual", "dueAt", "validUntil", "closesAt"
    FROM "AttendanceReminder"
    WHERE "claimedAt" IS NULL AND "dueAt" <= CAST(${at} AS timestamp) AND "validUntil" > CAST(${at} AS timestamp)
    ORDER BY "dueAt" ASC, "id" ASC LIMIT 12
  `;
}

export async function claimAttendanceReminder(db: ReminderDb, id: string, now: Date) {
  const at = now.toISOString();
  const count = await db.$executeRaw`
    UPDATE "AttendanceReminder" SET "claimedAt" = CAST(${at} AS timestamp)
    WHERE "id" = ${id} AND "claimedAt" IS NULL AND "dueAt" <= CAST(${at} AS timestamp) AND "validUntil" > CAST(${at} AS timestamp)
  `;
  return count === 1;
}

export async function finishAttendanceReminder(db: ReminderDb, id: string, result: DeliveryTotals, at: Date) {
  await db.$executeRaw`
    UPDATE "AttendanceReminder" SET "accepted" = ${result.accepted}, "failed" = ${result.failed}, "finishedAt" = CAST(${at.toISOString()} AS timestamp)
    WHERE "id" = ${id}
  `;
}

export function attendanceErrorDetails(error: unknown) {
  const value = error as { name?: string; code?: string; meta?: { code?: string }; message?: string } | null;
  const code = value?.code;
  const databaseCode = value?.meta?.code;
  const hint = code === "P2021" || databaseCode === "42P01" || databaseCode === "42704"
    ? "Attendance schema is missing from the database used by this backend. Check migration status and connection target."
    : value?.name === "TypeError" && /Cannot read properties of undefined.*(findMany|createMany|upsert|updateMany)/.test(value.message ?? "")
      ? "A Prisma model delegate is missing. Regenerate the Prisma client and restart the service."
      : undefined;
  return { type: value?.name ?? "UnknownError", code, databaseCode, hint };
}
