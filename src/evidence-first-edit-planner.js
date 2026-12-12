'use strict';
// Research-derived selection only; never authorize an upload or assert a story
// outcome that sparse gameplay frames do not demonstrate.
const {isVerifiedGameplayResult}=require('./twitch-community-clips');
const {isNonGameplayTestClip}=require('./gameplay-intake-guard');
const finite=n=>typeof n==='number'&&Number.isFinite(n);
const RESEARCH={observedAt:'2026-12-12',references:['euIUqpgK8iU','jl9Mohueky4','TTADf4ihwkw'],principles:['event_first','context_before_payoff','natural_audio_priority','preserve_hud','no_unverified_dialogue']};
function planDraft(d){
 if(d?.sourceType!=='twitch_vod'||d.discoverySource!=='twitch_community_clip'||d.status==='excluded_by_owner'||d.publicationStatus==='excluded')return null;
 if(!/^[A-Za-z0-9_-]{1,100}$/.test(d.twitchClipId||'')||!/^\d+$/.test(String(d.twitchBroadcasterId||''))||String(d.twitchBroadcasterId)!==String(d.twitchEditorId)||isNonGameplayTestClip({clipTitle:d.clipTitle||d.title,streamTitle:d.streamTitle}))return null;
 const v=d.visualGameplayVerification,duration=Number(d.duration);
 // Only markers from this exact community source's local media verification,
 // never markers with ambiguous VOD-relative timestamps.
 if(!isVerifiedGameplayResult(v)||!finite(duration)||duration<12||duration>60||!finite(v.media?.durationSeconds)||Math.abs(v.media.durationSeconds-duration)>.3||!Array.isArray(v.eventMarkers))return null;
 const events=v.eventMarkers.filter(m=>m&&['clutch','rare_loot','fight'].includes(m.eventType)&&finite(m.offsetSeconds)&&m.offsetSeconds>=4&&m.offsetSeconds<=duration-3&&finite(m.confidence)&&m.confidence>=.85&&m.confidence<=1&&Number.isSafeInteger(m.frameIndex)&&m.frameIndex>=0&&m.frameIndex<v.totalFrames&&typeof m.evidence==='string'&&m.evidence.trim().length>=12);
 if(!events.length)return null;
 const ordered=events.map(m=>{
  const pre=m.eventType==='clutch'?10:7,post=m.eventType==='fight'?6:5;
  const start=Math.max(0,m.offsetSeconds-pre),end=Math.min(duration,m.offsetSeconds+post);
  const context=(m.offsetSeconds-start)/pre,outcome=(end-m.offsetSeconds)/post;
  const score=.45*m.confidence+.25*context+.2*outcome+.1*(m.eventType==='fight'?.4:1);
  return {eventType:m.eventType,offsetSeconds:m.offsetSeconds,start,end,score,confidence:m.confidence,evidence:m.evidence.trim().slice(0,180)};
 }).filter(m=>m.end-m.start>=10&&m.end-m.start<=20&&m.score>=.8).sort((a,b)=>b.score-a.score||a.start-b.start);
 if(!ordered.length)return null;
 return {draftId:d.id,clipId:d.twitchClipId,...ordered[0],audio:'preserve_original',framing:'preserve_gameplay_and_hud',captionPolicy:'verified_speech_only',music:'off_until_scene_fit_verified',effects:'off_until_event_timing_verified',reviewRequired:true,storyOutcomeVerified:false,autoPublishEligible:false};
}
function planInventory(drafts){
 const excluded=new Set(drafts.filter(d=>d?.status==='excluded_by_owner'&&d.vodId).map(d=>String(d.vodId)));
 const community=drafts.filter(d=>d?.sourceType==='twitch_vod'&&d.discoverySource==='twitch_community_clip'&&d.status!=='excluded_by_owner'&&!excluded.has(String(d.vodId)));
 const plans=community.map(planDraft).filter(Boolean).sort((a,b)=>b.score-a.score);
 const unique=[...new Map(plans.map(p=>[p.clipId,p]).reverse()).values()].sort((a,b)=>b.score-a.score);
 return {communitySources:community.length,verifiedEventCandidates:unique.length,held:community.length-plans.length,top:unique.slice(0,3).map(p=>({eventType:p.eventType,duration:Number((p.end-p.start).toFixed(2)),score:Number(p.score.toFixed(3)),confidence:p.confidence})),plans:unique};
}
async function report(store,logger=console){
 const {plans,...stats}=planInventory(await store.listDrafts());
 logger.info(JSON.stringify({event:'amaana_evidence_first_edit_inventory',...stats,additionalVisionCalls:0,publication:false,verifiedStoryOutcomes:0}));
 return stats;
}
module.exports={RESEARCH,planDraft,planInventory,report};
