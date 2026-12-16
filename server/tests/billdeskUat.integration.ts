// Run against a disposable local PostgreSQL database with the schema applied.
import { CompactSign, compactVerify } from "jose";
import {
  returnUrl,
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
import { gateway, seal, unseal } from "../lib/billdeskGateway";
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
  let lookupByTransactionId = 0;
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
    if (String(url).endsWith("orders/create")) {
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
    assert.equal(payload.refund_details, "true");
    if (payload.transactionid) {
      lookupByTransactionId++;
      assert.equal(payload.orderid, undefined);
      assert.equal(payload.transactionid, tx.transactionid);
    }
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
      "Content-Type": "application/json",
    };
    const order = (amount: string) =>
      fetch(path, {
        method: "POST",
        headers,
        body: JSON.stringify({ amount }),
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
    const popup=readReturnState(new URL(returnUrl({orderId:tx.orderid,studentId:st.id,feeId:f.id,channel:"popup"})).searchParams.get("state"))!;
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
    assert.equal((await order("20")).status, 201);
    assert.equal((await notify()).status, 200);
    assert.equal((await notify()).status, 200);
    tx.auth_status = "0002";
    await checkDueOrders();
    assert.equal((await (await fetch(path, { headers })).json()).status, "PENDING");
    assert.equal((await order("20")).status, 409);
    tx.auth_status = "0300";
    assert.equal((await notify()).status, 200);
    callbackDuringRetrieve = true;
    await checkDueOrders();
    assert.equal(
      (await (await fetch(path, { headers })).json()).status,
      "SUCCESS",
    );
    assert.ok(lookupByTransactionId > 0);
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
        body: JSON.stringify({ amount: "10" }),
      });
    assert.equal((await start()).status, 201);
    const returnState = new URL(issuedReturn).searchParams.get("state")!;
    assert.equal(readReturnState(returnState)?.feeId, otherFee.id);
    assert.equal(readReturnState(returnState + "x"), null);
    assert.equal(
      new URL(appReturnUrl(readReturnState(returnState)!)).origin,
      "https://parent.idpskovvur.com",
    );
    missingTransaction = true;
    const closed = await fetch(local + "/return?state=" + returnState, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ terminal_state: "111", orderid: tx.orderid }),
    });
    assert.equal(closed.status, 303);
    assert.match(
      closed.headers.get("location")!,
      /parent.idpskovvur.com.*studentId=.*feeId=/,
    );
    assert.equal(
      (
        await db.billDeskUatOrder.findUniqueOrThrow({
          where: { id: tx.orderid },
        })
      ).status,
      "CANCELLED",
    );
    assert.equal((await start()).status, 201);
    // A provider pending result protects against duplicate attempts even after closing checkout.
    missingTransaction = false;
    tx.auth_status = "0002";
    await fetch(
      local +
        "/return?state=" +
        new URL(issuedReturn).searchParams.get("state"),
      {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ terminal_state: "111" }),
      },
    );
    assert.equal((await start()).status, 409);
    // Native callback returns to the registered scheme after processing the signed result.
    tx.auth_status = "0399";
    const nativeState = new URL(
      returnUrl({
        orderId: tx.orderid,
        studentId: st.id,
        feeId: otherFee.id,
        channel: "app",
      }),
    ).searchParams.get("state");
    const native = await fetch(local + "/return?state=" + nativeState, {
      method: "POST",
      body: new URLSearchParams({
        transaction_response: await signedTransaction(tx),
      }),
    });
    assert.match(await native.text(), /idpsparent:\/\/payments\/return/);
    assert.equal((await start()).status, 201);
    const unsigned = await fetch(local + "/return", {
      method: "POST", body: new URLSearchParams({ orderid: tx.orderid, terminal_state:"111" }), redirect: "manual",
    });
    assert.equal(unsigned.status, 400);
    const redirect = await fetch(local + "/return?state=" + new URL(issuedReturn).searchParams.get("state"),
      { method: "POST", body: new URLSearchParams({transaction_response:"unverified"}), redirect:"manual" });
    assert.equal(redirect.status, 303);
    assert.equal((await db.billDeskUatOrder.findUniqueOrThrow({where:{id:tx.orderid}})).status, "SUCCESS");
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
