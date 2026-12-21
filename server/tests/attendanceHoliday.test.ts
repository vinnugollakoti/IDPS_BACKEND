import assert from "node:assert/strict";
import { test } from "node:test";

import { declareHoliday, holidayReason, registerAllowed } from "../lib/schoolHoliday";
import { getAttendanceWindow } from "../lib/attendanceWindowStore";

test("Sunday closes AM and PM even when the office could otherwise reopen", async () => {
  for (const hour of ["09","11","13","16"]) {
    const state = await getAttendanceWindow(new Date("2026-12-20T"+hour+":00:00+05:30"));
    assert.equal(state.session,null);
    assert.deepEqual(state.canOpen,[]);
    assert.equal("holiday" in state && state.holiday,"Sunday");
  }
});

test("holiday publication protects existing registers, sends once and blocks marking", async () => {
  const date = new Date("2026-12-21");
  let started = true;
  const holidays:any[] = [];
  const messages:any[] = [];
  const tx = {
    $executeRaw:async()=>1,
    attendanceSession:{findFirst:async()=>started?{id:1}:null},
    schoolHoliday:{findUnique:async()=>holidays[0],create:async({data}:any)=>holidays.push(data)},
    broadcastNotification:{create:async({data}:any)=>{messages.push(data);return {id:1};}},
    notice:{create:async({data}:any)=>assert.equal(data.message,messages[0].body)},
  };
  const db = {$transaction: async (fn:any)=>fn(tx)} as any;
  const publish = (reason:string)=>declareHoliday(date,reason,1,db);
  assert.equal(await holidayReason(date,tx as any),null);
  assert.match(await publish("Winter break") || "", /already started/);
  assert.equal(messages.length,0);
  started=false;
  assert.equal(await publish("Winter break"),null);
  assert.match(await publish("Duplicate") || "", /already a holiday/);
  assert.equal(await registerAllowed(tx as any,date),false);
  assert.equal(messages.length,1);
  assert.equal(messages[0].targetAudience,"BOTH");
  assert.match(messages[0].body,/Winter break/);
  assert.match(messages[0].body,/21 December 2026/);
});
