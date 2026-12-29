// Run against a disposable local PostgreSQL database with the schema applied.
import { CompactSign, compactVerify } from "jose";
import {
  returnCookie,
  readReturnState,
  appReturnUrl,
} from "../lib/billdeskReturnState";
import assert from "node:assert/strict";
import express from "express";
import { AddressInfo } from "node:net";
import db from "../prisma/client";
import orders from "../routes/billdeskOrders";
import webhook from "../routes/billdesk";
import returns from "../routes/billdeskReturn";
import { checkDueOrders } from "../lib/billdeskReconcile";
import { gateway, seal, unseal, readArchive, returnUrl } from "../lib/billdeskGateway";
import { generateToken } from "../middleware/jwt";

async function run() {
  assert.equal(new URL(process.env.DATABASE_URL!).hostname, "127.0.0.1");
  Object.assign(process.env, {
    BILLDESK_UAT_ENABLED: "true",
    BILLDESK_MERCHANT_ID: "IDPSTEST",
    BILLDESK_CLIENT_ID: "test",
    BILLDESK_ENCRYPTION_KEY_ID: "enc",
    BILLDESK_ENCRYPTION_KEY: "e".repeat(32),
    BILLDESK_SIGNING_KEY_ID: "sign",
    BILLDESK_RESPONSE_SIGNING_KEY_ID: "HMAC",
    BILLDESK_SIGNING_KEY: "s".repeat(32),
  });
  const app = express();
  app.use("/webhook", webhook);
  app.use("/return", returns);
  app.use(express.json(), orders);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const local = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const realFetch = global.fetch;
  let issuedReturn = "";
  let missingTransaction = false;
  let unrelated404 = false;
  let rejectOrder = false;
  let closeDuringCreate = false;
  let callbackDuringRetrieve = false;
  const traces = new Set<string>();
  const wire = new Map<string, string>();
  let tx: any,
    creates = 0,
    refunds = 0,
    gets = 0;
  async function providerSeal(data: object) {
    const original = await compactVerify(
      await seal(data),
      Buffer.from("s".repeat(32)),
    );
    return new CompactSign(original.payload)
      .setProtectedHeader({ alg: "HS256", kid: "HMAC", clientid: "test" })
      .sign(Buffer.from("s".repeat(32)));
  }
  const signedTransaction = (data: object) => new CompactSign(Buffer.from(JSON.stringify(data)))
    .setProtectedHeader({alg:"HS256",kid:"HMAC",clientid:"test"}).sign(Buffer.from("s".repeat(32)));
  global.fetch = async (url, opts) => {
    if (!String(url).startsWith(gateway)) return realFetch(url, opts);
    const payload = await unseal(String(opts?.body));
    const headers = new Headers(opts?.headers);
    assert.match(headers.get("BD-Traceid")!, /^[a-zA-Z0-9]{10,35}$/);
    assert.match(headers.get("BD-Timestamp")!, /^\d{14}$/);
    const trace = headers.get("BD-Traceid")!;
    assert.ok(!traces.has(trace));
    traces.add(trace);
    wire.set(trace, String(opts?.body));
    if (String(url).endsWith("orders/create")) {
      assert.equal(payload.device.accept_header, "text/html");
      assert.equal(headers.get("Accept"), "application/jose");
      assert.equal(payload.ru, returnUrl);
      assert.equal(new URL(payload.ru).search, "");
      assert.match(payload.amount, /^\d+\.\d{2}$/);
      assert.match(payload.orderid, /^[a-zA-Z0-9]{32}$/);
      assert.deepEqual(Object.keys(payload.additional_info), Array.from({length: 7}, (_, i) => "additional_info"+(i+1)));
      for (const value of Object.values(payload.additional_info)) assert.match(String(value), /^[a-zA-Z0-9@,.?]+$/);
      if (rejectOrder)
        return new Response(
          await providerSeal({
            error_type: "authentication_error",
            error_code: "GNAUE0006",
          }),
          { status: 401 },
        );
      issuedReturn = payload.ru;
      if (closeDuringCreate) {
        closeDuringCreate = false;
        await db.billDeskUatOrder.update({
          where: { id: payload.orderid }, data: { status: "CANCEL_REQUESTED" },
        });
      }
      creates++;
      tx = {
        mercid: payload.mercid,
        orderid: payload.orderid,
        amount: payload.amount,
        currency: "356",
        objectid: "transaction",
        auth_status: "0300",
        transactionid: "TESTTXN" + String(creates).padStart(12, "0"),
        transaction_date: payload.order_date,
      };
      return new Response(
        await providerSeal({
          ...payload,
          objectid: "order",
          status: "ACTIVE",
          bdorderid: "BD123",
          links: [
            {
              method: "POST",
              rel: "redirect",
              parameters: {
                mercid: payload.mercid,
                bdorderid: "BD123",
                rdata: "signed-token",
              },
            },
          ],
        }),
      );
    }
    if (String(url).endsWith("refunds/create")) {
      refunds++;
      tx.refundInfo = [
        { refund_amount: payload.refund_amount, refund_status: "0799" },
      ];
      return new Response(await providerSeal({ objectid: "refund" }));
    }
    if (missingTransaction)
      return new Response(
        await providerSeal({
          error_type: "not_found_error",
          error_code: unrelated404 ? "NOT_FOUND" : "TRNFE0001",
        }),
        { status: 404 },
      );
    gets++;
    assert.deepEqual(payload, {mercid:tx.mercid,orderid:tx.orderid,refund_details:true});
    if (callbackDuringRetrieve) {
      callbackDuringRetrieve = false;
      await realFetch(local + "/webhook", {
        method: "POST", body: await seal(tx), headers: { "Content-Type": "application/jose" },
      });
    }
    return new Response(await providerSeal(tx));
  };
  try {
    const p = await db.user.create({
      data: {
        name: "Test",
        email: "billdesk@example.invalid",
        gender: "MALE",
        role: "PARENT",
        parent: { create: { name: "Test", phone1: "test" } },
      },
      include: { parent: true },
    });
    const c = await db.class.create({
      data: { name: "Test", section: "Test" },
    });
    const st = await db.student.create({
      data: {
        name: "Test child",
        gender: "FEMALE",
        classId: c.id,
        parents: { create: { parentId: p.parent!.id } },
      },
    });
    const f = await db.fee.create({
      data: {
        studentId: st.id,
        total: 100,
        title: "Test",
        academicYear: "test",
      },
    });
    process.env.BILLDESK_UAT_PARENT_IDS = String(p.id);
    const path = local + "/students/" + st.id + "/fees/" + f.id;
    const headers = {
      Authorization: "Bearer " + generateToken(p.id, "PARENT"),
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    const order = (amount: string, channel: "app" | "web" | "popup" = "web") =>
      fetch(path, {
        method: "POST",
        headers,
        body: JSON.stringify({ amount, channel }),
      });
    process.env.BILLDESK_UAT_PARENT_IDS = "";
    assert.equal((await order("10")).status, 503);
    process.env.BILLDESK_UAT_PARENT_IDS = String(p.id);
    assert.equal(
      (
        await fetch(
          path.replace("/students/" + st.id, "/students/" + (st.id + 1)),
          { headers },
        )
      ).status,
      404,
    );
    assert.equal((await order("101")).status, 400);
    rejectOrder = true;
    assert.equal((await order("10")).status, 503);
    assert.equal(
      await db.billDeskUatOrder.count({ where: { reservedFeeId: f.id } }),
      0,
    );
    await db.billDeskUatOrder.deleteMany({ where: { feeId: f.id } });
    rejectOrder = false;
    const attempts = await Promise.all([order("51.50"), order("51.50")]);
    assert.deepEqual(attempts.map((r) => r.status).sort(), [201, 409]);
    assert.equal(creates, 1);
    const link = (await attempts.find((r) => r.status === 201)!.json())
      .checkoutUrl;
    const launch =
      local + new URL(link).pathname.replace("/payments/billdesk", "");
    assert.equal((await fetch(launch, { method: "HEAD" })).status, 204);
    for (const name of ["Purpose", "Sec-Purpose"]) {
      assert.equal((await fetch(launch, { headers: { [name]: "prefetch" } })).status, 204);
    }
    const landing = await (await fetch(launch)).text();
    assert.match(landing, /Continue to BillDesk/);
    assert.doesNotMatch(landing, /signed-token/);
    const claims = await Promise.all([1, 2].map(() => fetch(launch, { method: "POST" })));
    assert.deepEqual(claims.map(r => r.status).sort(), [200, 410]);
    assert.match(await claims.find(r => r.ok)!.text(), /name="merchantid"/);
    assert.equal((await fetch(launch)).status, 410);
    const popup=readReturnState(returnCookie({orderId:tx.orderid,studentId:st.id,feeId:f.id,channel:"popup"}))!;
    assert.equal(new URL(appReturnUrl(popup)).searchParams.get("checkoutPopup"),"1");
    assert.equal(new URL(appReturnUrl(popup)).searchParams.get("orderId"),tx.orderid);
    const notify = async () =>
      fetch(local + "/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/jose" },
        body: await seal(tx),
      });
    assert.equal(
      (
        await fetch(local + "/webhook", {
          method: "POST",
          headers: { "Content-Type": "application/jose" },
          body: "invalid",
        })
      ).status,
      401,
    );
    const signedJson=await signedTransaction({...tx, auth_status:"0002"});
    await assert.rejects(()=>unseal(signedJson));
    assert.equal((await unseal(signedJson,true)).orderid,tx.orderid);
    assert.equal((await fetch(local+"/webhook",{method:"POST",body:new URLSearchParams({transaction_response:signedJson})})).status,200);
    assert.equal((await fetch(local+"/webhook",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(tx)})).status,415);
    assert.equal((await fetch(local+"/webhook",{method:"POST",body:new URLSearchParams({transaction_response:signedJson.slice(0,-5)+"AAAAA"})})).status,401);
    tx.auth_status = "0002";
    await db.billDeskUatOrder.update({
      where: { id: tx.orderid },
      data: { nextCheck: new Date(0) },
    });
    await checkDueOrders();
    assert.equal((await order("20")).status, 409);
    tx.auth_status = "0399";
    tx.transaction_error_desc = "Bank declined test";
    assert.equal((await notify()).status, 200);
    await checkDueOrders();
    assert.equal(
      (await (await fetch(path, { headers })).json()).reason,
      "Bank declined test",
    );
    assert.equal((await order("20", "popup")).status, 201);
    assert.equal((await notify()).status, 200);
    assert.equal((await notify()).status, 200);
    tx.auth_status = "0002";
    await checkDueOrders();
    assert.equal((await (await fetch(path, { headers })).json()).status, "SUCCESS");
    tx.auth_status = "0300";
    assert.equal((await notify()).status, 200);
    callbackDuringRetrieve = true;
    await checkDueOrders();
    assert.equal(
      (await (await fetch(path, { headers })).json()).status,
      "SUCCESS",
    );
    const success = (await (await fetch(path, {headers})).json()).acknowledgement;
    assert.equal(success.confirmed, true);
    assert.equal(success.status, "Success");
    assert.equal(success.reference, tx.transactionid);
    assert.equal(success.description, undefined);
    assert.equal(success.transactionDate, tx.transaction_date);
    const evidence = await db.billDeskExchange.findMany({where:{orderId:tx.orderid}});
    for (const api of ["orders/create", "transactions/get"]) {
      const record = evidence.find(e=>e.source===api)!;
      assert.equal(await readArchive(record.requestBody!), wire.get(record.id));
      assert.equal((await unseal(await readArchive(record.responseBody!))).orderid, tx.orderid);
    }
    assert.equal((await db.billDeskUatOrder.findUniqueOrThrow({ where: { id: tx.orderid } })).reservedFeeId, null);
    assert.equal((await order("20")).status, 201);
    assert.equal((await order("20")).status, 409);
    const old = await db.billDeskUatOrder.findFirstOrThrow({
      where: { status: "FAILED" },
    });
    tx = {
      ...tx,
      orderid: old.id,
      amount: old.amount.toFixed(2),
      transactionid: "TESTTXN000000000001",
      auth_status: "0300",
    };
    const form = new URLSearchParams({ transaction_response: await seal(tx) });
    const returned = await fetch(local + "/return", {
      method: "POST", body: form, redirect: "manual",
    });
    assert.equal(returned.status, 303);
    assert.equal(new URL(returned.headers.get("location")!).searchParams.get("orderId"), old.id);
    const historical = await (await fetch(path + "?orderId=" + old.id, { headers })).json();
    assert.equal(historical.orderId, old.id);
    assert.equal(historical.status, "FAILED");
    assert.equal((await fetch(path + "?orderId=missing", { headers })).status, 404);
    assert.equal((await fetch(path + "?orderId=a&orderId=b", { headers })).status, 400);
    assert.equal((await db.billDeskUatOrder.findUniqueOrThrow({where:{id:old.id}})).status, "FAILED");
    assert.equal((await notify()).status, 200);
    await checkDueOrders();
    assert.equal(refunds, 1);
    await db.billDeskUatOrder.update({
      where: { id: old.id },
      data: { nextCheck: new Date(0) },
    });
    await checkDueOrders();
    assert.equal(
      (await db.billDeskUatOrder.findUniqueOrThrow({ where: { id: old.id } }))
        .status,
      "REFUNDED",
    );

    const otherFee = await db.fee.create({
      data: {
        studentId: st.id,
        total: 100,
        title: "Cancellation test",
        academicYear: "cancel-test",
      },
    });
    const otherPath = local + "/students/" + st.id + "/fees/" + otherFee.id;
    assert.equal((await fetch(otherPath + "?orderId=" + old.id, { headers })).status, 404);
    const start = () =>
      fetch(otherPath, {
        method: "POST",
        headers,
        body: JSON.stringify({ amount: "10", channel: "app" }),
      });
    assert.equal((await start()).status, 201);
    assert.equal(issuedReturn, returnUrl);
    missingTransaction = true;
    const closed = await fetch(local + "/return", {
      method:"POST", redirect:"manual",
      body:new URLSearchParams({terminal_state:"111",orderid:tx.orderid}),
    });
    assert.equal(closed.status,400);
    assert.equal((await start()).status,409);
    const close = (orderId?: string) => fetch(otherPath,{method:"POST",headers,body:JSON.stringify({action:"cancel",orderId})});
    const current = async () => (await fetch(otherPath,{headers})).json();
    assert.equal((await current()).orderId, tx.orderid);
    assert.equal((await close()).status,400);
    await close("stale");
    assert.equal((await current()).status,"PENDING");
    await close(tx.orderid);
    assert.equal((await current()).status,"CANCEL_REQUESTED");
    const ageAndCheck = async (age: number, checkoutUntil = new Date(0)) => {
      const first = await db.billDeskExchange.findFirst({where:{orderId:tx.orderid,source:"transactions/get"},
        orderBy:{createdAt:"asc"}, select:{id:true}});
      if (first) await db.billDeskExchange.update({where:{id:first.id},data:{createdAt:new Date(Date.now()-age+1000)}});
      await db.billDeskUatOrder.update({where:{id:tx.orderid},data:{
        createdAt:new Date(Date.now()-age),checkoutUntil,nextCheck:new Date(0),
      }});
      await checkDueOrders();
    };
    unrelated404 = true;
    await ageAndCheck(30000);
    assert.equal((await current()).status,"CANCEL_REQUESTED");
    unrelated404 = false;
    await ageAndCheck(30000, new Date(Date.now() + 60000));
    assert.equal((await current()).status,"CANCELLED");
    assert.ok((await current()).retryAfterMs > 0);
    assert.equal((await start()).status,409);
    await db.billDeskUatOrder.update({where:{id:tx.orderid},data:{checkoutUntil:new Date(0)}});
    assert.equal((await current()).retryAfterMs,0);
    assert.equal((await start()).status,201);
    await ageAndCheck(7200000);
    assert.equal((await current()).status,"PENDING");
    await ageAndCheck(7200000);
    assert.equal((await current()).status,"CANCELLED");
    assert.equal((await start()).status,201);
    const cookie = returnCookie({orderId:tx.orderid,studentId:st.id,feeId:otherFee.id,channel:"app"});
    for (const orderid of [undefined, old.id]) {
      const body = new URLSearchParams({terminal_state:"111"});
      if (orderid) body.set("orderid", orderid);
      const ambiguous = await fetch(local + "/return", {
        method:"POST", redirect:"manual", headers:{cookie:"idps_bd="+cookie}, body,
      });
      assert.equal(ambiguous.status, 400);
      assert.equal((await current()).status, "PENDING");
    }
    const terminal = await fetch(local + "/return", {
      method:"POST", redirect:"manual", headers: {cookie:"idps_bd="+cookie},
      body:new URLSearchParams({terminal_state:"111",orderid:tx.orderid}),
    });
    assert.equal(terminal.status,200);
    assert.equal((await current()).status,"CANCEL_REQUESTED");
    // The browser redirect returns before its independent inquiry completes.
    await new Promise<void>((resolve,reject) => {
      let attempts = 0;
      const check = async () => {
        const row = await db.billDeskUatOrder.findUniqueOrThrow({where:{id:tx.orderid}});
        if (!row.verificationLeaseUntil && row.nextCheck && +row.nextCheck > Date.now()) return resolve();
        if (++attempts >= 100) return reject(new Error("Close verification did not finish"));
        setTimeout(() => void check().catch(reject), 20);
      };
      void check().catch(reject);
    });
    await ageAndCheck(30000);
    assert.equal((await current()).status,"CANCELLED");
    assert.equal((await start()).status,201);
    missingTransaction = false;
    tx.auth_status = "0002";
    await close(tx.orderid);
    assert.equal((await current()).acknowledgement.status, "Pending");
    missingTransaction = true;
    await ageAndCheck(7200000);
    assert.equal((await start()).status,409);
    // Restore chronological order for the latest-attempt lookup after release.
    await db.billDeskUatOrder.update({where:{id:tx.orderid},data:{createdAt:new Date()}});
    tx.auth_status = "0300";
    assert.equal((await notify()).status,200);
    assert.equal((await current()).status,"SUCCESS");
    missingTransaction = false;
    await checkDueOrders();
    assert.equal((await start()).status,201);
    missingTransaction=false;
    const unsigned = await fetch(local+"/return",{
      method:"POST",body:new URLSearchParams({transaction_response:"invalid"}),redirect:"manual",
    });
    assert.equal(unsigned.status,400);
    const raw = await signedTransaction(tx);
    const native = await fetch(local+"/return",{
      method:"POST",body:new URLSearchParams({transaction_response:raw}),redirect:"manual",
    });
    const nativePage = await native.text();
    assert.match(nativePage, /idpsparent:\/\/payments\/return/);
    assert.ok(nativePage.includes("orderId=" + tx.orderid));
    assert.equal(await db.billDeskWebhookEvent.count({where:{orderId:tx.orderid}}),0);
    const ru = await db.billDeskExchange.findFirstOrThrow({where:{orderId:tx.orderid,source:"return"}});
    assert.equal(await readArchive(ru.responseBody!),raw);
    await db.billDeskUatOrder.update({where:{id:tx.orderid},data:{nextCheck:new Date(0)}});
    await checkDueOrders();
    const pending = await (await fetch(otherPath,{headers})).json();
    assert.equal(pending.status,"PENDING");
    assert.equal(pending.acknowledgement.confirmed,false);
    assert.equal((await start()).status,409);
    assert.equal((await fetch(local+"/webhook",{method:"POST",body:await seal({...tx,amount:"99.00"})})).status,422);
    assert.equal((await fetch(local+"/webhook",{method:"POST",body:await seal({...tx,mercid:"OTHER"})})).status,401);
    assert.equal((await fetch(local+"/webhook",{method:"POST",body:await seal({...tx,currency:"840"})})).status,422);
    assert.equal((await fetch(local+"/webhook",{method:"POST",body:await seal({...tx,orderid:"Missing"})})).status,422);
    assert.equal((await db.billDeskUatOrder.findUniqueOrThrow({where:{id:tx.orderid}})).status,"PENDING");
    assert.equal((await notify()).status,200);
    assert.equal((await db.billDeskUatOrder.findUniqueOrThrow({where:{id:tx.orderid}})).status, "SUCCESS");
    await checkDueOrders();
    assert.equal((await start()).status, 201);
    tx.auth_status = "0399";
    tx.transaction_error_desc = "Test decline";
    assert.deepEqual(await Promise.all([notify(), notify()]).then(rs=>rs.map(r=>r.status)), [200,200]);
    await checkDueOrders();
    const failure = (await (await fetch(otherPath,{headers})).json()).acknowledgement;
    assert.equal(failure.status, "Failure");
    assert.equal(failure.description, "Test decline");
    assert.equal(failure.confirmed, false);
    assert.equal(await db.billDeskWebhookEvent.count({where:{orderId:tx.orderid}}),1);
    assert.equal(await db.payment.count(), 0);
    // A school payment reduces the amount available for the next checkout.
    await db.payment.create({data:{feeId:otherFee.id, amount:90, method:"CASH", status:"SUCCESS"}});
    assert.equal((await fetch(otherPath, {
      method:"POST", headers, body:JSON.stringify({amount:"10.01"}),
    })).status, 400);
    closeDuringCreate = true;
    const raced = await start();
    assert.equal(raced.status, 409);
    assert.equal((await raced.json()).checkoutUrl, undefined);
    const cancelled = await db.billDeskUatOrder.findUniqueOrThrow({where:{id:tx.orderid}});
    assert.equal(cancelled.status, "CANCEL_REQUESTED");
    assert.equal(cancelled.checkoutHash, null);
    assert.equal(cancelled.checkoutData, null);
    assert.ok(gets >= 4);
    console.log(
      "BillDesk UAT checkout, verification, deduplication, late success and refund drill passed.",
    );
  } finally {
    global.fetch = realFetch;
    server.close();
    await db.$disconnect();
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
