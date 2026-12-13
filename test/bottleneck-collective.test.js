'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createBottleneckCollective,definitions,evaluateRole}=require('../src/bottleneck-collective');
function fixture(){
 let calls={ja:0,mon:0};let timers=[],cleared=[];
 const collective=createBottleneckCollective({
  japanese:{schedule:(...a)=>{assert.equal(a.length,0);calls.ja++;},getState:async()=>({status:'error',retryAfter:'2026-12-13T20:00:00Z',secret:'not for output'})},
  monetization:{schedule:(...a)=>{assert.equal(a.length,0);calls.mon++;},inventoryStatus:async()=>({regularVideoAction:'studio_required',unverified:741})},
  offline:{status:()=>({checkedAt:'2026-12-13T18:50:00Z',queue:{seoRunnable:1740},uploadReconciliation:{missingTimestampNoMatch:7},millionViewCampaign:{currentLifetimeViews:null},heldReasons:[{reason:'tag_budget',count:2}]})},
  native:{status:()=>({active:false,publishing:false})},
  clock:()=>Date.parse('2026-12-13T19:00:00Z'),
  setTimer:(fn,ms)=>{const t={fn,ms,unref(){}};timers.push(t);return t;},
  clearTimer:t=>cleared.push(t)
 });
 return {collective,calls,timers,cleared};
}
test('collective owns 42 unique findings and does not duplicate original worker cadence',async()=>{
 const {collective,calls,timers,cleared}=fixture();
 collective.start();collective.start();
 assert.equal(timers.length,2);assert.deepEqual(timers.map(t=>t.ms),[900000,300000]);
 const first=await collective.status();
 assert.equal(first.roleCount,42);assert.equal(new Set(first.roles.map(r=>r.name)).size,42);
 assert.equal(first.scheduledRoleCount,2);assert.equal(first.triggerRoleCount,3);assert.equal(first.diagnosticRoleCount,37);
 assert.equal(first.additionalExternalApiCalls,0);
 assert.deepEqual(calls,{ja:0,mon:0});
 timers[0].fn();timers[1].fn();assert.deepEqual(calls,{ja:1,mon:1});
 const second=await collective.status();
 assert.equal(second.roles.find(r=>r.id===2).dispatch.state,'scheduler_checked');
 assert.equal(second.roles.find(r=>r.id===11).dispatch.state,'scheduler_checked');
 collective.stop();assert.equal(cleared.length,2);
});
test('collective records observed holds and does not leak raw provider errors or assert success on missing data',async()=>{
 const {collective}=fixture();const s=await collective.status();const role=id=>s.roles.find(r=>r.id===id);
 assert.equal(role(1).state,'blocked');assert.equal(role(2).state,'blocked');assert.equal(role(3).state,'blocked');
 assert.equal(role(6).value,7);assert.equal(role(9).state,'blocked');assert.equal(role(11).value,741);
 assert.equal(role(12).value,1740);assert.equal(role(18).state,'hold_recorded');assert.equal(role(27).value,2);
 assert.equal(role(35).state,'unverified');assert.equal(role(41).state,'unverified');
 assert.ok(!JSON.stringify(s).includes('not for output'));
 assert.equal(evaluateRole(definitions[1],{localization:{status:'secret / raw error'}}).state,'unverified');
 assert.equal(evaluateRole(definitions[10],{}).state,'unverified');
});

test('existing growth, SEO and offline triggers delegate only their own task and add no timer',async()=>{
 const calls=[];
 const collective=createBottleneckCollective({
  japanese:{schedule(){},getState:async()=>({})},monetization:{schedule(){},inventoryStatus:async()=>({})},
  offline:{status:()=>({}),start:()=>calls.push('offline')},native:{status:()=>({})},
  seo:{schedule:(...args)=>{assert.equal(args.length,0);calls.push('seo');}},shortViewCheck:()=>calls.push('growth'),
  setTimer:()=>{throw Error('trigger must not add a timer');}
 });
 assert.throws(()=>collective.delegate(7),/Unknown collective trigger/);
 collective.delegate(9);collective.delegate(12);collective.delegate(24);
 assert.deepEqual(calls,['growth','seo','offline']);
 const s=await collective.status();for(const id of [9,12,24])assert.equal(s.roles.find(r=>r.id===id).dispatch.state,'scheduler_checked');
 assert.equal(s.triggerRoleCount,3);assert.equal(s.diagnosticRoleCount,37);
});
