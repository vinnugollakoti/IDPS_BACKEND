import { Prisma, type FeeType } from "../generated/prisma/client";
import { schoolDate } from "./attendanceCutoff";

type DB = Pick<typeof import("../prisma/client").default, "$queryRaw" | "parentStudent" | "parentAlert" | "exam">;
type Link = { parentId: number; studentId: number };
const feeKey = () => "fees:" + schoolDate();

// Money is aggregated as PostgreSQL numeric per card. An overpaid card must
// never conceal another outstanding card, even within the same fee category.
export async function outstandingStudents(db: Pick<DB, '$queryRaw'>, ids: number[], feeType?: FeeType) {
  if (!ids.length) return [];
  const rows = await db.$queryRaw<{studentId: number}[]>(Prisma.sql`
    SELECT DISTINCT f."studentId" FROM "Fee" f
    WHERE f."studentId" IN (${Prisma.join(ids)})
    ${feeType ? Prisma.sql`AND f.type::text = ${feeType}` : Prisma.empty}
    AND f.total > COALESCE((SELECT SUM(ROUND(p.amount, 2)) FROM "Payment" p
      WHERE p."feeId"=f.id AND p.status='SUCCESS'), 0)
    AND NOT EXISTS (SELECT 1 FROM "BillDeskUatOrder" b WHERE b."reservedFeeId" = f.id)
    AND NOT EXISTS (SELECT 1 FROM "Payment" p WHERE p."feeId"=f.id AND p.status='PENDING')
  `);
  return rows.map(row => row.studentId);
}

export async function feeReminders(db: DB, ids: number[], send: boolean, type?: FeeType) {
  const due = await outstandingStudents(db, ids, type);
  const eventKey = feeKey();
  const links = await db.parentStudent.findMany({
    where: { studentId: { in: due }, parent: { user: { role: "PARENT" } } },
    select: { studentId: true, parentId: true, alerts: { where: { eventKey }, select: { id: true } },
      parent: { select: { user: { select: { _count: { select: { pushTokens: true } } } } } } },
  });
  const eligible = links.filter(link => !link.alerts.length);
  const queued = send && eligible.length ? (await db.parentAlert.createMany({
    data: eligible.map(({ studentId, parentId }) => ({ eventKey, studentId, parentId })),
    skipDuplicates: true,
  })).count : 0;
  return {
    due: due.length, eligible: eligible.length, queued,
    students: new Set(eligible.map(row => row.studentId)).size,
    parents: new Set(eligible.map(row => row.parentId)).size,
    pushParents: new Set(eligible.filter(row => row.parent.user._count.pushTokens > 0).map(row => row.parentId)).size,
    unlinked: due.length - new Set(links.map(row => row.studentId)).size,
    alreadyReminded: links.length - eligible.length,
  };
}

export async function setExamRelease(db: DB, classId: number, name: string, release: boolean, examId?: number) {
  // Serialize releases of different subject rows in the same exam.
  await db.$queryRaw`SELECT id FROM "Exam" WHERE "classId"=${classId} AND name=${name} ORDER BY id FOR UPDATE`;
  const group = await db.exam.findMany({ where: { classId, name }, orderBy: { id: "asc" },
    select: { id: true, isReleased: true } });
  if (!group.length || (examId && !group.some(row => row.id === examId))) return null;
  const targets = group.filter(row => (!examId || row.id === examId) && row.isReleased !== release);
  const result = { updatedCount: targets.length, queued: 0 };
  if (!targets.length) return result;
  await db.exam.updateMany({ where: { id: { in: targets.map(row => row.id) } }, data: { isReleased: release } });
  const ids = group.map(row => row.id);
  if (!release) {
    await db.parentAlert.deleteMany({ where: { examId: { in: ids } } });
    return result;
  }
  if (examId && group.some(row => row.id !== examId && !row.isReleased)) return result;
  const links: Link[] = await db.parentStudent.findMany({
    where: { student: { classId, marks: { some: { examId: { in: ids } } } }, parent: { user: { role: "PARENT" } } },
    select: { studentId: true, parentId: true },
  });
  if (links.length) {
    result.queued = (await db.parentAlert.createMany({
      data: links.map(link => ({ ...link, examId: ids[0], eventKey: "exam:" + ids[0] })),
      skipDuplicates: true,
    })).count;
  }
  return result;
}

export function parentDestination(studentId: number, examId: number | null) {
  return examId === null
    ? { type: "FEE_REMINDER", studentId, title: "School fee reminder", body: "Open School fees to review the outstanding balance." }
    : { type: "EXAM_RELEASED", studentId, examId, title: "Exam results published", body: "Open Exams to view the newly released marks." };
}
