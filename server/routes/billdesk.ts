import express, { ErrorRequestHandler } from "express";
import { keys, unseal } from "../lib/billdeskGateway";
import { notifyTransaction } from "../lib/billdeskReconcile";
import { recordBillDeskTransaction } from "../lib/billdeskEvidence";

const router = express.Router();
const joseType = "application/jose";
const text = express.text({ type: [joseType,"text/plain"], limit: "64kb", inflate: false });
const form = express.urlencoded({extended:false,limit:"64kb",inflate:false});
const json = express.json({limit:"64kb",inflate:false});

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
  try {
    if (!(await recordBillDeskTransaction(event))) return res.sendStatus(422);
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
