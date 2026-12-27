import { createHmac } from "node:crypto";
import jwt from "jsonwebtoken";
import type { RequestHandler } from "express";
import { parentSample } from "./parentReview";

const prefix = "playdemo_";
export const playReviewEmail = "idpsplaystorelogin@gmail.com";
const audience = "idps-play-review-demo";
const issuer = "idps-google-review";
// Keep both staff tokens and retired password-based sessions outside this signing context.
const key = () => createHmac("sha256", process.env.JWT_SECRET!).update(issuer + ":" + playReviewEmail).digest();
export const isReservedPlayReviewEmail = (email: string) =>
  [playReviewEmail, "play-review@idpskovvur.com", process.env.PLAY_REVIEW_EMAIL?.trim().toLowerCase()].includes(email.trim().toLowerCase());
type ReviewApp = "teacher" | "parent";
export const issuePlayReviewSession = (subject: string, app: ReviewApp) => prefix + jwt.sign({ app }, key(), {
  algorithm: "HS256", issuer, audience, subject, expiresIn: "12h",
});
export const playReviewProfile = (app: ReviewApp) => {
  const base = { id: 2147483647, name: "Play Review Demo", email: playReviewEmail, isDemo: true };
  return app === "parent" ? { ...base, role: "PARENT", parent: { id: 1 } }
    : { ...base, role: "TEACHER", teacher: { id: 1 }, allowedModules: ["students"] };
};
const demoClass = { id: 1, name: "Grade 2", section: "Demo", teacherId: 1 };
const demoStudent = { id: 1, name: "Sample Student", gender: "FEMALE", studentCode: "DEMO-001", admissionno: "DEMO-001",
  classId: 1, class: demoClass, parents: [{ relationship: "MOTHER", parent: { name: "Sample Parent" } }],
  marks: [], feeDetails: [], attendances: [
    { id: 2, status: "PRESENT", session: { date: "2026-09-09" } },
    { id: 1, status: "ABSENT", session: { date: "2026-09-08" } },
  ] };
const reads: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["/get/get-classes", [demoClass]], ["/get/get-students", [demoStudent]],
  ["/student/get-student-details-master/1", demoStudent],
  ["/get/get-exams", []], ["/teacher/attendance", []],
]);

export const playReviewOnly: RequestHandler = (req, res, next) => {
  const token = req.get("authorization")?.match(/^Bearer\s+(playdemo_\S+)$/i)?.[1];
  if (!token) return next();
  let app: ReviewApp;
  try {
    const claims = jwt.verify(token.slice(prefix.length), key(), { algorithms: ["HS256"], issuer, audience });
    if (typeof claims === "string" || !claims.sub) return res.sendStatus(401);
    // Existing teacher sessions issued before the parent demo have no app claim.
    if (claims.app !== undefined && claims.app !== "parent" && claims.app !== "teacher") return res.sendStatus(401);
    app = claims.app ?? "teacher";
  } catch { return res.sendStatus(401); }
  if (req.method === "GET") {
    if (req.path === "/me") return res.json({ data: playReviewProfile(app) });
    if (app === "parent") {
      const sample = parentSample(req.path, req.query);
      if (sample !== undefined) return res.json(sample);
    } else if (reads.has(req.path)) return res.json({ data: reads.get(req.path) });
  }
  return res.status(403).json({ message: "This read-only review workspace only contains sample student data." });
};
