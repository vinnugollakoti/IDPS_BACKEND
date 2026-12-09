import "dotenv/config";
import { gatewayRequest, GatewayError, keys, identifier, istDate, apiOrigin } from "../lib/billdeskGateway";

// Run from the actual API server so the request uses its outbound IP.
// Creates a ₹1 UAT order without opening checkout or changing the fee ledger.
async function check() {
  const orderid = identifier();
  try {
    const result = await gatewayRequest("orders/create", {
      mercid: keys().merchant, orderid, amount: "1.00", currency: "356",
      ru: apiOrigin + "/payments/billdesk/return", itemcode: "DIRECT",
      order_date: istDate(new Date()),
      device: { init_channel: "internet", ip: "13.237.8.21",
        user_agent: "Mozilla/5.0 IDPS UAT integration check",
        accept_header: "text/html,application/json" },
    });
    const ready = result.objectid === "order" && result.orderid === orderid &&
      result.mercid === keys().merchant && result.status === "ACTIVE" &&
      result.links?.some((link: any) => link.rel === "redirect" && link.method === "POST");
    if (!ready) throw new Error("Unexpected order confirmation");
    console.log("BillDesk UAT credentials and order creation verified", { orderid });
  } catch (error) {
    console.error("BillDesk UAT check failed", {
      orderid, message: error instanceof Error ? error.message : "Request failed",
      ...(error instanceof GatewayError ? {status: error.status, category: error.category, code: error.code} : {}),
    });
    process.exitCode = 1;
  }
}
void check();
