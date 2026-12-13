'use strict';
// One explicitly owner-approved output. No blanket publishing authority.
const fs=require('node:fs'),crypto=require('node:crypto');
const {getYouTubeDataApiQuotaBlock,callYouTubeDataApi}=require('./youtube-quota');
const {publishApprovedDraft}=require('./draft-publication');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
const HASH='47053ed9ec05cf59368e54c2e947090ab1cbfe66177c08aa8a24023bb090b80b';
const ID='47053ed9-ec05-4f59-a68e-54c2e947090a';
const TITLE='Gameplay fight moment | Saevond #Shorts';
const TAGS=['@saevond','gaming','gameplay','Shorts'];
const validId=id=>/^[A-Za-z0-9_-]{11}$/.test(id||'');
const consentActive=now=>now>=Date.parse('2026-12-13T18:02:01Z')&&now<Date.parse('2026-12-14T18:02:01Z');
function receiptMatches(d){return d?.id===ID&&d.ownerApprovedEvidenceHash===HASH&&d.sourceType==='twitch_vod'&&d.discoverySource==='owner_approved_evidence_short';}
function sourceBlocked(drafts,e){
 return drafts.some(d=>d.id!==ID&&(
  (d.status==='excluded_by_owner'||d.publicationStatus==='excluded')&&(String(d.vodId||'')===e.vodId||d.twitchClipId===e.plan.clipId)||
  d.previewRenderSha256===HASH||
  d.twitchClipId===e.plan.clipId&&(d.youtubeUploadIntentId||['clip_upload_uncertain','youtube_upload_uncertain','preview_upload_uncertain','uploading_private_to_youtube'].includes(d.status)||
    d.youtubeVideoId&&Math.abs(Number(d.duration)-e.duration)<=.5)
 ));
}
function publicReceipt(v,id){return validId(id)&&v?.id===id&&v.snippet?.channelId===CHANNEL&&v.status?.privacyStatus==='public';}
function createApprovedEvidencePublication({store,twitch,youtube,preview,now=Date.now,logger=console}){
 let running=false,finished=false,last=0;
 const log=(state,extra={})=>logger.info(JSON.stringify({event:'amaana_approved_evidence_publication',state,...extra}));
 const api=fn=>callYouTubeDataApi(store,fn,now());
 async function runStartupPreview(){
  const d=await store.getDraft(ID);
  if(receiptMatches(d)&&validId(d.youtubeVideoId)&&d.publicationStatus==='published'&&d.previewPublicReadback===true){
   log('startup_preview_skipped_completed_receipt');return;
  }
  await preview.run();
 }
 async function run(){
  const t=now();if(running||finished||!consentActive(t)||t-last<30000)return;
  running=true;last=t;
  let stage='receipt_lookup';
  try{
   log('checking_receipt');
   let d=await store.getDraft(ID);
   if(d&&!receiptMatches(d)){log('receipt_identity_conflict');finished=true;return;}
   if(d?.status==='excluded_by_owner'||['excluded','ambiguous','publishing'].includes(d?.publicationStatus)||d?.status==='preview_upload_uncertain'||d?.youtubeUploadIntentId&&!d?.youtubeVideoId){log('reconciliation_or_exclusion_hold');return;}
   stage='quota_check';
   const block=await getYouTubeDataApiQuotaBlock(store,t);
   if(block&&block.blockedUntil+60000>t){log('quota_deferred');return;}
   if(d?.publicationStatus==='published'&&d.previewPublicReadback===true){
    stage='existing_public_readback';
    if(!validId(d.youtubeVideoId)){log('published_receipt_identity_unverified');finished=true;return;}
    const current=await api(()=>youtube.getVideo(d.youtubeVideoId));
    if(publicReceipt(current,d.youtubeVideoId))log('public_verified',{videoId:d.youtubeVideoId,url:'https://youtu.be/'+d.youtubeVideoId,existingReceipt:true});
    else log('published_receipt_no_longer_verified',{videoId:d.youtubeVideoId,reason:!current?'video_not_returned':current.id!==d.youtubeVideoId?'identity_mismatch':current.snippet?.channelId!==CHANNEL?'channel_mismatch':['private','unlisted'].includes(current.status?.privacyStatus)?current.status.privacyStatus:'visibility_unverified'});
    finished=true;return;
   }
   if(!d?.youtubeVideoId){
    stage='preview_evidence';
    const e=await preview.publicationEvidence();
    if(!e){log('awaiting_verified_preview');return;}
    if(e.sha256!==HASH||Math.abs(e.duration-13.01)>.02||e.plan.eventType!=='fight'){log('approved_hash_mismatch');finished=true;return;}
    const hash=crypto.createHash('sha256');for await(const b of fs.createReadStream(e.file))hash.update(b);
    if(hash.digest('hex')!==HASH){log('approved_file_mismatch');finished=true;return;}
    if(sourceBlocked(await store.listDrafts(),e)){log('source_excluded_or_duplicate_uncertain');finished=true;return;}
    stage='approval_scope';
    if(!await youtube.canApprove()){log('approval_scope_missing');return;}
    const channel=await api(()=>youtube.channelSeo());
    if(channel.id!==CHANNEL){log('wrong_youtube_channel');finished=true;return;}
    await api(()=>youtube.assertTargetChannel(CHANNEL));
    const description='A short gameplay fight moment from my Twitch footage. Original gameplay audio.\nSource: https://clips.twitch.tv/'+e.plan.clipId+'\n#Gaming #Shorts';
    stage='draft_receipt';
    if(!d)d=await store.addDraft({id:ID,sourceType:'twitch_vod',discoverySource:'owner_approved_evidence_short',vodId:e.vodId,twitchClipId:e.plan.clipId,twitchBroadcasterId:e.owner,twitchEditorId:e.owner,duration:e.duration,title:TITLE,description,tags:TAGS,ownerApprovedEvidenceHash:HASH,previewRenderSha256:HASH,mediaValidation:'passed',status:'preview_preparing',publicationStatus:'pending',autoPublishEligible:false,createdAt:new Date(t).toISOString()});
    if(!receiptMatches(d)||d.twitchClipId!==e.plan.clipId||String(d.vodId)!==e.vodId||!consentActive(now())){log('draft_identity_or_consent_hold');return;}
    stage='upload_claim';
    const uploaded=await api(async()=>{
     const c=await store.claimYoutubeUpload(ID,crypto.randomUUID(),new Date(now()).toISOString(),{title:TITLE,description,duration:e.duration});
     if(!c.claimed){log('upload_claim_not_acquired');return null;}
     stage='private_upload';log('private_upload_started');
     return youtube.uploadPrivate({filePath:e.file,title:TITLE,description,tags:TAGS,madeForKids:false});
    });
    if(!uploaded)return;
    if(!validId(uploaded.id))throw Error('upload receipt missing');
    d=await store.updateDraft(ID,{youtubeVideoId:uploaded.id,youtubeUploadIntentId:null,youtubeUploadIntentCreatedAt:null,status:'awaiting_owner_approval',productionState:'ready'});
    log('private_upload_accepted',{videoId:uploaded.id});
   }
   if(!receiptMatches(d)||!validId(d.youtubeVideoId)){log('upload_receipt_identity_unverified');return;}
   stage='upload_readback';
   const v=await api(()=>youtube.getVideo(d.youtubeVideoId));
   if(publicReceipt(v,d.youtubeVideoId)&&d.publicationStatus==='published'){
    await store.updateDraft(ID,{previewPublicReadback:true});log('public_verified',{videoId:d.youtubeVideoId,url:'https://youtu.be/'+d.youtubeVideoId});finished=true;return;
   }
   if(d.status!=='awaiting_owner_approval'||d.mediaValidation!=='passed'||v?.id!==d.youtubeVideoId||v.snippet?.channelId!==CHANNEL||v.status?.privacyStatus!=='private'){log('private_identity_unverified');return;}
   if(v.processingDetails?.processingStatus!=='succeeded'||v.status?.uploadStatus!=='processed'){log('awaiting_youtube_processing');return;}
   if(!consentActive(now())||!await youtube.canApprove())return;
   const identity=await twitch.connectionStatus();
   if(!identity.connected||String(identity.ownerId)!==String(d.twitchBroadcasterId)){log('source_owner_unverified');return;}
   if(sourceBlocked(await store.listDrafts(),{vodId:String(d.vodId),plan:{clipId:d.twitchClipId},duration:d.duration})){log('source_excluded_or_duplicate_uncertain');return;}
   await publishApprovedDraft({draft:d,store,youtube:{publish:(id,at)=>api(()=>youtube.publish(id,at)),getVideo:id=>api(()=>youtube.getVideo(id))},now});
   const current=await api(()=>youtube.getVideo(d.youtubeVideoId));
   if(publicReceipt(current,d.youtubeVideoId)){await store.updateDraft(ID,{previewPublicReadback:true});log('public_verified',{videoId:d.youtubeVideoId,url:'https://youtu.be/'+d.youtubeVideoId});finished=true;}
   else log('public_readback_pending');
  }catch(e){
   log('blocked',{stage,httpStatus:Number(e.status)||null,quotaBlocked:Boolean(e.youtubeDataApiQuotaBlock)});
   if(stage==='upload_claim'||stage==='private_upload'){
    const d=await store.getDraft(ID).catch(()=>null);
    if(receiptMatches(d)&&!d.youtubeVideoId&&d.youtubeUploadIntentId)await store.updateDraft(ID,{status:'preview_upload_uncertain'}).catch(()=>{});
   }
  }finally{running=false;}
 }
 return {run,runStartupPreview};
}
module.exports={createApprovedEvidencePublication,consentActive,receiptMatches,sourceBlocked,publicReceipt};
