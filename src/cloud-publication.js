'use strict';
const {approvedSource}=require('./cloud-private-upload');
const {publishApprovedDraft}=require('./draft-publication');
const {getYouTubeDataApiQuotaBlock}=require('./youtube-quota');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
function consent(env){
 if(env.AMAANA_CLOUD_PUBLICATION_ENABLED!=='true'||env.AMAANA_CLOUD_ORIGINALS_ENABLED!=='true')return [];
 try{
  const entries=JSON.parse(env.AMAANA_CLOUD_APPROVED_ORIGINALS||'[]');
  if(!Array.isArray(entries)||entries.length>100)return [];
  return entries.filter(x=>x?.allowAutomaticPublic===true&&/^[A-Za-z0-9_-]{11}$/.test(x.videoId||'')&&/^[a-f0-9]{64}$/.test(x.contentHash||'')&&approvedSource(env,x));
 }catch{return [];}
}
const exact=(v,id)=>v?.id===id&&v.snippet?.channelId===CHANNEL;
function createCloudPublication({store,youtube,env=process.env,clock=Date.now,logger=console,quotaBlock=getYouTubeDataApiQuotaBlock}){
 let busy=false,next=0,last={state:'awaiting_probe',publications:0};
 async function run(){
  const now=clock();if(busy||now<next)return {state:'not_due'};
  busy=true;next=now+3600000;
  try{
   const entries=consent(env);if(!entries.length)return last={state:'consent_required',publications:0};
   if(store.pool?.waitingCount>0||await quotaBlock(store,now)||!await youtube.isConnected()||!await youtube.canApprove())return last={state:'resource_or_authorization_hold',publications:0};
   // Rotate the bounded provider check across the manifest. No repeat upload.
   const offset=Math.floor(now/3600000)%entries.length;
   const candidates=[...entries.slice(offset),...entries.slice(0,offset)];
   let inspected=0,publications=0,verified=0,held=0;
   for(const entry of candidates){
    if(inspected>=3)break;
    const key=entry.contentHash,receipt=await store.getCloudUpload(key);
    if(!receipt||!['verified_private','publication_uncertain','public_verified'].includes(receipt.state)||receipt.sourceVideoId!==entry.videoId||receipt.contentHash!==key||! /^[A-Za-z0-9_-]{11}$/.test(receipt.youtubeVideoId||'')||receipt.youtubeVideoId===entry.videoId)continue;
    if(receipt.state==='public_verified')continue;
    const draft=await store.getDraft(receipt.draftId);
    if(!draft||draft.sourceType!=='youtube_cloud_original'||draft.sourceContentHash!==key||draft.sourceVideoId!==entry.videoId||draft.youtubeVideoId!==receipt.youtubeVideoId||draft.status==='excluded_by_owner'||draft.publicationStatus==='excluded'){held++;continue;}
    const id=draft.youtubeVideoId;inspected++;
    try{
     const live=await youtube.getVideo(id);
     if(!exact(live,id)){held++;continue;}
     if(live.status?.privacyStatus==='public'){
      // Recover a crashed publication claim only from exact current readback.
      // Do not overwrite an owner exclusion or a different claim.
      if(draft.publicationClaimId&&['publishing','ambiguous'].includes(draft.publicationStatus)){
       await store.finishDraftPublicationClaim(draft.id,draft.publicationClaimId,{status:'published',publicationStatus:'published',youtubePrivacyStatus:'public',youtubeUrl:'https://youtu.be/'+id,publishedAt:new Date(clock()).toISOString(),publicationError:null,publishAt:null});
      }
      await store.saveCloudUpload(key,{...receipt,state:'public_verified',publication:true,verifiedAt:new Date(clock()).toISOString()});verified++;continue;
     }
     if(receipt.state!=='verified_private'||draft.status!=='awaiting_owner_approval'||draft.publicationStatus==='ambiguous'||live.status?.privacyStatus!=='private'||live.status?.uploadStatus!=='processed'||live.processingDetails?.processingStatus!=='succeeded'){held++;continue;}
     if(draft.title!==entry.title.trim()||live.snippet?.title!==entry.title.trim()||live.snippet?.description!==entry.description||live.status?.selfDeclaredMadeForKids!==entry.madeForKids){held++;continue;}
     const source=await youtube.getVideoVisibility(entry.videoId);
     if(!exact(source,entry.videoId)||source.status?.privacyStatus!=='public'){held++;continue;}
     if(!await store.claimCloudPublish(key)){held++;continue;}
     // Only one automatic publication attempt per hash. Lost responses are
     // reconciled through exact readback, never by resending the mutation.
     await store.saveCloudUpload(key,{...receipt,state:'publication_uncertain'});
     const scopedYoutube={
      publish:async(videoId,publishAt)=>{
       if(videoId!==id||publishAt)throw Error('Unexpected publication target');
       await youtube.publish(id,null,CHANNEL);
       const check=await youtube.getVideoVisibility(id);
       if(!exact(check,id))throw Error('Publication readback identity mismatch');
       return check;
      },
      getVideo:async(videoId)=>{
       if(videoId!==id)return null;
       const check=await youtube.getVideoVisibility(id);
       return exact(check,id)?check:null;
      }
     };
     await publishApprovedDraft({draft,store,youtube:scopedYoutube,now:clock});
     const current=await youtube.getVideoVisibility(id);
     if(!exact(current,id)||current.status?.privacyStatus!=='public')throw Error('Public readback unavailable');
     await store.saveCloudUpload(key,{...receipt,state:'public_verified',publication:true,verifiedAt:new Date(clock()).toISOString()});
     publications++;verified++;
    }catch{held++;}
   }
   last={state:'checked',checkedAt:new Date(clock()).toISOString(),inspected,publications,verified,held,automaticReupload:false};
   logger.info?.(JSON.stringify({event:'amaana_cloud_publication',...last}));
   return last;
  }catch{return last={state:'unavailable',publications:0};}finally{busy=false;}
 }
 return {run,status:()=>last};
}
module.exports={createCloudPublication,consent};
