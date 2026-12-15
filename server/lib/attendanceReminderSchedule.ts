import { attendanceWindows, schoolDate, type AttendancePeriod } from "./attendanceCutoff";

const GRACE_MS = 5 * 60_000;
const THIRTY_MINUTES = 30 * 60_000;

export type ReminderEvent = {
  id: string;
  period: AttendancePeriod;
  kind: "OPEN" | "REMINDER" | "CLOSED";
  manual: boolean;
  dueAt: Date;
  validUntil: Date;
  closesAt: Date;
};

export function scheduledReminderSlots(date: string): ReminderEvent[] {
  const { morningOpensAt, morningClosesAt, afternoonOpensAt, afternoonClosesAt } = attendanceWindows(date);
  return ([
    ["AM", morningOpensAt, morningClosesAt],
    ["PM", afternoonOpensAt, afternoonClosesAt],
  ] as const).flatMap(([period, opensAt, closesAt]) => ([
    ["OPEN", opensAt], ["REMINDER", new Date(+closesAt - THIRTY_MINUTES)], ["CLOSED", closesAt],
  ] as const).map(([kind, dueAt]) => ({
    id: `attendance-${date}-${period}-${kind}`, period, kind, manual: false, dueAt, closesAt,
    validUntil: new Date(+dueAt + GRACE_MS),
  })));
}

export function dueScheduledReminders(now: Date, days?: string) {
  const date = schoolDate(now);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const configured = days?.trim() ? days.split(",").map(day => day.trim()) : null;
  if (configured && (configured.some(day => !/^[0-6]$/.test(day)) || !configured.includes(String(weekday)))) return [];
  return scheduledReminderSlots(date).filter(event => event.dueAt <= now && now < event.validUntil);
}

export function manualReminderSlots(period: AttendancePeriod, openedAt: Date, closesAt: Date): ReminderEvent[] {
  return (["OPEN", "CLOSED"] as const).map(kind => {
    const dueAt = kind === "OPEN" ? openedAt : closesAt;
    return {
      id: `attendance-extension-${period}-${openedAt.getTime()}-${kind}`, period, kind, manual: true, dueAt, closesAt,
      validUntil: new Date(kind === "OPEN" ? Math.min(+closesAt, +dueAt + GRACE_MS) : +dueAt + GRACE_MS),
    };
  });
}

export function attendanceReminderCopy(event: ReminderEvent) {
  const session = event.period === "AM" ? "Morning" : "Afternoon";
  const end = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true }).format(event.closesAt).toUpperCase();
  if (event.kind === "CLOSED") return { title: `${session} attendance closed`, body: "Attendance is now closed. Thank you for recording your class attendance." };
  if (event.kind === "REMINDER") return { title: `${session} attendance closes soon`, body: `Attendance closes at ${end} IST. Please finish marking your class attendance before then.` };
  return { title: `${session} attendance ${event.manual ? "reopened" : "is open"}`, body: `Please mark your class attendance by ${end} IST.` };
}
