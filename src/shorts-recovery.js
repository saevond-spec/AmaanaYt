'use strict';
const {getYouTubeDataApiQuotaBlock}=require('./youtube-quota');
// Recovery only verifies an existing owner-authorized grant. No upload or new OAuth.
function createShortsRecovery({channel,store,now=Date.now,intervalMs=15*60*1000,maxAttempts=4}){
 let running=false;
 async function run(){
  if(running)return {state:'busy'};
  running=true;
  try{
   const pending=await store.getPendingShortsGrant(),stamp=now();
   if(!pending?.tokens?.refresh_token||!Number.isSafeInteger(pending.createdAt)||pending.createdAt>stamp||stamp-pending.createdAt>86400000)return {state:'no_pending'};
   const block=await getYouTubeDataApiQuotaBlock(store,stamp);
   if(block)return {state:'quota_paused'};
   // Fail closed if persistent admission cannot be obtained.
   const admission=await store.claimShortsRecoveryAttempt(pending.createdAt,stamp,intervalMs,maxAttempts);
   if(admission.state!=='admitted')return {state:admission.state};
   try{const result=await channel.verifyPending(pending.createdAt);return {state:result.connected?'verified':'unverified'};}
   catch(error){return {state:error?.code==='YOUTUBE_DATA_API_QUOTA_PAUSED'||error?.code==='AMAANA_LOCAL_QUOTA_RESERVE'?'quota_paused':'verification_deferred'};}
  }catch{return {state:'storage_unavailable'};}
  finally{running=false;}
 }
 return {run};
}
module.exports={createShortsRecovery};
