import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import test from "node:test";
import express from "express";
import { isReservedPlayReviewEmail, issuePlayReviewSession, playReviewOnly } from "../middleware/playReview";

test("review sessions can read samples but cannot reach school handlers", async () => {
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  process.env.PLAY_REVIEW_EMAIL = "play-review@idpskovvur.com";
  process.env.PLAY_REVIEW_DEMO_PASSWORD_HASH = "test-hash";
  const app = express();
  app.use(playReviewOnly);
  app.use((_req, res) => res.sendStatus(418));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const bearer = issuePlayReviewSession();
    const call = (path: string, method = "GET") => fetch("http://127.0.0.1:" + address.port + path, { method, headers: { Authorization: "Bearer " + bearer } });
    assert.ok(isReservedPlayReviewEmail("Play-Review@idpskovvur.com"));
    assert.equal((await (await call("/me")).json()).data.role, "RECEPTIONIST");
    assert.equal((await (await call("/get/get-students")).json()).data[0].studentCode, "DEMO-001");
    assert.equal((await call("/student/get-student-details-master/2")).status, 403);
    assert.equal((await call("/admin/backups")).status, 403);
    assert.equal((await call("/create-student", "POST")).status, 403);
    process.env.PLAY_REVIEW_DEMO_PASSWORD_HASH = "rotated";
    assert.equal((await call("/me")).status, 401);
  } finally { server.close(); }
});
