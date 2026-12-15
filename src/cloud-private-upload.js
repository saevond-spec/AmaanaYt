'use strict';
const {randomUUID}=require('node:crypto');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
function approvedSource(env,candidate){
 if(env.AMAANA_CLOUD_PRIVATE_UPLOAD_ENABLED!=='true')return null;
 let manifest;
 try{manifest=JSON.parse(env.AMAANA_CLOUD_APPROVED_ORIGINALS||'[]');}catch{return null;}
 if(!Array.isArray(manifest)||manifest.length>100)return null;
 const matches=manifest.filter(x=>x?.videoId===candidate.videoId&&x?.contentHash===candidate.contentHash);
 if(matches.length!==1)return null;
 const m=matches[0];
 if(m.ownerAttestsOriginal!==true||typeof m.madeForKids!=='boolean'||typeof m.title!=='string'||!m.title.trim()||m.title.length>100||typeof m.description!=='string'||Buffer.byteLength(m.description,'utf8')>5000)return null;
 return {title:m.title.trim(),description:m.description,madeForKids:m.madeForKids};
}
async function stageCloudUpload({candidate,integrity,render,output,store,youtube,env,canRender,clock=Date.now}){
 const approved=approvedSource(env,candidate);
 if(!approved)return {state:'source_attestation_required'};
 if(integrity?.storageBytesVerified!==true||integrity.videoId!==candidate.videoId||integrity.contentHash!==candidate.contentHash||integrity.revision!==candidate.revision||render?.decoded!==true||render.width!==1080||render.height!==1920||!await canRender())return {state:'upload_preflight_failed'};
 const source=await youtube.getVideoVisibility(candidate.videoId);
 if(source?.id!==candidate.videoId||source.snippet?.channelId!==CHANNEL||source.status?.privacyStatus!=='public')return {state:'source_identity_unverified'};
 // A unique source hash is reserved durably before any upload attempt.
 // An interrupted or uncertain upload is never automatically retried.
 const key=candidate.contentHash,id=randomUUID();
 const intent={state:'upload_intent',draftId:id,sourceVideoId:candidate.videoId,contentHash:key,createdAt:new Date(clock()).toISOString(),publication:false};
 if(!await store.claimCloudUpload(key,intent))return {state:'existing_upload_intent'};
 let remoteId=null;
 try{
  const uploaded=await youtube.uploadPrivate({...approved,filePath:output,tags:[],expectedChannelId:CHANNEL});
  if(!/^[A-Za-z0-9_-]{11}$/.test(uploaded?.id||'')||uploaded.id===candidate.videoId)throw Error('Upload result identity missing');
  remoteId=uploaded.id;
  await store.saveCloudUpload(key,{...intent,state:'uploaded_unverified',youtubeVideoId:remoteId});
  const live=await youtube.getVideoVisibility(remoteId);
  if(live?.id!==remoteId||live.snippet?.channelId!==CHANNEL||live.status?.privacyStatus!=='private')throw Error('Private upload readback failed');
  await store.addDraft({id,youtubeVideoId:remoteId,sourceType:'youtube_cloud_original',sourceVideoId:candidate.videoId,sourceContentHash:key,title:approved.title,status:'awaiting_owner_approval',createdAt:new Date(clock()).toISOString()});
  await store.saveCloudUpload(key,{...intent,state:'verified_private',youtubeVideoId:remoteId});
  return {state:'verified_private',publication:false};
 }catch{
  // Preserve the claim even if receipt persistence itself fails.
  try{await store.saveCloudUpload(key,{...intent,state:'upload_uncertain',youtubeVideoId:remoteId});}catch{}
  return {state:'upload_uncertain',publication:false};
 }
}
module.exports={approvedSource,stageCloudUpload};
