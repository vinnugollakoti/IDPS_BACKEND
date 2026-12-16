import { createHash } from "node:crypto";
import db from "../prisma/client";

const reference = (value: unknown): value is string =>
  typeof value === "string" && /^[!-~]{1,128}$/.test(value);

// Only call after checking the BillDesk signature and configured merchant.
export async function recordBillDeskTransaction(event: any): Promise<boolean> {
  const { objectid, mercid: merchantId, orderid: orderId, transactionid: transactionId, auth_status: authStatus, amount, currency } = event ?? {};
  if (objectid !== "transaction" || currency !== "356" || !reference(merchantId) ||
    !reference(orderId) || !reference(transactionId) || typeof authStatus !== "string" || !/^\d{4}$/.test(authStatus) ||
    typeof amount !== "string" || !/^\d{1,16}(\.\d{1,2})?$/.test(amount) || !/[1-9]/.test(amount)) return false;
  const [whole, fraction = ""] = amount.split(".");
  const normalizedAmount = BigInt(whole).toString() + "." + fraction.padEnd(2, "0");
  const eventKey = createHash("sha256").update(JSON.stringify([
    merchantId, orderId, transactionId, authStatus, normalizedAmount, currency,
  ])).digest("hex");
  await db.billDeskWebhookEvent.createMany({
    data: [{ eventKey, merchantId, orderId, transactionId, authStatus, amount: normalizedAmount, currency }],
    skipDuplicates: true,
  });
  return true;
}
