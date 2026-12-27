import express from "express";
import { randomBytes } from "node:crypto";
import { unseal, keys } from "../lib/billdeskGateway";
import { readReturnState, appReturnUrl } from "../lib/billdeskReturnState";
import db from "../prisma/client";
import { callbackEvidence, matchesOrder } from "../lib/billdeskEvidence";
import { requestCheckoutClose, checkOrderNow } from "../lib/billdeskReconcile";

const router = express.Router();
router.use((_req, res, next) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  next();
});
router.post(
  "/",
  express.urlencoded({ extended: false, limit: "64kb", inflate: false }),
  async (req, res) => {
    const payload = req.body?.transaction_response;
    let event;
    if (typeof payload === "string" && payload) {
      try {
        event = await unseal(payload, true);
      } catch { return res.sendStatus(400); }
      if (event?.mercid !== keys().merchant || typeof event.orderid !== "string") return res.sendStatus(400);
    }
    // A signed, short-lived browser cookie can restore navigation on cancellation.
    // A browser close can request verification but cannot release a reservation.
    const cookie = readReturnState(req.get("cookie")?.match(/(?:^|;\s*)idps_bd=([^;]+)/)?.[1]);
    const orderId = event?.orderid ?? (req.body?.terminal_state === "111" ? cookie?.orderId : null);
    if (!orderId) return res.status(400).send("Return to School fees to check your payment.");
    const order = await db.billDeskUatOrder.findUnique({where: {id: orderId}});
    if (!order || order.merchantId !== keys().merchant || (event && !matchesOrder(event, order))) return res.sendStatus(400);
    if (event) {
      await db.billDeskExchange.createMany({
        data: [await callbackEvidence("return", order.id, payload)], skipDuplicates: true,
      });
    } else if (cookie?.orderId === order.id && cookie.feeId === order.feeId &&
               cookie.studentId === order.studentId && (!req.body.orderid || req.body.orderid === order.id) &&
               await requestCheckoutClose(order.id)) {
      void checkOrderNow(order.id, true).catch(() => console.warn("Checkout close verification deferred"));
    }
    const destination = {
      orderId: order.id, studentId: order.studentId, feeId: order.feeId,
      channel: order.channel === "app" ? "app" as const : order.channel === "popup" ? "popup" as const : "web" as const,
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
