'use strict';
const {classifyTagDrift,losslessCreatorNormalization}=require('./seo-tag-drift');
const {isYouTubeQuotaError,youtubeQuotaRetryAt}=require('./youtube-quota');
const sameTags=(a,b)=>JSON.stringify([...(a||[])].sort())===JSON.stringify([...(b||[])].sort());
function verifyPublishedMetadata(item,video,channelId){
 if(item.source?.channelId!==channelId||item.source?.privacyStatus!=='public'||item.applied?.privacyStatus!=='public')return 'ineligible';
 if(!video||video.id!==item.videoId||video.snippet?.channelId!==channelId||video.status?.privacyStatus!=='public')return 'identity_or_visibility_changed';
 const a=item.applied,s=video.snippet;
 if(typeof a.title!=='string'||typeof a.description!=='string'||!Array.isArray(a.tags))return 'incomplete_receipt';
 if(typeof s.title!=='string'||typeof s.description!=='string'||!Array.isArray(s.tags)||s.tags.some(t=>typeof t!=='string'))return 'incomplete_readback';
 return a.title===s.title&&a.description===s.description&&sameTags(a.tags,s.tags)?'verified':'metadata_mismatch';
}
function metadataMismatchFields(item,video){
 const a=item.applied||{},s=video?.snippet||{};
 return [a.title!==s.title?'title':null,
  a.description!==(s.description||'')?'description':null,
  !sameTags(a.tags,s.tags)?'tags':null].filter(Boolean);
}
// Read only. No retries of writes; accepted write markers are never promoted
// without a separate authorized YouTube fetch and compare-and-set receipt.
async function auditPublishedMetadata({store,youtube,channelId,limit=10,now=Date.now}){
 const report={reviewed:0,verified:0,mismatch:0,other:0,readErrors:0,quotaBlocked:false};
 if(typeof store.listSeoReadbackCandidates!=='function'||typeof store.saveSeoReadback!=='function')return report;
 const batched=typeof youtube.videoMetadata==='function';
 const maximum=batched?50:10;
 const bound=Math.min(maximum,Math.max(1,Number.isSafeInteger(limit)?limit:10));
 const rows=(await store.listSeoReadbackCandidates(channelId,bound)).slice(0,bound)
  .filter(item=>item.source?.channelId===channelId&&item.source?.privacyStatus==='public'&&item.applied?.privacyStatus==='public');
 let byId=null;
 if(batched&&rows.length){
  try{
   const ids=[...new Set(rows.map(item=>item.videoId))];
   if(ids.some(id=>!/^[A-Za-z0-9_-]{11}$/.test(id||'')))throw Error('Invalid video ID in readback receipt');
   const response=await youtube.videoMetadata(ids);
   if(!Array.isArray(response))throw Error('Invalid batch metadata response');
   byId=new Map();
   for(const v of response){
    if(!ids.includes(v?.id)||byId.has(v.id))throw Error('Unexpected or duplicate batch response identity');
    byId.set(v.id,v);
   }
  }catch(error){
   report.readErrors++;
   if(error?.code==='AMAANA_LOCAL_QUOTA_RESERVE'&&!error.localQuotaLane&&/^Amaana general quota reserve reached/.test(String(error.message||''))&&Number.isFinite(error.localQuotaRetryAt)&&error.localQuotaRetryAt>now()){report.localQuotaDeferred=true;report.localQuotaRetryAt=error.localQuotaRetryAt;}
   else if(isYouTubeQuotaError(error)){report.quotaBlocked=true;report.quotaRetryAt=youtubeQuotaRetryAt(error);}
   return report;
  }
 }
 for(const item of rows){
  try{
   // An omitted batch result is not proof of a changed or deleted video.
   // Leave it unchecked for a later read, rather than assigning a false state.
   if(byId&&!byId.has(item.videoId)){
    report.readErrors++;
    // An explicit omission in an otherwise valid batch is not deletion or
    // successful readback. Persist only an unverified, retryable observation.
    // This prevents one missing video from monopolizing the next audit.
    const checkedAt=now();
    if(await store.saveSeoReadback(item,channelId,{
     state:'video_not_returned',checkedAt:new Date(checkedAt).toISOString(),
     retryAfter:new Date(checkedAt+24*60*60*1000).toISOString(),diagnosticVersion:4,
     mismatchFields:[],tagDrift:null,providerTagMatch:null,losslessCreatorNormalization:false
    }))report.other++;
    continue;
   }
   const video=byId?byId.get(item.videoId):await youtube.getVideo(item.videoId);
   const state=verifyPublishedMetadata(item,video,channelId);
   report.reviewed++;
   const diagnosticVersion=4;
   const mismatchFields=state==='metadata_mismatch'?metadataMismatchFields(item,video):[];
   const tagDrift=mismatchFields.includes('tags')?classifyTagDrift(item.applied.tags,video.snippet?.tags):null;
   const providerTagMatch=tagDrift&&item.applied.providerReceipt?classifyTagDrift(item.applied.providerReceipt.tags,video.snippet?.tags):null;
   if(!await store.saveSeoReadback(item,channelId,{state,checkedAt:new Date(now()).toISOString(),diagnosticVersion,mismatchFields,tagDrift,providerTagMatch,losslessCreatorNormalization:mismatchFields.length===1&&mismatchFields[0]==='tags'&&losslessCreatorNormalization(item.applied.tags,video.snippet?.tags)}))continue;
   if(state==='verified')report.verified++;
   else if(state==='metadata_mismatch')report.mismatch++;
   else report.other++;
  }catch(error){
   report.readErrors++;
   if(error?.code==='AMAANA_LOCAL_QUOTA_RESERVE'&&!error.localQuotaLane&&/^Amaana general quota reserve reached/.test(String(error.message||''))&&Number.isFinite(error.localQuotaRetryAt)&&error.localQuotaRetryAt>now()){report.localQuotaDeferred=true;report.localQuotaRetryAt=error.localQuotaRetryAt;}
   else if(isYouTubeQuotaError(error)){report.quotaBlocked=true;report.quotaRetryAt=youtubeQuotaRetryAt(error);}
   break;
  }
 }
 return report;
}
module.exports={verifyPublishedMetadata,metadataMismatchFields,auditPublishedMetadata};
