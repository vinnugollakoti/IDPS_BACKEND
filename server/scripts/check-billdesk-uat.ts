import "dotenv/config";
import { isIP } from "node:net";
import { gatewayRequest, GatewayError, keys, identifier, istDate, returnUrl, additionalInfo, checkoutAcceptHeader } from "../lib/billdeskGateway";

// Run from the actual API server so the request uses its outbound IP.
// Creates a ₹1 UAT order without opening checkout or changing the fee ledger.
async function check() {
  const orderid = identifier();
  const ip = process.argv[2];
  if (!ip || !isIP(ip)) throw new Error("Provide the test device IP address");
  try {
    const result = await gatewayRequest("orders/create", {
      mercid: keys().merchant, orderid, amount: "1.00", currency: "356",
      ru: returnUrl, additional_info: additionalInfo("SchoolFees", "NA", "internet"), itemcode: "DIRECT",
      order_date: istDate(new Date()),
      device: { init_channel: "internet", ip,
        user_agent: "Mozilla/5.0 IDPS UAT integration check",
        accept_header: checkoutAcceptHeader },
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
