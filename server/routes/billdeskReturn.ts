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
    if (payload !== undefined && payload !== "") {
      if (typeof payload !== "string") return res.sendStatus(400);
      try {
        event = await unseal(payload, true);
      } catch { return res.sendStatus(400); }
      if (event?.mercid !== keys().merchant || typeof event.orderid !== "string") return res.sendStatus(400);
    }
    // Tabs share cookies. Never infer the cancelled order from the last tab opened.
    const cookie = event ? null : readReturnState(req.get("cookie")?.match(/(?:^|;\s*)idps_bd=([^;]+)/)?.[1]);
    const orderId = event?.orderid ?? (cookie && req.body?.terminal_state === "111" &&
      req.body.orderid === cookie.orderId ? cookie.orderId : null);
    if (!orderId) return res.status(400).send("Return to School fees to check your payment.");
    const order = await db.billDeskUatOrder.findUnique({where: {id: orderId}});
    if (!order || order.merchantId !== keys().merchant || (event && !matchesOrder(event, order))) return res.sendStatus(400);
    if (event) {
      await db.billDeskExchange.createMany({
        data: [await callbackEvidence("return", order.id, payload)], skipDuplicates: true,
      });
    } else if (!cookie || cookie.feeId !== order.feeId || cookie.studentId !== order.studentId ||
               cookie.channel !== order.channel) {
      return res.sendStatus(400);
    } else if (await requestCheckoutClose(order.id)) {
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
