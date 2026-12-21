import { registerAllowed } from "./schoolHoliday";
import prisma from "../prisma/client";
import { attendanceDay, morningClosed, nextMorningCutoff, schoolDate } from "./attendanceCutoff";

async function insertDaySessions(db: Pick<typeof prisma, "$executeRaw">, date: Date) {
  const key = date.toISOString().slice(0, 10);
  await db.$executeRaw`
    INSERT INTO "AttendanceSession" ("classId", "date", "createdAt")
    SELECT DISTINCT "classId", CAST(${key} AS timestamp), CAST(${key} AS date) FROM "Student"
    ORDER BY "classId"
    ON CONFLICT ("classId", "date") DO NOTHING
  `;
}

export const openSchoolAttendanceDay = (date: Date) => prisma.$transaction(async tx => {
  if (!await registerAllowed(tx,date)) return false;
  await insertDaySessions(tx,date);
  return true;
});

let lastFinalized = "";
let inFlight: { key: string; task: Promise<boolean> } | undefined;

export async function finalizeTodayAttendance(now = new Date()): Promise<boolean> {
  if (!morningClosed(now)) return false;
  const key = schoolDate(now);
  if (lastFinalized === key) return true;
  if (inFlight?.key === key) return inFlight.task;
  const date = attendanceDay(key);
  const task = prisma.$transaction(async tx => {
    if (!await registerAllowed(tx,date)) return false;
    if (!await tx.attendanceSession.findFirst({ where: { date }, select: { id: true } })) return false;
    await insertDaySessions(tx, date);
    // Do not overwrite a morning mark or an afternoon correction, including concurrent scans.
    await tx.$executeRaw`
      INSERT INTO "Attendance" ("sessionId", "studentId", "status")
      SELECT session."id", student."id", 'ABSENT'::"AttendanceStatus"
      FROM "Student" student
      JOIN "AttendanceSession" session ON session."classId" = student."classId" AND session."date" = CAST(${key} AS timestamp)
      ORDER BY session."id", student."id"
      ON CONFLICT ("sessionId", "studentId") DO NOTHING
    `;
    return true;
  }).then(finalized => {
    if (finalized) lastFinalized = key;
    return finalized;
  });
  inFlight = { key, task };
  try { return await task; }
  finally { if (inFlight?.task === task) inFlight = undefined; }
}

export function scheduleAttendanceFinalization() {
  const run = () => void finalizeTodayAttendance()
    .catch(error => console.error("[attendance finalization]", { code: error?.code }));
  const schedule = () => {
    setTimeout(() => { run(); schedule(); }, +nextMorningCutoff() - Date.now() + 100).unref();
  };
  run();
  schedule();
}
