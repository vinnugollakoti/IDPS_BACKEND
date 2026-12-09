import { createHmac, timingSafeEqual } from "node:crypto";
import { apiOrigin, keys } from "./billdeskGateway";

type ReturnState = {
  orderId: string;
  studentId: number;
  feeId: number;
  channel: "app" | "web" | "popup";
};
const sign = (payload: string) =>
  createHmac("sha256", keys().signing)
    .update("billdesk-return:" + payload)
    .digest("hex");
export function returnUrl(state: ReturnState) {
  const payload = Buffer.from(JSON.stringify(state)).toString("base64url");
  return (
    apiOrigin +
    "/payments/billdesk/return?state=" +
    payload +
    "." +
    sign(payload)
  );
}
export function readReturnState(value: unknown): ReturnState | null {
  if (typeof value !== "string" || value.length > 1200) return null;
  const [payload, signature, ...extra] = value.split(".");
  if (extra.length || !payload || !/^[a-f0-9]{64}$/.test(signature || ""))
    return null;
  if (
    !timingSafeEqual(
      Buffer.from(sign(payload), "hex"),
      Buffer.from(signature, "hex"),
    )
  )
    return null;
  try {
    const state = JSON.parse(Buffer.from(payload, "base64url").toString());
    return /^[a-f0-9]{32}$/.test(state.orderId) &&
      Number.isSafeInteger(state.studentId) &&
      state.studentId > 0 &&
      Number.isSafeInteger(state.feeId) &&
      state.feeId > 0 &&
      ["app", "web", "popup"].includes(state.channel)
      ? state
      : null;
  } catch {
    return null;
  }
}
export function appReturnUrl(state: ReturnState) {
  const target = new URL("/payments/start", "https://parent.idpskovvur.com");
  target.searchParams.set("studentId", String(state.studentId));
  target.searchParams.set("feeId", String(state.feeId));
  target.searchParams.set("paymentReturn", "1");
  if(state.channel==="popup")target.searchParams.set("checkoutPopup","1");
  return state.channel === "app"
    ? "idpsparent://payments/return?" + target.searchParams.toString()
    : target.toString();
}
