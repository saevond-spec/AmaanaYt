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
 assert.equal(first.scheduledRoleCount,2);assert.equal(first.triggerRoleCount,7);assert.equal(first.diagnosticRoleCount,30);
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
 assert.equal(s.triggerRoleCount,7);assert.equal(s.diagnosticRoleCount,30);
});

test('priority planner evaluates all 42 roles without authorizing blocked work',()=>{
 const {rankRoles,evaluateRole,definitions}=require('../src/bottleneck-collective');
 let checked=0;
 for(const value of [undefined,null,0,7,false,true,'error','raw / error']){
  const roles=definitions.map(d=>evaluateRole(d,d[3]?{[d[2]]:{[d[3]]:value}}:{}));
  const ranked=rankRoles(roles);
  assert.equal(ranked.length,42);
  assert.equal(new Set(ranked.map(r=>r.id)).size,42);
  for(const p of ranked){
   const role=roles.find(r=>r.id===p.id);
   if(['blocked','unsupported','hold_recorded'].includes(role.state))assert.notEqual(p.action,'existing_delegate_only');
   if(p.action==='existing_delegate_only')assert.equal(role.state,'remaining');
   checked++;
  }
 }
 assert.equal(checked,336);
});
test('collective assessment coalesces concurrent status reads and refreshes on existing five-minute tick',async()=>{
 let now=Date.parse('2026-12-13T19:00:00Z'),reads=0;const timers=[],logs=[];
 const collective=createBottleneckCollective({
  japanese:{schedule(){},async getState(){reads++;return {status:'error'};}},
  monetization:{schedule(){},async inventoryStatus(){reads++;return {unverified:741};}},
  offline:{status:()=>({})},native:{status:()=>({})},clock:()=>now,
  setTimer:(fn,ms)=>{timers.push({fn,ms});return {unref(){}};},clearTimer(){},
  logger:{info:v=>logs.push(v),warn(){}}
 });
 collective.start();assert.equal(timers.length,2);
 const reports=await Promise.all(Array.from({length:42},()=>collective.status()));
 assert.equal(reads,2);assert.ok(reports.every(r=>r.priorities.length===42));
 now+=300000;timers.find(t=>t.ms===300000).fn();
 await collective.status();await Promise.resolve();
 assert.equal(reads,4);assert.equal(timers.length,2);
 assert.ok(logs.some(v=>JSON.parse(v).event==='amaana_collective_assessment'));
});

test('all role tasks have a unique authority boundary and never claim a completed repair from diagnostic evidence',()=>{
 const {taskForRole,actions}=require('../src/bottleneck-role-tasks');
 const {definitions,evaluateRole}=require('../src/bottleneck-collective');
 assert.equal(Object.keys(actions).length,42);
 let n=0;
 for(const d of definitions)for(const value of [undefined,null,0,7,false,true,'error','raw / error']){
  const role=evaluateRole(d,d[3]?{[d[2]]:{[d[3]]:value}}:{});
  const task=taskForRole(role);
  assert.equal(task.id,role.id);
  assert.ok(task.task&&task.authority&&task.dependency);
  assert.equal(task.repairVerified,false);
  if(['owner','studio_owner','provider'].includes(task.authority))assert.equal(task.phase,'external_dependency');
  if(task.phase==='existing_worker_only')assert.ok(['existing_worker_dispatch','existing_trigger_delegate','existing_subtask_delegate'].includes(role.mode));
  n++;
 }
 assert.equal(n,336);
});
test('four new execution delegates preserve original action results and reject failed asynchronous checks',async()=>{
 const calls=[];
 const collective=createBottleneckCollective({
  japanese:{schedule(){},getState:async()=>({})},monetization:{schedule(){},inventoryStatus:async()=>({})},
  offline:{status:()=>({})},native:{status:()=>({})},
  existingTriggers:{4:async()=>{calls.push(4);return {ready:true};},10:async()=>{calls.push(10);throw Error('test rejection');},16:()=>calls.push(16),20:async()=>{calls.push(20);return true;}},
  localReadback:async()=>({titleMismatches:1,unchecked:1,other:1}),archiveStatus:()=>({throttled:25}),
  setTimer:()=>{throw Error('no new timers');}
 });
 assert.deepEqual(await collective.delegate(4),{ready:true});
 await assert.rejects(collective.delegate(10),/test rejection/);
 collective.delegate(16);assert.equal(await collective.delegate(20),true);
 assert.deepEqual(calls,[4,10,16,20]);
 const report=await collective.status();
 assert.equal(report.tasks.length,42);assert.equal(report.triggerRoleCount,7);
 assert.equal(report.roles.find(r=>r.id===16).value,25);
 assert.equal(report.roles.find(r=>r.id===22).value,1);
 assert.equal(report.roles.find(r=>r.id===23).value,2);
 assert.equal(report.tasks.find(r=>r.id===10).result,'dispatch_failed');
 assert.equal(report.tasks.find(r=>r.id===4).result,'dispatch_recorded');
 assert.equal(report.tasks.find(r=>r.id===1).result,'external_action_required');
 assert.ok(report.tasks.every(r=>r.repairVerified===false));
});

test('each role has a distinct cheerful work persona and honest status language',()=>{
 const {profiles,personalityForRole}=require('../src/bottleneck-personalities');
 const {definitions}=require('../src/bottleneck-collective');
 assert.equal(profiles.length,42);
 assert.equal(new Set(profiles.map(p=>p.nickname)).size,42);
 for(const [id] of definitions){
  const p=personalityForRole({id,state:'unverified'});
  for(const trait of ['cheerful','productive','hardworking','cooperative'])assert.ok(p.traits.includes(trait));
  assert.match(p.update,/not have enough evidence/);
  assert.ok(p.workStyle);
  assert.notEqual(personalityForRole({id,state:'blocked'}).update,p.update);
 }
});
test('collective reports personalities without granting authority or changing task outcomes',async()=>{
 const collective=createBottleneckCollective({
  japanese:{schedule(){},getState:async()=>({status:'error'})},
  monetization:{schedule(){},inventoryStatus:async()=>({regularVideoAction:'studio_required'})},
  offline:{status:()=>({})},native:{status:()=>({publishing:false})}
 });
 const s=await collective.status();
 assert.equal(s.roles.length,42);
 assert.ok(s.roles.every(r=>r.personality.id===r.id));
 assert.equal(s.roles.find(r=>r.id===2).state,'blocked');
 assert.equal(s.tasks.find(t=>t.id===1).result,'external_action_required');
 assert.ok(s.tasks.every(t=>t.repairVerified===false));
});

test('playlist and SEO readback execution receipts are surfaced without another scheduler',async()=>{
 const {createCollectiveSeoTasks}=require('../src/collective-seo-tasks');
 const subtasks=createCollectiveSeoTasks();let calls=0;
 const collective=createBottleneckCollective({
  japanese:{schedule(){},getState:async()=>({})},monetization:{schedule(){},inventoryStatus:async()=>({})},
  offline:{status:()=>({})},native:{status:()=>({})},seo:{collectiveTaskStatus:subtasks.status}
 });
 const result=await subtasks.run(15,async()=>{calls++;return {attempted:3,assigned:2};});
 assert.equal(result.assigned,2);
 await subtasks.run(23,async()=>{calls++;return {reviewed:4,verified:3,readErrors:1};});
 let report=await collective.status();
 assert.equal(calls,2);assert.equal(report.subtaskRoleCount,3);assert.equal(report.diagnosticRoleCount,30);
 assert.equal(report.roles.find(r=>r.id===15).dispatch.assigned,2);
 assert.equal(report.tasks.find(r=>r.id===23).result,'read_errors');
 assert.ok(report.tasks.every(t=>t.repairVerified===false));
 await assert.rejects(subtasks.run(15,async()=>{throw Error('provider failed');}),/provider failed/);
 report=await collective.status();
 assert.equal(report.tasks.find(t=>t.id===15).result,'dispatch_failed');
 assert.equal(calls,2);
});

test('Polish exposes only actual expired lease recovery counts, not a repaired metadata claim',async()=>{
 const {createCollectiveSeoTasks}=require('../src/collective-seo-tasks');
 const subtasks=createCollectiveSeoTasks();let calls=0;
 const collective=createBottleneckCollective({
  japanese:{schedule(){},getState:async()=>({})},monetization:{schedule(){},inventoryStatus:async()=>({})},
  offline:{status:()=>({})},native:{status:()=>({})},seo:{collectiveTaskStatus:subtasks.status}
 });
 await subtasks.run(17,async()=>{calls++;return {recovered:2};});
 const r=await collective.status();
 assert.equal(calls,1);
 assert.equal(r.subtaskRoleCount,3);
 assert.equal(r.roles.find(x=>x.id===17).dispatch.recovered,2);
 assert.equal(r.tasks.find(x=>x.id===17).repairVerified,false);
 await subtasks.run(17,async()=>({recovered:0}));
 assert.equal(subtasks.status()[17].recovered,0);
});

test('Hana is checked at startup and existing cadence without adding a timer',async()=>{
 let runs=0;const timers=[],logs=[];
 const c=createBottleneckCollective({japanese:{schedule(){},getState:async()=>({})},monetization:{schedule(){},inventoryStatus:async()=>({})},offline:{status:()=>({})},native:{status:()=>({})},
 accessibility:{async run(){runs++;return {state:'blocked'};}},setTimer:(fn,ms)=>{timers.push({fn,ms});return {unref(){}};},clearTimer(){},logger:{info:x=>logs.push(x),warn(){}}});
 c.start();c.start();await new Promise(setImmediate);
 assert.equal(timers.length,2);assert.equal(runs,1);
 assert.equal((await c.status()).roles.find(r=>r.id===29).dispatch.state,'dependency_blocked');
 timers.find(t=>t.ms===300000).fn();await new Promise(setImmediate);
 assert.equal(runs,2);assert.equal(logs.filter(x=>JSON.parse(x).event==='amaana_hana_execution_receipt').length,2);
 c.stop();
});

test('Shorts handoffs share private candidates, quota and unresolved receipts without asserting publication',()=>{
 const {shortsHandoffs}=require('../src/bottleneck-collective');
 const stamp=Date.parse('2026-12-15T04:25:00Z');
 const off={checkedAt:'2026-12-15T04:24:00Z',privateReview:{total:2451,reviewed:400,shortDurationCandidates:71,longSourceCandidates:326,publication:false},uploadReconciliation:{reviewed:7},quotaBlockedUntil:'2026-12-15T08:01:00Z'};
 const h=shortsHandoffs(off,{ready:true},stamp);
 assert.equal(h.privateReview.reviewed,400);
 assert.equal(h.privateReview.sourceMediaVerified,false);
 assert.equal(h.links.find(x=>x.from===5).state,'metadata_candidates_only');
 assert.equal(h.links.find(x=>x.from===6).state,'unresolved_uploads');
 assert.equal(h.links.find(x=>x.from===19).state,'hold');
 assert.equal(h.links.find(x=>x.from===3).state,'await_verified_publication');
 assert.equal(h.publication,false);assert.equal(h.additionalExternalApiCalls,0);
 const stale=shortsHandoffs(off,{ready:true},stamp+900001);
 assert.equal(stale.privateReview,null);assert.equal(stale.links.find(x=>x.from===19).state,'unverified');
 assert.equal(evaluateRole(definitions[11],{offline:off,queue:{seoRunnable:10}},stamp+900001).state,'unverified');
});
test('newer real SEO subtask receipt takes precedence over cached assessment dispatch',async()=>{
 let t=Date.parse('2026-12-15T04:25:00Z');
 const {createCollectiveSeoTasks}=require('../src/collective-seo-tasks');
 const subtasks=createCollectiveSeoTasks({now:()=>t});
 const c=createBottleneckCollective({japanese:{schedule(){},getState:async()=>({})},
 monetization:{schedule(){},inventoryStatus:async()=>({})},offline:{status:()=>({})},native:{status:()=>({})},seo:{collectiveTaskStatus:subtasks.status},clock:()=>t,logger:{info(){},warn(){}}});
 await c.status();await subtasks.run(15,async()=>({assigned:2}));
 assert.equal((await c.status()).roles.find(r=>r.id===15).dispatch.assigned,2);
 t+=1000;await assert.rejects(subtasks.run(15,async()=>{throw Error('fixture');}));
 assert.equal((await c.status()).roles.find(r=>r.id===15).dispatch.state,'dispatch_failed');
});

test('Lens reads bounded owned public and private candidates without inventing moments',async()=>{
 const {ownedMomentCandidates,momentCandidateCounts}=require('../src/bottleneck-collective');
 const row=(videoId,visibility,moments,highlights,hasAnalysis)=>({videoId,visibility,moments,highlights,hasAnalysis});
 const rows=[row('abcdefghijk','public',2,1,true),row('bcdefghijkl','private',3,2,true),
 row('cdefghijklm','private',0,0,false),row('defghijklmn','unlisted',3,2,true),
 row('efghijklmno','private',4,3,false),row('bad','public',3,2,true),
 row('abcdefghijk','public',2,1,true)];
 let reads=0;
 const groups=await ownedMomentCandidates({query:async(sql,args)=>{
  reads++;assert.deepEqual(args,['UC8C-RJ78JgAYHcNzptz2r7w']);
  assert.match(sql,/VALUES \('public'\),\('private'\)/);assert.match(sql,/privacyStatus'=v.visibility/);
  assert.match(sql,/channelId'=\$1/);assert.match(sql,/LEFT JOIN amaana_video_analysis/);assert.match(sql,/LIMIT 10/);
  return {rows};
 }});
 assert.equal(reads,1);assert.equal(groups.public.length,1);assert.equal(groups.private.length,2);
 assert.equal(groups.private[1].evidence,'catalog_only');
 assert.ok([...groups.public,...groups.private].every(r=>!r.sourceMediaVerified&&!r.clipTimestampsVerified));
 assert.deepEqual(momentCandidateCounts(groups.private),{candidates:2,cachedAdvisoryCandidates:1,catalogOnlyCandidates:1,candidatesWithApproximateMoments:1,candidatesWithGameplayHighlights:1,approximateGameplayHighlightCount:2});
});
test('Lens candidate caps are per visibility and duplicate IDs are not counted twice',async()=>{
 const {ownedMomentCandidates}=require('../src/bottleneck-collective');
 const rows=['public','private'].flatMap((visibility,j)=>Array.from({length:25},(_,i)=>({
 videoId:String(j*100+i).padStart(11,'0'),visibility,moments:0,highlights:0,hasAnalysis:false
 })));
 const groups=await ownedMomentCandidates({query:async()=>({rows})});
 assert.equal(groups.public.length,10);assert.equal(groups.private.length,10);
});

test('Lens returns actual cached advisory ranges, rejects invalid ranges, never accepts unverified moments',async()=>{
 const {ownedMomentCandidates,advisoryHighlightRanges}=require('../src/bottleneck-collective');
 const h={startSeconds:83,endSeconds:103,type:'funny',evidence:'Unexpected fall',hook:'Clutch',payoff:'Fall',approximate:true,mediaVerified:false};
 const bad=[{...h,endSeconds:82},{...h,startSeconds:-1},{...h,approximate:false},{...h,mediaVerified:true},{...h,startSeconds:'83'},{...h,evidence:''}];
 assert.deepEqual(advisoryHighlightRanges('bad',[h]),[]);
 assert.deepEqual(advisoryHighlightRanges('abcdefghijk',bad),[]);
 const groups=await ownedMomentCandidates({query:async(sql)=>{
  assert.match(sql,/AS "highlightRanges"/);
  return {rows:[{videoId:'abcdefghijk',visibility:'public',moments:1,highlights:8,hasAnalysis:true,highlightRanges:[h,h,...bad]},
  {videoId:'bcdefghijkl',visibility:'private',moments:1,highlights:1,hasAnalysis:true,highlightRanges:[h]}]};
 }});
 assert.equal(groups.public[0].advisoryRanges.length,1);
 assert.equal(groups.public[0].advisoryRanges[0].url,'https://www.youtube.com/watch?v=abcdefghijk&t=83s');
 assert.equal(groups.public[0].advisoryRanges[0].endSeconds,103);
 assert.equal(groups.public[0].advisoryRanges[0].accepted,false);
 assert.equal(groups.public[0].acceptedCandidates,0);
 assert.equal(groups.private[0].acceptedCandidates,0);
 assert.equal(groups.private[0].advisoryRanges[0].mediaVerified,false);
});

test('Lens priority admission is bounded and never jumps an existing waiter',()=>{
 const {lensAdmission}=require('../src/bottleneck-collective');
 const args={startup:false,known:true,totalCount:3,idleCount:0,waitingCount:0,pressureSamples:3,due:true,connectAvailable:true,connectionTimeoutMillis:10000};
 assert.equal(lensAdmission(args),'priority');
 for(const change of [{startup:true},{known:false},{waitingCount:1},{pressureSamples:2},{due:false},{connectAvailable:false},{connectionTimeoutMillis:0},{connectionTimeoutMillis:20000}])assert.equal(lensAdmission({...args,...change}),'deferred');
 assert.equal(lensAdmission({...args,idleCount:1}),'normal');
});
test('Lens priority query is read only, time limited and always releases its connection',async()=>{
 const {boundedLensRead}=require('../src/bottleneck-collective');
 for(const failed of [false,true]){
  const calls=[];let releases=0;
  const client={query:async(sql)=>{calls.push(sql);if(sql.startsWith('SELECT q.')){if(failed)throw Error('timeout');return {rows:[]};}return {rows:[]};},release:()=>{releases++;}};
  const promise=boundedLensRead({connect:async()=>client});
  if(failed)await assert.rejects(promise,/timeout/);else assert.deepEqual(await promise,{public:[],private:[]});
  assert.equal(calls[0],'BEGIN READ ONLY');
  assert.equal(calls[1],"SET LOCAL statement_timeout = '3000ms'");
  assert.equal(calls.at(-1),failed?'ROLLBACK':'COMMIT');
  assert.equal(releases,1);
 }
});

test('simulated Lens production cycle tolerates early ticks, retrieves ranges, and blocks unverified Shorts',async()=>{
 const base=Date.parse('2026-12-20T12:00:00Z');let now=base,reads=0,releases=0,backlogWrites=0;
 const logs=[];
 const h={startSeconds:83,endSeconds:103,type:'funny',evidence:'fixture event',hook:'fixture setup',payoff:'fixture payoff',approximate:true,mediaVerified:false};
 const publicId='abcdefghijk',privateId='ZYXWVUTSRQP';
 const client={query:async(sql)=>{
  if(sql.startsWith('SELECT q.')){reads++;return {rows:[
   {videoId:publicId,visibility:'public',moments:1,highlights:1,hasAnalysis:true,highlightRanges:[h]},
   {videoId:privateId,visibility:'private',moments:1,highlights:1,hasAnalysis:true,highlightRanges:[h]}]};}
  return {rows:[]};
 },release:()=>{releases++;}};
 const pool={totalCount:3,idleCount:0,waitingCount:0,options:{connectionTimeoutMillis:10000},query:async()=>{throw Error('unbounded query not allowed');},connect:async()=>client};
 const c=createBottleneckCollective({
  japanese:{schedule(){},getState:async()=>({})},
  monetization:{schedule(){},inventoryStatus:async()=>({})},
  offline:{status:()=>({checkedAt:new Date(now).toISOString(),quotaBlockedUntil:null})},
  native:{status:()=>({ready:true,publishing:false})},
  clock:()=>now,logger:{info:x=>logs.push(x),warn(){}},
  backlogStore:{pool,saveCollectiveRoleBacklog:async()=>{backlogWrites++;return {roleCount:42,pendingRoleCount:42,executableRoleCount:42,counts:{},completedRepairCount:0};}}
 });
 await c.refreshBacklog();assert.equal(reads,0);
 now+=299950;await c.refreshBacklog();assert.equal(reads,0);
 now+=299950;const report=await c.refreshBacklog();
 assert.equal(reads,1);assert.equal(releases,1);assert.equal(backlogWrites,2);
 const review=c.ownerMomentReview();
 assert.equal(review.groups.public[0].advisoryRanges[0].url,'https://www.youtube.com/watch?v=abcdefghijk&t=83s');
 assert.equal(review.groups.private[0].videoId,privateId);
 assert.equal(review.acceptedCandidates,0);assert.equal(review.automaticPublication,false);
 assert.equal(report.localExecution.results[14].acceptedCandidates,0);
 assert.equal(report.localExecution.results[14].publicAdvisoryRanges.length,1);
 assert.equal(report.handoffs.links.find(x=>x.from===21).state,'await_visual_and_source_verification');
 assert.equal(report.handoffs.publication,false);
 assert.ok(!JSON.stringify(logs).includes(privateId));assert.ok(!JSON.stringify(report).includes(privateId));
 now+=1000;await c.refreshBacklog();assert.equal(reads,1);
 now+=299950;await c.refreshBacklog();assert.equal(reads,1);assert.equal(backlogWrites,3);
});
