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

router.get("/checkout/:token", async (req, res) => {
  if (!isEnabled() || !/^[a-f0-9]{64}$/.test(req.params.token))
    return res.sendStatus(404);
  const where = {
    checkoutHash: digest(req.params.token),
    checkoutUntil: { gt: new Date() },
    merchantId: keys().merchant,
    status: "PENDING",
  };
  const row = await db.$transaction(async (tx) => {
    const candidate = await tx.billDeskUatOrder.findFirst({
      where,
      select: { id: true, checkoutData: true, channel: true, feeId: true, studentId: true },
    });
    if (!candidate) return null;
    const claim = await tx.billDeskUatOrder.updateMany({
      where: { ...where, id: candidate.id },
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
      )}<noscript>Enable JavaScript to open secure checkout.</noscript></form><script nonce="${nonce}">HTMLFormElement.prototype.submit.call(document.forms[0])</script>`,
  );
});

router.use(auth);
const path = "/students/:studentId/fees/:feeId";
router.use(path, async (req: AuthRequest, res, next) => {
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
    include: { payments: { where: { status: "SUCCESS" } } },
  });
  if (!fee) return res.sendStatus(404);
  res.locals.purpose = fee.title?.trim() || fee.type || "School fees";
  res.locals.year = fee.academicYear;
  res.locals.due = fee.payments.reduce(
    (balance, p) => balance.minus(p.amount),
    fee.total,
  );
  next();
});
router.get(path, async (req: AuthRequest, res) => {
  const feeId = Number(req.params.feeId);
  const row =
    (await db.billDeskUatOrder.findFirst({
      where: { reservedFeeId: feeId, merchantId: keys().merchant },
    })) ??
    (await db.billDeskUatOrder.findFirst({
      where: { feeId, merchantId: keys().merchant, parentUserId: Number(req.user.userId) },
      orderBy: { createdAt: "desc" },
    }));
  if (row && row.parentUserId !== Number(req.user.userId)) {
    return res.json({ enabled: true, status: "PENDING", reason: "Another guardian has started this payment. Please wait for confirmation." });
  }
  return res.json({
    enabled: true,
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
  if (!/^[1-9]\d{0,7}(\.\d{1,2})?$/.test(amount) || res.locals.due.lt(amount))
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
  try {
    // Successful UAT attempts from earlier releases may still hold this reservation.
    await db.billDeskUatOrder.updateMany({where: {reservedFeeId: feeId, merchantId: merchant, status: "SUCCESS", transactionId: { not: null }}, data: {reservedFeeId: null}});
    await db.billDeskUatOrder.create({
      data: {
        id,
        channel, purpose: res.locals.purpose,
        traceId: trace,
        requestTime: time,
        merchantId: merchant,
        feeId,
        reservedFeeId: feeId,
        studentId: Number(req.params.studentId),
        parentUserId: Number(req.user.userId),
        amount,
        nextCheck: afterHour(),
      },
    });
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
        additional_info: additionalInfo(res.locals.purpose, res.locals.year, channel),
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
    await db.billDeskUatOrder.update({
      where: { id },
      data: {
        checkoutHash: digest(launchToken(id)),
        checkoutUntil: new Date(Math.min(now.getTime() + 10 * 60000, deadline)),
        checkoutData: {
          merchantid: merchant,
          bdorderid: result.bdorderid,
          rdata: params.rdata,
        },
      },
    });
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
        where: { id, status: "PENDING" },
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
