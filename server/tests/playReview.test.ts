import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import test from "node:test";
import express from "express";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { isReservedPlayReviewEmail, playReviewOnly } from "../middleware/playReview";

test("only verified Android teacher review sign-in can read samples, never school records", async () => {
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
    for (const app of ["admin", "parent", "driver"]) assert.equal((await login(verified, {app})).status, 403);
    for (const platform of [undefined, "web", "ios"]) assert.equal((await login(verified, {platform})).status, 403);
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
    process.env.JWT_SECRET = randomBytes(32).toString("hex");
    assert.equal((await call("/me")).status, 401);
  } finally { server.close(); }
});
