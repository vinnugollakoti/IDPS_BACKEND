import { holidayReason } from "./schoolHoliday";
import { attendanceDay, schoolDate } from "./attendanceCutoff";
import prisma from "../prisma/client";
import { sendAttendanceReminder } from "./attendanceReminderDelivery";
import { dueScheduledReminders, type ReminderEvent } from "./attendanceReminderSchedule";
import { attendanceErrorDetails, claimAttendanceReminder, enqueueAttendanceReminders, finishAttendanceReminder, pendingAttendanceReminders } from "./attendanceReminderStore";

export async function runAttendanceReminderJob(
  now = new Date(),
  deliver: (event: ReminderEvent) => Promise<{ accepted: number; failed: number }> = sendAttendanceReminder,
  clock: () => Date = () => new Date(),
) {
  const scheduled = dueScheduledReminders(now, process.env.ATTENDANCE_NOTIFICATION_DAYS);
  await enqueueAttendanceReminders(prisma, scheduled);
  const pending = await pendingAttendanceReminders(prisma, now);
  for (const event of pending) {
    if (await holidayReason(attendanceDay(schoolDate(event.dueAt)))) continue;
    const at = clock();
    // Durable claim before contacting either provider: restarts and concurrent replicas cannot resend it.
    if (!await claimAttendanceReminder(prisma, event.id, at)) continue;
    try {
      const result = await deliver(event);
      await finishAttendanceReminder(prisma, event.id, result, clock());
      console.info("[attendance reminder] dispatch completed", { id: event.id, ...result });
    } catch (error) {
      console.error("[attendance reminder] dispatch interrupted", { id: event.id, ...attendanceErrorDetails(error) });
    }
  }
}

export function scheduleAttendanceReminders() {
  if (process.env.ATTENDANCE_NOTIFICATIONS_ENABLED !== "true") return;
  let inFlight = false;
  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try { await runAttendanceReminderJob(); }
    catch (error) { console.error("[attendance reminder scheduler]", attendanceErrorDetails(error)); }
    finally { inFlight = false; }
  };
  void tick();
  setInterval(() => { void tick(); }, 20_000).unref();
}
