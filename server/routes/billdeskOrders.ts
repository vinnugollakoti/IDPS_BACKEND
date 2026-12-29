import { returnCookie } from "../lib/billdeskReturnState";
import express from "express";
import { createHmac, createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { Prisma } from "../generated/prisma/client";
import db from "../prisma/client";
import { auth, AuthRequest } from "../middleware/auth";
import {
  apiOrigin, additionalInfo, checkoutAcceptHeader, returnUrl,
  gatewayRequest,
  GatewayError,
  hosted,
  identifier,
  istDate,
  keys,
  timestamp,
} from "../lib/billdeskGateway";
import { afterHour, isEnabled, checkOrderNow, requestCheckoutClose } from "../lib/billdeskReconcile";

const router = express.Router();
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
const launchToken = (id: string) =>
  createHmac("sha256", keys().signing)
    .update("checkout:" + id)
    .digest("hex");
const launchUrl = (id: string) =>
  apiOrigin + "/payments/billdesk/checkout/" + launchToken(id);
const escape = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );

const checkout = router.route("/checkout/:token");
checkout.all((req, res, next) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  if (!isEnabled() || !/^[a-f0-9]{64}$/.test(req.params.token))
    return res.sendStatus(404);
  if (req.method === "HEAD" || ["purpose", "sec-purpose", "x-purpose", "x-moz"]
    .some(name => /prefetch|prerender/i.test(req.get(name) || "")))
    return res.sendStatus(204);
  next();
});
const launchable = {
  status: "PENDING", authStatus: null, transactionId: null, webhookConfirmedAt: null,
};
const checkoutWhere = (token: string) => ({
  ...launchable, checkoutHash: digest(token), checkoutUntil: { gt: new Date() },
  merchantId: keys().merchant, reservedFeeId: { not: null },
});
checkout.get(async (req, res) => {
  const row = await db.billDeskUatOrder.findFirst({
    where: checkoutWhere(req.params.token), select: { id: true },
  });
  if (!row) return res.sendStatus(410);
  const nonce = randomBytes(16).toString("base64");
  res.set("Content-Security-Policy", `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
  return res.type("html").send(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>IDPS Kovvur · Test payment</title><style nonce="${nonce}">
    body{margin:0;display:grid;place-items:center;min-height:100vh;min-height:100dvh;background:#f5f8f6;color:#143c29;font:16px/1.5 system-ui,sans-serif}
    main{margin:18px;max-width:22rem;background:white;border:1px solid #dce8e1;border-radius:22px;padding:28px}
    strong{font-size:13px;color:#07532f;letter-spacing:.06em}h1{font-size:24px;margin:12px 0 6px}
    p{margin:0 0 24px;color:#40594a}button{width:100%;padding:14px;font:inherit;font-weight:600;color:white;background:#004b23;border:0;border-radius:12px;cursor:pointer}
    </style><main><strong>IDPS KOVVUR</strong><h1>Test payment</h1>
    <p>This checkout won’t change your school fee balance. You can return to School Fees to check its status.</p>
    <form method="post"><button type="submit">Continue to BillDesk</button></form></main></html>`,
  );
});
checkout.post(async (req, res) => {
  const where = checkoutWhere(req.params.token);
  const row = await db.$transaction(async (tx) => {
    const candidate = await tx.billDeskUatOrder.findFirst({
      where,
      select: { id: true, checkoutData: true, channel: true, feeId: true, studentId: true },
    });
    if (!candidate?.checkoutData) return null;
    const claim = await tx.billDeskUatOrder.updateMany({
      where: { ...where, id: candidate.id, reservedFeeId: candidate.feeId, checkoutUntil: { gt: new Date() } },
      data: { checkoutHash: null, checkoutData: Prisma.DbNull, nextCheck: new Date(Date.now() + 20_000) },
    });
    return claim.count ? candidate : null;
  });
  if (!row)
    return res
      .status(410)
      .send(
        "This checkout link has expired or has already been opened. Return to School fees to check the payment.",
      );
  res.cookie("idps_bd", returnCookie({
    orderId: row.id, studentId: row.studentId, feeId: row.feeId,
    channel: row.channel === "app" ? "app" : row.channel === "popup" ? "popup" : "web",
  }), { httpOnly: true, secure: true, sameSite: "none", maxAge: 30 * 60_000, path: "/payments/billdesk/return" });
  const fields = row.checkoutData as {
    merchantid: string;
    bdorderid: string;
    rdata: string;
  };
  const nonce = randomBytes(16).toString("base64");
  res.set({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${hosted}; frame-ancestors 'none'; base-uri 'none'`,
  });
  return res.type("html").send(
    `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>BillDesk test checkout</title><form method="post" action="${hosted}">${Object.entries(
      fields,
    )
      .map(
        ([k, v]) =>
          `<input type="hidden" name="${escape(k)}" value="${escape(v)}">`,
      )
      .join(
        "",
      )}<noscript><button type="submit">Open secure checkout</button></noscript></form><script nonce="${nonce}">HTMLFormElement.prototype.submit.call(document.forms[0])</script>`,
  );
});

router.use(auth);
const path = "/students/:studentId/fees/:feeId";
router.use(path, async (req: AuthRequest, res, next) => {
  res.set("Cache-Control", "private, no-store");
  const studentId = Number(req.params.studentId),
    feeId = Number(req.params.feeId);
  if (![studentId, feeId].every((n) => Number.isSafeInteger(n) && n > 0))
    return res.sendStatus(400);
  const parentUserId = Number(req.user.userId);
  const testers = (process.env.BILLDESK_UAT_PARENT_IDS || "")
    .split(",")
    .map((s) => s.trim());
  if (!isEnabled() || !testers.includes(String(parentUserId))) {
    return res.status(req.method === "GET" ? 200 : 503).json({
      enabled: false,
      message: "Online payment is awaiting school activation.",
    });
  }
  if (req.user.role !== "PARENT") return res.sendStatus(403);
  const fee = await db.fee.findFirst({
    where: {
      id: feeId,
      studentId,
      student: { parents: { some: { parent: { userId: parentUserId } } } },
    },
    select: { id: true },
  });
  if (!fee) return res.sendStatus(404);
  next();
});
router.get(path, async (req: AuthRequest, res) => {
  const feeId = Number(req.params.feeId);
  const requestedId = req.query.orderId;
  if (requestedId !== undefined && (typeof requestedId !== "string" || !/^[a-zA-Z0-9]{1,120}$/.test(requestedId)))
    return res.sendStatus(400);
  const row = requestedId !== undefined
    ? await db.billDeskUatOrder.findFirst({
        where: { id: requestedId, feeId, studentId: Number(req.params.studentId),
          parentUserId: Number(req.user.userId), merchantId: keys().merchant },
      })
    : (await db.billDeskUatOrder.findFirst({
      where: { merchantId: keys().merchant, OR: [
        { reservedFeeId: feeId },
        { feeId, status: "CANCELLED", checkoutUntil: { gt: new Date() } },
      ] },
      orderBy: {createdAt:"desc"},
    })) ??
    (await db.billDeskUatOrder.findFirst({
      where: { feeId, merchantId: keys().merchant, parentUserId: Number(req.user.userId) },
      orderBy: { createdAt: "desc" },
    }));
  if (requestedId !== undefined && !row) return res.sendStatus(404);
  const retryAfterMs = row?.status === "CANCELLED" && row.checkoutUntil
    ? Math.max(0, row.checkoutUntil.getTime() - Date.now()) : 0;
  if (row && row.parentUserId !== Number(req.user.userId)) {
    if (row.status === "CANCELLED") return res.json({enabled:true, retryAfterMs});
    return res.json({ enabled: true, status: "PENDING", reason: "Another guardian has started this payment. Please wait for confirmation." });
  }
  return res.json({
    enabled: true,
    retryAfterMs,
    orderId: row?.id,
    canClose: row?.status === "PENDING" && !row.authStatus && !row.transactionId && !!row.reservedFeeId,
    status: row?.status,
    reason: row?.reason,
    amount: row?.amount.toFixed(2),
    acknowledgement: row?.authStatus && row.transactionId ? {
      orderId: row.id, reference: row.transactionId, purpose: row.purpose, amount: row.amount.toFixed(2),
      transactionDate: row.transactionDate ? istDate(row.transactionDate) : null,
      status: row.authStatus === "0300" ? "Success" : row.authStatus === "0399" ? "Failure" : "Pending",
      description: row.authStatus === "0399" ? row.errorDescription : undefined,
      confirmed: row.status === "SUCCESS" && row.authStatus === "0300" && !!row.webhookConfirmedAt,
    } : undefined,
    checkoutUrl:
      row?.checkoutHash &&
      row.checkoutUntil &&
      row.checkoutUntil > new Date() &&
      row.parentUserId === Number(req.user.userId) &&
      row.reservedFeeId === feeId && !row.authStatus && !row.transactionId && !row.webhookConfirmedAt &&
      row.status === "PENDING"
        ? launchUrl(row.id)
        : undefined,
  });
});
router.post(path, async (req: AuthRequest, res) => {
  if (["refresh", "cancel"].includes(req.body?.action)) {
    const close = req.body.action === "cancel";
    const requestedId = req.body.orderId;
    if ((close || requestedId !== undefined) && (typeof requestedId !== "string" || !/^[a-zA-Z0-9]{1,120}$/.test(requestedId)))
      return res.status(400).json({ message: "A valid checkout reference is required." });
    const order = await db.billDeskUatOrder.findFirst({
      where: {
        id: requestedId,
        feeId: Number(req.params.feeId),
        studentId: Number(req.params.studentId),
        parentUserId: Number(req.user.userId),
        reservedFeeId: Number(req.params.feeId),
        merchantId: keys().merchant,
        status: { in: ["PENDING", "CANCEL_REQUESTED"] },
      },
      orderBy: { createdAt: "desc" },
    });
    if (order) {
      const changed = close && await requestCheckoutClose(order.id);
      await checkOrderNow(order.id, changed);
    }
    return res.json({ refreshed: true });
  }
  const amount = String(req.body?.amount ?? "");
  if (!/^[1-9]\d{0,7}(\.\d{1,2})?$/.test(amount))
    return res
      .status(400)
      .json({ message: "Enter an amount within the outstanding balance." });
  const channel = req.body.channel === "app" ? "app" : req.body.channel === "popup" ? "popup" : "web";
  const merchant = keys().merchant,
    id = identifier(),
    trace = identifier(),
    now = new Date(),
    time = timestamp(now);
  const feeId = Number(req.params.feeId);
  const studentId = Number(req.params.studentId);
  const parentUserId = Number(req.user.userId);
  let details;
  try {
    details = await db.$transaction(async tx => {
      // Match the fee writer's lock. Read the balance only after acquiring it.
      await tx.$queryRaw`SELECT "id" FROM "Fee" WHERE "id" = ${feeId} FOR UPDATE`;
      const fee = await tx.fee.findFirst({
        where: { id: feeId, studentId, student: { parents: { some: { parent: { userId: parentUserId } } } } },
        include: { payments: { where: { status: "SUCCESS" }, select: { amount: true } } },
      });
      if (!fee) return null;
      const due = fee.payments.reduce((balance, payment) => balance.minus(payment.amount), fee.total);
      if (due.lt(amount)) return "overBalance" as const;
      // A missing transaction does not revoke an already opened checkout.
      // Check both states in one snapshot so concurrent release cannot slip through.
      const busy = await tx.billDeskUatOrder.findFirst({
        where: { OR: [
          { reservedFeeId: feeId },
          { feeId, merchantId: merchant, status: "CANCELLED", checkoutUntil: { gt: new Date() } },
        ] },
        select: { id: true },
      });
      if (busy) return "busy" as const;
      const purpose = fee.title?.trim() || fee.type || "School fees";
      await tx.billDeskUatOrder.create({
        data: {
          id, channel, purpose, traceId: trace, requestTime: time, merchantId: merchant,
          feeId, reservedFeeId: feeId, studentId, parentUserId, amount, nextCheck: afterHour(),
        },
      });
      return { purpose, year: fee.academicYear };
    });
    if (!details) return res.sendStatus(404);
    if (details === "busy")
      return res.status(409).json({ message: "A checkout is still reserved or may still be active. Please wait before trying again." });
    if (details === "overBalance")
      return res.status(400).json({ message: "Enter an amount within the outstanding balance." });
  } catch (e: any) {
    if (e.code === "P2002")
      return res.status(409).json({
        message:
          "A payment already exists. Check its status before trying again.",
      });
    throw e;
  }
  try {
    const peer = req.socket.remoteAddress || "",
      forwarded = req.get("x-real-ip") || "";
    const ip = (
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer) && isIP(forwarded)
        ? forwarded
        : peer
    ).replace(/^::ffff:/, "");
    const result = await gatewayRequest(
      "orders/create",
      {
        mercid: merchant,
        orderid: id,
        amount: Number(amount).toFixed(2),
        currency: "356",
        ru: returnUrl,
        additional_info: additionalInfo(details.purpose, details.year, channel),
        itemcode: "DIRECT",
        order_date: istDate(now),
        device: {
          init_channel: req.body.channel === "app" ? "app" : "internet",
          ip,
          user_agent: (req.get("user-agent") || "IDPS Parent").slice(0, 2048),
          accept_header: checkoutAcceptHeader,
        },
      },
      trace,
      time,
    );
    const link = result.links?.find(
      (l: any) => l.rel === "redirect" && l.method === "POST",
    );
    const params = link?.parameters;
    if (
      result.objectid !== "order" ||
      result.orderid !== id ||
      result.mercid !== merchant ||
      result.currency !== "356" ||
      Number(result.amount) !== Number(amount) ||
      result.status !== "ACTIVE" ||
      !result.bdorderid ||
      params?.bdorderid !== result.bdorderid ||
      params.mercid !== merchant ||
      typeof params.rdata !== "string" ||
      !params.rdata
    )
      throw new Error("Order confirmation mismatch");
    const deadline = link.valid_date ? Date.parse(link.valid_date) : Infinity;
    const checkoutUntil = new Date(Math.min(now.getTime() + 10 * 60000, deadline));
    if (!(checkoutUntil.getTime() > Date.now())) throw new Error("Invalid checkout deadline");
    const published = await db.billDeskUatOrder.updateMany({
      where: { id, merchantId: merchant, reservedFeeId: feeId, ...launchable },
      data: {
        checkoutHash: digest(launchToken(id)),
        checkoutUntil,
        checkoutData: {
          merchantid: merchant,
          bdorderid: result.bdorderid,
          rdata: params.rdata,
        },
      },
    });
    if (!published.count)
      return res.status(409).json({ orderId: id, message: "Checkout changed. Check payment status." });
    return res
      .status(201)
      .json({ status: "PENDING", orderId: id, checkoutUrl: launchUrl(id) });
  } catch (err) {
    if (
      err instanceof GatewayError &&
      (([400, 422].includes(err.status) &&
        err.category === "api_validation_error") ||
        ([401, 403].includes(err.status) &&
          err.category === "authentication_error"))
    ) {
      const configurationError = err.category === "authentication_error";
      console.warn("BillDesk order rejected", {
        orderId: id,
        trace,
        status: err.status,
        code: err.code,
      });

      await db.billDeskUatOrder.updateMany({
        where: { id, reservedFeeId: feeId, ...launchable },
        data: {
          status: "FAILED",
          reservedFeeId: null,
          nextCheck: null,
          reason: configurationError
            ? "School payment service configuration needs attention."
            : "BillDesk rejected the order details.",
        },
      });
      return res
        .status(configurationError ? 503 : 422)
        .json({
          message: configurationError
            ? "School payment service configuration needs attention. Please try again after the school enables checkout."
            : "BillDesk rejected the order details.",
        });
    }
    return res.status(202).json({
      orderId: id,
      status: "PENDING",
      message: "Order confirmation is pending. Check back after 60 minutes.",
    });
  }
});
router.use(((err, req, res, next) => {
  if (res.headersSent) return next(err);
  console.warn("BillDesk UAT checkout unavailable", { method: req.method });
  res
    .status(503)
    .json({ message: "BillDesk test checkout is temporarily unavailable." });
}) as express.ErrorRequestHandler);
export default router;
