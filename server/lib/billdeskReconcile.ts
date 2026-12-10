import { Prisma } from "../generated/prisma/client";
import db from "../prisma/client";
import { gatewayRequest, GatewayError, istDate, keys } from "./billdeskGateway";
import type { BillDeskUatOrder } from "../generated/prisma/client";

const hour = 3600000;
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

async function reconcile(order: BillDeskUatOrder) {
  if (order.merchantId !== keys().merchant)
    throw new Error("Merchant configuration changed");
  let txn;
  try {
    txn = await gatewayRequest("transactions/get", {
      mercid: order.merchantId,
      orderid: order.id,
      refund_details: "true",
    });
  } catch (error) {
    // Only a verified provider response may release a closed checkout.
    if (
      error instanceof GatewayError &&
      error.status === 404 &&
      ["CANCEL_REQUESTED", "CANCELLED"].includes(order.status)
    ) {
      const nextDay = new Date(
        Date.parse(istDate(order.createdAt).slice(0, 10) + "T01:30:00+05:30") +
          24 * hour,
      );
      await db.billDeskUatOrder.updateMany({
        where: { id: order.id, updatedAt: order.updatedAt },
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
    txn.currency !== "356" ||
    !/^\d+(\.\d{1,2})?$/.test(String(txn.amount)) ||
    !txn.transactionid
  )
    throw new Error("Transaction mismatch");
  const update = (
    data: Parameters<typeof db.billDeskUatOrder.updateMany>[0]["data"],
  ) =>
    db.billDeskUatOrder.updateMany({
      where: { id: order.id, status: order.status, updatedAt: order.updatedAt },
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
    if (order.status === "CANCEL_REQUESTED") {
      await update({
        nextCheck: nextInquiry(order),
        reason:
          "Checkout closed. The bank is still confirming this payment. We will update it automatically.",
      });
      return;
    }
    const mayRetry =
      txn.auth_status === "0002" &&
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
      nextCheck: nextInquiry(order),
      reason: "Check again after 60 minutes if your account was debited.",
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
export async function checkDueOrders() {
  if (!isEnabled() || running) return;
  running = true;
  try {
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
        istDate(row.createdAt).slice(0, 10) !== istDate(new Date()).slice(0, 10)
      ) {
        await db.billDeskUatOrder.updateMany({
          where: { id: row.id, updatedAt: claimed[0].updatedAt },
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
      try {
        await reconcile(claimed[0]);
      } catch (error) {
        await db.billDeskUatOrder.updateMany({
          where: { id: row.id, updatedAt: claimed[0].updatedAt },
          data: {
            verificationLeaseUntil: null,
            nextCheck: new Date(Date.now() + 60000),
          },
        });
        console.warn("BillDesk UAT reconciliation deferred", {
          orderId: row.id,
          ...(error instanceof GatewayError?{gatewayStatus:error.status,gatewayCode:error.code,gatewayCategory:error.category}:{verificationError:error instanceof Error?error.message:"Unknown failure"}),
        });
      }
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
  try {
    await reconcile(claimed);
  } catch (error) {
    await db.billDeskUatOrder.updateMany({
      where: { id, updatedAt: claimed.updatedAt },
      data: {
        verificationLeaseUntil: null,
        nextCheck: new Date(Date.now() + 60000),
      },
    });
    console.warn("BillDesk status verification deferred", { orderId: id, ...(error instanceof GatewayError?{gatewayStatus:error.status,gatewayCode:error.code,gatewayCategory:error.category}:{verificationError:error instanceof Error?error.message:"Unknown failure"}) });
  }
}
