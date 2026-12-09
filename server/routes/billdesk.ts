import express, { ErrorRequestHandler } from "express";
import { createHash } from "node:crypto";
import { keys, unseal } from "../lib/billdeskGateway";
import { notifyTransaction } from "../lib/billdeskReconcile";
import prisma from "../prisma/client";

const router = express.Router();
const joseType = "application/jose";
const text = express.text({ type: [joseType,"text/plain"], limit: "64kb", inflate: false });
const form = express.urlencoded({extended:false,limit:"64kb",inflate:false});
const json = express.json({limit:"64kb",inflate:false});
const reference = (value: unknown): value is string =>
  typeof value === "string" && /^[!-~]{1,128}$/.test(value);

router.post("/", text, form, json, async (req, res) => {
  const payload = typeof req.body === "string" ? req.body : req.body?.transaction_response;
  if(typeof payload !== "string" || !payload) return res.sendStatus(415);
  let merchantId;
  try {
    merchantId = keys().merchant;
  } catch {
    return res.sendStatus(503);
  }
  let event;
  try {
    event = await unseal(payload, true);
  } catch {
    return res.sendStatus(401);
  }

  if (event?.mercid !== merchantId) return res.sendStatus(401);
  const {
    objectid,
    orderid: orderId,
    transactionid: transactionId,
    auth_status: authStatus,
    amount,
    currency,
  } = event;
  if (
    objectid !== "transaction" ||
    currency !== "356" ||
    !reference(orderId) ||
    !reference(transactionId) ||
    typeof authStatus !== "string" ||
    !/^\d{4}$/.test(authStatus) ||
    typeof amount !== "string" ||
    !/^\d{1,16}(\.\d{1,2})?$/.test(amount) ||
    !/[1-9]/.test(amount)
  )
    return res.sendStatus(422);

  const [whole, fraction = ""] = amount.split(".");
  const normalizedAmount =
    BigInt(whole).toString() + "." + fraction.padEnd(2, "0");
  const eventKey = createHash("sha256")
    .update(
      JSON.stringify([
        merchantId,
        orderId,
        transactionId,
        authStatus,
        normalizedAmount,
        currency,
      ]),
    )
    .digest("hex");
  try {
    // A retry and a concurrent delivery converge on the same database row.
    // Different statuses remain separate evidence for order reconciliation.
    await prisma.billDeskWebhookEvent.createMany({
      data: [
        {
          eventKey,
          merchantId,
          orderId,
          transactionId,
          authStatus,
          amount: normalizedAmount,
          currency,
        },
      ],
      skipDuplicates: true,
    });
    await notifyTransaction(event);
    return res.status(200).end();
  } catch {
    console.error("BillDesk webhook inbox write failed");
    return res.sendStatus(503);
  }
});

const parserError: ErrorRequestHandler = (err, _req, res, _next) => {
  res.sendStatus(err.status === 413 ? 413 : err.status === 415 ? 415 : 400);
};
router.use(parserError);
export default router;
