import { createHash } from "node:crypto";
import { Prisma, type Payment } from "../generated/prisma/client";

type Tx = Prisma.TransactionClient;
export function ledgerError(message: string, statusCode = 422) {
  return Object.assign(new Error(message), {statusCode});
}

// The lock covers concurrent retries; the durable key covers a lost HTTP response.
export async function staffWrite<T extends {id: number}>(
  tx: Tx, actor: number, operation: "fee" | "payment", requestId: unknown, payload: unknown,
  write: () => Promise<T>, read: (id: number) => Promise<T | null>,
) {
  // Older installed builds have no command ID. Never deduplicate by amount alone.
  if (requestId === undefined) return {record: await write(), replay: false};
  if (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{16,100}$/.test(requestId))
    throw ledgerError("Invalid request ID.", 400);
  const key = [actor, operation, requestId].join(":");
  const fingerprint = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  const prior = await tx.feeWrite.findUnique({where: {key}});
  if (prior) {
    if (prior.fingerprint !== fingerprint) throw ledgerError("This submission was already used. Refresh the fee ledger.", 409);
    const record = await read(prior.entityId);
    if (!record) throw ledgerError("The original record is no longer available.", 409);
    return {record, replay: true};
  }
  const record = await write();
  await tx.feeWrite.create({data: {key, fingerprint, entityId: record.id}});
  return {record, replay: false};
}

// Call with the Fee row locked, including on pending -> success transitions.
export async function checkBalance(tx: Tx, feeId: number, amount: number, exclude?: number) {
  const fee = await tx.fee.findUnique({where:{id: feeId}});
  if (!fee) throw ledgerError("Fee record not found.", 404);
  const paid = await tx.payment.aggregate({
    where: {feeId, status:"SUCCESS", ...(exclude ? {id:{not:exclude}} : {})}, _sum:{amount:true},
  });
  const remaining = fee.total.minus(paid._sum.amount ?? 0);
  if (remaining.lt(amount)) throw ledgerError("Payment exceeds the remaining balance of ₹" +
    Prisma.Decimal.max(0, remaining).toFixed(2) + ".");
  return {fee, due: remaining.minus(amount).toFixed(2)};
}

// A correction issues a new revision; it never overwrites a previously issued receipt.
export async function issueReceipt(tx: Tx, payment: Payment, legacy = false) {
  if (payment.status !== "SUCCESS") return;
  const {fee, due} = legacy
    ? {fee: await tx.fee.findUniqueOrThrow({where:{id:payment.feeId}}), due:null}
    : await checkBalance(tx, payment.feeId, 0);
  const student = await tx.student.findUniqueOrThrow({where:{id:fee.studentId},
    select:{name:true, admissionno:true, class:{select:{name:true,section:true}}}});
  const last = await tx.feeReceipt.findFirst({where:{paymentId:payment.id}, orderBy:{revision:"desc"}, select:{revision:true}});
  await tx.feeReceipt.create({data:{paymentId:payment.id, revision:(last?.revision ?? 0)+1,
    snapshot: {
      studentName:student.name, admissionNo:student.admissionno,
      className:[student.class?.name,student.class?.section].filter(Boolean).join(" "),
      feeTitle:fee.title || fee.type, academicYear:fee.academicYear, total:fee.total.toFixed(2), due,
      amount:payment.amount.toFixed(2), method:payment.method, date:payment.createdAt.toISOString(),
      verifiedById:payment.verifiedById, notes:payment.screenshot,
    },
  }});
}
