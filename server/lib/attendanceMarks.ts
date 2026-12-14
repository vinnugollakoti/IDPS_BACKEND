import type { Prisma } from "../generated/prisma/client";

type Register = Pick<Prisma.TransactionClient, "attendanceSession" | "attendance">;

export async function applyAfternoonMark(db: Register, classId: number, studentId: number, date: Date, status: "PRESENT" | "ABSENT") {
  const where = { classId_date: { classId, date } };
  const select = { status: true, afternoonStatus: true } as const;
  if (status === "PRESENT") {
    const session = await db.attendanceSession.upsert({
      where, update: {}, create: { classId, date, createdAt: date }, select: { id: true },
    });
    return db.attendance.upsert({
      where: { sessionId_studentId: { sessionId: session.id, studentId } },
      create: { sessionId: session.id, studentId, status: "ABSENT", afternoonStatus: "PRESENT" },
      update: { afternoonStatus: "PRESENT" }, select,
    });
  }
  const session = await db.attendanceSession.findUnique({ where, select: { id: true } });
  if (!session) return null;
  const [record] = await db.attendance.updateManyAndReturn({
    where: { sessionId: session.id, studentId, OR: [{ status: "PRESENT" }, { afternoonStatus: { not: null } }] },
    data: { afternoonStatus: "ABSENT" }, select,
  });
  return record ?? null;
}

export async function applyAttendanceScans(db: Register, sessionId: number, studentIds: number[], window: "AM" | "PM") {
  if (window === "AM") {
    await db.attendance.createMany({ data: studentIds.map(studentId => ({ sessionId, studentId, status: "PRESENT" })), skipDuplicates: true });
    await db.attendance.updateMany({ where: { sessionId, studentId: { in: studentIds }, status: "ABSENT" }, data: { status: "PRESENT" } });
    return new Set(studentIds);
  }
  await db.attendance.createMany({ data: studentIds.map(studentId => ({ sessionId, studentId, status: "ABSENT", afternoonStatus: "PRESENT" })), skipDuplicates: true });
  // A delayed/retried QR scan cannot override a staff-recorded departure.
  await db.attendance.updateMany({ where: { sessionId, studentId: { in: studentIds }, afternoonStatus: null }, data: { afternoonStatus: "PRESENT" } });
  const accepted = await db.attendance.findMany({ where: { sessionId, studentId: { in: studentIds }, afternoonStatus: "PRESENT" }, select: { studentId: true } });
  return new Set(accepted.map(record => record.studentId));
}
