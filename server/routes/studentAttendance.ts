import express, { Response } from "express";
import prisma from "../prisma/client";
import { AuthRequest, auth, isSchoolAdministratorRole, isStaffRole } from "../middleware/auth";
import { assignedTeacherClassIds as classIdsForTeacher } from "../lib/teacherClassScope";
import { resolveAuthUserId } from "../lib/authIdentity";
import { logAudit } from "../utils/audit";

const router = express.Router();
const dayStart = (value?: string) => {
  if (value && /^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(value + "T00:00:00Z");
  const instant = value ? new Date(value) : new Date();
  if (!Number.isFinite(instant.getTime())) return new Date(NaN);
  const schoolDay = new Intl.DateTimeFormat("en-CA", {timeZone:"Asia/Kolkata",year:"numeric",month:"2-digit",day:"2-digit"}).format(instant);
  return new Date(schoolDay + "T00:00:00Z");
};
const userId = (user: any) => Number(user?.userId ?? user?.id);
const assignedTeacherClassIds = async (req: AuthRequest) => {
  if (req.user.role !== "TEACHER") return null;
  return classIdsForTeacher(resolveAuthUserId(req.user) ?? -1);
};

router.post("/batch-sync", auth, async (req: AuthRequest, res: Response) => {
  try {
    if (!isStaffRole(req.user.role)) return res.status(403).json({ message: "Only school staff can record attendance" });
    const teacherClassIds = await assignedTeacherClassIds(req);
    if (req.user.role === "TEACHER" && !teacherClassIds?.length) {
      return res.status(403).json({ message: "You must be assigned to a class before recording attendance" });
    }
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) return res.json({ message: "Nothing to sync", data: { synced: 0, syncedCodes: [] } });
    const teacher = await prisma.teacher.findUnique({ where: { userId: userId(req.user) }, select: { id: true } });
    const codes: string[] = [...new Set<string>(items.map((item: any) => String(item?.studentCode || "").trim().toUpperCase()).filter(Boolean))];
    const students = await prisma.student.findMany({
      where: {
        studentCode: { in: codes },
        ...(req.user.role === "TEACHER" ? { classId: { in: teacherClassIds || [] } } : {}),
      },
      select: { id: true, studentCode: true, classId: true },
    });
    const studentsByCode = new Map(students.map((student) => [student.studentCode?.toUpperCase(), student]));
    const grouped = new Map<string, { classId: number; date: Date; studentId: number; code: string }[]>();
    for (const item of items) {
      const code = String(item?.studentCode || "").trim().toUpperCase();
      const student = studentsByCode.get(code);
      if (!student) continue;
      // Use student's assigned classId if item classId doesn't match or is missing
      const classId = student.classId;
      const date = dayStart(item?.scannedAt);
      if (!Number.isFinite(date.getTime())) return res.status(400).json({message:"Invalid scan date"});
      const key = `${classId}:${date.toISOString()}`;
      const group = grouped.get(key) || [];
      if (!group.some((entry) => entry.studentId === student.id)) group.push({ classId, date, studentId: student.id, code });
      grouped.set(key, group);
    }
    const syncedCodes: string[] = [];
    for (const group of grouped.values()) {
      await prisma.$transaction(async (tx) => {
        const session = await tx.attendanceSession.upsert({
          where: { classId_date: { classId: group[0].classId, date: group[0].date } },
          update: {},
          create: { classId: group[0].classId, date: group[0].date, takenById: teacher?.id ?? null, createdAt: group[0].date }
        });
        const studentIds = group.map(entry => entry.studentId);
        // New scans insert in one statement; old ABSENT rows still become PRESENT.
        await tx.attendance.createMany({
          data: studentIds.map(studentId => ({ sessionId: session.id, studentId, status: "PRESENT" })),
          skipDuplicates: true,
        });
        await tx.attendance.updateMany({
          where: { sessionId: session.id, studentId: { in: studentIds }, status: "ABSENT" },
          data: { status: "PRESENT" },
        });
      });
      syncedCodes.push(...group.map(entry => entry.code));
    }
    const synced = syncedCodes.length;
    res.json({ message: "Attendance synced", data: { synced, syncedCodes, rejectedCodes: codes.filter((code) => !syncedCodes.includes(code)) } });
  } catch (error: any) {
    console.error("[Student Attendance Sync]", error?.message);
    res.status(500).json({ message: "Failed to sync student attendance", error: error?.message });
  }
});

router.put("/manual/:studentId", auth, async (req: AuthRequest, res: Response) => {
  if (!isSchoolAdministratorRole(req.user?.role)) {
    return res.status(403).json({ message: "Only authorized school office staff can mark attendance here." });
  }
  const studentId = Number(req.params.studentId);
  const { action, date: dateKey } = req.body ?? {};
  if (!Number.isSafeInteger(studentId) || studentId <= 0 || !["PRESENT", "PM_ABSENT", "PM_PRESENT"].includes(action)) {
    return res.status(400).json({ message: "Select a valid student and attendance action." });
  }
  const date = dayStart();
  const today = date.toISOString().slice(0, 10);
  if (dateKey !== today) return res.status(400).json({ message: "Only today's school attendance can be marked here." });

  try {
    const result = await prisma.$transaction(async tx => {
      const student = await tx.student.findUnique({ where: { id: studentId }, select: { id: true, name: true, classId: true } });
      if (!student) return { error: "student" as const };
      const where = { classId_date: { classId: student.classId, date } };
      if (action === "PRESENT") {
        const session = await tx.attendanceSession.upsert({
          where, update: {}, create: { classId: student.classId, date, createdAt: date }, select: { id: true },
        });
        const attendance = await tx.attendance.upsert({
          where: { sessionId_studentId: { sessionId: session.id, studentId } },
          create: { sessionId: session.id, studentId, status: "PRESENT" },
          // A repeat present mark must never undo an existing afternoon absence.
          update: { status: "PRESENT" }, select: { status: true, afternoonStatus: true },
        });
        return { student, morningStatus: attendance.status, afternoonStatus: attendance.afternoonStatus ?? attendance.status };
      }
      const session = await tx.attendanceSession.findUnique({ where, select: { id: true } });
      if (!session) return { error: "morning" as const };
      const afternoonStatus = action === "PM_ABSENT" ? "ABSENT" as const : "PRESENT" as const;
      const { count } = await tx.attendance.updateMany({
        where: { sessionId: session.id, studentId, status: "PRESENT" }, data: { afternoonStatus },
      });
      if (!count) return { error: "morning" as const };
      return { student, morningStatus: "PRESENT" as const, afternoonStatus };
    }, { isolationLevel: "Serializable" });
    if (result.error === "student") return res.status(404).json({ message: "Student not found." });
    if (result.error === "morning") return res.status(409).json({ message: "Mark this student present before changing their afternoon attendance." });
    await logAudit({ req, action: "MANUAL_STUDENT_ATTENDANCE", tag: "ATTENDANCE", entityType: "Student", entityId: studentId,
      details: `Manual attendance for ${result.student.name} on ${today}: ${action}. Morning: ${result.morningStatus}; afternoon: ${result.afternoonStatus}.` });
    return res.json({ data: { studentId, date: today, recorded: true, present: result.morningStatus === "PRESENT",
      morningStatus: result.morningStatus, afternoonStatus: result.afternoonStatus } });
  } catch (error: any) {
    if (["P2034", "P2002"].includes(error?.code)) {
      return res.status(409).json({ message: "Attendance changed at the same time. Refresh and try again." });
    }
    console.error("[manual student attendance]", { code: error?.code, type: error?.name });
    return res.status(500).json({ message: "Could not update attendance." });
  }
});

router.put("/afternoon/:studentId", auth, async (req: AuthRequest, res: Response) => {
  try {
    if (!isStaffRole(req.user.role)) return res.status(403).json({ message: "Only school staff can update attendance" });
    const studentId = Number(req.params.studentId);
    const date = dayStart(req.body?.date);
    const status = req.body?.status;
    if (!Number.isSafeInteger(studentId) || studentId <= 0 || !Number.isFinite(date.getTime()) || !["PRESENT", "ABSENT"].includes(status)) {
      return res.status(400).json({ message: "Valid student, school date, and afternoon status are required" });
    }
    const teacherClassIds = await assignedTeacherClassIds(req);
    const student = await prisma.student.findFirst({ where: { id: studentId, ...(req.user.role === "TEACHER" ? { classId: { in: teacherClassIds || [] } } : {}) }, select: { id: true, name: true, classId: true } });
    if (!student) return res.status(403).json({ message: "Student is not in an assigned class" });
    const session = await prisma.attendanceSession.findUnique({ where: { classId_date: { classId: student.classId, date } }, select: { id: true } });
    if (!session) return res.status(409).json({ message: "Morning attendance has not been recorded for this class and date" });
    const updated = await prisma.attendance.updateMany({ where: { sessionId: session.id, studentId, status: "PRESENT" }, data: { afternoonStatus: status } });
    if (!updated.count) return res.status(409).json({ message: "Record morning attendance before changing the afternoon status" });
    await logAudit({ req, action: "UPDATE_AFTERNOON_ATTENDANCE", tag: "ATTENDANCE", details: `${student.name} (${studentId}) marked ${status.toLowerCase()} for the afternoon of ${date.toISOString().slice(0, 10)}. Morning attendance remains present.`, entityType: "Student", entityId: studentId });
    return res.json({ message: status === "ABSENT" ? "Afternoon marked absent" : "Afternoon marked present", data: { studentId, date: date.toISOString().slice(0, 10), morning: "PRESENT", afternoon: status } });
  } catch (error) {
    console.error("[Afternoon Attendance]", error);
    return res.status(500).json({ message: "Could not update afternoon attendance" });
  }
});

router.get("/analytics", auth, async (req: AuthRequest, res: Response) => {
  try {
    if (!isStaffRole(req.user.role)) return res.status(403).json({ message: "Only school staff can view attendance" });
    const date = dayStart(typeof req.query.date === "string" ? req.query.date : undefined);
    const classId = req.query.classId ? Number(req.query.classId) : null;
    if (!Number.isFinite(date.getTime()) || (classId !== null && (!Number.isSafeInteger(classId) || classId <= 0))) {
      return res.status(400).json({ message: "Select a valid attendance date and class." });
    }
    const teacherClassIds = await assignedTeacherClassIds(req);
    if (req.user.role === "TEACHER" && !teacherClassIds?.length) {
      return res.json({ message: "Attendance analytics fetched", data: { total: 0, present: 0, absent: 0, students: [] } });
    }
    if (req.user.role === "TEACHER" && classId && !teacherClassIds?.includes(classId)) {
      return res.status(403).json({ message: "You are not assigned to this class" });
    }
    const allowedClassIds = req.user.role === "TEACHER" ? teacherClassIds || [] : null;
    const students = await prisma.student.findMany({
      where: classId
        ? { classId }
        : allowedClassIds
          ? { classId: { in: allowedClassIds } }
          : {},
      select: { id: true, name: true, studentCode: true, classId: true, class: { select: { name: true, section: true } } },
    });
    const sessions = await prisma.attendanceSession.findMany({
      where: {
        date,
        ...(classId ? { classId } : allowedClassIds ? { classId: { in: allowedClassIds } } : {}),
      },
      select: { attendances: { select: { studentId: true, status: true, afternoonStatus: true } } },
    });
    const attendanceByStudent = new Map(sessions.flatMap((session) => session.attendances.map((attendance) => [attendance.studentId, attendance] as const)));
    const present = students.filter((student) => attendanceByStudent.get(student.id)?.status === "PRESENT").length;
    const halfDays = students.filter((student) => { const attendance = attendanceByStudent.get(student.id); return attendance?.status === "PRESENT" && attendance.afternoonStatus === "ABSENT"; }).length;
    res.json({ message: "Attendance analytics fetched", data: { total: students.length, present, absent: Math.max(0, students.length - present), halfDays, equivalentPresent: present - halfDays / 2, students: students.map((student) => { const attendance = attendanceByStudent.get(student.id); return { ...student, recorded: Boolean(attendance), present: attendance?.status === "PRESENT", morningStatus: attendance?.status ?? "ABSENT", afternoonStatus: attendance?.afternoonStatus ?? attendance?.status ?? "ABSENT" }; }) } });
  } catch (error: any) {
    console.error("[attendance analytics]", { code: error?.code, type: error?.name });
    res.status(500).json({ message: "Failed to fetch attendance analytics" });
  }
});

export default router;
