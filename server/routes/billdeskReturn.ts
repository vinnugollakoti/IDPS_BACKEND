import express from "express";
import { randomBytes } from "node:crypto";
import { unseal, keys } from "../lib/billdeskGateway";
import { notifyTransaction, checkOrderNow } from "../lib/billdeskReconcile";
import { readReturnState, appReturnUrl } from "../lib/billdeskReturnState";
import db from "../prisma/client";
import { recordBillDeskTransaction } from "../lib/billdeskEvidence";

const router = express.Router();
router.use((_req, res, next) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  next();
});
router.all(
  "/",
  express.urlencoded({ extended: false, limit: "64kb" }),
  express.json({ limit: "64kb" }),
  express.text({ type: ["application/jose", "text/plain"], limit: "64kb" }),
  async (req, res) => {
    const state = readReturnState(req.query.state);
    if (req.query.state && !state) return res.sendStatus(400);
    const merchant = keys().merchant;
    let event;
    const payload = typeof req.body === "string" ? req.body : req.body?.transaction_response;
    if (typeof payload === "string") {
      try {
        event = await unseal(payload.trim(), true);
      } catch {
        // A signed return state can trigger an independent status lookup, never a success.
        if (!state) return res.sendStatus(400);
        console.warn("BillDesk return signature could not be verified; checking gateway", { orderId: state.orderId });
      }
    }
    if (event && event.mercid !== merchant) return res.sendStatus(400);
    // Do not expose or look up orders from an unsigned, unbound order ID.
    const orderId = state?.orderId || event?.orderid;
    const order =
      typeof orderId === "string"
        ? await db.billDeskUatOrder.findUnique({ where: { id: orderId } })
        : null;
    if (!order || order.merchantId !== merchant)
      return res.status(400).send("Payment reference could not be verified.");
    if (
      state &&
      (state.studentId !== order.studentId || state.feeId !== order.feeId)
    )
      return res.sendStatus(400);
    if (event && event.orderid !== order.id) return res.sendStatus(400);
    if (event && await recordBillDeskTransaction(event)) await notifyTransaction(event);
    const closed =
      String(req.body?.terminal_state ?? req.query.terminal_state) === "111";
    if (closed && !event && state) {
      await db.billDeskUatOrder.updateMany({
        where: { id: order.id, status: "PENDING" },
        data: {
          status: "CANCEL_REQUESTED",
          nextCheck: new Date(),
          checkoutHash: null,
          reason: "Checkout closed. Verifying the bank response.",
        },
      });
    }
    await checkOrderNow(order.id, true);
    const destination = state || {
      orderId: order.id,
      studentId: order.studentId,
      feeId: order.feeId,
      channel: "web" as const,
    };
    const url = appReturnUrl(destination);
    if (destination.channel !== "app") return res.redirect(303, url);
    const nonce = randomBytes(16).toString("base64");
    res.set(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'nonce-" +
        nonce +
        "'; base-uri 'none'; frame-ancestors 'none'",
    );
    return res
      .type("html")
      .send(
        '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Returning to school fees</title><p>Returning to school fees…</p><a href="' +
          url +
          '">Return to app</a><script nonce="' +
          nonce +
          '">window.location.replace(' +
          JSON.stringify(url) +
          ");</script>",
      );
  },
);
export default router;
