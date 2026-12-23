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
  let rejectOrder = false;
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
          error_type: "inaccessable_resource_error",
          error_code: "NOT_FOUND",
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
    assert.match(await (await fetch(launch)).text(), /name="merchantid"/);
    assert.equal((await fetch(launch)).status, 410);
    const popup=readReturnState(returnCookie({orderId:tx.orderid,studentId:st.id,feeId:f.id,channel:"popup"}))!;
    assert.equal(new URL(appReturnUrl(popup)).searchParams.get("checkoutPopup"),"1");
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
    assert.equal(
      (
        await fetch(local + "/return", {
          method: "POST",
          body: form,
          redirect: "manual",
        })
      ).status,
      303,
    );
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
    await fetch(otherPath,{method:"POST",headers,body:JSON.stringify({action:"cancel"})});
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
    assert.match(await native.text(), /idpsparent:\/\/payments\/return/);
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
