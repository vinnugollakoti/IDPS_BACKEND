import db from "../prisma/client";
import { randomBytes, hkdfSync } from "node:crypto";
import {
  CompactEncrypt,
  CompactSign,
  compactDecrypt,
  compactVerify,
} from "jose";

export const gateway = "https://uat1.billdesk.com/u2";
export const hosted = gateway + "/web/v1_2/embeddedsdk";
// The hosted checkout renders HTML, regardless of the parent API client's Accept header.
export const checkoutAcceptHeader = "text/html";
export const apiOrigin = "https://api.idpskovvur.com";
export const identifier = () => randomBytes(16).toString("hex");
export const istDate = (date: Date) =>
  new Date(date.getTime() + 19800000).toISOString().slice(0, 19) + "+05:30";
export const timestamp = (date: Date) =>
  istDate(date).slice(0, 19).replace(/\D/g, "");

export function keys() {
  const e = process.env;
  const signing = Buffer.from(e.BILLDESK_SIGNING_KEY || "");
  const encryption = Buffer.from(e.BILLDESK_ENCRYPTION_KEY || "");
  if (
    !e.BILLDESK_MERCHANT_ID ||
    !e.BILLDESK_CLIENT_ID ||
    !e.BILLDESK_SIGNING_KEY_ID ||
    !e.BILLDESK_ENCRYPTION_KEY_ID ||
    signing.length < 32 ||
    encryption.length !== 32 ||
    signing.equals(encryption)
  ) {
    throw new Error("BillDesk credentials are incomplete");
  }
  return {
    merchant: e.BILLDESK_MERCHANT_ID,
    client: e.BILLDESK_CLIENT_ID,
    signing,
    encryption,
    signingId: e.BILLDESK_SIGNING_KEY_ID,
    responseSigningId: e.BILLDESK_RESPONSE_SIGNING_KEY_ID || e.BILLDESK_SIGNING_KEY_ID,
    encryptionId: e.BILLDESK_ENCRYPTION_KEY_ID,
  };
}

export async function seal(data: object) {
  const k = keys();
  const encrypted = await new CompactEncrypt(Buffer.from(JSON.stringify(data)))
    .setProtectedHeader({
      alg: "dir",
      enc: "A256GCM",
      kid: k.encryptionId,
      clientid: k.client,
    })
    .encrypt(k.encryption);
  return new CompactSign(Buffer.from(encrypted))
    .setProtectedHeader({ alg: "HS256", kid: k.signingId, clientid: k.client })
    .sign(k.signing);
}

// Capture the wire value before parsing. The archive key is separate from JOSE
// transport keys; retain the UAT encryption secret until evidence is exported.
const archiveKey = () => new Uint8Array(hkdfSync("sha256", keys().encryption, "", "idps-billdesk-uat-archive-v1", 32));
export const archive = (raw: string) => new CompactEncrypt(Buffer.from(raw))
  .setProtectedHeader({ alg: "dir", enc: "A256GCM" }).encrypt(archiveKey());
export async function readArchive(value: string) {
  const { plaintext } = await compactDecrypt(value, archiveKey(), {
    keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
  });
  return new TextDecoder().decode(plaintext);
}

export async function verifiedText(compact: string, allowSignedJson = false) {
  const k = keys();
  const outer = await compactVerify(compact, k.signing, {
    algorithms: ["HS256"],
  });
  if (
    outer.protectedHeader.clientid !== k.client ||
    ![k.signingId,k.responseSigningId].includes(String(outer.protectedHeader.kid))
  )
    throw new Error("Invalid signer");
  // Hosted checkout may return signed JSON. REST APIs retain encrypted-only decoding.
  const verifiedPayload = new TextDecoder().decode(outer.payload);
  if (allowSignedJson && verifiedPayload.trimStart().startsWith("{")) {
    const event = JSON.parse(verifiedPayload);
    if (event?.objectid !== "transaction") throw new Error("Invalid transaction response");
    return verifiedPayload;
  }
  const inner = await compactDecrypt(outer.payload, k.encryption, {
    keyManagementAlgorithms: ["dir"],
    contentEncryptionAlgorithms: ["A256GCM"],
  });
  if (
    inner.protectedHeader.clientid !== k.client ||
    inner.protectedHeader.kid !== k.encryptionId
  )
    throw new Error("Invalid recipient");
  return new TextDecoder().decode(inner.plaintext);
}

export async function unseal(compact: string, allowSignedJson = false) {
  return JSON.parse(await verifiedText(compact, allowSignedJson));
}

export const returnUrl = apiOrigin + "/payments/billdesk/return";
export function additionalInfo(purpose: string, year: string, channel: string) {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9@,.?]/g, "").slice(0, 50) || "NA";
  return {
    additional_info1: "SchoolFees", additional_info2: "IDPSKovvur", additional_info3: clean(channel),
    additional_info4: clean(purpose), additional_info5: clean(year), additional_info6: "NA", additional_info7: "NA",
  };
}
export const retrievePayload = (mercid: string, orderid: string) => ({mercid, orderid, refund_details: true});

export async function gatewayRequest(
  path: "orders/create" | "transactions/get" | "refunds/create",
  payload: { orderid: string; [key: string]: unknown },
  trace = identifier(),
  time = timestamp(new Date()),
) {
  if (!/^[a-zA-Z0-9]{1,35}$/.test(trace) || !/^[a-zA-Z0-9]{1,120}$/.test(payload.orderid)) throw new Error("Invalid BillDesk reference");
  const encoded = await seal(payload);
  await db.billDeskExchange.create({data: {
    id: trace, orderId: payload.orderid, source: path, requestTime: time, requestBody: await archive(encoded),
  }});
  const res = await fetch(gateway + "/payments/ve1_2/" + path, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      "Content-Type": "application/jose",
      Accept: "application/jose",
      "BD-Traceid": trace,
      "BD-Timestamp": time,
    },
    body: encoded,
  });
  console.info("BillDesk UAT", { path, trace, time, status: res.status });
  const body = await res.text();
  await db.billDeskExchange.update({where: {id: trace}, data: {
    responseBody: await archive(body), httpStatus: res.status,
  }});
  // BillDesk can reject a request before it can produce a JOSE response.
  // A plain error may reject an order, but can never confirm a payment.
  const jsonRejection = [400,422].includes(res.status) &&
    res.headers.get("content-type")?.includes("application/json");
  const data = jsonRejection ? JSON.parse(body) : await unseal(body);
  if (!res.ok || data.error_type)
    throw new GatewayError(
      res.status,
      String(data.error_type || "gateway_error"),
      typeof data.error_code === "string" ? data.error_code : undefined,
    );
  return data;
}
export class GatewayError extends Error {
  constructor(
    readonly status: number,
    readonly category: string,
    readonly code?: string,
  ) {
    super("BillDesk request was rejected");
  }
}
