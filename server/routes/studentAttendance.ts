import express, { Response } from "express";
import prisma from "../prisma/client";
import { AuthRequest, auth, isSchoolAdministratorRole, isStaffRole } from "../middleware/auth";
import { assignedTeacherClassIds as classIdsForTeacher } from "../lib/teacherClassScope";
import { resolveAuthUserId } from "../lib/authIdentity";
import { logAudit } from "../utils/audit";
import { afternoonWindowMessage, attendanceDay, attendanceWindows, dailyAttendance, morningWindowMessage, scanFitsWindow, scanWindowsMessage, schoolDate } from "../lib/attendanceCutoff";
import { changeAttendanceWindow, getAttendanceWindow } from "../lib/attendanceWindowStore";
import { attendanceErrorDetails } from "../lib/attendanceReminderStore";
import { applyAfternoonMark, applyAttendanceScans, ensureRegister } from "../lib/attendanceMarks";
import { finalizeTodayAttendance, openSchoolAttendanceDay } from "../lib/finalizeAttendance";

import { cancelHoliday, sendHolidayCorrection, declareHoliday, holidayReason, registerAllowed, startHolidayDispatch } from "../lib/schoolHoliday";

const router = express.Router();

router.post("/holidays", auth, async (req: AuthRequest, res: Response) => {
  const actor = resolveAuthUserId(req.user);
  if (!actor || !isSchoolAdministratorRole(req.user.role)) return res.status(403).json({message:"School administrators only."});
  const key = req.body?.date;
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  const date = attendanceDay(typeof key === "string" ? key : "");
  if (!Number.isFinite(+date) || key < schoolDate() || !reason || reason.length > 240)
    return res.status(400).json({message:"Choose today or a future date and enter a reason (up to 240 characters)."});
  try {
    const conflict = await declareHoliday(date,reason,actor);
    if (conflict) return res.status(409).json({message:conflict});
    startHolidayDispatch();
    void logAudit({req,action:"DECLARE_HOLIDAY",tag:"ATTENDANCE",entityType:"SchoolHoliday",entityId:key,details:key + ": " + reason});
    return res.status(201).json({data:{date:key,reason}});
  } catch (error:any) {
    console.error("[declare holiday]",error?.code);
    return res.status(503).json({message:"Could not confirm the holiday. Check the calendar before retrying."});
  }
});

router.post("/holidays/cancel", auth, async (req: AuthRequest, res: Response) => {
  const actor = resolveAuthUserId(req.user);
  if (!actor || !isSchoolAdministratorRole(req.user.role))
    return res.status(403).json({message:"School administrators only."});
  const {date: key, broadcastId} = req.body ?? {};
  const date = attendanceDay(typeof key === "string" ? key : "");
  if (!Number.isFinite(+date) || !Number.isSafeInteger(broadcastId) || broadcastId <= 0)
    return res.status(400).json({message:"Select a scheduled holiday from the calendar."});
  try {
    const result = await cancelHoliday(date, broadcastId, actor);
    if ("error" in result) return res.status(409).json({message:result.error});
    sendHolidayCorrection(result.broadcast);
    void logAudit({req,action:"CANCEL_HOLIDAY",tag:"ATTENDANCE",entityType:"SchoolHoliday",entityId:key,
      details:`Cancelled ${key} (notice ${broadcastId}): ${result.reason}`});
    return res.json({data:{date:key, cancelled:true}});
  } catch (error) {
    console.error("[cancel holiday]", attendanceErrorDetails(error));
    return res.status(503).json({message:"Could not confirm cancellation. Refresh the calendar before trying again."});
  }
});

router.get("/holidays", auth, async (req: AuthRequest, res: Response) => {
  if (!isStaffRole(req.user.role)) return res.sendStatus(403);
  const rows = await prisma.schoolHoliday.findMany({where:{date:{gte:attendanceDay(schoolDate())}},orderBy:{date:"asc"},select:{date:true,reason:true,broadcastId:true}});
  res.set("Cache-Control","no-store").json({data:rows.map(row=>({...row,date:row.date.toISOString().slice(0,10)}))});
});
const dayStart = (value?: string) => {
  if (value && /^\d{4}-\d{2}-\d{2}$/.test(value)) return attendanceDay(value);
  const instant = value ? new Date(value) : new Date();
  if (!Number.isFinite(instant.getTime())) return new Date(NaN);
  return attendanceDay(schoolDate(instant));
};
const userId = (user: any) => Number(user?.userId ?? user?.id);
const assignedTeacherClassIds = async (req: AuthRequest) => {
  if (req.user.role !== "TEACHER") return null;
  return classIdsForTeacher(resolveAuthUserId(req.user) ?? -1);
};

router.get("/window", auth, async (req: AuthRequest, res: Response) => {
  if (!isStaffRole(req.user.role)) return res.status(403).json({ message: "Only school staff can view attendance hours." });
  res.set("Cache-Control", "no-store");
  try { return res.json({ data: await getAttendanceWindow() }); }
  catch (error: any) {
    console.error("[attendance window]", { code: error?.code });
    return res.status(503).json({ message: "Could not check the attendance window." });
  }
});

router.put("/window/override", auth, async (req: AuthRequest, res: Response) => {
  if (!isSchoolAdministratorRole(req.user.role)) return res.status(403).json({ message: "Only the school office can reopen or close attendance." });
  const now = new Date();
  const { action, period, openedAt, date } = req.body ?? {};
  const actor = resolveAuthUserId(req.user);
  if (!actor || date !== schoolDate(now)) return res.status(400).json({ message: "Only today's attendance can be reopened or closed." });
  const change = action === "OPEN" && (period === "AM" || period === "PM") ? { action, period } as const
    : action === "CLOSE" && typeof openedAt === "string" ? { action, openedAt } as const : null;
  if (!change) return res.status(400).json({ message: "Select a valid attendance window and action." });
  try {
    const result = await changeAttendanceWindow(actor, change, now);
    if (!result) return res.status(409).json({ message: "This attendance window has changed or is not eligible. Refresh and try again." });
    await logAudit({ req, action: action === "OPEN" ? "REOPEN_ATTENDANCE_WINDOW" : "CLOSE_ATTENDANCE_WINDOW", tag: "ATTENDANCE",
      entityType: "AttendanceWindowOverride", entityId: date,
      details: `${action === "OPEN" ? "Reopened" : "Closed"} ${result.record.period} attendance for ${date}.${action === "OPEN" ? ` Automatic expiry: ${result.record.expiresAt.toISOString()}.` : ""}` });
    return res.json({ data: result.status });
  } catch (error: any) {
    if (["P2034", "P2002"].includes(error?.code)) return res.status(409).json({ message: "Another office user changed attendance. Refresh and try again." });
    console.error("[change attendance window]", attendanceErrorDetails(error));
    return res.status(500).json({ message: "Could not update the attendance window." });
  }
});

router.post("/batch-sync", auth, async (req: AuthRequest, res: Response) => {
  const receivedAt = new Date();
  try {
    if (!isStaffRole(req.user.role)) return res.status(403).json({ message: "Only school staff can record attendance" });
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) return res.json({ message: "Nothing to sync", data: { synced: 0, syncedCodes: [] } });
    const codes = [...new Set<string>(items.map((item: any) => String(item?.studentCode || "").trim().toUpperCase()).filter(Boolean))];
    const windowStatus = await getAttendanceWindow(receivedAt);
    const window = windowStatus.session;
    if (!window) {
      const reason = "holiday" in windowStatus ? "School holiday. Attendance is closed." : scanWindowsMessage;
      console.warn("[attendance batch rejected]", { date: windowStatus.date, count: codes.length, reason: "holiday" in windowStatus ? "holiday" : "closed" });
      return res.json({ message: reason, data: { synced: 0, syncedCodes: [], rejectedCodes: codes, rejectionMessage: reason } });
    }
    const teacherClassIds = await assignedTeacherClassIds(req);
    if (req.user.role === "TEACHER" && !teacherClassIds?.length) {
      return res.status(403).json({ message: "You must be assigned to a class before recording attendance" });
    }
    const teacher = await prisma.teacher.findUnique({ where: { userId: userId(req.user) }, select: { id: true } });
    const students = await prisma.student.findMany({
      where: {
        studentCode: { in: codes },
        ...(req.user.role === "TEACHER" ? { classId: { in: teacherClassIds || [] } } : {}),
      },
      select: { id: true, studentCode: true, classId: true },
    });
    const studentsByCode = new Map(students.map((student) => [student.studentCode?.toUpperCase(), student]));
    const grouped = new Map<string, { classId: number; date: Date; studentId: number; code: string }[]>();
    let expiredScan = false, recordedDeparture = false;
    for (const item of items) {
      const code = String(item?.studentCode || "").trim().toUpperCase();
      const student = studentsByCode.get(code);
      if (!student) continue;
      if (!scanFitsWindow(new Date(typeof item?.scannedAt === "string" ? item.scannedAt : NaN), windowStatus)) {
        expiredScan = true;
        continue;
      }
      // Use student's assigned classId if item classId doesn't match or is missing
      const classId = student.classId;
      const date = attendanceDay(schoolDate(receivedAt));
      const key = `${classId}:${date.toISOString()}`;
      const group = grouped.get(key) || [];
      if (!group.some((entry) => entry.studentId === student.id)) group.push({ classId, date, studentId: student.id, code });
      grouped.set(key, group);
    }
    const syncedCodes: string[] = [];
    let holiday = false;
    for (const group of grouped.values()) {
      group.sort((a, b) => a.studentId - b.studentId);
      const accepted = await prisma.$transaction(async (tx) => {
        if (!await registerAllowed(tx, group[0].date)) return null;
        const session = await ensureRegister(tx, group[0].classId, group[0].date, teacher?.id);
        return applyAttendanceScans(tx, session.id, group.map(entry => entry.studentId), window);
      }, { isolationLevel: "ReadCommitted" });
      if (!accepted) { holiday = true; continue; }
      for (const entry of group) {
        if (accepted.has(entry.studentId)) syncedCodes.push(entry.code);
        else recordedDeparture = true;
      }
    }
    const synced = syncedCodes.length;
    const rejectionMessage = holiday ? "School holiday. Attendance is closed." : recordedDeparture ? "A departure was already recorded. If the student returned, use Mark PM present during the afternoon window."
      : expiredScan ? scanWindowsMessage : synced < codes.length ? "Check the student code and your assigned class." : undefined;
    const rejectedCodes = codes.filter(code => !syncedCodes.includes(code));
    if (rejectedCodes.length) {
      console.warn("[attendance batch rejected]", {
        date: windowStatus.date, window, count: rejectedCodes.length, expiredScan, recordedDeparture, holiday,
        outsideRoster: codes.filter(code => !studentsByCode.has(code)).length,
      });
    }
    res.json({ message: "Attendance synced", data: { synced, syncedCodes, rejectedCodes, rejectionMessage } });
  } catch (error: any) {
    console.error("[Student Attendance Sync]", attendanceErrorDetails(error));
    res.status(500).json({ message: "Could not confirm attendance. Please retry." });
  }
});

router.post("/day/open", auth, async (req: AuthRequest, res: Response) => {
  if (!isSchoolAdministratorRole(req.user.role)) return res.status(403).json({ message: "Only school office staff can open the daily register." });
  const now = new Date();
  const today = schoolDate(now);
  if (req.body?.date !== today) return res.status(400).json({ message: "Only today's register can be opened." });
  try {
    if (!(await getAttendanceWindow(now)).session) return res.status(409).json({ message: "Attendance is currently closed." });
    if (!await openSchoolAttendanceDay(attendanceDay(today))) return res.status(409).json({message:"School holiday."});
    await finalizeTodayAttendance(now);
    await logAudit({ req, action: "OPEN_ATTENDANCE_DAY", tag: "ATTENDANCE", entityType: "AttendanceSession", details: `Opened the school attendance register for ${today}.` });
    return res.json({ data: { date: today } });
  } catch (error: any) {
    console.error("[open attendance day]", { code: error?.code });
    return res.status(500).json({ message: "Could not open the daily register." });
  }
});

router.put("/manual/:studentId", auth, async (req: AuthRequest, res: Response) => {
  const isTeacher = req.user?.role === "TEACHER";
  if (!isTeacher && !isSchoolAdministratorRole(req.user?.role)) {
    return res.status(403).json({ message: "Only authorized school office staff can mark attendance here." });
  }
  const studentId = Number(req.params.studentId);
  const { action, date: dateKey } = req.body ?? {};
  if (!Number.isSafeInteger(studentId) || studentId <= 0 || !["PRESENT", "PM_ABSENT", "PM_PRESENT"].includes(action)) {
    return res.status(400).json({ message: "Select a valid student and attendance action." });
  }
  const now = new Date();
  const today = schoolDate(now);
  const date = attendanceDay(today);
  if (dateKey !== today) return res.status(400).json({ message: "Only today's school attendance can be marked here." });
  try {
    const window = action === "PM_ABSENT" ? null : await getAttendanceWindow(now);
    if (isTeacher && (action !== "PRESENT" || window?.session !== "AM" || window.source !== "manual")) {
      return res.status(403).json({ message: "Teachers can mark morning presence from the roster only while the office has reopened AM attendance." });
    }
    if (action === "PRESENT" && window?.session !== "AM") return res.status(409).json({ message: morningWindowMessage });
    if (action === "PM_PRESENT" && window?.session !== "PM") return res.status(409).json({ message: afternoonWindowMessage });
    const teacherClasses = isTeacher ? await assignedTeacherClassIds(req) : null;
    const result = await prisma.$transaction(async tx => {
      if (!await registerAllowed(tx,date)) return {error:"holiday" as const};
      const student = await tx.student.findFirst({ where: { id: studentId, ...(isTeacher ? { classId: { in: teacherClasses ?? [] } } : {}) }, select: { id: true, name: true, classId: true } });
      if (!student) return { error: "student" as const };
      if (action === "PRESENT") {
        const session = await ensureRegister(tx, student.classId, date);
        const attendance = await tx.attendance.upsert({
          where: { sessionId_studentId: { sessionId: session.id, studentId } },
          create: { sessionId: session.id, studentId, status: "PRESENT" },
          // A repeat present mark must never undo an existing afternoon absence.
          update: { status: "PRESENT" }, select: { status: true, afternoonStatus: true },
        });
        return { student, morningStatus: attendance.status, afternoonStatus: attendance.afternoonStatus ?? attendance.status };
      }
      const record = await applyAfternoonMark(tx, student.classId, studentId, date, action === "PM_ABSENT" ? "ABSENT" : "PRESENT");
      if (!record) return { error: "notPresent" as const };
      return { student, morningStatus: record.status, afternoonStatus: record.afternoonStatus ?? record.status };
    }, { isolationLevel: "ReadCommitted" });
    if (result.error === "holiday") return res.status(409).json({message:"School holiday."});
    if (result.error === "student") return res.status(404).json({ message: "Student not found." });
    if (result.error === "notPresent") return res.status(409).json({ message: "A departure can only be recorded for a student who attended today." });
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
    const now = new Date();
    const today = schoolDate(now);
    const date = attendanceDay(today);
    const status = req.body?.status;
    if (!Number.isSafeInteger(studentId) || studentId <= 0 || req.body?.date !== today || (status !== "PRESENT" && status !== "ABSENT")) {
      return res.status(400).json({ message: "Valid student, school date, and afternoon status are required" });
    }
    if (status === "PRESENT" && (await getAttendanceWindow(now)).session !== "PM") return res.status(409).json({ message: afternoonWindowMessage });
    const teacherClassIds = await assignedTeacherClassIds(req);
    const student = await prisma.student.findFirst({ where: { id: studentId, ...(req.user.role === "TEACHER" ? { classId: { in: teacherClassIds || [] } } : {}) }, select: { id: true, name: true, classId: true } });
    if (!student) return res.status(403).json({ message: "Student is not in an assigned class" });
    const updated = await prisma.$transaction(async tx => await registerAllowed(tx,date)
      ? applyAfternoonMark(tx, student.classId, studentId, date, status) : null);
    if (!updated) return res.status(409).json({ message: "A departure can only be recorded for a student who attended today." });
    await logAudit({ req, action: "UPDATE_AFTERNOON_ATTENDANCE", tag: "ATTENDANCE", details: `${student.name} (${studentId}) marked ${status.toLowerCase()} for the afternoon of ${today}. Morning attendance remains ${updated.status.toLowerCase()}.`, entityType: "Student", entityId: studentId });
    return res.json({ message: status === "ABSENT" ? "Afternoon marked absent" : "Afternoon marked present", data: { studentId, date: today, morning: updated.status, afternoon: status, dailyStatus: dailyAttendance(updated.status, status) } });
  } catch (error) {
    console.error("[Afternoon Attendance]", error);
    return res.status(500).json({ message: "Could not update afternoon attendance" });
  }
});

router.get("/analytics", auth, async (req: AuthRequest, res: Response) => {
  res.set("Cache-Control", "private, no-store");
  try {
    if (!isStaffRole(req.user.role)) return res.status(403).json({ message: "Only school staff can view attendance" });
    const now = new Date();
    const today = schoolDate(now);
    const date = dayStart(typeof req.query.date === "string" ? req.query.date : today);
    const classId = req.query.classId ? Number(req.query.classId) : null;
    if (!Number.isFinite(date.getTime()) || date > attendanceDay(today) || (classId !== null && (!Number.isSafeInteger(classId) || classId <= 0))) {
      return res.status(400).json({ message: "Select a valid attendance date and class." });
    }
    const dateKey = date.toISOString().slice(0, 10);
    const windows = attendanceWindows(dateKey);
    const timing = { ...windows, morningClosed: now >= windows.morningClosesAt, cutoffAt: windows.morningClosesAt.toISOString(), serverNow: now.toISOString(),
      window: dateKey === today ? await getAttendanceWindow(now) : null };
    const holiday = timing.window ? ("holiday" in timing.window ? timing.window.holiday : null) : await holidayReason(date);
    if (holiday) return res.json({data:{...timing,holiday,schoolDayStarted:false,total:0,present:0,absent:0,unmarked:0,
      afternoonPresent:0,fullDays:0,fullDayAbsent:0,halfDays:0,equivalentPresent:0,students:[]}});
    const teacherClassIds = await assignedTeacherClassIds(req);
    if (req.user.role === "TEACHER" && !teacherClassIds?.length) {
      return res.json({ message: "Attendance analytics fetched", data: { ...timing, schoolDayStarted: false, total: 0, present: 0, absent: 0, unmarked: 0, halfDays: 0, students: [] } });
    }
    if (req.user.role === "TEACHER" && classId && !teacherClassIds?.includes(classId)) {
      return res.status(403).json({ message: "You are not assigned to this class" });
    }
    const allowedClassIds = req.user.role === "TEACHER" ? teacherClassIds || [] : null;
    const finalized = dateKey === today && await finalizeTodayAttendance(now);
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
      select: { classId: true, attendances: { select: { studentId: true, status: true, afternoonStatus: true } } },
    });
    const attendanceByClass = new Map(sessions.map(session => [
      session.classId, new Map(session.attendances.map(attendance => [attendance.studentId, attendance])),
    ]));
    const schoolDayStarted = finalized || sessions.length > 0 || (dateKey === today && isSchoolAdministratorRole(req.user.role)
      && Boolean(await prisma.attendanceSession.findFirst({ where: { date }, select: { id: true } })));
    let present = 0, absent = 0, afternoonPresent = 0, fullDays = 0, fullDayAbsent = 0, halfDays = 0, unmarked = 0;
    const roster = students.map(student => {
      const attendance = attendanceByClass.get(student.classId)?.get(student.id);
      const morningStatus = attendance?.status ?? null;
      const afternoonStatus = attendance?.afternoonStatus ?? morningStatus;
      if (morningStatus === "PRESENT") present++;
      else if (morningStatus === "ABSENT") absent++;
      if (afternoonStatus === "PRESENT") afternoonPresent++;
      const dailyStatus = morningStatus === null ? null : dailyAttendance(morningStatus, afternoonStatus);
      if (dailyStatus === "HALF_DAY") halfDays++;
      else if (dailyStatus === "PRESENT") fullDays++;
      else if (dailyStatus === "ABSENT") fullDayAbsent++;
      else unmarked++;
      return { ...student, recorded: morningStatus !== null, present: morningStatus === "PRESENT", morningStatus, afternoonStatus, dailyStatus };
    });
    res.json({ message: "Attendance analytics fetched", data: { ...timing, schoolDayStarted, total: students.length, present, absent, afternoonPresent, fullDays, fullDayAbsent, unmarked, halfDays, equivalentPresent: fullDays + halfDays / 2, students: roster } });
  } catch (error: any) {
    console.error("[attendance analytics]", { code: error?.code, type: error?.name });
    res.status(500).json({ message: "Failed to fetch attendance analytics" });
  }
});

export default router;
