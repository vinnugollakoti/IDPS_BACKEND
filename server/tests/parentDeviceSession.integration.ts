// Run against a disposable local PostgreSQL database with the schema applied.
import assert from "node:assert/strict";
import { AddressInfo } from "node:net";
import express from "express";
import { createHmac } from "node:crypto";
import authRouter from "../routes/auth";
import { auth } from "../middleware/auth";
import prisma from "../prisma/client";

async function run() {
  assert.equal(new URL(process.env.DATABASE_URL!).hostname, "127.0.0.1");
  const app = express();
  app.use(express.json(), authRouter);
  app.get("/session-check", auth, (_req, res) => res.sendStatus(200));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const email = "session-test@example.invalid";
  const otp = "517249";
  const digest = createHmac("sha256", process.env.JWT_SECRET!).update(JSON.stringify(["parent", email, otp])).digest("hex");
  try {
    const user = await prisma.user.create({data:{email, name:"Session test", gender:"MALE", role:"PARENT", parent:{create:{name:"Session test",phone1:"test"}}}});
    async function signIn() {
      await prisma.user.update({where:{id:user.id},data:{otp:digest,otpExpiry:new Date(Date.now()+300000)}});
      const response = await fetch(base+"/parent/email-otp/verify", {method:"POST", headers:{"Content-Type":"application/json"},body:JSON.stringify({email,otp,persistentSession:true})});
      assert.equal(response.status,200);
      const {token}=await response.json();
      assert.match(token,/^pds_[a-f0-9]{64}$/);
      return token;
    }
    const first=await signIn(), second=await signIn();
    const access=(token:string)=>fetch(base+"/session-check",{headers:{Authorization:"Bearer "+token}});
    assert.equal((await access(first)).status,200);
    assert.equal((await fetch(base+"/parent/logout",{method:"POST",headers:{Authorization:"Bearer "+first}})).status,204);
    assert.equal((await access(first)).status,401);
    assert.equal((await access(second)).status,200);
    await prisma.parent.delete({where:{userId:user.id}});
    await prisma.user.delete({where:{id:user.id}});
    assert.equal((await access(second)).status,401);
    console.log("Parent OTP, independent device sessions, logout and account deletion passed.");
  } finally { server.close(); await prisma.$disconnect(); }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
