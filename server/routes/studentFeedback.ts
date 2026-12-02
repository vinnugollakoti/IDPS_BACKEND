import express from "express";
import prisma from "../prisma/client";
import { assignedClasses } from "../lib/teacherClassScope";
import { auth, AuthRequest } from "../middleware/auth";

const router = express.Router();
const select = { id: true, authorName: true, message: true, createdAt: true, updatedAt: true } as const;
const positiveId = (value: unknown) => typeof value === "string" && /^[1-9]\d*$/.test(value) && Number(value) <= 2147483647 ? Number(value) : null;

async function canAccessStudent(req: AuthRequest, studentId: number) {
  const userId = Number(req.user.userId);
  if (req.user.role === "TEACHER") return prisma.student.findFirst({ where: { id: studentId, class: assignedClasses(userId) }, select: { id: true } });
  if (req.user.role === "PARENT") return prisma.student.findFirst({ where: { id: studentId, parents: { some: { parent: { userId } } } }, select: { id: true } });
  return null;
}

router.get("/:studentId", auth, async (req: AuthRequest, res) => {
  const studentId = positiveId(req.params.studentId);
  if (!studentId) return res.sendStatus(400);
  try {
    if (!await canAccessStudent(req, studentId)) return res.status(403).json({ message: "Student unavailable." });
    const note = await prisma.studentFeedback.findUnique({ where: { studentId }, select });
    return res.json({ data: note ? [note] : [], next: null });
  } catch (error: any) {
    console.error("[student-feedback get]", { code: error?.code, type: error?.name });
    return res.status(500).json({ message: "Could not load teacher feedback" });
  }
});

const saveNote = async (req: AuthRequest, res: express.Response) => {
  if (req.user.role !== "TEACHER") return res.sendStatus(403);
  const studentId = positiveId(req.params.studentId);
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  if (!studentId || !message || message.length > 2000) return res.status(400).json({ message: "Enter a note of 1–2,000 characters for a valid student." });
  try {
    if (!await canAccessStudent(req, studentId)) return res.status(403).json({ message: "This student is not in your assigned classes." });
    const userId = Number(req.user.userId);
    const teacher = await prisma.teacher.findUnique({ where: { userId }, select: { name: true } });
    if (!teacher) return res.status(403).json({ message: "Teacher profile unavailable." });
    const note = await prisma.studentFeedback.upsert({
      where: { studentId },
      create: { studentId, authorId: userId, authorName: teacher.name, message },
      update: { authorId: userId, authorName: teacher.name, message },
      select,
    });
    return res.json({ data: note });
  } catch (error: any) {
    console.error("[student-feedback save]", { code: error?.code, type: error?.name });
    return res.status(500).json({ message: "Could not save teacher feedback" });
  }
};

router.put("/:studentId", auth, saveNote);
// Old app versions remain compatible during rollout; POST now updates rather than appends.
router.post("/:studentId", auth, saveNote);

router.delete("/:studentId", auth, async (req: AuthRequest, res) => {
  if (req.user.role !== "TEACHER") return res.sendStatus(403);
  const studentId = positiveId(req.params.studentId);
  if (!studentId) return res.sendStatus(400);
  try {
    if (!await canAccessStudent(req, studentId)) return res.status(403).json({ message: "This student is not in your assigned classes." });
    await prisma.studentFeedback.deleteMany({ where: { studentId } });
    return res.json({ data: null });
  } catch (error: any) {
    console.error("[student-feedback delete]", { code: error?.code, type: error?.name });
    return res.status(500).json({ message: "Could not delete teacher feedback" });
  }
});

export default router;
