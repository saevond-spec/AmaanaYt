'use strict';
const {gameForTitle,gamePlaylist}=require('./game-playlist-policy');
const {titles}=require('./game-title-localizations');
const {japaneseMarketPriority}=require('./japanese-localization-worker');
const {parseSrt}=require('./timed-caption-preparation');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w',LIMIT=200;
const validId=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id);
function prepare(rows,captions,{japaneseEnabled,playlistEnabled,now=Date.now()}={}){
 if(!Array.isArray(rows)||rows.length>LIMIT||!Array.isArray(captions)||captions.length>20)throw Error('Invalid cached preparation bounds');
 const seen=new Set(),grove=[],sakura=[],hana=[];
 for(const row of rows){
  if(row.channelId!==CHANNEL||row.privacyStatus!=='public'||!validId(row.videoId)||seen.has(row.videoId)||typeof row.title!=='string')throw Error('Cached catalog scope mismatch');
  seen.add(row.videoId);
  const game=gameForTitle(row.title);
  if(playlistEnabled&&game&&!row.playlistAssigned)grove.push({videoId:row.videoId,game,canonicalPlaylistTitle:game,state:'planned_not_assigned'});
  if(japaneseEnabled&&game&&titles[game]&&row.jaLocalization==='not_returned'&&String(row.defaultLanguage||'').split('-')[0]!=='ja'){
   const exact=gamePlaylist(row.title)?.general===true&&row.descriptionEmpty===true&&row.title!==titles[game];
   sakura.push({videoId:row.videoId,game,japaneseGameName:titles[game],marketPriority:japaneseMarketPriority({snippet:{title:row.title},status:{privacyStatus:'public'}},now),state:exact?'reviewable_title_draft':'translation_context_only',...(exact?{draft:{title:titles[game],description:''}}:{})});
  }
 }
 sakura.sort((a,b)=>b.marketPriority-a.marketPriority||a.videoId.localeCompare(b.videoId));
 const captionIds=new Set();
 for(const row of captions){
  if(row.channelId!==CHANNEL||row.privacyStatus!=='public'||!validId(row.videoId)||captionIds.has(row.videoId))throw Error('Cached caption scope mismatch');
  captionIds.add(row.videoId);
  let state='structural_review_required',cueCount=null;
  try{const parsed=parseSrt(row.srt);cueCount=parsed.length;if(row.timingVerified===true&&cueCount===row.cueCount)state='cached_structure_verified';}catch{}
  hana.push({videoId:row.videoId,targetLanguage:/^[a-z]{2,3}$/.test(row.targetLanguage||'')?row.targetLanguage:null,cueCount,state,semanticQuality:'unverified',publicationVerified:false});
 }
 return {catalogInspected:rows.length,grove,sakura,hana,additionalYouTubeApiCalls:0,automaticPublication:false};
}
async function runCachedPreparation({store,env=process.env,now=Date.now()}){
 const prior=await store.getCachedRolePreparation();
 const stamp=Date.parse(prior?.checkedAt||'');
 if(Number.isFinite(stamp)&&now-stamp>=0&&now-stamp<30*60000)return {state:'not_due'};
 const state=await store.getJapaneseLocalizationAutopilotState();
 const cursor=validId(prior?.nextCursor)?prior.nextCursor:'';
 const {rows,captions}=await store.listCachedRolePreparation(CHANNEL,cursor);
 const plan=prepare(rows,captions,{japaneseEnabled:state.enabled===true,playlistEnabled:env.YOUTUBE_AUTO_PLAYLISTS!=='false',now});
 const report={...plan,checkedAt:new Date(now).toISOString(),scope:'bounded_cached_public_catalog',nextCursor:rows.length===LIMIT?rows.at(-1).videoId:null};
 await store.saveCachedRolePreparation(report);
 return {state:'prepared',catalogInspected:plan.catalogInspected,playlistPlans:plan.grove.length,localizationCandidates:plan.sakura.length,titleDrafts:plan.sakura.filter(x=>x.draft).length,captionDraftsReviewed:plan.hana.length,additionalYouTubeApiCalls:0,automaticPublication:false};
}
module.exports={prepare,runCachedPreparation,CHANNEL,LIMIT};
