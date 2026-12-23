import assert from "node:assert/strict";
import { test } from "node:test";

import { cancelHoliday, declareHoliday, holidayReason, registerAllowed } from "../lib/schoolHoliday";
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

test("cancel today restores marking, sends one correction and protects replacement holidays", async () => {
  const date = new Date("2026-12-23T00:00:00Z");
  const now = new Date("2026-12-23T09:15:00+05:30");
  let active: {broadcastId:number;reason:string} | null = {broadcastId:51,reason:"Mistake"};
  const corrections: string[] = [];
  const tx = {
    $executeRaw:async()=>1,
    schoolHoliday:{
      findUnique:async()=>active,
      delete:async({where}:any)=>{
        assert.deepEqual(where,{date,broadcastId:51});
        active=null;
      },
    },
    broadcastNotification:{create:async({data}:any)=>{
      assert.equal(data.targetAudience,"BOTH");
      assert.equal(data.sentById,4);
      return {...data,id:52};
    }},
    notice:{create:async({data}:any)=>corrections.push(data.message)},
  };
  const db = {$transaction:async(fn:any)=>fn(tx)} as any;
  const cancel=()=>cancelHoliday(date,51,4,db,now);
  assert.equal(await registerAllowed(tx as any,date),false);
  const result=await cancel();
  assert.ok("broadcast" in result);
  assert.equal(await registerAllowed(tx as any,date),true);
  assert.match(corrections[0],/School is open on Wednesday, 23 December 2026/);
  assert.ok("error" in await cancel());
  active={broadcastId:53,reason:"New notice"};
  assert.ok("error" in await cancel());
  assert.equal(active.broadcastId,53);
  assert.equal(corrections.length,1);
});

test("cancellation rejects Sundays, invalid dates and past school days using IST", async () => {
  const db={$transaction:()=>assert.fail("must not write")} as any;
  const now=new Date("2026-12-22T18:30:00Z");
  for (const key of ["2026-12-22","2026-12-27","invalid"]) {
    const result=await cancelHoliday(new Date(key),1,4,db,now);
    assert.ok("error" in result);
  }
});
