'use strict';
// Exact benchmark clip: current Twitch ownership plus original verified archive receipt.
const {isNonGameplayTestClip,isPlaceholderTestTitle}=require('./gameplay-intake-guard');
const CLIP='InnocentBrightMosquitoNotATK-S7RBJAdurl1Z1wes';
const numeric=x=>/^\d+$/.test(String(x||''));
function resolveBenchmarkSource(clip,owner,drafts=[],vods=[]){
 if(!numeric(owner)||clip?.id!==CLIP||String(clip.broadcaster_id)!==String(owner))return {ok:false,reason:'clip_owner_mismatch'};
 if(Number(clip.duration)!==60)return {ok:false,reason:'clip_duration_changed'};
 if(isNonGameplayTestClip({clipTitle:clip.title}))return {ok:false,reason:'test_clip_excluded'};
 const excluded=new Set(),refs=new Set();
 for(const d of drafts){
  if(d.status==='excluded_by_owner'&&numeric(d.vodId))excluded.add(String(d.vodId));
  if(d.status==='excluded_by_owner'&&(d.twitchClipId===CLIP||(d.twitchClips||[]).some(c=>c.id===CLIP)))return {ok:false,reason:'clip_excluded'};
  if(d.status==='excluded_by_owner')continue;
  if(d.twitchClipId===CLIP&&String(d.twitchBroadcasterId)===String(owner)&&d.visualGameplayVerification?.verified===true&&numeric(d.vodId))refs.add(String(d.vodId));
  for(const c of Array.isArray(d.twitchClips)?d.twitchClips:[]){
   const id=c.requestedVodId||d.vodId;
   if(c.id===CLIP&&String(c.broadcasterId)===String(owner)&&c.timestampVerification?.verified===true&&c.visualGameplayVerification?.verified===true&&numeric(id))refs.add(String(id));
  }
 }
 const liveId=String(clip.video_id||'');
 if(liveId&&!numeric(liveId))return {ok:false,reason:'invalid_live_archive_id'};
 if(refs.size>1||(liveId&&refs.size&& !refs.has(liveId)))return {ok:false,reason:'conflicting_archive_receipts'};
 const vodId=liveId||[...refs][0];
 if(!numeric(vodId))return {ok:false,reason:'archive_receipt_missing'};
 if(excluded.has(vodId))return {ok:false,reason:'archive_excluded'};
 const vod=vods.find(v=>String(v.id)===vodId);
 if(vod&&(String(vod.user_id)!==String(owner)||isPlaceholderTestTitle(vod.title)))return {ok:false,reason:'archive_owner_or_title_rejected'};
 return {ok:true,vodId,proof:liveId?'current_twitch_archive':'stored_verified_clip_receipt'};
}
module.exports={resolveBenchmarkSource};
