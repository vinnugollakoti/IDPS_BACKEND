import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

// Isolate both I/O boundaries before loading either module under test.
function stub(path: string, exports: unknown) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
}
let row: any, txn: any, attempt: any, missing: boolean, evidence: boolean;
let sends: string[], probes: string[], failures: string[];
class GatewayError extends Error {
  status = 404;
  category = "not_found_error";
  code = "TRNFE0001";
}
const db = {
  $transaction: (fn: (tx: unknown) => unknown) => fn(db),
  $queryRaw: async () => [],
  billDeskUatOrder: {
    findUnique: async () => ({ ...row }),
    update: async ({data}: any) => Object.assign(row, data),
    updateMany: async ({where, data}: any) => {
      if (where.status && where.status !== row.status) return {count: 0};
      Object.assign(row, data);
      return {count: 1};
    },
    updateManyAndReturn: async ({data}: any) => [{ ...Object.assign(row, data) }],
  },
  billDeskWebhookEvent: {
    createMany: async () => ({count: 1}),
    findFirst: async ({where}: any) => row.webhookConfirmedAt && !where.transactionId
      ? {transactionId: row.transactionId, receivedAt: new Date()} : null,
  },
  billDeskExchange: {
    createMany: async () => ({count: 1}),
    findFirst: async ({where}: any) => {
      if (where.source === "refunds/create") return attempt;
      if (where.OR) return evidence ? {id: "return"} : null;
      // Simulate prior probes aged past the minimum separation.
      assert.ok(where.createdAt.lt.getTime() <= Date.now() - 10000);
      const prior = probes.find(id => id !== where.id.not && id.startsWith(where.id.startsWith));
      return prior ? {responseBody: prior} : null;
    },
  },
};
stub("../prisma/client", db);
stub("../generated/prisma/client", {Prisma: {DbNull: null}});
stub("../lib/billdeskGateway", {
  keys: () => ({merchant: "m"}), archive: async () => "archive",
  identifier: () => String(probes.length), GatewayError,
  istDate: (date: Date) => date.toISOString(), retrievePayload: () => ({}),
  readArchive: async (raw: string) => raw,
  unseal: async () => ({error_type: "not_found_error", error_code: "TRNFE0001"}),
  gatewayRequest: async (path: string, payload: any, trace: string) => {
    if (path === "transactions/get") {
      probes.push(trace);
      if (missing) throw new GatewayError();
      return txn;
    }
    assert.equal(path, "refunds/create");
    assert.equal(payload.merc_refund_ref_no, "Ro");
    sends.push(trace);
    if (failures.shift() === "before archive") throw new Error("simulated interruption");
    attempt = {httpStatus: null};
  },
});
const {checkOrderNow, requestCheckoutClose} = require("../lib/billdeskReconcile") as typeof import("../lib/billdeskReconcile");
const {latePayment, recordBillDeskTransaction} = require("../lib/billdeskEvidence") as typeof import("../lib/billdeskEvidence");
const check = () => checkOrderNow("o", true);

beforeEach(() => {
  row = {id: "o", merchantId: "m", transactionId: "t", authStatus: "0300",
    amount: {equals: (v: string) => v === "20", gt: () => true}, status: "SUCCESS",
    webhookConfirmedAt: new Date(), createdAt: new Date(), updatedAt: new Date()};
  txn = {objectid: "transaction", currency: "356", mercid: "m", orderid: "o",
    transactionid: "t", auth_status: "0300", transaction_date: new Date().toISOString(), amount: "20"};
  sends = []; probes = []; failures = []; attempt = null; missing = evidence = false;
});

for (const status of ["SUCCESS", "REFUNDED", "REFUND_PENDING"]) {
  test(status + ": conflicting success retains original reference and freezes automation", async () => {
    row.status = status;
    await recordBillDeskTransaction(txn, "same");
    assert.equal(row.status, status);
    await recordBillDeskTransaction({...txn, transactionid: "other"}, "other");
    await check();
    assert.equal(row.status, "REVIEW");
    assert.equal(row.transactionId, "t");
    assert.equal(row.nextCheck, null);
    assert.equal(probes.length, 0);
  });
}

test("successful audit schedules another inquiry and catches a late refund", async () => {
  await check();
  assert.ok(row.nextCheck > new Date());
  txn.refundInfo = [{refund_status: "0799", refund_amount: "20"}];
  await check();
  assert.equal(row.status, "REFUNDED");
  assert.equal(row.nextCheck, null);
});

test("pre-archive interruption recovers with the same trace; ambiguous delivery never resends", async () => {
  row.status = "REVIEW";
  row.reason = latePayment;
  failures.push("before archive");
  await check();
  assert.equal(row.status, "REFUND_PENDING");
  await check();
  await check();
  assert.equal(sends.length, 2);
  assert.equal(sends[0], sends[1]);
  assert.ok(row.nextCheck > new Date());
});

test("late payment waits for a matching successful inquiry", async () => {
  row.status = "REVIEW";
  row.reason = latePayment;
  txn.auth_status = "0002";
  await check();
  assert.equal(sends.length, 0);
  txn.auth_status = "0300";
  await check();
  assert.equal(sends.length, 1);
});

test("manual review alone never authorizes a refund", async () => {
  row.status = "REVIEW";
  await check();
  assert.equal(sends.length, 0);
});

test("rejected refund goes to review without another send", async () => {
  row.status = "REVIEW";
  attempt = {httpStatus: 422};
  await check();
  assert.equal(row.status, "REVIEW");
  assert.match(row.reason, /rejected/);
  assert.equal(sends.length, 0);
});

test("disappearing partial refund is not an unsent full refund", async () => {
  txn.refundInfo = [{refund_status: "0799", refund_amount: "10"}];
  await check();
  txn.refundInfo = [];
  await check();
  assert.equal(row.status, "REFUND_PENDING");
  assert.equal(sends.length, 0);
});

test("refresh cannot request cancellation or supply the first close probe", async () => {
  Object.assign(row, {status: "PENDING", reservedFeeId: 1, authStatus: null,
    transactionId: null, webhookConfirmedAt: null});
  missing = true;
  await check();
  assert.equal(row.status, "PENDING");
  assert.equal(await requestCheckoutClose("o"), true);
  await check();
  assert.equal(row.status, "CANCEL_REQUESTED");
  assert.equal(row.reservedFeeId, 1);
  evidence = true;
  await check();
  assert.equal(row.reservedFeeId, 1);
  evidence = false;
  await check();
  assert.equal(row.status, "CANCELLED");
  assert.equal(row.reservedFeeId, null);
});
