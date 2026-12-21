import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAttendanceScans, ensureRegister } from "../lib/attendanceMarks";

test("simultaneous first scans use the same register", async () => {
  const date = new Date("2026-12-21T00:00:00Z");
  const db = {attendanceSession: {
    async createMany(args: any) { assert.equal(args.skipDuplicates, true); },
    async findUniqueOrThrow(args: any) {
      assert.deepEqual(args.where.classId_date, {classId: 17, date});
      return {id: 22};
    }
  }};
  const sessions = await Promise.all([1,2].map(id => ensureRegister(db as any, 17, date, id)));
  assert.deepEqual(sessions, [{id:22}, {id:22}]);
});

test("AM requires persisted presence and never clears PM departures", async () => {
  const db = {attendance: {
    async createMany() {},
    async updateMany(args: any) { assert.deepEqual(args.data, {status: "PRESENT"}); },
    async findMany(args: any) {
      assert.equal(args.where.sessionId, 10);
      assert.equal(args.where.status, "PRESENT");
      return [{studentId:1}];
    }
  }};
  assert.deepEqual(await applyAttendanceScans(db as any, 10, [1], "AM"), new Set([1]));
  await assert.rejects(applyAttendanceScans(db as any, 10, [1,2], "AM"), /could not be verified/);
});

test("PM retries cannot reverse an explicit departure", async () => {
  const db = {attendance: {
    async createMany(args: any) { assert.equal(args.skipDuplicates, true); },
    async updateMany(args: any) { assert.equal(args.where.afternoonStatus, null); },
    async findMany(args: any) {
      assert.equal(args.where.afternoonStatus, "PRESENT");
      return [{studentId:2}];
    }
  }};
  assert.deepEqual(await applyAttendanceScans(db as any, 10, [1,2], "PM"), new Set([2]));
});
