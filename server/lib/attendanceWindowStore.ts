import { holidayReason, registerAllowed } from "./schoolHoliday";
import prisma from "../prisma/client";
import { attendanceDay, effectiveAttendance, overrideExpiry, schoolDate, type AttendancePeriod } from "./attendanceCutoff";
import { manualReminderSlots } from "./attendanceReminderSchedule";
import { enqueueAttendanceReminders, rescheduleAttendanceClose } from "./attendanceReminderStore";

export async function getAttendanceWindow(now = new Date()) {
  const scheduled = effectiveAttendance(now);
  const holiday = await holidayReason(attendanceDay(scheduled.date));
  if (holiday) return { ...scheduled, holiday, session:null, source:null, opensAt:null, closesAt:null, canOpen:[] };
  if (scheduled.source === "scheduled" || scheduled.canOpen.length === 0) return scheduled;
  const override = await prisma.attendanceWindowOverride.findUnique({ where: { date: attendanceDay(scheduled.date) } });
  return effectiveAttendance(now, override);
}

type WindowChange = { action: "OPEN"; period: AttendancePeriod } | { action: "CLOSE"; openedAt: string };

export async function changeAttendanceWindow(actor: number, change: WindowChange, now = new Date()) {
  const date = attendanceDay(schoolDate(now));
  return prisma.$transaction(async tx => {
    if (!await registerAllowed(tx,date)) return null;
    const where = { date };
    const previous = await tx.attendanceWindowOverride.findUnique({ where });
    const current = effectiveAttendance(now, previous);
    if (change.action === "CLOSE") {
      if (!previous || current.source !== "manual" || current.opensAt?.toISOString() !== change.openedAt) return null;
      const record = await tx.attendanceWindowOverride.update({ where, data: { closedAt: now, closedById: actor } });
      if (process.env.ATTENDANCE_NOTIFICATIONS_ENABLED === "true") {
        const [open, close] = manualReminderSlots(record.period, record.openedAt, now);
        await rescheduleAttendanceClose(tx, open, close);
      }
      return { record, status: effectiveAttendance(now, record) };
    }
    if (!current.canOpen.includes(change.period)) return null;
    const data = { period: change.period, openedAt: now, expiresAt: overrideExpiry(now), openedById: actor, closedAt: null, closedById: null };
    const record = await tx.attendanceWindowOverride.upsert({ where, create: { date, ...data }, update: data });
    if (process.env.ATTENDANCE_NOTIFICATIONS_ENABLED === "true") {
      await enqueueAttendanceReminders(tx, manualReminderSlots(record.period, record.openedAt, record.expiresAt));
    }
    return { record, status: effectiveAttendance(now, record) };
  }, { isolationLevel: "Serializable" });
}
