import prisma from "../prisma/client";
import { dispatch } from "./attendanceReminderDelivery";
import { outstandingStudents, parentDestination } from "./parentAlerts";

let running = false;

// Claim once across server processes before network I/O. A push is a best-effort
// hint; the private inbox remains available even on devices without permission.
export async function dispatchParentAlerts() {
  if (running) return;
  running = true;
  try {
    while (await deliverParentAlertBatch(prisma, dispatch)) {
      // Drain the next batch without holding database connections between sends.
    }
  } catch {
    console.warn("[parent alerts] Could not finish push dispatch");
  } finally { running = false; }
}

export async function deliverParentAlertBatch(
  db: Pick<typeof prisma, "$queryRaw" | "parentAlert">,
  send: typeof dispatch,
) {
  const claimed = await db.$queryRaw<{id:number}[]>`
    UPDATE "ParentAlert" SET "claimedAt" = NOW() AT TIME ZONE 'UTC'
    WHERE id IN (SELECT id FROM "ParentAlert"
      WHERE "claimedAt" IS NULL AND "createdAt" > (NOW() AT TIME ZONE 'UTC') - INTERVAL '1 day'
      ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED)
    RETURNING id`;
  if (!claimed.length) return false;
  const alerts = await db.parentAlert.findMany({
    where: { id: { in: claimed.map(row => row.id) }, link: { parent: { user: { role: "PARENT" } } } },
    include: {
      exam: { select: { isReleased: true, classId: true, name: true } },
      link: { select: { student: { select: { classId: true } },
        parent: { select: { user: { select: { pushTokens: { select: { token: true, platform: true } } } } } } } },
    },
  });
  const due = new Set(await outstandingStudents(db, alerts.filter(a => a.examId === null).map(a => a.studentId)));
  for (let i = 0; i < alerts.length; i += 5) {
    await Promise.all(alerts.slice(i, i + 5).map(async a => {
      if (a.exam ? !a.exam.isReleased || a.exam.classId !== a.link.student.classId : !due.has(a.studentId)) return;
      const devices = a.link.parent.user.pushTokens.map(t => ({ ...t, user: { role: "PARENT" } }));
      if (!devices.length) return;
      const payload = parentDestination(a.studentId, a.examId);
      if (a.exam) payload.body = a.exam.name.replace(/[\p{Extended_Pictographic}\r\n]/gu, "").slice(0, 90) + " results are ready. Tap to view marks.";
      const counts = await send(devices, payload, new Date(+a.createdAt + 86400000));
      await db.parentAlert.updateMany({ where: { id: a.id }, data: counts });
    }));
  }
  return claimed.length === 50;
}
