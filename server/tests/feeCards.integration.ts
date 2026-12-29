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
  assert.match(target.pathname, /^\/fee_cards_test\d*$/);
  assert.match(target.searchParams.get("host") ?? "", /^\/tmp\/idps-fee(?:-cards)?\.[\w]+$/);
  process.env.DATABASE_URL = process.env.DIRECT_URL = target.href;
  process.env.JWT_SECRET = randomBytes(48).toString("hex");
  const { default: db } = await import("../prisma/client");
  const { default: routes } = await import("../routes/student");
  const { default: parents } = await import("../routes/parent");
  const { generateToken } = await import("../middleware/jwt");
  const app = express();
  app.use(express.json());
  app.use("/student", routes);
  app.use("/parent", parents);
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
    const charge = {...base,title:"Lab",requestId:"test-charge-00000001"};
    const charges = await Promise.all([1,2].map(()=>call("create-fee","POST",charge)));
    for (const response of charges) assert.equal(response.status,200,await response.text());
    const lab = await db.fee.findFirstOrThrow({where:{studentId:student.id,categoryKey:"lab"}});
    assert.equal(Number(lab.total),100);
    const pay = {feeId:lab.id,amount:12.55,method:"CASH",requestId:"test-payment-00000001"};
    const receipts = await Promise.all([1,2].map(()=>call("create-payment","POST",pay)));
    for (const response of receipts) assert.equal(response.status,200,await response.text());
    assert.equal((await call("create-payment","POST",{...pay, amount:13})).status,409);
    assert.equal(await db.payment.count({where:{feeId:lab.id}}),1);
    const pending = await Promise.all(["PENDING","REJECTED"].map(async status=>{
      const res = await call("create-payment","POST",{feeId:lab.id,status,amount:50});
      assert.equal(res.status,200);
      const {data} = await res.json();
      assert.equal(data.verifiedAt,null);
      assert.equal(data.verifiedById,null);
      assert.equal(await db.feeReceipt.count({where:{paymentId:data.id}}),0);
      return data.id;
    }));
    const edits = await Promise.all(pending.map(id=>call("update-payment/"+id,"PUT",{status:"SUCCESS",amount:50})));
    assert.deepEqual(edits.map(r=>r.status).sort(),[200,422]);
    const winner = pending[edits.findIndex(r=>r.status===200)];
    assert.equal((await call("update-payment/"+winner,"PUT",{amount:87.45})).status,200);
    assert.equal(await db.feeReceipt.count({where:{paymentId:winner}}),2);
    assert.equal((await call("create-payment","POST",{feeId:lab.id,amount:0.01})).status,422);
    const parent = await db.parent.create({data:{name:"Parent", phone1:"0000000000",
      user:{create:{name:"Parent",role:"PARENT",gender:"FEMALE",email:"parent@example.invalid"}},
      students:{create:{studentId:student.id}},
    }});
    const read = (suffix = "") => fetch(`http://127.0.0.1:${addr.port}/parent/fees/${student.id}${suffix}`,{
      headers:{Authorization:"Bearer " + generateToken(parent.userId,"PARENT")},
    });
    const statement = await (await read()).json();
    assert.equal(statement.fees.find((f:any)=>f.id===lab.id).due,0);
    assert.equal(statement.fees.find((f:any)=>f.id===lab.id).payments.length,2);
    const pdf = await read("/receipts/"+winner);
    assert.equal(pdf.status,200);
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0,4).toString(),"%PDF");
    assert.equal((await read("/receipts/"+pending.find(id=>id!==winner))).status,404);
    const overpaid = await db.fee.create({data:{studentId:student.id,type:"OTHER",categoryKey:"legacy",
      total:10,academicYear:base.academicYear,payments:{create:{amount:14.99,status:"SUCCESS",method:"CASH"}}}});
    assert.ok(overpaid);
    assert.equal((await (await read()).json()).summary.due,statement.summary.due);
    const legacy = await db.payment.findFirstOrThrow({where:{feeId:overpaid.id}});
    assert.equal((await call("update-payment/"+legacy.id,"PUT",{amount:10})).status,200);
    const revisions = await db.feeReceipt.findMany({where:{paymentId:legacy.id},orderBy:{revision:"asc"}});
    assert.deepEqual(revisions.map(r=>(r.snapshot as {amount:string}).amount),["14.99","10.00"]);
    assert.equal((await call("update-payment/"+winner,"PUT",{amount:87.44})).status,200);
    const corrected = await (await read()).json();
    assert.equal(corrected.fees.find((f:any)=>f.id===lab.id).due,0.01);
    assert.equal((await db.feeReceipt.findFirstOrThrow({where:{paymentId:winner,revision:2}})).revision,2);
    const ingest = async (row:object) => (await (await call("fee/bulk-ingest-portal","POST",{
      academicYear:base.academicYear,classId:schoolClass.id,items:[{studentId:student.id,...row}],
    })).json()).data;
    const terms = {tuitionFee:100,term1TuitionPaid:75,receiptNo:"A1"};
    assert.equal((await ingest(terms)).paymentsRecorded,1);
    assert.equal((await ingest(terms)).paymentsRecorded,0);
    assert.equal((await ingest({...terms,term1TuitionPaid:50})).unmatchedCount,1);
    assert.equal((await ingest({tuitionFee:50})).unmatchedCount,1);
    assert.equal((await ingest({booksPaid:20})).paymentsRecorded,1);
    assert.equal((await ingest({term1TuitionPaid:-2})).unmatchedCount,1);
    assert.equal(Number((await db.fee.findFirstOrThrow({where:{studentId:student.id,type:"TUITION"}})).total),100);
    assert.equal((await call(String(student.id),"DELETE",{confirmationName:student.name})).status,409);
    assert.equal((await call(String(unpaid.id),"DELETE",{confirmationName:unpaid.name},generateToken(teacher.id,teacher.role))).status,403);
    assert.equal((await call(String(unpaid.id),"DELETE",{confirmationName:unpaid.name})).status,200);
  } finally {
    server.close();
    await db.$disconnect();
  }
});
