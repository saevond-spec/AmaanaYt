'use strict';
const TARGET='UC8C-RJ78JgAYHcNzptz2r7w';
// Local staging is not a live ownership check or authorization to publish.
// Reuse the existing independent verifier and full catalog uniqueness gate.
async function stageCachedDescriptions({store,state,env=process.env,logger=console,peers=null,limit=3}){
 if(env.SEO_AUTO_PUBLISH!=='true'||env.AMAANA_FULL_PUBLIC_DRAIN!=='true'||state?.channelId!==TARGET||
   state.enabled===false||state.completed!==true||typeof store.listLocalDescriptionCandidates!=='function'||
   typeof store.stageLocalDescriptionPackage!=='function')return {state:'not_eligible',staged:0};
 try{
  const count=Number(await store.countPublicSeoVideos(TARGET));
  const metadataPeers=peers||await store.listPublicSeoMetadata(TARGET,5000);
  if(!Number.isSafeInteger(count)||count<=0||count>5000||!Array.isArray(metadataPeers)||metadataPeers.length!==count||
    new Set(metadataPeers.map(p=>p.videoId)).size!==count)return {state:'catalog_unverified',staged:0};
  const {localDescriptionPackage}=require('./local-description-fallback');
  const {findMetadataConflicts}=require('./metadata-uniqueness');
  const specialists=require('./local-seo-specialists');
  let staged=0,inspected=0,held=0,verified=0,marketRanked=0;
  const rejectedByReason={};const noteReject=reason=>{rejectedByReason[reason]=(rejectedByReason[reason]||0)+1;};
  const candidates=await store.listLocalDescriptionCandidates(TARGET,500);
  const ordered=env.AMAANA_VIDIQ_TREND_PRIORITY==='true'?specialists.rankCandidates(candidates):candidates;
  for(const candidate of ordered){
   if(staged>=Math.min(3,Math.max(0,limit)))break;
   inspected++;
   if(candidate.source?.channelId!==TARGET)continue;
   const pkg=localDescriptionPackage(candidate.source,noteReject);
   if(!pkg){held++;continue;}
   if(!specialists.verifyDescriptionSwap(candidate.source,pkg,TARGET)){held++;noteReject('independent_verifier_rejected');continue;}
   verified++;
   if(env.AMAANA_VIDIQ_TREND_PRIORITY==='true'&&specialists.marketRank(candidate.source)>0)marketRanked++;
   if(findMetadataConflicts({title:pkg.titles.search[0],description:pkg.description,videoId:candidate.videoId,peers:metadataPeers}).length){held++;noteReject('metadata_conflict');continue;}
   if(await store.stageLocalDescriptionPackage(candidate,TARGET,pkg)){
    staged++;
    // Protect later candidates in this batch against a newly staged proposal.
    const peer=metadataPeers.findIndex(p=>p.videoId===candidate.videoId);
    if(peer>=0)metadataPeers[peer]={...metadataPeers[peer],title:pkg.titles.search[0],description:pkg.description};
   }
  }
  const result={state:'checked',inspected,staged,held,verified,marketRanked,aiCalls:0,additionalYoutubeApiCalls:0,publication:false,rejectedByReason};
  logger.info?.(JSON.stringify({event:'amaana_local_description_fallback',...result}));
  return result;
 }catch(error){logger.warn?.('Local description fallback deferred: '+String(error.message).slice(0,160));return {state:'unavailable',staged:0};}
}
module.exports={stageCachedDescriptions};
