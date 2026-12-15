import prisma from "../prisma/client";
import { attendanceDay, effectiveAttendance, overrideExpiry, schoolDate, type AttendancePeriod } from "./attendanceCutoff";

export async function getAttendanceWindow(now = new Date()) {
  const scheduled = effectiveAttendance(now);
  if (scheduled.source === "scheduled" || scheduled.canOpen.length === 0) return scheduled;
  const override = await prisma.attendanceWindowOverride.findUnique({ where: { date: attendanceDay(scheduled.date) } });
  return effectiveAttendance(now, override);
}

type WindowChange = { action: "OPEN"; period: AttendancePeriod } | { action: "CLOSE"; openedAt: string };

export async function changeAttendanceWindow(actor: number, change: WindowChange, now = new Date()) {
  const date = attendanceDay(schoolDate(now));
  return prisma.$transaction(async tx => {
    const where = { date };
    const previous = await tx.attendanceWindowOverride.findUnique({ where });
    const current = effectiveAttendance(now, previous);
    if (change.action === "CLOSE") {
      if (!previous || current.source !== "manual" || current.opensAt?.toISOString() !== change.openedAt) return null;
      const record = await tx.attendanceWindowOverride.update({ where, data: { closedAt: now, closedById: actor } });
      return { record, status: effectiveAttendance(now, record) };
    }
    if (!current.canOpen.includes(change.period)) return null;
    const data = { period: change.period, openedAt: now, expiresAt: overrideExpiry(now), openedById: actor, closedAt: null, closedById: null };
    const record = await tx.attendanceWindowOverride.upsert({ where, create: { date, ...data }, update: data });
    return { record, status: effectiveAttendance(now, record) };
  }, { isolationLevel: "Serializable" });
}
