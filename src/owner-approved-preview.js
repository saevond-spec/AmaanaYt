'use strict';
// Single owner-approved Dec 12 benchmark preview only. Not a general autopublisher.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {editOwnedPreview,active}=require('./trend-audio-editor');
const {getYouTubeDataApiQuotaBlock,callYouTubeDataApi}=require('./youtube-quota');
const {publishApprovedDraft}=require('./draft-publication');
const {resolveBenchmarkSource}=require('./benchmark-source-identity');
const {isPlaceholderTestTitle,isNonGameplayTestClip}=require('./gameplay-intake-guard');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
const CLIP='InnocentBrightMosquitoNotATK-S7RBJAdurl1Z1wes';
const ID='dd4cbf7a-b263-4c9b-86bd-227da93e0148';
const CONSENT='owned-media-v148-dec12';
const TITLE='Saevond Twitch clip | Phonk edit #Shorts';
const DESC='A 10-second edit from my Twitch archive, with original audio and CC0 phonk music and percussion.\nSource: https://clips.twitch.tv/'+CLIP+'\nMusic: Phonk sample — Zanahary (CC0 1.0)\nPercussion: Phonk Perc Metal (2) Sample audio — UnKnownrNone (CC0 1.0)\n#Gaming #Shorts';
const TAGS=['@saevond','gaming','phonk','Shorts'];
function approved(env,now){return env.AMAANA_APPROVED_PREVIEW_RUN===CONSENT&&now>=Date.parse('2026-12-12T08:01:00Z')&&active(now);}
function ownsClip(clip,owner){
 return /^\d+$/.test(owner)&&clip?.id===CLIP&&String(clip.broadcaster_id)===owner&&/^\d+$/.test(String(clip.video_id||''))&&Number(clip.duration)===60&&!isNonGameplayTestClip({clipTitle:clip.title});
}
function blockedDraft(drafts,vodId){
 return drafts.some(d=>(String(d.vodId||'')===vodId&&d.status==='excluded_by_owner')||
 (d.id!==ID&&d.twitchClipId===CLIP&&!d.youtubeVideoId&&
  (d.youtubeUploadIntentId||['clip_upload_uncertain','youtube_upload_uncertain','uploading_private_to_youtube'].includes(d.status))));
}
function publicReceipt(v,id){return v?.id===id&&v.snippet?.channelId===CHANNEL&&v.status?.privacyStatus==='public';}
function createApprovedPreviewJob({store,twitch,youtube,video,binary,root,env=process.env,now=Date.now,logger=console}){
 let running=false,last=null,finished=false;
 const log=(state,more={})=>logger.info(JSON.stringify({event:'amaana_owner_approved_preview',state,...more}));
 const api=fn=>callYouTubeDataApi(store,fn,now());
 async function run(){
  const t=now();if(finished||running||!approved(env,t)||last!==null&&t-last<300000)return;
  running=true;last=t;let work;
  try{
   const block=await getYouTubeDataApiQuotaBlock(store,t);
   if(block&&block.blockedUntil+60000>t){log('quota_deferred',{resumeAt:new Date(block.blockedUntil+60000).toISOString()});return;}
   let draft=await store.getDraft(ID);
   if(draft&&(draft.ownerApprovedPreview!==CONSENT||draft.twitchClipId!==CLIP)){log('draft_identity_mismatch');finished=true;return;}
   if(draft?.status==='excluded_by_owner'||draft?.publicationStatus==='excluded'||draft?.publicationStatus==='ambiguous'||draft?.status==='preview_upload_uncertain')return;
   if(draft?.publicationStatus==='published'){
    if(draft.previewPublicReadback===true){finished=true;return;}
    const v=await api(()=>youtube.getVideo(draft.youtubeVideoId));
    if(publicReceipt(v,draft.youtubeVideoId)){await store.updateDraft(ID,{previewPublicReadback:true});log('public_verified',{videoId:draft.youtubeVideoId,url:'https://youtu.be/'+draft.youtubeVideoId});finished=true;}
    return;
   }
   if(draft&&(draft.youtubeUploadIntentId&&!draft.youtubeVideoId||draft.status==='uploading_private_to_youtube'||draft.publicationStatus==='publishing')){log('reconciliation_required');return;}
   if(!await youtube.canApprove()) {log('approval_scope_missing');return;}
   const channel=await api(()=>youtube.channelSeo());
   if(channel.id!==CHANNEL){log('wrong_youtube_channel');return;}
   if(!draft?.youtubeVideoId){
    const snap=await twitch.listRecentArchivedVods({first:30,maxPages:1,includeSnapshot:true});
    const owner=String(snap.ownerId||''),clip=await twitch.getClip(CLIP);
    const drafts=await store.listDrafts();
    const source=resolveBenchmarkSource(clip,owner,drafts,snap.videos||[]);
    if(!source.ok){log('source_identity_unverified',{reason:source.reason});return;}
    const vodId=source.vodId;
    if(blockedDraft(drafts,vodId)){log('source_excluded_or_upload_uncertain');return;}
    if(!draft){
     draft=await store.addDraft({id:ID,sourceType:'twitch_vod',discoverySource:'twitch_owner_approved_trend_preview',vodId,twitchClipId:CLIP,twitchBroadcasterId:owner,twitchEditorId:owner,duration:10,title:TITLE,description:DESC,tags:TAGS,ownerApprovedPreview:CONSENT,status:'preview_preparing',publicationStatus:'pending',autoPublishEligible:false,createdAt:new Date(t).toISOString()});
    }
    if(draft.ownerApprovedPreview!==CONSENT||draft.twitchClipId!==CLIP||String(draft.vodId)!==vodId)return;
    if((Number(draft.previewRenderAttempts)||0)>=2){log('render_attempt_cap');return;}
    const attempt=await store.updateDraft(ID,{previewRenderAttempts:(Number(draft.previewRenderAttempts)||0)+1});
    if(attempt?.status==='excluded_by_owner'||attempt?.ownerApprovedPreview!==CONSENT)return;
    work=await fs.mkdtemp(path.join(await fs.realpath(root),'.approved-preview-'));
    const input=path.join(work,'source.mp4'),output=path.join(work,'preview.mp4');
    const dl=await twitch.waitForClipDownload({clipId:CLIP,broadcasterId:owner,editorId:owner,maxAttempts:2,pollIntervalMs:500});
    if(!dl.landscape_download_url)throw Error('source_unavailable');
    await twitch.downloadClip(dl.landscape_download_url,input,{maxBytes:80*1024*1024});
    const m=await video.inspectMedia(input);
    if((await fs.stat(input)).size!==47452273||m.width!==1920||m.height!==1080||Math.abs(m.durationSeconds-60.01)>.1)throw Error('benchmark_source_changed');
    const receipt=await editOwnedPreview({binary,input,output,work,now:t});
    const media=await video.validateShort(output,10);
    if(media.width!==360||media.height!==640||Math.abs(media.durationSeconds-10)>.3||!receipt.sourceAudioPreserved)throw Error('preview_validation_failed');
    const hash=crypto.createHash('sha256');for await(const b of require('node:fs').createReadStream(output))hash.update(b);
    const updated=await store.updateDraft(ID,{previewRenderSha256:hash.digest('hex'),mediaValidation:'passed',previewOnly:true,gameplaySemanticsVerified:false,previewAudioAssets:receipt.assets});
    if(updated?.status==='excluded_by_owner'||updated?.ownerApprovedPreview!==CONSENT)return;
    const uploaded=await api(async()=>{
     const claim=await store.claimYoutubeUpload(ID,crypto.randomUUID());
     if(!claim.claimed)return null;
     return youtube.uploadPrivate({filePath:output,title:TITLE,description:DESC,tags:TAGS,madeForKids:false});
    });
    if(!uploaded)return;
    if(!/^[A-Za-z0-9_-]{11}$/.test(uploaded.id||''))throw Error('upload_receipt_missing');
    draft=await store.updateDraft(ID,{youtubeVideoId:uploaded.id,youtubeUploadIntentId:null,youtubeUploadIntentCreatedAt:null,status:'awaiting_owner_approval',productionState:'ready'});
    log('private_upload_accepted',{videoId:uploaded.id});
   }
   if(draft?.status!=='awaiting_owner_approval'||draft.ownerApprovedPreview!==CONSENT||draft.mediaValidation!=='passed')return;
   const v=await api(()=>youtube.getVideo(draft.youtubeVideoId));
   if(v?.id!==draft.youtubeVideoId||v.snippet?.channelId!==CHANNEL||v.status?.privacyStatus!=='private'){log('private_identity_unverified');return;}
   if(v.processingDetails?.processingStatus!=='succeeded'||v.status?.uploadStatus!=='processed'){log('awaiting_youtube_processing');return;}
   if(!approved(env,now()))return;
   const wrapped={publish:(id,at)=>api(()=>youtube.publish(id,at)),getVideo:id=>api(()=>youtube.getVideo(id))};
   await publishApprovedDraft({draft,store,youtube:wrapped,now});
   const actual=await api(()=>youtube.getVideo(draft.youtubeVideoId));
   if(publicReceipt(actual,draft.youtubeVideoId)){
    await store.updateDraft(ID,{previewPublicReadback:true});
    log('public_verified',{videoId:draft.youtubeVideoId,url:'https://youtu.be/'+draft.youtubeVideoId});
   }else log('public_readback_pending');
  }catch(e){
   const d=await store.getDraft(ID).catch(()=>null);
   if(d&&!d.youtubeVideoId&&d.youtubeUploadIntentId)await store.updateDraft(ID,{status:'preview_upload_uncertain'}).catch(()=>{});
   log('blocked',{httpStatus:Number(e.status)||null,quotaBlocked:Boolean(e.youtubeDataApiQuotaBlock)});
  }finally{if(work)await fs.rm(work,{recursive:true,force:true}).catch(()=>{});running=false;}
 }
 return {run};
}
module.exports={createApprovedPreviewJob,approved,ownsClip,blockedDraft,publicReceipt};
