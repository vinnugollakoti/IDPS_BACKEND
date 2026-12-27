import { reportCardDocument } from "../utils/reportCardDocument";

// This workspace never queries a school database, payment provider or notification service.
const children = [
  { id: 1, name: "Asha Demo", className: "Grade 2", section: "Sample", rollNumber: 1, isDemo: true },
  { id: 2, name: "Arjun Demo", className: "Grade 5", section: "Sample", rollNumber: 2, isDemo: true },
];
const subjects = ["English", "Telugu", "Hindi", "Mathematics", "E.V.S"];
const exam = "Sample term assessment";
const dayMs = 86_400_000;
const dateAt = (offset: number) => new Date(Date.now() + offset * dayMs).toISOString();

function attendance(id: number, requested: unknown) {
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const month = typeof requested === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(requested)
    ? requested : today.slice(0, 7);
  const records = [];
  for (let day = 1; day <= 31; day++) {
    const date = month + "-" + String(day).padStart(2, "0");
    const d = new Date(date);
    if (date > today || d.toISOString().slice(0, 7) !== month) break;
    if (d.getUTCDay() === 0) continue;
    const status = day === 5 + id ? "ABSENT" : day === 12 + id ? "HALF_DAY" : "PRESENT";
    records.push({ date, status, morningStatus: status === "ABSENT" ? "ABSENT" : "PRESENT",
      afternoonStatus: status === "PRESENT" ? "PRESENT" : "ABSENT" });
  }
  const workingDays = records.length;
  const present = records.filter(row => row.status === "PRESENT").length;
  const halfDays = records.filter(row => row.status === "HALF_DAY").length;
  const equivalentPresent = present + halfDays / 2;
  return { month, records, summary: { workingDays, present, halfDays, equivalentPresent,
    absent: workingDays - present - halfDays, percentage: workingDays ? Math.round(equivalentPresent * 100 / workingDays) : 0 } };
}

function results(id: number) {
  const scores = id === 1 ? [85, 90, 81, 94, 88] : [93, 89, 87, 91, 85];
  const rows = subjects.map((subject, index) => ({
    id: id * 100 + index, subject, name: exam, date: dateAt(index - 10),
    maxMarks: 100, obtainedMarks: scores[index], isReleased: true,
  }));
  const totalObtained = scores.reduce((sum, value) => sum + value, 0);
  const totalMax = rows.length * 100;
  return { rows, result: { name: exam, date: rows[0].date, totalObtained, totalMax,
    percentage: totalObtained * 100 / totalMax, subjects: rows.map(row => ({
      name: row.subject, obtainedMarks: row.obtainedMarks, maxMarks: row.maxMarks, percentage: row.obtainedMarks,
    })) } };
}

// Undefined means deny, never pass the request on to a production handler.
export function parentSample(path: string, query: Record<string, unknown>) {
  if (path === "/parent/students") return { students: children };
  if (path === "/parent/notifications") return { notices: [
    { id: 1, type: "EXAM_RELEASED", studentId: 2, examId: 200, title: "Sample results published",
      body: "See Arjun’s latest marks.", createdAt: dateAt(-1) },
    { id: 2, type: "FEE_REMINDER", studentId: 1, title: "Sample fee statement",
      body: "Review Asha’s fee breakdown. No payment is needed.", createdAt: dateAt(-2) },
  ] };
  const child = children.find(({ id }) => path === "/complaints" ? query.studentId === String(id)
    : path.endsWith("/" + id) || path.startsWith("/parent/students/" + id + "/"));
  if (!child) return;
  const { id } = child;
  const teacher = id === 1 ? "Ms. Priya Demo" : "Mr. Arun Demo";
  switch (path) {
    case "/parent/students/" + id + "/profile":
      return { parent: { name: "Sample Parent", relation: "Guardian" }, classTeacher: teacher, subjects };
    case "/parent/students/" + id + "/contacts":
      return { contacts: [{ role: "TEACHER", name: teacher, phone: null },
        { role: "RECEPTIONIST", name: "Sample Office", phone: null }] };
    case "/parent/attendance/" + id:
      return attendance(id, query.month);
    case "/parent/homework/" + id:
      return { homework: [{ id, subject: "English", title: "Reading journal", postedBy: teacher,
        description: "Read a short story and describe your favourite character in five sentences.",
        assignedDate: dateAt(-1), dueDate: dateAt(2), attachments: [] }] };
    case "/parent/academics/" + id: {
      const { rows, result } = results(id);
      return { results: [result], exams: [...rows, { id: id * 100 + 10, subject: "Mathematics",
        name: "Upcoming class test", date: dateAt(4), maxMarks: 20, isReleased: false, obtainedMarks: null }] };
    }
    case "/parent/report-cards/" + id: {
      const { rows, result } = results(id);
      const profile = { name: child.name, class: { name: child.className, section: child.section } };
      const fields: Record<string, string> = { "Roll number": String(child.rollNumber) };
      const marks = rows.map(row => {
        // Four sample internal components of five marks each, plus the written paper.
        for (const part of ["PA", "MA", "Portfolio", "SEA"]) fields[row.subject + " " + part] = "5";
        return { subject: { name: row.subject }, totalMarks: 80, marks: [{ marks: row.obtainedMarks - 20 }] };
      });
      return { cards: [{ name: exam, html: reportCardDocument(profile, exam, new Date(result.date), marks, fields) }] };
    }
    case "/parent/fees/" + id: {
      const total = 24000;
      const paid = id === 1 ? 18000 : total;
      const summary = { total, paid, due: total - paid };
      return { summary, fees: [{ ...summary, id, type: "TUITION", title: "Sample tuition fee", academicYear: "Sample",
        payments: [{ id, amount: paid, method: "Sample payment", paidAt: dateAt(-14), receiptUrl: "" }] }] };
    }
    case "/parent/transport/" + id:
      return { assigned: false, transport: null };
    case "/student-feedback/" + id:
      return { data: [{ id, authorName: teacher, createdAt: dateAt(-2),
        message: "Participates in class discussions and shows steady progress in reading." }], next: null };
    case "/parent/leave-requests/" + id:
      return { requests: [{ id, startDate: dateAt(-12), endDate: dateAt(-12), reason: "Sample family event", status: "APPROVED" }] };
    case "/complaints":
      return { data: [{ id, subject: "Sample library request", description: "Could we have more reading time?",
        recipientType: "CLASS_TEACHER", status: "RESOLVED", createdAt: dateAt(-5), response: "A reading period has been added." }] };
  }
}
