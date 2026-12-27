import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import test from "node:test";
import express from "express";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { isReservedPlayReviewEmail, playReviewOnly } from "../middleware/playReview";

test("verified Android review sessions are isolated by app and cannot reach school records", async () => {
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  process.env.DATABASE_URL = "postgresql://localhost:1/unused";
  process.env.GOOGLE_OAUTH_CLIENT_IDS = "test-client";
  const { createGoogleLogin } = await import("../lib/googleLogin");
  const { verifyToken } = await import("../middleware/jwt");
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const resolve = createLocalJWKSet({keys: [await exportJWK(publicKey)]});
  const email = "idpsplaystorelogin@gmail.com";
  const credential = (claims = {}) => new SignJWT({
    email, email_verified: true, sub: "review-user", aud: "test-client", iss: "https://accounts.google.com", ...claims,
  }).setProtectedHeader({alg: "RS256"}).setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const app = express();
  app.use(playReviewOnly);
  app.post("/auth/google", express.json(), createGoogleLogin(resolve));
  app.use((_req, res) => res.sendStatus(418));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = "http://127.0.0.1:" + address.port;
    const login = (token: string, fields = {}) => fetch(base + "/auth/google", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({credential: token, app: "teacher", platform: "android", email, ...fields}),
    });
    const verified = await credential();
    assert.equal((await login("not-a-google-token")).status, 401);
    assert.equal((await login(await credential({aud: "wrong-client"}))).status, 401);
    assert.equal((await login(await credential({email_verified: false}))).status, 403);
    assert.equal((await login(await credential({email: "play-review@idpskovvur.com"}))).status, 403);
    for (const app of ["admin", "driver"]) assert.equal((await login(verified, {app})).status, 403);
    for (const platform of [undefined, "web", "ios"]) {
      for (const app of ["parent","teacher"]) assert.equal((await login(verified, {app, platform})).status, 403);
    }
    assert.equal((await login(await credential({email_verified: false}), {app:"parent"})).status, 403);
    assert.equal((await login(await credential({aud:"wrong-client"}), {app:"parent"})).status, 401);
    const response = await login(verified, {email: "ignored@example.invalid"});
    assert.equal(response.status, 200);
    const {token: bearer, user} = await response.json();
    assert.equal(user.email, email);
    assert.equal(user.isDemo, true);
    assert.equal(user.role, "TEACHER");
    assert.deepEqual(user.allowedModules, ["students"]);
    assert.throws(() => verifyToken(bearer.slice("playdemo_".length)));
    const call = (path: string, method = "GET") => fetch("http://127.0.0.1:" + address.port + path, { method, headers: { Authorization: "Bearer " + bearer } });
    assert.ok(isReservedPlayReviewEmail("Play-Review@idpskovvur.com"));
    assert.ok(isReservedPlayReviewEmail(email));
    assert.deepEqual((await (await call("/me")).json()).data, user);
    assert.equal((await (await call("/get/get-classes")).json()).data[0].teacherId, user.teacher.id);
    assert.equal((await (await call("/get/get-students")).json()).data[0].studentCode, "DEMO-001");
    assert.equal((await call("/student/get-student-details-master/1")).status, 200);
    assert.equal((await call("/get/get-fees")).status, 403);
    assert.equal((await call("/me", "PUT")).status, 403);
    assert.equal((await call("/student/get-student-details-master/2")).status, 403);
    assert.equal((await call("/admin/backups")).status, 403);
    assert.equal((await call("/create-student", "POST")).status, 403);
    assert.equal((await call("/parent/students")).status, 403);

    const parentLogin = await login(verified, { app: "parent", email: "ignored@example.invalid" });
    assert.equal(parentLogin.status, 200);
    const parent = await parentLogin.json();
    assert.equal(parent.user.email, email);
    assert.equal(parent.user.role, "PARENT");
    assert.equal(parent.user.isDemo, true);
    assert.throws(() => verifyToken(parent.token.slice("playdemo_".length)));
    const read = (path: string, method = "GET") => fetch(base + path, {
      method, headers: { Authorization: "Bearer " + parent.token },
    });
    assert.deepEqual((await (await read("/me")).json()).data, parent.user);
    const { students } = await (await read("/parent/students")).json();
    assert.equal(students.length, 2);
    for (const student of students) {
      assert.equal(student.isDemo, true);
      const id = student.id;
      for (const path of [
        "/parent/students/" + id + "/profile", "/parent/students/" + id + "/contacts",
        "/parent/homework/" + id + "?status=all", "/parent/transport/" + id,
        "/parent/leave-requests/" + id, "/complaints?studentId=" + id, "/student-feedback/" + id,
      ]) assert.equal((await read(path)).status, 200, path);
      const { records, summary } = await (await read("/parent/attendance/" + id + "?month=2025-02")).json();
      assert.equal(records.length, 24);
      assert.equal(summary.equivalentPresent, 22.5);
      const { cards } = await (await read("/parent/report-cards/" + id)).json();
      const { results } = await (await read("/parent/academics/" + id)).json();
      assert.ok(cards[0].html.includes(student.name));
      assert.ok(cards[0].html.includes(results[0].percentage + "%"));
      const fees = await (await read("/parent/fees/" + id)).json();
      assert.equal(fees.summary.due, id === 1 ? 6000 : 0);
    }
    assert.equal((await (await read("/parent/notifications")).json()).notices.length, 2);
    for (const path of ["/get/get-students", "/get/get-fees", "/parent/fees/3", "/parent/attendance/99",
      "/complaints?studentId=99", "/parent/fees/1/receipts/1", "/admin/backups"]) {
      assert.equal((await read(path)).status, 403, path);
    }
    for (const path of ["/complaints", "/notifications/register-token", "/parent/leave-requests",
      "/payments/billdesk/students/1/fees/1"]) assert.equal((await read(path, "POST")).status, 403, path);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 13 * 3600_000;
      assert.equal((await read("/parent/students")).status, 401);
    } finally { Date.now = realNow; }
    process.env.JWT_SECRET = randomBytes(32).toString("hex");
    assert.equal((await read("/parent/students")).status, 401);
    assert.equal((await call("/me")).status, 401);
  } finally { server.close(); }
});
