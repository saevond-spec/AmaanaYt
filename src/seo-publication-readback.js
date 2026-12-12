'use strict';
const {classifyTagDrift}=require('./seo-tag-drift');
const {isYouTubeQuotaError,youtubeQuotaRetryAt}=require('./youtube-quota');
const sameTags=(a,b)=>JSON.stringify([...(a||[])].sort())===JSON.stringify([...(b||[])].sort());
function verifyPublishedMetadata(item,video,channelId){
 if(item.source?.channelId!==channelId||item.source?.privacyStatus!=='public'||item.applied?.privacyStatus!=='public')return 'ineligible';
 if(!video||video.snippet?.channelId!==channelId||video.status?.privacyStatus!=='public')return 'identity_or_visibility_changed';
 const a=item.applied,s=video.snippet;
 if(typeof a.title!=='string'||typeof a.description!=='string'||!Array.isArray(a.tags))return 'incomplete_receipt';
 return a.title===s.title&&a.description===(s.description||'')&&sameTags(a.tags,s.tags)?'verified':'metadata_mismatch';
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
 const rows=await store.listSeoReadbackCandidates(channelId,Math.min(10,Math.max(1,limit)));
 for(const item of rows){
  if(item.source?.channelId!==channelId||item.source?.privacyStatus!=='public'||item.applied?.privacyStatus!=='public')continue;
  try{
   const video=await youtube.getVideo(item.videoId);
   const state=verifyPublishedMetadata(item,video,channelId);
   report.reviewed++;
   const diagnosticVersion=3;
   const mismatchFields=state==='metadata_mismatch'?metadataMismatchFields(item,video):[];
   const tagDrift=mismatchFields.includes('tags')?classifyTagDrift(item.applied.tags,video.snippet?.tags):null;
   const providerTagMatch=tagDrift&&item.applied.providerReceipt?classifyTagDrift(item.applied.providerReceipt.tags,video.snippet?.tags):null;
   if(!await store.saveSeoReadback(item,channelId,{state,checkedAt:new Date(now()).toISOString(),diagnosticVersion,mismatchFields,tagDrift,providerTagMatch}))continue;
   if(state==='verified')report.verified++;
   else if(state==='metadata_mismatch')report.mismatch++;
   else report.other++;
  }catch(error){
   report.readErrors++;
   if(isYouTubeQuotaError(error)){report.quotaBlocked=true;report.quotaRetryAt=youtubeQuotaRetryAt(error);}
   break;
  }
 }
 return report;
}
module.exports={verifyPublishedMetadata,metadataMismatchFields,auditPublishedMetadata};
