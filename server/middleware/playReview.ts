import { createHmac } from "node:crypto";
import jwt from "jsonwebtoken";
import type { RequestHandler } from "express";

const prefix = "playdemo_";
const defaultEmail = "play-review@idpskovvur.com";
const audience = "idps-play-review-demo";
// Separate signing context from staff sessions. Rotating the password hash invalidates demo sessions.
const key = () => createHmac("sha256", process.env.JWT_SECRET!).update(audience + ":" + process.env.PLAY_REVIEW_DEMO_PASSWORD_HASH).digest();
export const isReservedPlayReviewEmail = (email: string) => [defaultEmail, process.env.PLAY_REVIEW_EMAIL?.trim().toLowerCase()].includes(email.toLowerCase());
export const issuePlayReviewSession = () => prefix + jwt.sign({}, key(), { algorithm: "HS256", audience, expiresIn: "12h" });
export const playReviewProfile = () => ({
  id: 2147483647, name: "Play Review Demo", email: process.env.PLAY_REVIEW_EMAIL?.trim().toLowerCase() ?? defaultEmail,
  role: "RECEPTIONIST", allowedModules: ["students"],
});
const demoClass = { id: 1, name: "Grade 2", section: "Demo" };
const demoStudent = { id: 1, name: "Sample Student", gender: "FEMALE", studentCode: "DEMO-001", admissionno: "DEMO-001",
  classId: 1, class: demoClass, parents: [], marks: [], feeDetails: [], attendances: [] };
const reads: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["/get/get-classes", [demoClass]], ["/get/get-students", [demoStudent]],
  ["/student/get-student-details-master/1", demoStudent],
  ["/get/get-exams", []], ["/get/get-teachers", []], ["/get/get-fees", []], ["/teacher/attendance", []],
]);

export const playReviewOnly: RequestHandler = (req, res, next) => {
  const token = req.get("authorization")?.match(/^Bearer\s+(playdemo_\S+)$/i)?.[1];
  if (!token) return next();
  try {
    if (!process.env.PLAY_REVIEW_EMAIL || !process.env.PLAY_REVIEW_DEMO_PASSWORD_HASH) return res.sendStatus(401);
    jwt.verify(token.slice(prefix.length), key(), { algorithms: ["HS256"], audience });
  } catch { return res.sendStatus(401); }
  if (req.method === "GET") {
    if (req.path === "/me") return res.json({ data: playReviewProfile() });
    if (reads.has(req.path)) return res.json({ data: reads.get(req.path) });
  }
  return res.status(403).json({ message: "This read-only review workspace only contains sample student data." });
};
