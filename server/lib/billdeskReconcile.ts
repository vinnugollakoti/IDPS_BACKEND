import { Prisma } from "../generated/prisma/client";
import db from "../prisma/client";
import { gatewayRequest, GatewayError, istDate, keys } from "./billdeskGateway";
import type { BillDeskUatOrder } from "../generated/prisma/client";

const hour = 3600000;
const minute = 60000;
const fastInquiry = () => new Date(Date.now() + 20_000);
export const afterHour = () => new Date(Date.now() + hour);
const working = [
  "PENDING",
  "CANCEL_REQUESTED",
  "CANCELLED",
  "FAILED",
  "REVIEW",
  "REFUND_PENDING",
  "RETRY_ALLOWED",
];
export const isEnabled = () => process.env.BILLDESK_UAT_ENABLED === "true";
function nextInquiry(order: BillDeskUatOrder) {
  const now = new Date();
  const day = istDate(order.createdAt).slice(0, 10);
  const review = new Date(Date.parse(day + "T01:30:00+05:30") + 24 * hour);
  if (
    process.env.BILLDESK_UAT_AUTO_CANCEL === "true" &&
    istDate(now).slice(0, 10) !== day
  )
    return null;
  const next = Math.min(now.getTime() + hour, review.getTime());
  return next > now.getTime() ? new Date(next) : afterHour();
}

const leaseWhere = (order: BillDeskUatOrder) => ({
  id: order.id, status: order.status, verificationLeaseUntil: order.verificationLeaseUntil,
});

const matchingSuccess = (order: BillDeskUatOrder) => db.billDeskWebhookEvent.findFirst({
  where: {
    orderId: order.id, merchantId: order.merchantId, amount: order.amount, currency: "356", authStatus: "0300",
  },
  orderBy: { receivedAt: "desc" },
  select: { transactionId: true, receivedAt: true },
});

async function reconcile(order: BillDeskUatOrder) {
  if (order.merchantId !== keys().merchant)
    throw new Error("Merchant configuration changed");
  const signal = await matchingSuccess(order);
  const transactionId = signal?.transactionId && /^[A-Za-z0-9]{14,35}$/.test(signal.transactionId)
    ? signal.transactionId : undefined;
  let txn;
  try {
    txn = await gatewayRequest("transactions/get", {
      mercid: order.merchantId,
      ...(transactionId ? { transactionid: transactionId } : { orderid: order.id }),
      refund_details: "true",
    });
  } catch (error) {
    // Only a verified provider response may release a closed checkout.
    if (
      error instanceof GatewayError &&
      error.status === 404 &&
      !signal && !await matchingSuccess(order) &&
      ["CANCEL_REQUESTED", "CANCELLED"].includes(order.status)
    ) {
      const nextDay = new Date(
        Date.parse(istDate(order.createdAt).slice(0, 10) + "T01:30:00+05:30") +
          24 * hour,
      );
      await db.billDeskUatOrder.updateMany({
        where: leaseWhere(order),
        data: {
          status: "CANCELLED",
          verificationLeaseUntil: null,
          reservedFeeId: null,
          checkoutHash: null,
          checkoutData: Prisma.DbNull,
          reason: "Checkout cancelled. You can start another payment.",
          nextCheck: nextDay > new Date() ? nextDay : null,
        },
      });
      return;
    }
    throw error;
  }

  // Never associate an unrelated response with a student's fee.
  if (
    txn.objectid !== "transaction" ||
    txn.orderid !== order.id ||
    txn.mercid !== order.merchantId ||
    (transactionId && txn.transactionid !== transactionId) ||
    txn.currency !== "356" ||
    !/^\d+(\.\d{1,2})?$/.test(String(txn.amount)) ||
    !txn.transactionid
  )
    throw new Error("Transaction mismatch");
  const update = (
    data: Parameters<typeof db.billDeskUatOrder.updateMany>[0]["data"],
  ) =>
    db.billDeskUatOrder.updateMany({
      where: leaseWhere(order),
      data: { ...data, verificationLeaseUntil: null },
    });
  const refunds = txn.refundInfo ?? [];
  if (!Array.isArray(refunds)) throw new Error("Invalid refund details");
  if (refunds.length) {
    const completed = refunds.filter((row) =>
      ["0699", "0799"].includes(row.refund_status),
    );
    const total = completed.reduce(
      (sum, row) => sum + Math.round(Number(row.refund_amount) * 100),
      0,
    );
    const full = total === Math.round(Number(txn.amount) * 100);
    await update({
      status: full ? "REFUNDED" : "REVIEW",
      reason: full
        ? "Test transaction refunded"
        : "Verify partial or pending refund",
      nextCheck: full ? null : afterHour(),
      ...(full ? { reservedFeeId: null } : {}),
    });
    return;
  }
  if (txn.auth_status === "0399") {
    const recordedSuccess = signal ?? await matchingSuccess(order);
    if (recordedSuccess) {
      const recent = Date.now() - recordedSuccess.receivedAt.getTime() < 5 * minute;
      await update({
        ...(recent ? {} : { status: "REVIEW" }),
        nextCheck: recent ? fastInquiry() : afterHour(),
        reason: "BillDesk reported conflicting results. Do not pay again until the school confirms the payment.",
      });
      return;
    }
    const dayEnd = new Date(
      Date.parse(istDate(order.createdAt).slice(0, 10) + "T01:30:00+05:30") +
        24 * hour,
    );
    await update({
      status: "FAILED",
      reason: String(
        txn.transaction_error_desc || "Bank declined the payment",
      ).slice(0, 240),
      reservedFeeId: null,
      nextCheck: dayEnd > new Date() ? dayEnd : null,
    });
    return;
  }
  if (txn.auth_status !== "0300") {
    const latestSignal = signal ?? await matchingSuccess(order);
    const fast = (latestSignal && Date.now() - latestSignal.receivedAt.getTime() < 5 * minute) ||
      Date.now() - order.createdAt.getTime() < 5 * minute;
    if (order.status === "CANCEL_REQUESTED") {
      await update({
        nextCheck: fast ? fastInquiry() : nextInquiry(order),
        reason:
          "Checkout closed. The bank is still confirming this payment. We will update it automatically.",
      });
      return;
    }
    const mayRetry =
      txn.auth_status === "0002" &&
      !latestSignal &&
      process.env.BILLDESK_UAT_AUTO_CANCEL === "true" &&
      Date.now() - order.createdAt.getTime() >= hour &&
      order.status === "PENDING";
    if (mayRetry) {
      await update({
        status: "RETRY_ALLOWED",
        reservedFeeId: null,
        nextCheck: nextInquiry(order),
        reason:
          "The bank still reports pending. Another UAT attempt is permitted.",
      });
      return;
    }
    await update({
      nextCheck: fast ? fastInquiry() : nextInquiry(order),
      reason: latestSignal
        ? "BillDesk reported completion. We are waiting for independent confirmation. Do not pay again yet."
        : "BillDesk has not confirmed this payment yet. Do not pay again while verification is pending.",
    });
    return;
  }
  const fee = await db.fee.findUnique({
    where: { id: order.feeId },
    include: { payments: { where: { status: "SUCCESS" } } },
  });
  const due =
    fee &&
    fee.payments.reduce((balance, p) => balance.minus(p.amount), fee.total);
  const accept =
    order.reservedFeeId === order.feeId &&
    order.amount.equals(txn.amount) &&
    due?.gte(order.amount) &&
    fee?.studentId === order.studentId &&
    order.status !== "REFUND_PENDING";
  if (accept) {
    await update({
      status: "SUCCESS",
      reservedFeeId: null,
      transactionId: txn.transactionid,
      nextCheck: null,
      reason: null,
    });
    return;
  }
  // A stable reference and trace prevent duplicate refund submission on an ambiguous response.
  if (!txn.transaction_date) throw new Error("Missing transaction date");
  const ref = "R" + order.id;
  const queued = await update({
    status: "REFUND_PENDING",
    transactionId: txn.transactionid,
    nextCheck: new Date(Date.now() + 5 * 60000),
    reason: "UAT refund awaiting verification",
  });
  if (!queued.count) return;
  await gatewayRequest(
    "refunds/create",
    {
      mercid: order.merchantId,
      orderid: order.id,
      transactionid: txn.transactionid,
      transaction_date: txn.transaction_date,
      txn_amount: txn.amount,
      refund_amount: txn.amount,
      currency: "356",
      merc_refund_ref_no: ref,
    },
    ref,
  );
}

// Claim before I/O. An interrupted worker becomes eligible again when its lease expires.
let running = false;
let releasedLegacySuccesses = false;
async function verifyClaimedOrder(order: BillDeskUatOrder) {
  try {
    await reconcile(order);
  } catch (error) {
    const waiting = ["PENDING", "CANCEL_REQUESTED"].includes(order.status);
    const configurationError = error instanceof GatewayError && error.category === "authentication_error";
    await db.billDeskUatOrder.updateMany({
      where: leaseWhere(order),
      data: {
        verificationLeaseUntil: null,
        nextCheck: new Date(Date.now() + minute),
        ...(waiting ? { reason: configurationError
          ? "BillDesk verification is unavailable right now. The school is checking this payment; please do not pay again yet."
          : "We could not confirm your payment yet. We will check again automatically." } : {}),
      },
    });
    console.warn("BillDesk status verification deferred", {
      orderId: order.id,
      ...(error instanceof GatewayError ? { gatewayStatus: error.status, gatewayCode: error.code, gatewayCategory: error.category } :
        { verificationError: error instanceof Error ? error.message : "Unknown failure" }),
    });
  } finally {
    // A cancellation or callback can change the order while verification runs.
    await db.billDeskUatOrder.updateMany({
      where: { id: order.id, verificationLeaseUntil: order.verificationLeaseUntil },
      data: { verificationLeaseUntil: null },
    });
  }
}

export async function checkDueOrders() {
  if (!isEnabled() || running) return;
  running = true;
  try {
    if (!releasedLegacySuccesses) {
      await db.billDeskUatOrder.updateMany({
        where: { merchantId: keys().merchant, status: "SUCCESS", reservedFeeId: { not: null }, transactionId: { not: null } },
        data: { reservedFeeId: null },
      });
      releasedLegacySuccesses = true;
    }
    await db.billDeskUatOrder.updateMany({
      where: {
        checkoutHash: { not: null },
        checkoutUntil: { lte: new Date() },
      },
      data: { checkoutHash: null, checkoutData: Prisma.DbNull },
    });
    const rows = await db.billDeskUatOrder.findMany({
      where: { status: { in: working }, nextCheck: { lte: new Date() } },
      orderBy: { nextCheck: "asc" },
      take: 30,
    });
    for (const row of rows) {
      const claimed = await db.billDeskUatOrder.updateManyAndReturn({
        where: {
          id: row.id,
          updatedAt: row.updatedAt,
          OR: [
            { verificationLeaseUntil: null },
            { verificationLeaseUntil: { lte: new Date() } },
          ],
        },
        data: { verificationLeaseUntil: new Date(Date.now() + 60000) },
      });
      if (!claimed.length) continue;
      if (
        process.env.BILLDESK_UAT_AUTO_CANCEL === "true" &&
        istDate(row.createdAt).slice(0, 10) !== istDate(new Date()).slice(0, 10) &&
        !await matchingSuccess(row)
      ) {
        await db.billDeskUatOrder.updateMany({
          where: leaseWhere(claimed[0]),
          data: {
            nextCheck: null,
            verificationLeaseUntil: null,
            status: "REVIEW",
            reason:
              "School review required. The same-day BillDesk inquiry window has closed.",
          },
        });
        continue;
      }
      await verifyClaimedOrder(claimed[0]);
    }
  } finally {
    running = false;
  }
}

// Verified callbacks wake the retrieve worker. Only the retrieve response can settle a test order.
export async function notifyTransaction(event: any) {
  if (
    !isEnabled() ||
    event?.objectid !== "transaction" ||
    event.mercid !== keys().merchant ||
    typeof event.orderid !== "string"
  )
    return;
  if (["0300", "0399"].includes(event.auth_status))
    await db.billDeskUatOrder.updateMany({
      where: {
        id: event.orderid,
        merchantId: event.mercid,
        status: { in: working },
      },
      data: { nextCheck: new Date() },
    });
}

// Shared lease for browser returns, explicit status checks and the scheduled worker.
export async function checkOrderNow(id: string, fromReturn = false) {
  const order = await db.billDeskUatOrder.findUnique({ where: { id } });
  if (
    !order ||
    !working.includes(order.status) ||
    (!fromReturn && Date.now() - order.updatedAt.getTime() < 2000)
  )
    return;
  const [claimed] = await db.billDeskUatOrder.updateManyAndReturn({
    where: {
      id,
      updatedAt: order.updatedAt,
      OR: [
        { verificationLeaseUntil: null },
        { verificationLeaseUntil: { lte: new Date() } },
      ],
    },
    data: { verificationLeaseUntil: new Date(Date.now() + 60000) },
  });
  if (!claimed) return;
  await verifyClaimedOrder(claimed);
}
