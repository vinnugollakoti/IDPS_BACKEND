import { createHash, randomBytes } from "node:crypto";
import prisma from "../prisma/client";

export const sessionDigest = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createParentDeviceSession(userId: number) {
  const token = "pds_" + randomBytes(32).toString("hex");
  await prisma.parentDeviceSession.create({ data: { userId, tokenHash: sessionDigest(token) } });
  return token;
}
