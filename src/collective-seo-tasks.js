'use strict';
// Existing SEO worker executes these subtasks on its original cadence.
// This registry adds bounded, per-task execution receipts, not another scheduler.
const ids=Object.freeze([15,17,23]);
function createCollectiveSeoTasks({now=Date.now}={}){
 const last=new Map();
 async function run(id,action){
  if(!ids.includes(id)||typeof action!=='function')throw new Error('Unknown SEO subtask');
  const at=new Date(now()).toISOString();
  last.set(id,{at,state:'running'});
  try{
   const value=await action();
   const receipt={at,finishedAt:new Date(now()).toISOString(),state:'worker_returned'};
   for(const key of ['attempted','assigned','reviewed','verified','mismatch','readErrors','recovered']){
    if(Number.isSafeInteger(value?.[key])&&value[key]>=0)receipt[key]=value[key];
   }
   if(value?.quotaBlocked===true)receipt.quotaBlocked=true;
   if(value?.blocked==='quota'||value?.blocked==='authorization_required')receipt.blocked=value.blocked;
   if(receipt.quotaBlocked||receipt.blocked)receipt.state='dependency_blocked';
   else if((receipt.readErrors||0)>0)receipt.state='read_errors';
   last.set(id,receipt);
   return value;
  }catch(error){
   last.set(id,{at,finishedAt:new Date(now()).toISOString(),state:'dispatch_failed'});
   throw error;
  }
 }
 function status(){return Object.fromEntries([...last].map(([id,value])=>[id,{...value}]));}
 return {run,status};
}
module.exports={createCollectiveSeoTasks,ids};
