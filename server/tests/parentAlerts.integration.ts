import assert from "node:assert/strict";
import { test } from "node:test";
import { feeReminders, outstandingStudents, setExamRelease } from "../lib/parentAlerts";

// Run against a disposable local PostgreSQL database after applying the schema.
// Never use the application database or call a push service from this test.
test("private alert targeting, release transitions and deduplication", {
  skip: !process.env.PARENT_ALERT_TEST_URL,
}, async () => {
  const dbUrl = process.env.PARENT_ALERT_TEST_URL!;
  assert.equal(new URL(dbUrl).hostname, "localhost");
  process.env.DATABASE_URL = dbUrl;
  const { default: db } = await import("../prisma/client");
  const { deliverParentAlertBatch } = await import("../lib/parentAlertDelivery");
  const rollback = new Error("completed");
  try {
    await db.$transaction(async tx => {
      const [{ local }] = await tx.$queryRaw<{local: boolean}[]>`SELECT inet_server_addr() IS NULL AS local`;
      assert.ok(local, "Test requires a local Unix socket");
      const group = await tx.class.create({data:{name:"Test", section:"Sample"}});
      const classId = group.id;
      const [first, second, pending, unlinked] = await Promise.all(["one","two","three","four"].map(studentCode =>
        tx.student.create({ data: { name: studentCode, studentCode, gender:"MALE", classId } })));
      const parent = await tx.parent.create({data:{name:"Test", phone1:"0000000000",
        user:{create:{name:"Test", role:"PARENT", gender:"FEMALE", email:"parent@example.invalid"}},
        students:{create:[first,second,pending].map(s=>({studentId:s.id}))},
      }});
      const fee = async (studentId:number, paid:number, type:"TUITION"|"TRANSPORT"="TUITION", status:"SUCCESS"|"PENDING"="SUCCESS") =>
        tx.fee.create({data:{studentId,total:"100.00",academicYear:"test",type,payments:{create:{amount:paid,method:"CASH",status}}}});
      await fee(first.id,120);
      const outstanding = await fee(first.id,99.99,"TRANSPORT");
      await fee(second.id,100);
      await fee(pending.id,45,"TUITION","PENDING");
      await fee(unlinked.id,0);
      const ids=[first.id,second.id,pending.id,unlinked.id];
      assert.deepEqual(await outstandingStudents(tx,ids,"TRANSPORT"),[first.id]);
      const preview = await feeReminders(tx,ids,false);
      assert.equal(preview.unlinked,1);
      assert.equal(preview.eligible,1);
      assert.equal(preview.queued,0);
      assert.equal((await feeReminders(tx,ids,true)).queued,1);
      assert.equal((await feeReminders(tx,ids,true)).queued,0);
      await tx.payment.create({data:{feeId:outstanding.id,amount:"0.01",method:"CASH",status:"SUCCESS"}});
      assert.deepEqual(await outstandingStudents(tx,[first.id]),[]);

      const name = "Term assessment";
      const [a,b] = await Promise.all(["Maths","English"].map(subject => tx.exam.create({
        data:{ name, class:{connect:{id:classId}}, subject:{create:{name:subject}}, totalMarks:20,
          examDate:new Date(), marks:{create:{studentId:first.id,marks:0}} }
      })));
      assert.equal((await setExamRelease(tx,classId,name,true,a.id))?.queued,0);
      assert.equal((await setExamRelease(tx,classId,name,true,b.id))?.queued,1);
      assert.equal((await setExamRelease(tx,classId,name,true))?.queued,0);
      assert.equal(await tx.parentAlert.count({where:{parentId:parent.id,studentId:second.id}}),0);
      assert.equal(await tx.parentAlert.count({where:{parentId:parent.id}}),2);
      await tx.pushToken.createMany({data:["web", "mobile"].map(platform => ({
        userId: parent.userId, token: "mock-" + platform, platform,
      }))});
      const messages: unknown[] = [];
      const drain = () => deliverParentAlertBatch(tx, async (devices, payload) => {
        assert.deepEqual(devices.map(d => d.token).sort(), ["mock-mobile", "mock-web"]);
        messages.push([payload.type, payload.studentId, payload.examId]);
        return {accepted: 2, failed: 0};
      });
      await drain();
      await drain();
      // Already paid between queuing and dispatch: only the results should be sent.
      assert.deepEqual(messages, [["EXAM_RELEASED",first.id,Math.min(a.id,b.id)]]);
      await fee(second.id,0,"TRANSPORT");
      assert.equal((await feeReminders(tx,[second.id],true)).queued,1);
      await drain();
      assert.deepEqual(messages[1], ["FEE_REMINDER",second.id,undefined]);
      assert.equal(await tx.parentAlert.count({where:{parentId:parent.id,accepted:2}}),2);
      await setExamRelease(tx,classId,name,false);
      assert.equal(await tx.parentAlert.count({where:{parentId:parent.id}}),2);
      await tx.parentStudent.deleteMany({where:{parentId:parent.id}});
      assert.equal(await tx.parentAlert.count({where:{parentId:parent.id}}),0);
      throw rollback;
    },{timeout:15000});
    assert.fail("Test must roll back");
  } catch (error) {
    if (error !== rollback) throw error;
  } finally { await db.$disconnect(); }
});
