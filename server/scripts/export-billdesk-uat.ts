import "dotenv/config";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import db from "../prisma/client";
import { keys, readArchive, verifiedText } from "../lib/billdeskGateway";

// Server-side only. Never put these records in logs, web responses or git.
async function collect(orderId: string, expected: "0300" | "0399") {
  if (!/^[a-f0-9]{32}$/.test(orderId)) throw new Error("Invalid merchant order ID");
  const order = await db.billDeskUatOrder.findUnique({where:{id:orderId}});
  if (!order || order.merchantId !== keys().merchant || order.authStatus !== expected ||
    !order.transactionId || !order.transactionDate ||
    (expected === "0300" ? !order.webhookConfirmedAt || order.status !== "SUCCESS" : order.status !== "FAILED"))
    throw new Error("Order has no matching final outcome");
  const entries = await db.billDeskExchange.findMany({where:{orderId},orderBy:{createdAt:"desc"}});
  const records = new Map<string,string>();
  for (const entry of entries) {
    const {source, responseBody} = entry;
    if (!responseBody || records.has(source) || !["orders/create","transactions/get","webhook","return"].includes(source)) continue;
    if (entry.httpStatus !== null && (entry.httpStatus < 200 || entry.httpStatus >= 300)) continue;
    const callback = source === "webhook" || source === "return";
    const encoded = await readArchive(responseBody);
    const decoded = await verifiedText(encoded, callback);
    const response = JSON.parse(decoded);
    if (response.orderid !== orderId || response.mercid !== order.merchantId) continue;
    if (source !== "orders/create" && (response.auth_status !== expected || response.transactionid !== order.transactionId)) continue;
    const parts = [source];
    if (!callback) {
      if (!entry.requestBody || !entry.requestTime) continue;
      const rawRequest = await readArchive(entry.requestBody);
      const plaintext = await verifiedText(rawRequest);
      const request = JSON.parse(plaintext);
      if (request.orderid !== orderId || request.mercid !== order.merchantId ||
          (source === "transactions/get" && request.refund_details !== true)) continue;
      parts.push("BD-Traceid: "+entry.id, "BD-Timestamp: "+entry.requestTime,
        "Original encoded request",rawRequest,"Decoded request",plaintext);
    }
    parts.push("Original encoded response",encoded,"Decoded response",decoded);
    records.set(source,parts.join("\n"));
  }
  const required = ["orders/create","webhook","transactions/get"];
  if (!required.every(name=>records.has(name))) throw new Error("Incomplete signed order, webhook or Retrieve evidence");
  return [...required, "return"].map(name=>records.get(name)).filter(Boolean).join("\n\n");
}

async function main() {
  const [successId, failureId] = process.argv.slice(2);
  const success = await collect(successId, "0300");
  const failure = await collect(failureId, "0399");
  const dir = await mkdtemp(join(tmpdir(), "billdesk-uat-"));
  await writeFile(join(dir,"evidence.txt"),"SUCCESS\n"+success+"\n\nFAILURE\n"+failure+"\n",{mode:0o600,flag:"wx"});
  console.log("Private UAT evidence written to",dir);
}

main().catch(() => {
  console.error("Evidence export failed. Supply a successful then a failed UAT order ID with complete matching evidence and the original UAT keys.");
  process.exitCode = 1;
}).finally(()=>db.$disconnect());
