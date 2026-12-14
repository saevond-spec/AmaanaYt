'use strict';
const {youtubeQuotaDate,callYouTubeDataApi,getYouTubeDataApiQuotaBlock}=require('./youtube-quota');
const {validateTranslatedSrt,selectCaptionTranslation,eligibleCaptionSource}=require('./timed-caption-preparation');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
const priorityLanguages=['en','ja','es','fr','de','pt','hi','ko','ar','id'];
function captionEvidence(videoId,tracks){
 if(!Array.isArray(tracks)||tracks.length>100||new Set(tracks.map(t=>t.id)).size!==tracks.length||tracks.some(t=>!t.id||t.snippet?.videoId!==videoId||typeof t.snippet.language!=='string'||typeof t.snippet.isDraft!=='boolean'||typeof t.snippet.status!=='string'))throw Error('Incomplete caption inventory');
 const available=tracks.filter(t=>t.snippet.status==='serving'&&t.snippet.isDraft===false);
 const languages=[...new Set(available.map(t=>t.snippet.language.toLowerCase().split('-')[0]).filter(l=>/^[a-z]{2,3}$/.test(l)))].sort();
 return {captionState:available.length?'tracks_observed':'no_serving_tracks_returned',languages,servingTracks:available.length,
  automaticTracks:available.filter(t=>t.snippet.trackKind==='ASR').length,
  forcedTracks:available.filter(t=>t.snippet.trackKind==='forced').length,
  unknownKindTracks:available.filter(t=>!['standard','ASR','forced'].includes(t.snippet.trackKind)).length,
  primaryAudioTracks:available.filter(t=>t.snippet.audioTrackType==='primary').length,
  closedCaptionTracksReported:available.filter(t=>t.snippet.isCC===true).length,
  ccQuality:'unverified',audioDescription:'studio_and_source_required',dubbing:'studio_required',
  missingPriorityLanguages:priorityLanguages.filter(l=>!languages.includes(l))};
}
function createAccessibilityWorker({store,youtube,logger=console,now=Date.now}){
 let running=false;
 async function run(){
  if(running)return {state:'busy'};
  running=true;
  try{
   if(await getYouTubeDataApiQuotaBlock(store,now()))return {state:'quota_hold'};
   // Claim once per hour, maximum four per YouTube quota day, persisted across restarts.
   const claim=await store.claimAccessibilityAudit(CHANNEL,youtubeQuotaDate(now()),4);
   if(!claim)return {state:'held_or_no_candidate'};
   let evidence;
   try{
    const call=fn=>callYouTubeDataApi(store,fn,now());
    const channel=await call(()=>youtube.ownedChannel());
    if(channel?.id!==CHANNEL)throw Object.assign(Error('Channel mismatch'),{status:403});
    const rows=await call(()=>youtube.videoMetadata([claim.videoId]));
    if(!Array.isArray(rows)||rows.length!==1||rows[0].id!==claim.videoId||rows[0].snippet?.channelId!==CHANNEL||rows[0].status?.privacyStatus!=='public')throw Object.assign(Error('Video identity unverified'),{status:409});
    if(typeof store.recordLocalizationObservations==='function'){
      try{
        const saved=await store.recordLocalizationObservations(CHANNEL,rows);
        logger.info?.(JSON.stringify({event:'amaana_localization_observation_reuse',lane:'accessibility',inspected:rows.length,saved,additionalApiCalls:0}));
      }catch{logger.warn?.('Localization observation persistence deferred');}
    }
    const tracks=await call(()=>youtube.listAccessibilityCaptionTracks(claim.videoId));
    evidence=captionEvidence(claim.videoId,tracks);
    evidence.reportedCaptionAvailability=['true','false'].includes(rows[0].contentDetails?.caption)?rows[0].contentDetails.caption==='true':null;
    const plan=selectCaptionTranslation(claim.videoId,tracks,priorityLanguages,{allowAutomaticPrimary:true});
    const selectedTrack=plan?tracks.find(t=>t.id===plan.sourceId):null;
    const sourceTracks=tracks.filter(t=>eligibleCaptionSource(t));
    const presentLanguages=new Set(tracks.map(t=>t.snippet.language.toLowerCase().split('-')[0]));
    evidence.translationEligibility={
     standardSourceTracks:sourceTracks.length,
     primaryAutomaticSourceTracks:tracks.filter(t=>t.snippet.trackKind==='ASR'&&eligibleCaptionSource(t,{allowAutomaticPrimary:true})).length,
     forcedTracks:evidence.forcedTracks,unknownKindTracks:evidence.unknownKindTracks,
     closedCaptionTracksReported:evidence.closedCaptionTracksReported,
     otherStandardServingTracks:tracks.filter(t=>t.snippet.status==='serving'&&t.snippet.isDraft===false&&t.snippet.trackKind==='standard'&&!['en','ja'].includes(t.snippet.language.toLowerCase().split('-')[0])).length,
     otherServingTracks:tracks.filter(t=>t.snippet.status==='serving'&&t.snippet.isDraft===false&&!['standard','ASR'].includes(t.snippet.trackKind)).length,
     automaticSourceTracks:evidence.automaticTracks,
     japaneseTrackPresent:presentLanguages.has('ja'),
     reason:plan?'eligible':!evidence.servingTracks?'no_serving_track':!sourceTracks.length?'no_standard_english_or_japanese_source':priorityLanguages.every(l=>presentLanguages.has(l))?'priority_languages_present':'no_safe_translation_plan'
    };
    if(plan&&typeof store.reserveCaptionPreparation==='function'&&typeof youtube.readAccessibilityCaptionText==='function'){
     evidence.translationPreparation={state:'held'};
     try{
      if(await store.reserveCaptionPreparation(claim,youtubeQuotaDate(now()))){
       const original=await call(()=>youtube.readAccessibilityCaptionText(plan.sourceId));
       const translated=await call(()=>youtube.readAccessibilityCaptionText(plan.sourceId,plan.targetLanguage));
       const validation=validateTranslatedSrt(original,translated);
       evidence.translationPreparation={state:'draft_ready',sourceLanguage:plan.sourceLanguage,targetLanguage:plan.targetLanguage,sourceTrackKind:selectedTrack?.snippet.trackKind,sourceAudioTrackType:selectedTrack?.snippet.audioTrackType||'unknown',reviewRequired:true,automaticPublication:false,...validation,srt:translated};
      }
     }catch(error){
      evidence.translationPreparation={state:'unverified',reason:error?.youtubeDataApiQuotaBlock?'quota_hold':'source_or_translation_unverified'};
     }
    }else evidence.translationPreparation={state:'no_eligible_source_or_language'};
   }catch(error){
    const status=Number(error?.response?.status||error?.status||error?.code);
    const held=status===401||status===403||Boolean(error?.youtubeDataApiQuotaBlock);
    await store.finishAccessibilityAudit(claim,{state:held?'blocked':'retry',reason:held?'authorization_or_quota':'read_unverified'});
    return {state:held?'blocked':'retry'};
   }
   const saved=await store.finishAccessibilityAudit(claim,{state:'observed',...evidence});
   const result={state:saved?'observed':'receipt_not_saved',servingTracks:evidence.servingTracks,languages:evidence.languages.length,captionDraft:saved?evidence.translationPreparation?.state:'receipt_not_saved',...(saved?{translationEligibility:evidence.translationEligibility}:{})};
   logger.info?.(JSON.stringify({event:'amaana_accessibility_audit',...result}));
   return result;
  }finally{running=false;}
 }
 return {run};
}
module.exports={CHANNEL,priorityLanguages,captionEvidence,createAccessibilityWorker};
