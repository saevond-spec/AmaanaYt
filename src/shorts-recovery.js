'use strict';
const {getYouTubeDataApiQuotaBlock}=require('./youtube-quota');
// Recovery only verifies an existing owner-authorized grant. No upload or new OAuth.
function createShortsRecovery({channel,store,now=Date.now,intervalMs=15*60*1000,maxAttempts=4}){
 let running=false,nextAt=0,lastGrant=null,attempts=0;
 async function run(){
  if(running)return {state:'busy'};
  running=true;
  try{
   const pending=await store.getPendingShortsGrant();
   if(!pending?.tokens?.refresh_token||!Number.isFinite(pending.createdAt)||now()-pending.createdAt>86400000)return {state:'no_pending'};
   if(lastGrant!==pending.createdAt){lastGrant=pending.createdAt;attempts=0;nextAt=0;}
   if(attempts>=maxAttempts)return {state:'manual_review'};
   if(now()<nextAt)return {state:'cooldown'};
   const block=await getYouTubeDataApiQuotaBlock(store,now());
   if(block)return {state:'quota_paused'};
   attempts++;nextAt=now()+intervalMs;
   try{const result=await channel.verifyPending();return {state:result.connected?'verified':'unverified'};}
   catch(error){return {state:error?.code==='YOUTUBE_DATA_API_QUOTA_PAUSED'||error?.code==='AMAANA_LOCAL_QUOTA_RESERVE'?'quota_paused':'verification_deferred'};}
  }catch{return {state:'storage_unavailable'};}
  finally{running=false;}
 }
 return {run};
}
module.exports={createShortsRecovery};
