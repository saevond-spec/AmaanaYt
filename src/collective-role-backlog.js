'use strict';
const {taskForRole}=require('./bottleneck-role-tasks');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
const ROLE_COUNT=42;
// Local evidence lanes are not permission grants. Keep their external repair
// dependencies and the original worker phase intact.
const LOCAL_EXECUTION_IDS=new Set([1,3,5,6,7,8,13,14,18,19,21,22,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42]);
const states=new Set(['blocked','unsupported','remaining','hold_recorded','risk','unverified','observed','none_reported','no_current_hold']);
const receiptStates=new Set(['scheduler_checked','worker_returned','dispatch_failed','dependency_blocked','read_errors','running']);
const timestamp=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT/.test(v)&&Number.isFinite(Date.parse(v))?new Date(v).toISOString():null;
function safeDispatch(value){
 if(!value||!receiptStates.has(value.state)||!timestamp(value.at))return null;
 const result={state:value.state,at:timestamp(value.at)};
 if(timestamp(value.finishedAt))result.finishedAt=timestamp(value.finishedAt);
 for(const key of ['attempted','assigned','reviewed','verified','mismatch','readErrors','recovered']){
  if(Number.isSafeInteger(value[key])&&value[key]>=0)result[key]=value[key];
 }
 if(value.quotaBlocked===true)result.quotaBlocked=true;
 return result;
}
function classify(role,task,dispatch){
 if(['unsupported','blocked','hold_recorded'].includes(role.state)||dispatch?.state==='dependency_blocked'||dispatch?.quotaBlocked)return 'blocked';
 if(dispatch?.state==='dispatch_failed'||dispatch?.state==='read_errors')return 'retry_existing_worker';
 if(task.phase==='external_dependency')return 'await_dependency';
 if(role.state==='unverified')return 'await_evidence';
 if(role.state==='remaining')return task.phase==='existing_worker_only'?'queued_existing_worker':'investigate';
 return 'monitoring';
}
function reconcileRoleBacklog(previous,report){
 const checkedAt=timestamp(report?.checkedAt);
 if(!checkedAt||!Array.isArray(report?.roles)||report.roles.length!==ROLE_COUNT||
 new Set(report.roles.map(r=>r.id)).size!==ROLE_COUNT||report.roles.some(r=>!Number.isInteger(r.id)||r.id<1||r.id>ROLE_COUNT||!states.has(r.state)))throw Error('Invalid collective backlog assessment');
 if(previous&&previous.channelId!==CHANNEL)throw Error('Collective backlog channel mismatch');
 if(previous&&timestamp(previous.checkedAt)&&Date.parse(previous.checkedAt)>Date.parse(checkedAt))return previous;
 const existing=new Map((previous?.entries||[]).map(e=>[e.id,e]));
 const local=report.localExecution;
 const localEnabled=!!(local&&timestamp(local.at)&&local.additionalExternalApiCalls===0&&local.publication===false&&local.repairVerified===false&&local.results&&typeof local.results==='object');
 const entries=report.roles.map(role=>{
  const old=existing.get(role.id);
  const task=taskForRole(role);
  const incoming=safeDispatch(role.dispatch);
  const lastDispatch=incoming&&(!old?.lastDispatch||Date.parse(incoming.at)>=Date.parse(old.lastDispatch.at))?incoming:old?.lastDispatch||null;
  // Missing evidence must not erase a previously outstanding responsibility.
  const currentState=classify(role,task,incoming);
  const state=role.state==='unverified'&&old&&old.state!=='monitoring'?old.state:currentState;
  const pending=state!=='monitoring';
  const count=role.state==='remaining'||role.state==='none_reported'?Number.isSafeInteger(role.value)&&role.value>=0?role.value:null:null;
  const holdAt=role.state==='hold_recorded'?timestamp(role.value):null;
  const observedAt=timestamp(role.observedAt)||checkedAt;
  const localRegistered=localEnabled&&LOCAL_EXECUTION_IDS.has(role.id)&&([5,14,34,36].includes(role.id)||Object.hasOwn(local.results,role.id));
  const localResult=localRegistered?local.results[role.id]:null;
  const localState=localResult&&['worker_returned','read_errors','dependency_blocked'].includes(localResult.state)?localResult.state:'await_local_execution';
  return {id:role.id,name:role.name,phase:task.phase,dependency:task.dependency,
   state,evidenceState:role.state,firstSeenAt:old?.firstSeenAt||checkedAt,
   pendingSince:pending?(old?.pendingSince||checkedAt):null,checkedAt,observedAt,
   remaining:count===null&&role.state==='unverified'?old?.remaining??null:count,
   retryAfter:holdAt||(role.state==='unverified'?old?.retryAfter||null:null),
   lastDispatch,...(localRegistered?{localExecution:{scope:'local_evidence_only',state:localState,lastReceiptAt:localState==='await_local_execution'?null:lastDispatch?.at||null}}:{}),repairVerified:false};
 });
 const existingWorkerRoleCount=entries.filter(e=>e.phase==='existing_worker_only').length;
 const localExecutionRoleCount=entries.filter(e=>e.localExecution).length;
 const localExecutionObservedCount=entries.filter(e=>e.localExecution?.state==='worker_returned').length;
 return {version:2,channelId:CHANNEL,checkedAt,roleCount:ROLE_COUNT,entries,
  counts:entries.reduce((out,e)=>(out[e.state]=(out[e.state]||0)+1,out),{}),
  pendingRoleCount:entries.filter(e=>e.state!=='monitoring').length,
  existingWorkerRoleCount,localExecutionRoleCount,localExecutionObservedCount,
  executableRoleCount:entries.filter(e=>e.phase==='existing_worker_only'||e.localExecution).length,
  completedRepairCount:0};
}
module.exports={CHANNEL,ROLE_COUNT,reconcileRoleBacklog};
