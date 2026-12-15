import assert from "node:assert/strict";
import { test } from "node:test";
import { attendanceReminderCopy, dueScheduledReminders, manualReminderSlots, scheduledReminderSlots } from "../lib/attendanceReminderSchedule";

const date = "2026-12-15";
const ist = (time: string) => new Date(`${date}T${time}+05:30`);

test("both IST sessions generate open, 30-minute warning, and close events", () => {
  const events = scheduledReminderSlots(date);
  assert.deepEqual(events.map(event => [event.period, event.kind, event.dueAt.toISOString()]), [
    ["AM", "OPEN", ist("08:30:00").toISOString()],
    ["AM", "REMINDER", ist("10:00:00").toISOString()],
    ["AM", "CLOSED", ist("10:30:00").toISOString()],
    ["PM", "OPEN", ist("13:00:00").toISOString()],
    ["PM", "REMINDER", ist("14:00:00").toISOString()],
    ["PM", "CLOSED", ist("14:30:00").toISOString()],
  ]);
  assert.equal(new Set(events.map(event => event.id)).size, 6);
  assert.match(attendanceReminderCopy(events[1]).body, /10:30 AM IST/);
});

test("the scheduler skips stale events and accepts a short restart grace period", () => {
  assert.equal(dueScheduledReminders(ist("08:29:59")).length, 0);
  assert.equal(dueScheduledReminders(ist("08:34:59")).length, 1);
  assert.equal(dueScheduledReminders(ist("08:35:00")).length, 0);
  assert.equal(dueScheduledReminders(ist("14:00:00"), "1,2,3").length, 1);
  assert.equal(dueScheduledReminders(ist("14:00:00"), "0,6").length, 0);
  assert.equal(dueScheduledReminders(ist("14:00:00"), "Saturday").length, 0);
});

test("office reopenings have open/close alerts without a duplicate 30-minute alert", () => {
  const [open, close] = manualReminderSlots("AM", ist("11:00:00"), ist("11:30:00"));
  assert.equal(open.kind, "OPEN");
  assert.equal(close.kind, "CLOSED");
  assert.equal(close.dueAt.toISOString(), ist("11:30:00").toISOString());
  assert.match(attendanceReminderCopy(open).title, /reopened/);
  assert.equal(manualReminderSlots("AM", ist("11:00:00"), ist("11:11:00"))[1].id, close.id);
});
