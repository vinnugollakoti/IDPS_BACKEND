import "dotenv/config";
import {gatewayRequest,retrievePayload,GatewayError,keys} from "../lib/billdeskGateway";

// Read-only gateway lookup; the exchange is archived, not posted to the ledger.
// Prints transaction diagnostics without card data, credentials or checkout tokens.
async function inspect() {
  const orderid=process.argv[2];
  if(!orderid || !/^[a-zA-Z0-9]{10,35}$/.test(orderid)) {
    throw new Error("Pass the merchant order reference as the first argument.");
  }
  try {
    const result=await gatewayRequest("transactions/get",retrievePayload(keys().merchant, orderid));
    if(result.mercid!==keys().merchant || result.orderid!==orderid)throw new Error("Transaction reference mismatch");
    console.log(JSON.stringify({
      orderId:result.orderid,transactionId:result.transactionid,
      authStatus:result.auth_status,errorCode:result.transaction_error_code,
      errorType:result.transaction_error_type,errorDescription:result.transaction_error_desc,
      amount:result.amount,currency:result.currency,
      transactionDate:result.transaction_date,
      refunds:Array.isArray(result.refundInfo)?result.refundInfo.map((row:any)=>({status:row.refund_status,amount:row.refund_amount})):[]
    },null,2));
  } catch(error) {
    console.error("BillDesk retrieve failed",error instanceof GatewayError?
      {status:error.status,category:error.category,code:error.code}:
      {message:error instanceof Error?error.message:"Unknown error"});
    process.exitCode=1;
  }
}
inspect().catch(error=>{console.error(error.message);process.exitCode=1;});
