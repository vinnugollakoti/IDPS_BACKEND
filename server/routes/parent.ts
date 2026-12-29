import { pdfReceipt } from "../lib/parentReceipt";
import { storedReportCards } from "../utils/storedReportCards";
import { isBusTripStale } from "../lib/busTripFreshness";
import { reportCardDocument } from "../utils/reportCardDocument";
import { dailyAttendance, schoolDate as currentSchoolDate } from "../lib/attendanceCutoff";
import { finalizeTodayAttendance } from "../lib/finalizeAttendance";
import express, { Response } from "express";
import prisma from "../prisma/client";
import { AuthRequest, auth, isExecutiveRole } from "../middleware/auth";
import webpush, { PushSubscription } from "web-push";

const router = express.Router();
router.use(auth);
const userIdOf = (req: AuthRequest) => Number(req.user?.userId ?? req.user?.id);
const isParent = (req: AuthRequest) => req.user?.role === "PARENT";
const safeDate = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const schoolDate = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

export async function notifyStaff(userIds: number[], title: string, body: string) {
  if (!userIds.length) return;
  const tokens = await prisma.pushToken.findMany({ where: { userId: { in: userIds } }, select: { token: true, platform: true } });
  const mobileMessages = tokens.filter(item => item.platform !== "web").map(item => ({ to: item.token, sound: "default", title, body, channelId: "default", priority: "high", data: { type: "parent-update" } }));
  if (mobileMessages.length) {
    void fetch("https://exp.host/--/api/v2/push/send", { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(mobileMessages) }).catch(error => console.warn("Parent update push delivery failed", error?.message));
  }
  const publicKey = process.env.WEB_PUSH_VAPID_PUBLIC_KEY; const privateKey = process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
  const webTargets = tokens.filter(item => item.platform === "web");
  if (publicKey && privateKey && webTargets.length) {
    webpush.setVapidDetails(process.env.WEB_PUSH_SUBJECT ?? "mailto:chairman@idps.com", publicKey, privateKey);
    const payload = JSON.stringify({ title, body, url: "/" });
    await Promise.all(webTargets.map(item => webpush.sendNotification(JSON.parse(item.token) as PushSubscription, payload, { TTL: 86400 }).catch(error => console.warn("Parent update web push delivery failed", error?.message))));
  }
}

async function getParent(req: AuthRequest) {
  if (!isParent(req)) return null;
  const id = userIdOf(req);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  return prisma.parent.findUnique({ where: { userId: id }, select: { id: true, name: true, phone1: true, userId: true } });
}

async function getLinkedStudent(req: AuthRequest, studentId: number) {
  const parent = await getParent(req);
  if (!parent) return null;
  const link = await prisma.parentStudent.findUnique({ where: { parentId_studentId: { parentId: parent.id, studentId } }, select: { studentId: true } });
  if (!link) return null;
  const student = await prisma.student.findUnique({
    where: { id: studentId },
    include: {
      class: {
        include: {
          teacher: { select: { id: true, name: true, phone: true, userId: true } },
          teachers: { include: { teacher: { select: { id: true, name: true, phone: true, userId: true } } } },
        },
      },
      bus: true,
    },
  });
  return student ? { parent, student } : null;
}

router.get("/notifications", async (req: AuthRequest, res: Response) => {
  try {
    const parent = await getParent(req);
    if (!parent) return res.status(403).json({ message: "Parent account required" });
    const notices = await prisma.broadcastNotification.findMany({
      where: { targetAudience: { in: ["PARENTS", "BOTH"] } },
      select: { id: true, title: true, body: true, imageUrl: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 100,
    });
    const alerts = await prisma.parentAlert.findMany({
      where: { parentId: parent.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100,
      include: { link: { select: { student: { select: { name: true, classId: true } } } },
        exam: { select: { name: true, isReleased: true, classId: true } } },
    });
    const personal = alerts.filter(a => !a.exam || (a.exam.isReleased && a.exam.classId === a.link.student.classId))
      .map(a => ({
        id: "private-" + a.id, studentId: a.studentId, examId: a.examId, createdAt: a.createdAt,
        type: a.exam ? "EXAM_RELEASED" : "FEE_REMINDER",
        title: a.exam ? a.exam.name + " results published" : "School fee reminder",
        body: a.exam ? "View the published marks for " + a.link.student.name + "."
          : "Review the latest fee balance for " + a.link.student.name + ". If already paid, no action is needed.",
      }));
    const inbox = [...personal, ...notices].sort((a,b) => +b.createdAt - +a.createdAt);
    res.set("Cache-Control", "private, no-store").json({ notices: inbox.slice(0, 100) });
  } catch {
    res.status(500).json({ message: "Could not load school announcements" });
  }
});

router.get("/students", async (req: AuthRequest, res: Response) => {
  try {
    const parent = await getParent(req);
    if (!parent) return res.status(403).json({ message: "Only parent accounts can view linked students" });
    const links = await prisma.parentStudent.findMany({ where: { parentId: parent.id }, include: { student: { include: { class: true } } }, orderBy: { studentId: "asc" } });
    return res.json({ message: "Linked students fetched", students: links.map(({ student }) => ({ id: student.id, name: student.name, avatarUrl: student.photo, className: student.class.name, classId: student.classId, section: student.class.section })) });
  } catch (error) { console.error("GET /parent/students", error); return res.status(500).json({ message: "Could not fetch linked students" }); }
});

router.get("/students/:studentId/profile", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.params.studentId); const linked = await getLinkedStudent(req, studentId);
    if (!Number.isSafeInteger(studentId) || studentId < 1) return res.status(400).json({ message: "Invalid student id" });
    if (!linked) return res.status(403).json({ message: "Student is not linked to this parent account" });
    const parentLinks = await prisma.parentStudent.findMany({ where: { studentId, parentId: linked.parent.id }, include: { parent: { select: { name: true, relation: true } } } });
    const classSubjects = await prisma.classSubject.findMany({ where: { classId: linked.student.classId }, include: { subject: { select: { name: true } } }, orderBy: { subject: { name: "asc" } } });
    return res.json({ student: { id: studentId, classId: linked.student.classId, className: linked.student.class.name, section: linked.student.class.section }, classTeacher: linked.student.class.teacher?.name ?? linked.student.class.teachers[0]?.teacher.name ?? null, parent: parentLinks[0] ? { name: parentLinks[0].parent.name, relation: parentLinks[0].parent.relation } : null, subjects: classSubjects.map(item => item.subject.name) });
  } catch (error) { console.error("GET parent student profile", error); return res.status(500).json({ message: "Could not fetch student profile" }); }
});

router.get("/students/:studentId/contacts", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.params.studentId);
    if (!Number.isSafeInteger(studentId) || studentId < 1) return res.status(400).json({ message: "Invalid student id" });
    const linked = await getLinkedStudent(req, studentId);
    if (!linked) return res.status(403).json({ message: "Student is not linked to this parent account" });
    const classroom = linked.student.class;
    const teacherIds = [classroom.teacher?.userId, ...classroom.teachers.map(t => t.teacher.userId)]
      .filter((id): id is number => id !== undefined);
    const staff = await prisma.user.findMany({
      where: { OR: [{ role: "TEACHER", id: { in: teacherIds } }, { role: "RECEPTIONIST" }] },
      select: { name: true, role: true, phone: true, teacher: { select: { phone: true } } },
      orderBy: { name: "asc" },
    });
    const contacts = staff.map(person => {
      const phone = (person.role === "TEACHER" ? person.teacher?.phone : person.phone)?.replace(/[ ()-]/g, "");
      return { name: person.name, role: person.role,
        phone: phone && /^\+?\d{7,15}$/.test(phone) && !/^(\d)\1+$/.test(phone) ? phone : null };
    });
    res.set("Cache-Control", "private, no-store").json({ contacts });
  } catch {
    res.status(500).json({ message: "Could not load school contacts" });
  }
});

router.get("/attendance/:studentId", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.params.studentId);
    if (!Number.isSafeInteger(studentId) || studentId < 1) return res.status(400).json({ message: "Invalid student id" });
    const linked = await getLinkedStudent(req, studentId);
    if (!linked) return res.status(403).json({ message: "Student is not linked to this parent account" });
    const now = new Date();
    const today = currentSchoolDate(now);
    const month = typeof req.query.month === "string" && /^\d{4}-\d{2}$/.test(req.query.month) ? req.query.month : today.slice(0, 7);
    let start: Date; let end: Date;
    if (typeof req.query.startDate === "string" || typeof req.query.endDate === "string") {
      if (!safeDate(req.query.startDate) || !safeDate(req.query.endDate)) return res.status(400).json({ message: "Provide valid startDate and endDate in YYYY-MM-DD format" });
      start = day(String(req.query.startDate)); end = new Date(day(String(req.query.endDate)).getTime() + 86_400_000);
      if (start >= end) return res.status(400).json({ message: "startDate must be on or before endDate" });
    } else {
      start = new Date(`${month}-01T00:00:00.000Z`);
      if (Number.isNaN(start.getTime())) return res.status(400).json({ message: "Invalid month" });
      end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    }
    if (start <= day(today) && day(today) < end) await finalizeTodayAttendance(now);
    const sessions = await prisma.attendanceSession.findMany({ where: { classId: linked.student.classId, date: { gte: start, lt: end, lte: day(today) } }, orderBy: { date: "asc" }, include: { attendances: { where: { studentId }, select: { status: true, afternoonStatus: true } } } });
    const records = sessions.filter(session => session.date.getUTCDay() !== 0 && (session.attendances.length > 0 || session.date < day(today)))
      .map(session => { const morning = session.attendances[0]?.status ?? "ABSENT"; const afternoon = session.attendances[0]?.afternoonStatus ?? morning; return { date: session.date.toISOString().slice(0, 10), status: dailyAttendance(morning, afternoon), morningStatus: morning, afternoonStatus: afternoon }; });
    const present = records.filter(item => item.status === "PRESENT").length;
    const halfDays = records.filter(item => item.status === "HALF_DAY").length;
    const absent = records.filter(item => item.status === "ABSENT").length;
    const workingDays = records.length;
    return res.json({ studentId, month, summary: { workingDays, present, absent, halfDays, equivalentPresent: present + halfDays / 2, percentage: workingDays ? Math.round(((present + halfDays / 2) / workingDays) * 1000) / 10 : 0 }, records });
  } catch (error) { console.error("GET /parent/attendance", error); return res.status(500).json({ message: "Could not fetch student attendance" }); }
});

router.get("/homework/:studentId", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.params.studentId); const linked = await getLinkedStudent(req, studentId);
    if (!Number.isSafeInteger(studentId) || studentId < 1) return res.status(400).json({ message: "Invalid student id" });
    if (!linked) return res.status(403).json({ message: "Student is not linked to this parent account" });
    const status = typeof req.query.status === "string" ? req.query.status : "all";
    if (!["all", "upcoming", "past"].includes(status)) return res.status(400).json({ message: "status must be all, upcoming, or past" });
    const now = new Date();
    const homeworks = await prisma.homework.findMany({ where: { classId: linked.student.classId, ...(status === "upcoming" ? { dueDate: { gte: new Date(now.getFullYear(), now.getMonth(), now.getDate()) } } : status === "past" ? { dueDate: { lt: new Date(now.getFullYear(), now.getMonth(), now.getDate()) } } : {}) }, orderBy: [{ dueDate: "asc" }, { createdAt: "desc" }] });
    const teacherIds = [...new Set(homeworks.map(item => item.teacherId))];
    const teachers = await prisma.teacher.findMany({ where: { id: { in: teacherIds } }, select: { id: true, name: true } });
    const teacherMap = new Map(teachers.map(item => [item.id, item.name]));
    return res.json({ studentId, homework: homeworks.map(item => ({ id: item.id, subject: item.subject, title: item.description, description: item.description, assignedDate: item.createdAt.toISOString(), dueDate: item.dueDate.toISOString(), due: item.dueDate.toISOString(), postedBy: teacherMap.get(item.teacherId) ?? "Class teacher", attachments: Array.isArray(item.attachments) ? item.attachments : [] })) });
  } catch (error) { console.error("GET /parent/homework", error); return res.status(500).json({ message: "Could not fetch student homework" }); }
});

router.get("/report-cards/:studentId", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.params.studentId);
    if (!Number.isSafeInteger(studentId) || studentId < 1) return res.sendStatus(400);
    const linked = await getLinkedStudent(req, studentId);
    if (!linked) return res.sendStatus(403);
    const exams = await prisma.exam.findMany({
      where: {classId:linked.student.classId}, orderBy:{id:"asc"},
      include:{subject:true, marks:{where:{studentId}}}
    });
    const groups = new Map<string,typeof exams>();
    for (const exam of exams) {
      const group = groups.get(exam.name) ?? [];
      group.push(exam);
      groups.set(exam.name,group);
    }
    const stored = await storedReportCards(studentId, [...groups.values()].filter(g=>g.every(e=>e.isReleased)).map(g=>g[0].id));
    const cards = [];
    for (const [name,group] of groups) {
      const published = group.filter(e=>e.isReleased);
      // Supplementary fields belong to the entire exam. Publish them only when all subjects are released.
      const fields = published.length === group.length ? stored.find(c=>c.examId===group[0].id)?.fields : null;
      if (!fields && !published.some(e=>e.marks.length)) continue;
      cards.push({name, date:group[0].examDate, html:reportCardDocument(linked.student,name,group[0].examDate,published,fields)});
    }
    res.set("Cache-Control","private, no-store").json({cards:cards.sort((a,b)=>b.date.getTime()-a.date.getTime())});
  } catch { res.status(500).json({message:"Could not load report cards"}); }
});

router.get("/academics/:studentId", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.params.studentId); const linked = await getLinkedStudent(req, studentId);
    if (!Number.isSafeInteger(studentId) || studentId < 1) return res.status(400).json({ message: "Invalid student id" });
    if (!linked) return res.status(403).json({ message: "Student is not linked to this parent account" });
    const exams = await prisma.exam.findMany({ where: { classId: linked.student.classId }, include: { subject: { select: { name: true } }, marks: { where: { studentId }, select: { marks: true } } }, orderBy: [{ examDate: "desc" }, { subject: { name: "asc" } }] });
    const resultsByExam = new Map<string, { name: string; date: string; subjects: { name: string; obtainedMarks: number; maxMarks: number; percentage: number }[] }>();
    const schedule = exams.map(exam => {
      const released = exam.isReleased;
      const mark = released ? exam.marks[0] : null;
      if (released && mark) {
        const key = `${exam.name}:${exam.examDate.toISOString()}`;
        const result = resultsByExam.get(key) ?? { name: exam.name, date: exam.examDate.toISOString(), subjects: [] };
        result.subjects.push({ name: exam.subject.name, obtainedMarks: Number(mark.marks), maxMarks: Number(exam.totalMarks), percentage: exam.totalMarks > 0 ? Math.round((Number(mark.marks) / exam.totalMarks) * 1000) / 10 : 0 });
        resultsByExam.set(key, result);
      }
      return { id: exam.id, name: exam.name, subject: exam.subject.name, date: exam.examDate.toISOString(), maxMarks: Number(exam.totalMarks), isReleased: released,
        obtainedMarks: mark ? Number(mark.marks) : null };
    });
    const results = [...resultsByExam.values()].map(result => {
      const obtained = result.subjects.reduce((sum, subject) => sum + subject.obtainedMarks, 0); const maximum = result.subjects.reduce((sum, subject) => sum + subject.maxMarks, 0);
      return { ...result, totalObtained: obtained, totalMax: maximum, percentage: maximum ? Math.round((obtained / maximum) * 1000) / 10 : 0 };
    });
    return res.json({ studentId, exams: schedule, results });
  } catch (error) { console.error("GET /parent/academics", error); return res.status(500).json({ message: "Could not fetch exams and results" }); }
});

router.get("/fees/:studentId", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.params.studentId); const linked = await getLinkedStudent(req, studentId);
    if (!Number.isSafeInteger(studentId) || studentId < 1) return res.status(400).json({ message: "Invalid student id" });
    if (!linked) return res.status(403).json({ message: "Student is not linked to this parent account" });
    const fees = await prisma.fee.findMany({ where: { studentId }, include: { payments: { where: { status: "SUCCESS" }, orderBy: { createdAt: "desc" }, select: { id: true, amount: true, method: true, status: true, createdAt: true } } }, orderBy: [{ academicYear: "desc" }, { type: "asc" }] });
    const items = fees.map(fee => {
      const paidPaise = fee.payments.reduce((sum, payment) => sum + payment.amount.times(100).round().toNumber(), 0);
      const due = Math.max(0, fee.total.times(100).toNumber() - paidPaise) / 100;
      return { id:fee.id, title:fee.title || fee.type.replaceAll("_"," "), type:fee.type,
        academicYear:fee.academicYear, total:Number(fee.total), paid:paidPaise/100, due,
        payments:fee.payments.map(payment => ({id:payment.id,amount:Number(payment.amount),method:payment.method,
          paidAt:payment.createdAt.toISOString(),receiptUrl:`/parent/fees/${studentId}/receipts/${payment.id}`})) };
    });
    const sum = (key:"total"|"paid"|"due") => items.reduce((n,item)=>n+Math.round(item[key]*100),0)/100;
    return res.set("Cache-Control","private, no-store").json({studentId, summary:{total:sum("total"),paid:sum("paid"),due:sum("due")},fees:items});
  } catch (error) { console.error("GET /parent/fees", error); return res.status(500).json({ message: "Could not fetch student fee details" }); }
});

router.get("/fees/:studentId/receipts/:paymentId", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.params.studentId); const paymentId = Number(req.params.paymentId); const linked = await getLinkedStudent(req, studentId);
    if (!linked) return res.status(403).json({ message: "Student is not linked to this parent account" });
    const payment = await prisma.payment.findFirst({ where: { id: paymentId, status: "SUCCESS", fee: { studentId } }, include: { fee: true, receipts:{orderBy:{revision:"desc"},take:1} } });
    if (!payment) return res.status(404).json({ message: "A verified receipt was not found" });
    const receipt = payment.receipts[0];
    const snapshot = receipt?.snapshot as Record<string, string> | undefined;
    const ref = "IDPS-" + payment.id + (receipt && receipt.revision > 1 ? "-R" + receipt.revision : "");
    res.set("Cache-Control","private, no-store");
    const pdf = await pdfReceipt(["IDPS KOVVUR - FEE RECEIPT", `Student: ${snapshot?.studentName ?? linked.student.name}`, `Fee: ${snapshot?.feeTitle || payment.fee.title || payment.fee.type}`, `Academic year: ${snapshot?.academicYear ?? payment.fee.academicYear}`, `Amount paid: ₹${Number(snapshot?.amount ?? payment.amount).toLocaleString("en-IN",{minimumFractionDigits:2,maximumFractionDigits:2})}`, `Payment method: ${snapshot?.method ?? payment.method}`, `Payment date: ${(snapshot?.date ?? payment.createdAt.toISOString()).slice(0, 10)}`, `Receipt reference: ${ref}`]);
    res.setHeader("Content-Type", "application/pdf"); res.setHeader("Content-Disposition", `attachment; filename="IDPS-receipt-${payment.id}.pdf"`); res.setHeader("Content-Length", pdf.length);
    return res.send(pdf);
  } catch (error) { console.error("GET fee receipt", error); return res.status(500).json({ message: "Could not prepare fee receipt" }); }
});

router.get("/transport/:studentId", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.params.studentId); const linked = await getLinkedStudent(req, studentId);
    if (!linked) return res.status(403).json({ message: "Student is not linked to this parent account" });
    const bus = linked.student.bus;
    if (!bus) return res.json({ studentId, assigned: false, transport: null });
    return res.json({ studentId, assigned: true, transport: { busId: bus.id, busNumber: bus.busNumber || `Bus ${bus.id}`, routeName: bus.routeName || bus.route.join(" · "), route: bus.route, driver: { name: bus.driverName, phone: bus.phone } } });
  } catch (error) { console.error("GET /parent/transport", error); return res.status(500).json({ message: "Could not fetch transport details" }); }
});

router.get("/transport/:studentId/live", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.params.studentId); const linked = await getLinkedStudent(req, studentId);
    if (!linked) return res.status(403).json({ message: "Student is not linked to this parent account" });
    const busId = linked.student.busId;
    if (!busId) return res.json({ active: false, reason: "NO_BUS" });
    let trip = await prisma.busTrip.findFirst({ where: { busId, status: "ACTIVE" }, orderBy: { startedAt: "desc" } });
    if (!trip) return res.json({ active: false, reason: "NO_ACTIVE_TRIP" });
    if (isBusTripStale(trip.lastPingAt)) {
      await prisma.busTrip.updateMany({ where: { id: trip.id, status: "ACTIVE" }, data: { status: "EXPIRED", endedAt: new Date() } });
      return res.json({ active: false, reason: "LOCATION_STALE" });
    }
    return res.json({ active: true, tripId: trip.id, period: trip.period, startedAt: trip.startedAt, lastPingAt: trip.lastPingAt, location: { latitude: trip.latitude, longitude: trip.longitude, heading: trip.heading, speed: trip.speed, recordedAt: trip.lastPingAt }, driver: { name: linked.student.bus?.driverName, phone: linked.student.bus?.phone } });
  } catch (error) { console.error("GET live bus location", error); return res.status(500).json({ message: "Could not fetch live bus location" }); }
});

router.get("/leave-requests/:studentId", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.params.studentId); const linked = await getLinkedStudent(req, studentId);
    if (!linked) return res.status(403).json({ message: "Student is not linked to this parent account" });
    const rows = await prisma.leaveRequest.findMany({ where: { studentId, parentId: linked.parent.id }, include: { assignedTeacher: { select: { name: true } } }, orderBy: { createdAt: "desc" }, take: 100 });
    return res.json({ studentId, requests: rows });
  } catch (error) { console.error("GET leave requests", error); return res.status(500).json({ message: "Could not fetch leave requests" }); }
});

router.get("/leave-requests", async (req: AuthRequest, res: Response) => {
  try {
    if (req.user.role === "PARENT") return res.status(400).json({ message: "Parents must provide a student id" });
    if (req.user.role !== "TEACHER" && !isExecutiveRole(req.user.role)) return res.status(403).json({ message: "You are not allowed to view leave requests" });
    const where: any = {};
    if (req.user.role === "TEACHER") {
      const teacher = await prisma.teacher.findUnique({ where: { userId: userIdOf(req) }, select: { id: true } });
      if (!teacher) return res.json({ requests: [] });
      where.assignedTeacherId = teacher.id;
    }
    if (typeof req.query.status === "string" && ["PENDING", "APPROVED", "REJECTED"].includes(req.query.status)) where.status = req.query.status;
    const requests = await prisma.leaveRequest.findMany({ where, include: { student: { select: { id: true, name: true, class: { select: { name: true, section: true } } } }, parent: { select: { name: true, phone1: true } }, assignedTeacher: { select: { name: true } } }, orderBy: { createdAt: "desc" }, take: 200 });
    return res.json({ requests });
  } catch (error) { console.error("GET staff leave requests", error); return res.status(500).json({ message: "Could not fetch leave requests" }); }
});

router.post("/leave-requests", async (req: AuthRequest, res: Response) => {
  try {
    const studentId = Number(req.body?.studentId); const startDate = req.body?.startDate; const endDate = req.body?.endDate; const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!Number.isSafeInteger(studentId) || studentId < 1 || !safeDate(startDate) || !safeDate(endDate) || day(startDate) > day(endDate) || day(endDate) < day(schoolDate()) || !reason || reason.length > 1000) return res.status(400).json({ message: "Student, valid leave dates, and a reason are required" });
    const linked = await getLinkedStudent(req, studentId);
    if (!linked) return res.status(403).json({ message: "Student is not linked to this parent account" });
    const classTeacher = linked.student.class.teacher || linked.student.class.teachers[0]?.teacher;
    if (!classTeacher) return res.status(409).json({ message: "A class teacher is not assigned to this student yet" });
    const request = await prisma.leaveRequest.create({ data: { studentId, parentId: linked.parent.id, assignedTeacherId: classTeacher.id, startDate: day(startDate), endDate: day(endDate), reason }, include: { assignedTeacher: { select: { name: true } } } });
    void notifyStaff([classTeacher.userId], "New parent leave request", "A leave request is waiting for your review.").catch(error => console.warn("Could not notify class teacher", error?.message));
    return res.status(201).json({ message: "Leave request sent to the class teacher", data: request });
  } catch (error) { console.error("POST leave request", error); return res.status(500).json({ message: "Could not submit leave request" }); }
});

router.patch("/leave-requests/:id/status", async (req: AuthRequest, res: Response) => {
  try {
    const id = Number(req.params.id); const status = req.body?.status;
    if (!Number.isSafeInteger(id) || !["APPROVED", "REJECTED"].includes(status)) return res.status(400).json({ message: "A valid request id and decision are required" });
    const request = await prisma.leaveRequest.findUnique({ where: { id }, include: { assignedTeacher: { select: { userId: true } } } });
    if (!request) return res.status(404).json({ message: "Leave request not found" });
    const allowed = req.user.role === "TEACHER" && request.assignedTeacher.userId === userIdOf(req) || isExecutiveRole(req.user.role);
    if (!allowed) return res.status(403).json({ message: "Only the assigned class teacher or school leadership can respond" });
    const updated = await prisma.leaveRequest.updateMany({ where: { id, status: "PENDING" }, data: { status, teacherResponse: typeof req.body?.response === "string" ? req.body.response.trim().slice(0, 1000) || null : null } });
    if (!updated.count) return res.status(409).json({message:"This leave request has already been decided"});
    return res.json({ message: "Leave request updated", data: await prisma.leaveRequest.findUnique({where:{id}}) });
  } catch (error) { console.error("PATCH leave request", error); return res.status(500).json({ message: "Could not update leave request" }); }
});

export default router;
