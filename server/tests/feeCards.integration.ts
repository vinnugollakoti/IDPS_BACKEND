/** Requires a migrated, disposable local fee_cards_test database. */
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import express from "express";

test("custom fees remain separate and receptionists can edit and safely delete", async () => {
  const target = new URL(process.env.FEE_CARDS_TEST_URL || "about:blank");
  assert.equal(target.protocol, "postgresql:");
  assert.equal(target.hostname, "localhost");
  assert.equal(target.pathname, "/fee_cards_test");
  assert.match(target.searchParams.get("host") ?? "", /^\/tmp\/idps-fee-cards\.[\w]+$/);
  process.env.DATABASE_URL = process.env.DIRECT_URL = target.href;
  process.env.JWT_SECRET = randomBytes(48).toString("hex");
  const { default: db } = await import("../prisma/client");
  const { default: routes } = await import("../routes/student");
  const { generateToken } = await import("../middleware/jwt");
  const app = express();
  app.use(express.json());
  app.use("/student", routes);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const schoolClass = await db.class.create({data:{name:"Test grade",section:"Fee cards"}});
    const student = await db.student.create({data:{name:"Test student",gender:"FEMALE",classId:schoolClass.id}});
    const unpaid = await db.student.create({data:{name:"Unpaid student",gender:"FEMALE",classId:schoolClass.id}});
    const staff = await db.user.create({data:{name:"Test receptionist",email:"fee-reception@example.invalid",gender:"FEMALE",role:"RECEPTIONIST"}});
    const teacher = await db.user.create({data:{name:"Test teacher",email:"fee-teacher@example.invalid",gender:"FEMALE",role:"TEACHER"}});
    const token = generateToken(staff.id, staff.role);
    const call = (path:string, method:string, data:unknown, bearer=token) => fetch(`http://127.0.0.1:${addr.port}/student/${path}`, {
      method,headers:{Authorization:`Bearer ${bearer}`,"Content-Type":"application/json"},body:JSON.stringify(data),
    });
    const base = {studentId:student.id,type:"OTHER",academicYear:"2026-2027",total:100};
    for (const title of ["Field Trip","Annual Day"," field  trip "]) {
      const response = await call("create-fee","POST",{...base,title});
      assert.equal(response.status,200,await response.text());
    }
    const fieldTrip = await db.fee.findFirstOrThrow({where:{studentId:student.id,categoryKey:"field trip"}});
    assert.equal(Number(fieldTrip.total),200);
    assert.equal(await db.fee.count({where:{studentId:student.id,type:"OTHER"}}),2);
    const transport = await call("create-fee","POST",{...base,type:"BUS",title:"BUS"});
    assert.equal(transport.status,200);
    assert.equal((await transport.json()).data.type,"TRANSPORT");
    const classFee = await call("create-class-fee","POST",{...base,classId:schoolClass.id,title:"Annual Day"});
    assert.equal(classFee.status,200);
    assert.equal((await classFee.json()).skippedCount,1);
    await db.payment.create({data:{feeId:fieldTrip.id,amount:75,status:"SUCCESS",method:"CASH"}});
    const edit = (title:string,total=200) => call(`update-fee/${fieldTrip.id}`,"PUT",{...base,title,total});
    assert.equal((await edit("Annual Day")).status,409);
    assert.equal((await edit("Excursion",50)).status,422);
    assert.equal((await edit("Excursion")).status,200);
    assert.equal((await db.fee.findUniqueOrThrow({where:{id:fieldTrip.id}})).title,"Excursion");
    assert.equal(await db.payment.count({where:{feeId:fieldTrip.id}}),1);
    assert.equal((await call(String(student.id),"DELETE",{confirmationName:student.name})).status,409);
    assert.equal((await call(String(unpaid.id),"DELETE",{confirmationName:unpaid.name},generateToken(teacher.id,teacher.role))).status,403);
    assert.equal((await call(String(unpaid.id),"DELETE",{confirmationName:unpaid.name})).status,200);
  } finally {
    server.close();
    await db.$disconnect();
  }
});
