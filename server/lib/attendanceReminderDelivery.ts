import { expoBatches } from "./expoBatches";
import webpush, { type PushSubscription } from "web-push";
import prisma from "../prisma/client";
import { attendanceReminderCopy, type ReminderEvent } from "./attendanceReminderSchedule";

const webConcurrency = 10;
const tokenPattern = /^(ExpoPushToken|ExponentPushToken)\[[A-Za-z0-9_-]+\]$/;

function browserSubscription(raw: string): PushSubscription {
  const subscription = JSON.parse(raw) as PushSubscription;
  const endpoint = new URL(subscription.endpoint);
  const hostname = endpoint.hostname;
  const allowed = hostname === "fcm.googleapis.com" || hostname === "web.push.apple.com" ||
    hostname.endsWith(".push.apple.com") || hostname.endsWith(".push.services.mozilla.com") ||
    hostname.endsWith(".notify.windows.com");
  if (!allowed || endpoint.protocol !== "https:" || endpoint.port || endpoint.username || endpoint.password || !subscription.keys?.auth || !subscription.keys?.p256dh) {
    throw new Error("Unsupported Web Push endpoint");
  }
  return subscription;
}

export async function sendAttendanceReminder(event: ReminderEvent) {
  const { title, body } = attendanceReminderCopy(event);
  const payload = { id: event.id, title, body, type: "attendance-reminder", period: event.period, stage: event.kind, url: "/" };
  const tokens = await prisma.pushToken.findMany({
    where: { user: { role: { in: ["TEACHER", "DIRECTOR", "PRINCIPAL", "RECEPTIONIST"] } } },
    select: { token: true, platform: true, user: { select: { role: true } } },
  });
  return dispatch(tokens, payload, event.validUntil);
}

export async function sendHolidayNotice(id: number, title: string, body: string) {
  const tokens = await prisma.pushToken.findMany({ select: { token: true, platform: true, user: { select: { role: true } } } });
  return dispatch(tokens, { id, title, body, type: "holiday", url: "/?noticeId=" + id }, new Date(Date.now()+86400000));
}

export async function dispatch(tokens: {token:string; platform:string | null; user:{role:string}}[], payload: {title:string;body:string;[key:string]:unknown}, validUntil: Date) {
  const { title, body } = payload;
  const ttl = () => Math.max(0, Math.floor((+validUntil - Date.now()) / 1000));
  let accepted = 0;
  let failed = 0;
  const expo = tokens.filter(item => item.platform !== "web");
  for (const group of expoBatches(expo)) {
    const eligible = group.filter(item => tokenPattern.test(item.token));
    failed += group.length - eligible.length;
    if (!eligible.length) continue;
    const ttlSeconds = ttl();
    if (!ttlSeconds) { failed += eligible.length; continue; }
    try {
      const response = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST", headers: {
          "Content-Type": "application/json",
          ...(process.env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` } : {}),
        },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify(eligible.map(({ token }) => ({
          to: token, title, body, sound: "default", channelId: "default", priority: "high", ttl: ttlSeconds, data: payload,
        }))),
      });
      const result = response.ok ? await response.json() as { data?: { status?: string }[] } : null;
      const delivered = Array.isArray(result?.data) ? result.data.slice(0, eligible.length).filter(ticket => ticket.status === "ok").length : 0;
      accepted += delivered;
      failed += eligible.length - delivered;
    } catch { failed += eligible.length; }
  }

  const web = tokens.filter(item => item.platform === "web");
  const { WEB_PUSH_VAPID_PUBLIC_KEY: publicKey, WEB_PUSH_VAPID_PRIVATE_KEY: privateKey } = process.env;
  if (!publicKey || !privateKey) return { accepted, failed: failed + web.length };
  for (let start = 0; start < web.length; start += webConcurrency) {
    const results = await Promise.all(web.slice(start, start + webConcurrency).map(async ({ token }) => {
      const seconds = ttl();
      if (!seconds) return false;
      try {
        await webpush.sendNotification(browserSubscription(token), JSON.stringify(payload), {
          TTL: seconds, timeout: 8000, urgency: "high",
          vapidDetails: { subject: process.env.WEB_PUSH_SUBJECT || "mailto:chairman@idps.com", publicKey, privateKey },
        });
        return true;
      } catch { return false; }
    }));
    accepted += results.filter(Boolean).length;
    failed += results.filter(ok => !ok).length;
  }
  return { accepted, failed };
}
