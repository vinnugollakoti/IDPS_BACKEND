import { attendanceDay, schoolDate } from "./attendanceCutoff";
import prisma from "../prisma/client";
import type { Prisma } from "../generated/prisma/client";
import { sendHolidayNotice } from "./attendanceReminderDelivery";

export async function holidayReason(date: Date, db: Pick<typeof prisma,"schoolHoliday"> = prisma) {
  if (date.getUTCDay() === 0) return "Sunday";
  return (await db.schoolHoliday.findUnique({where:{date},select:{reason:true}}))?.reason ?? null;
}

// Serialize the first register write against a closure, not against other scans.
export async function registerAllowed(tx: Prisma.TransactionClient, date: Date) {
  const day = Math.floor(+date / 86400000);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(8721, ${day}::int)`;
  return !(await holidayReason(date,tx));
}

function announcement(date: Date, reason: string) {
  const label = date.toLocaleDateString("en-IN",{weekday:"long",day:"numeric",month:"long",year:"numeric",timeZone:"UTC"});
  return { title: "School holiday · " + label, body: "School will be closed on " + label + ". " + reason + " — No attendance is required." };
}

export async function declareHoliday(date: Date, reason: string, createdById: number, db: Pick<typeof prisma,"$transaction"> = prisma) {
  return db.$transaction(async tx => {
    const day = Math.floor(+date / 86400000);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(8721, ${day}::int)`;
    if (await holidayReason(date,tx)) return "This date is already a holiday.";
    if (await tx.attendanceSession.findFirst({where:{date},select:{id:true}}))
      return "Attendance has already started. The register was not changed.";
    const {title,body} = announcement(date,reason);
    const broadcast = await tx.broadcastNotification.create({data:{title,body,targetAudience:"BOTH",sentById:createdById}});
    await tx.notice.create({data:{title,message:body}});
    await tx.schoolHoliday.create({data:{date,reason,createdById,broadcastId:broadcast.id}});
    return null;
  }, {isolationLevel:"ReadCommitted"});
}

// The broadcast ID identifies this particular declaration, even if a date is
// cancelled and published again while someone else has the calendar open.
export async function cancelHoliday(date: Date, broadcastId: number, actor: number,
  db: Pick<typeof prisma, "$transaction"> = prisma, now = new Date()) {
  if (!Number.isFinite(+date) || date.getUTCDay() === 0 || date < attendanceDay(schoolDate(now)))
    return { error: "Only today’s or upcoming declared holidays can be cancelled." } as const;
  return db.$transaction(async tx => {
    const day = Math.floor(+date / 86400000);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(8721, ${day}::int)`;
    const holiday = await tx.schoolHoliday.findUnique({where:{date}});
    if (!holiday || holiday.broadcastId !== broadcastId)
      return { error: "This holiday has changed or already been cancelled. Refresh the calendar." } as const;

    await tx.schoolHoliday.delete({where:{date, broadcastId}});
    const label = date.toLocaleDateString("en-IN", {weekday:"long",day:"numeric",month:"long",year:"numeric",timeZone:"UTC"});
    const title = "Holiday cancelled · " + label;
    const body = "School is open on " + label + ". Please disregard the earlier holiday notice. Normal attendance hours apply.";
    const broadcast = await tx.broadcastNotification.create({data:{title,body,targetAudience:"BOTH",sentById:actor}});
    await tx.notice.create({data:{title,message:body}});
    return {broadcast, reason:holiday.reason};
  }, {isolationLevel:"ReadCommitted"});
}

export function sendHolidayCorrection({id, title, body}: {id:number;title:string;body:string}) {
  void sendHolidayNotice(id,title,body)
    .then(result => console.info("[holiday correction]", {broadcastId:id,...result}))
    .catch(error => console.error("[holiday correction failed]", {broadcastId:id,code:error?.code}));
}

export async function dispatchHolidays() {
  const pending = await prisma.schoolHoliday.findMany({where:{claimedAt:null},take:10});
  for (const {date,reason,broadcastId} of pending) {
    const {count} = await prisma.schoolHoliday.updateMany({where:{date,broadcastId,claimedAt:null},data:{claimedAt:new Date()}});
    if (!count) continue;
    const {title,body} = announcement(date,reason);
    const result = await sendHolidayNotice(broadcastId,title,body);
    await prisma.schoolHoliday.updateMany({where:{date,broadcastId},data:result});
    console.info("[holiday dispatch]", {broadcastId,...result});
  }
}

export function startHolidayDispatch() {
  void dispatchHolidays().catch(error=>console.error("[holiday dispatch failed]",error?.code));
}
