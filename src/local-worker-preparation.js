'use strict';
const {gameForTitle}=require('./game-playlist-policy');
const {titles}=require('./game-title-localizations');
const {normalizeJapaneseVideoLocalization}=require('./japanese-translation');
const {parseSrt}=require('./timed-caption-preparation');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
const VERSION=1,MAX_BATCH=25;
function prepare(row){
 const s=row?.source;
 if(!/^[A-Za-z0-9_-]{11}$/.test(row?.videoId||'')||s?.channelId!==CHANNEL||s.privacyStatus!=='public'||typeof s.title!=='string'||typeof s.description!=='string')return null;
 const game=gameForTitle(s.title);
 const grove=game?{state:'plan_ready',canonicalGame:game,desiredPrivacy:'public',membershipVerified:false}:{state:'needs_game_evidence'};
 let sakura={state:'needs_translation_provider'};
 const ja=s.localizationObservation?.jaLocalization;
 if(ja==='present')sakura={state:'already_observed_in_cache'};
 else if(ja!=='not_returned')sakura={state:'needs_localization_evidence'};
 else if(game&&s.title===game&&s.description===''&&titles[game]){
  try{
   const draft=normalizeJapaneseVideoLocalization({title:titles[game],description:''},s);
   sakura={state:'draft_ready',draft,source:'exact_game_dictionary',reviewRequired:true};
  }catch{sakura={state:'needs_translation_provider'};}
 }else if(game&&s.title===game&&titles[game])sakura={state:'title_only_candidate',title:titles[game],descriptionRequired:true};
 let hana={state:'needs_caption_evidence'};
 const caption=row.caption;
 if(caption?.state==='draft_ready'&&caption.timingVerified===true&&typeof caption.srt==='string'){
  try{
   const cues=parseSrt(caption.srt);
   hana={state:'cached_draft_review_ready',cueCount:cues.length,sourceLanguage:caption.sourceLanguage||null,targetLanguage:caption.targetLanguage||null,syntaxVerified:true,originalTimingRechecked:false,semanticQuality:'unverified'};
  }catch{hana={state:'cached_caption_invalid'};}
 }
 return {version:VERSION,grove,sakura,hana,additionalYoutubeApiCalls:0,additionalProviderCalls:0,automaticPublication:false};
}
async function runLocalPreparation({store,canWork=()=>true}){
 const report={state:'checked',inspected:0,saved:0,grovePlans:0,sakuraDrafts:0,sakuraTitleCandidates:0,hanaReviews:0,additionalYoutubeApiCalls:0,automaticPublication:false};
 if(!canWork())return {...report,state:'deferred'};
 const rows=await store.listLocalWorkerPreparation(CHANNEL,VERSION,MAX_BATCH);
 if(!Array.isArray(rows)||rows.length>MAX_BATCH)throw Error('Invalid local preparation batch');
 const batch=[],seen=new Set();
 for(const row of rows){
  if(!canWork())break;
  if(seen.has(row?.videoId))continue;
  seen.add(row?.videoId);
  const result=prepare(row);if(!result)continue;
  report.inspected++;batch.push({videoId:row.videoId,fingerprint:row.fingerprint,result});
 }
 if(!batch.length||!canWork())return report;
 const saved=new Set(await store.saveLocalWorkerPreparation(CHANNEL,VERSION,batch));
 for(const item of batch)if(saved.has(item.videoId)){
  report.saved++;
  if(item.result.grove.state==='plan_ready')report.grovePlans++;
  if(item.result.sakura.state==='draft_ready')report.sakuraDrafts++;
  if(item.result.sakura.state==='title_only_candidate')report.sakuraTitleCandidates++;
  if(item.result.hana.state==='cached_draft_review_ready')report.hanaReviews++;
 }
 return report;
}
module.exports={CHANNEL,VERSION,MAX_BATCH,prepare,runLocalPreparation};
