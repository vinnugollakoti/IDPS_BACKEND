import assert from "node:assert/strict";
import { test } from "node:test";
import { attendanceDay, attendanceSessionAt, dailyAttendance, effectiveAttendance, morningClosed, nextMorningCutoff, overrideExpiry, scanFitsWindow, scanMatchesSession, schoolDate } from "../lib/attendanceCutoff";

test("10:30 AM IST is an exclusive deadline regardless of the server time zone", () => {
  const before = new Date("2026-12-14T04:59:59.999Z");
  const cutoff = new Date("2026-12-14T05:00:00.000Z");
  assert.equal(morningClosed(before), false);
  assert.equal(scanMatchesSession(before, before, "AM"), true);
  assert.equal(morningClosed(cutoff), true);
  assert.equal(attendanceSessionAt(cutoff), null);
  assert.equal(nextMorningCutoff(before).toISOString(), cutoff.toISOString());
  assert.equal(nextMorningCutoff(cutoff).toISOString(), "2026-12-15T05:00:00.000Z");
});

test("morning scans cannot be backdated, future-dated to another school day, or missing a timestamp", () => {
  const now = new Date("2026-12-14T04:00:00Z");
  assert.equal(schoolDate(new Date("2026-12-13T18:30:00Z")), "2026-12-14");
  assert.equal(scanMatchesSession(new Date("2026-12-13T04:00:00Z"), now, "AM"), false);
  assert.equal(scanMatchesSession(new Date("2026-12-15T04:00:00Z"), now, "AM"), false);
  assert.equal(scanMatchesSession(new Date(NaN), now, "AM"), false);
  assert.equal(Number.isNaN(+attendanceDay("2026-02-31")), true);
});

test("IST windows include opening times and exclude closing times", () => {
  const cases = [
    ["08:29:59", null], ["08:30:00", "AM"], ["10:29:59", "AM"], ["10:30:00", null],
    ["12:59:59", null], ["13:00:00", "PM"], ["14:29:59", "PM"], ["14:30:00", null],
  ] as const;
  for (const [time, session] of cases) assert.equal(attendanceSessionAt(new Date(`2026-12-14T${time}+05:30`)), session, time);
  const amScan = new Date("2026-12-14T09:59:00+05:30");
  assert.equal(scanMatchesSession(amScan, new Date("2026-12-14T13:00:00+05:30"), "PM"), false);
});

test("AM-only and PM-only are half days; a PM-only departure is fully absent", () => {
  assert.equal(dailyAttendance("PRESENT", null), "PRESENT");
  assert.equal(dailyAttendance("PRESENT", "ABSENT"), "HALF_DAY");
  assert.equal(dailyAttendance("ABSENT", "PRESENT"), "HALF_DAY");
  assert.equal(dailyAttendance("ABSENT", "ABSENT"), "ABSENT");
});

test("an office extension is limited to its chosen session and closes early or on expiry", () => {
  const at = (time: string) => new Date(`2026-12-15T${time}+05:30`);
  const override = { period: "AM" as const, openedAt: at("11:00:00"), expiresAt: at("11:30:00"), closedAt: null };
  assert.deepEqual(effectiveAttendance(at("10:59:59"), override).canOpen, ["AM"]);
  const open = effectiveAttendance(at("11:10:00"), override);
  assert.equal(open.session, "AM");
  assert.equal(open.source, "manual");
  assert.equal(scanFitsWindow(at("10:29:00"), open), false);
  assert.equal(scanFitsWindow(at("11:00:00"), open), true);
  assert.equal(scanFitsWindow(at("11:11:00"), open), false);
  assert.equal(effectiveAttendance(at("11:30:00"), override).session, null);
  assert.equal(effectiveAttendance(at("11:12:00"), {...override, closedAt: at("11:11:00")}).session, null);
  assert.equal(effectiveAttendance(at("13:00:00"), override).session, "PM");
  assert.deepEqual(effectiveAttendance(at("14:30:00")).canOpen, ["AM", "PM"]);
  assert.equal(overrideExpiry(at("12:50:00")).toISOString(), at("13:00:00").toISOString());
  assert.equal(overrideExpiry(at("11:00:00")).toISOString(), at("11:30:00").toISOString());
  assert.equal(schoolDate(overrideExpiry(at("23:50:00"))), "2026-12-16");
});
