import { createHash } from "node:crypto";
import { Prisma, type BillDeskUatOrder } from "../generated/prisma/client";
import db from "../prisma/client";
import { archive, keys } from "./billdeskGateway";

export const referenceConflict = "Gateway references differ. Contact the school before paying again.";
export const latePayment = "Late or excess payment. Checking refund status.";

export function matchesOrder(event: any, order: BillDeskUatOrder) {
  return event?.objectid === "transaction" && event.currency === "356" &&
    event.mercid === order.merchantId && event.orderid === order.id &&
    typeof event.transactionid === "string" && /^[!-~]{1,128}$/.test(event.transactionid) &&
    typeof event.auth_status === "string" && /^\d{4}$/.test(event.auth_status) &&
    typeof event.amount === "string" && /^\d{1,16}(\.\d{1,2})?$/.test(event.amount) &&
    order.amount.equals(event.amount) && order.amount.gt(0);
}

export function transactionFields(event: any) {
  const date = typeof event.transaction_date === "string" ? Date.parse(event.transaction_date) : NaN;
  return {
    authStatus: String(event.auth_status), transactionId: String(event.transactionid),
    transactionDate: Number.isFinite(date) ? new Date(date) : undefined,
    errorDescription: event.auth_status === "0399" && typeof event.transaction_error_desc === "string"
      ? event.transaction_error_desc.slice(0, 500) : null,
  };
}

export async function callbackEvidence(source: "webhook" | "return", orderId: string, raw: string) {
  return {
    id: createHash("sha256").update(source + ":" + raw).digest("hex"),
    orderId, source, responseBody: await archive(raw),
  };
}

// Called only after signature verification on the dedicated webhook route.
// Store the original response, deduplicate the event and apply it in one commit.
export async function recordBillDeskTransaction(event: any, raw: string): Promise<boolean> {
  if (event?.mercid !== keys().merchant || typeof event.orderid !== "string") return false;
  const evidence = await callbackEvidence("webhook", event.orderid, raw);
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "BillDeskUatOrder" WHERE id = ${event.orderid} FOR UPDATE`;
    const order = await tx.billDeskUatOrder.findUnique({where: {id: event.orderid}});
    if (!order || !matchesOrder(event, order)) return false;
    await tx.billDeskExchange.createMany({data: [evidence], skipDuplicates: true});
    const fields = transactionFields(event);
    const eventKey = createHash("sha256").update(JSON.stringify([
      "webhook", order.merchantId, order.id, fields.transactionId, fields.authStatus,
    ])).digest("hex");
    const inserted = await tx.billDeskWebhookEvent.createMany({data: [{
      eventKey, verifiedWebhook: true, merchantId: order.merchantId, orderId: order.id,
      transactionId: fields.transactionId, authStatus: fields.authStatus, amount: order.amount, currency: "356",
    }], skipDuplicates: true});
    if (order.status === "REVIEW" && order.reason === referenceConflict) return true;
    const success = fields.authStatus === "0300";
    const failed = fields.authStatus === "0399";
    const settled = ["SUCCESS", "REFUNDED", "REFUND_PENDING"].includes(order.status);
    if (success && (settled || order.authStatus === "0300" || order.webhookConfirmedAt) &&
        order.transactionId !== fields.transactionId) {
      await tx.billDeskUatOrder.update({where: {id: order.id}, data: {
        status: "REVIEW", nextCheck: null, verificationLeaseUntil: null,
        reason: referenceConflict,
      }});
      return true;
    }
    if (!inserted.count || settled) return true;
    if (!success && (order.authStatus === "0300" || order.status === "FAILED")) return true;
    if (!success && !failed && !order.reservedFeeId) return true;
    const common = { ...fields, nextCheck: new Date(), checkoutHash: null, checkoutData: Prisma.DbNull, verificationLeaseUntil: null };
    if (success) {
      const fee = await tx.fee.findUnique({where: {id: order.feeId}, include: {payments: {where: {status: "SUCCESS"}}}});
      const due = fee?.payments.reduce((balance, p) => balance.minus(p.amount), fee.total);
      const eligible = order.reservedFeeId === order.feeId && fee?.studentId === order.studentId && due?.gte(order.amount);
      // UAT acknowledgement only. Never write a real Payment or change school fees.
      await tx.billDeskUatOrder.update({where: {id: order.id}, data: {
        ...common, webhookConfirmedAt: new Date(),
        ...(eligible ? {status: "SUCCESS", reservedFeeId: null, reason: null}
          : {status: "REVIEW", reason: latePayment}),
      }});
    } else {
      await tx.billDeskUatOrder.update({where: {id: order.id}, data: {
        ...common, ...(failed ? {status: "FAILED", reservedFeeId: null, reason: fields.errorDescription} : {}),
      }});
    }
    return true;
  });
}
