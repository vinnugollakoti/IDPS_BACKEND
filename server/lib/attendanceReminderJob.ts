import prisma from "../prisma/client";
import { sendAttendanceReminder } from "./attendanceReminderDelivery";
import { dueScheduledReminders, type ReminderEvent } from "./attendanceReminderSchedule";

export async function runAttendanceReminderJob(
  now = new Date(),
  deliver: (event: ReminderEvent) => Promise<{ accepted: number; failed: number }> = sendAttendanceReminder,
  clock: () => Date = () => new Date(),
) {
  const scheduled = dueScheduledReminders(now, process.env.ATTENDANCE_NOTIFICATION_DAYS);
  if (scheduled.length) await prisma.attendanceReminder.createMany({ data: scheduled, skipDuplicates: true });
  const pending = await prisma.attendanceReminder.findMany({
    where: { claimedAt: null, dueAt: { lte: now }, validUntil: { gt: now } }, orderBy: { dueAt: "asc" }, take: 12,
  });
  for (const event of pending) {
    const at = clock();
    // Durable claim before contacting either provider: restarts and concurrent replicas cannot resend it.
    const claim = await prisma.attendanceReminder.updateMany({
      where: { id: event.id, claimedAt: null, dueAt: { lte: at }, validUntil: { gt: at } },
      data: { claimedAt: at },
    });
    if (!claim.count) continue;
    try {
      const result = await deliver(event);
      await prisma.attendanceReminder.update({ where: { id: event.id }, data: { ...result, finishedAt: clock() } });
      if (result.failed) console.warn("[attendance reminder] push delivery failures", { id: event.id, ...result });
    } catch (error: any) {
      console.error("[attendance reminder] dispatch interrupted", { id: event.id, code: error?.code });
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
    catch (error: any) { console.error("[attendance reminder scheduler]", { code: error?.code }); }
    finally { inFlight = false; }
  };
  void tick();
  setInterval(() => { void tick(); }, 20_000).unref();
}
