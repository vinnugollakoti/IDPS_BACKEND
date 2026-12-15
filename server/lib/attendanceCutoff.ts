const DAY_MS = 86_400_000;
const indiaOffsetMs = 330 * 60_000;
export type AttendancePeriod = "AM" | "PM";
export type AttendanceOverride = { period: AttendancePeriod; openedAt: Date; expiresAt: Date; closedAt: Date | null };

// Attendance dates are stored as UTC midnight labels for Indian school days.
export const schoolDate = (instant = new Date()) =>
  new Date(instant.getTime() + indiaOffsetMs).toISOString().slice(0, 10);

export const attendanceDay = (key: string) => {
  const result = new Date(`${key}T00:00:00.000Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(key) && Number.isFinite(+result) && result.toISOString().slice(0, 10) === key
    ? result : new Date(NaN);
};

export const attendanceWindows = (key: string) => ({
  morningOpensAt: new Date(`${key}T08:30:00+05:30`),
  morningClosesAt: new Date(`${key}T10:30:00+05:30`),
  afternoonOpensAt: new Date(`${key}T13:00:00+05:30`),
  afternoonClosesAt: new Date(`${key}T14:30:00+05:30`),
});
export const morningCutoff = (key: string) => attendanceWindows(key).morningClosesAt;
export const morningClosed = (now = new Date()) => now >= morningCutoff(schoolDate(now));

export const nextMorningCutoff = (now = new Date()) => {
  const cutoff = +morningCutoff(schoolDate(now));
  return new Date(cutoff > +now ? cutoff : cutoff + DAY_MS);
};

export function attendanceSessionAt(now: Date): AttendancePeriod | null {
  if (!Number.isFinite(+now)) return null;
  const {morningOpensAt, morningClosesAt, afternoonOpensAt, afternoonClosesAt} = attendanceWindows(schoolDate(now));
  if (now >= morningOpensAt && now < morningClosesAt) return "AM";
  if (now >= afternoonOpensAt && now < afternoonClosesAt) return "PM";
  return null;
}

export function effectiveAttendance(now: Date, override?: AttendanceOverride | null) {
  const date = schoolDate(now);
  const scheduled = attendanceSessionAt(now);
  const times = attendanceWindows(date);
  if (scheduled) return {
    date, session: scheduled, source: "scheduled" as const, opensAt: scheduled === "AM" ? times.morningOpensAt : times.afternoonOpensAt,
    closesAt: scheduled === "AM" ? times.morningClosesAt : times.afternoonClosesAt, canOpen: [] as AttendancePeriod[], serverNow: now,
  };
  if (override && !override.closedAt && now >= override.openedAt && now < override.expiresAt) return {
    date, session: override.period, source: "manual" as const, opensAt: override.openedAt,
    closesAt: override.expiresAt, canOpen: [] as AttendancePeriod[], serverNow: now,
  };
  const canOpen: AttendancePeriod[] = [];
  if (now >= times.morningClosesAt) canOpen.push("AM");
  if (now >= times.afternoonClosesAt) canOpen.push("PM");
  return { date, session: null, source: null, opensAt: null, closesAt: null, canOpen, serverNow: now };
}

export function overrideExpiry(now: Date) {
  const date = schoolDate(now);
  const times = attendanceWindows(date);
  const midnight = +new Date(`${date}T00:00:00+05:30`) + DAY_MS;
  const nextStart = [times.morningOpensAt, times.afternoonOpensAt].find(start => start > now);
  return new Date(Math.min(+now + 30 * 60_000, nextStart ? +nextStart : midnight));
}

export const scanFitsWindow = (scannedAt: Date, window: ReturnType<typeof effectiveAttendance>) =>
  Boolean(window.opensAt && window.closesAt && scannedAt >= window.opensAt && scannedAt <= window.serverNow && scannedAt < window.closesAt);

export const scanMatchesSession = (scannedAt: Date, receivedAt: Date, session: AttendancePeriod) =>
  attendanceSessionAt(scannedAt) === session && schoolDate(scannedAt) === schoolDate(receivedAt);

export const morningWindowMessage = "Mark morning presence from 8:30 to 10:30 AM IST.";
export const afternoonWindowMessage = "Mark afternoon presence from 1:00 to 2:30 PM IST.";
export const scanWindowsMessage = "Scans must be taken and synced during the same open attendance window. If attendance was reopened, scan again or use the roster.";

export function dailyAttendance(morning: "PRESENT" | "ABSENT", afternoon: "PRESENT" | "ABSENT" | null) {
  const pm = afternoon ?? morning;
  return morning === pm ? morning : "HALF_DAY";
}
