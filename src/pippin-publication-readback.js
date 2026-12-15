'use strict';
const {receiptMatches,publicReceipt}=require('./approved-evidence-publication');
const {getYouTubeDataApiQuotaBlock,callYouTubeDataApi,youtubeQuotaDate,quotaAdmissionLimit,nextYoutubeQuotaReset}=require('./youtube-quota');
const ID='47053ed9-ec05-4f59-a68e-54c2e947090a',CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
function valid(d){return receiptMatches(d)&&/^[A-Za-z0-9_-]{11}$/.test(d.youtubeVideoId||'')&&d.publicationStatus==='published'&&d.previewPublicReadback===true&&d.status!=='excluded_by_owner'&&!d.youtubeUploadIntentId;}
function catalogClassification(catalog){
 return !catalog?'missing_catalog_record':catalog.source?.channelId!==CHANNEL?'catalog_channel_mismatch':catalog.source?.privacyStatus!=='public'?'catalog_visibility_mismatch':!Number.isFinite(Date.parse(catalog.source?.publishedAt||''))?'catalog_date_missing':'catalog_public_match';
}
function createPippin({store,youtube,clock=Date.now,logger=console,quotaBlock=getYouTubeDataApiQuotaBlock,callApi=callYouTubeDataApi}){
 let busy=false,next=0;
 async function run(){
  const now=clock();if(busy||now<next)return {state:'not_due'};
  busy=true;next=now+300000;
  try{
   const d=await store.getDraft(ID);
   // The local lane has its own admission and never consumes YouTube quota.
   if(typeof store.claimPippinLocalHour==='function')try{
    if(await store.claimPippinLocalHour(new Date(now).toISOString().slice(0,13))){
     let catalogState='not_checked',state='no_completed_receipt',receiptVideoId=null;
     if(valid(d)){
      const catalog=await store.getSeoVideo(d.youtubeVideoId);
      const current=await store.getDraft(ID);
      if(valid(current)&&current.youtubeVideoId===d.youtubeVideoId){
       state='local_receipt_observed';receiptVideoId=d.youtubeVideoId;
       catalogState=catalogClassification(catalog);
      }else state='receipt_changed';
     }
     const local={state,catalogState,receiptVideoId,checkedAt:new Date(clock()).toISOString(),liveVisibilityVerified:false,additionalYoutubeApiCalls:0,automaticBinding:false,automaticRetry:false,publication:false};
     await store.savePippinLocalReport(local);
     logger.info?.(JSON.stringify({event:'amaana_pippin_local_audit',state,catalogState,checkedAt:local.checkedAt,additionalYoutubeApiCalls:0,liveVisibilityVerified:false}));
    }
   }catch{logger.warn?.('Pippin local audit unavailable');}
   if(!valid(d))return {state:'no_completed_receipt'};
   if(await quotaBlock(store,now))return {state:'quota_hold'};
   if(!await youtube.isConnected())return {state:'authorization_required'};
   // Do not spend the one daily verification claim on a known local reserve
   // denial. The API client still enforces atomic admission on the actual read.
   if(typeof store.youtubeQuotaAttemptSummary==='function'){
    const day=youtubeQuotaDate(now);
    let ledger;
    try{ledger=await store.youtubeQuotaAttemptSummary(day);}catch{return {state:'local_quota_unknown'};}
    if(ledger?.date!==day||ledger.scope!=='application_attempts_only'||!Array.isArray(ledger.methods)||
       ledger.methods.some(r=>!['general','search','upload'].includes(r?.bucket)||!Number.isSafeInteger(r.estimatedUnits)||r.estimatedUnits<0))
      return {state:'local_quota_unknown'};
    const used=ledger.methods.filter(r=>r.bucket==='general').reduce((sum,r)=>sum+r.estimatedUnits,0);
    if(!Number.isSafeInteger(used))return {state:'local_quota_unknown'};
    if(used>=quotaAdmissionLimit('general'))return {state:'local_quota_hold',retryAt:new Date(nextYoutubeQuotaReset(now)).toISOString()};
   }
   if(!await store.claimPippinDay(new Date(now).toISOString().slice(0,10))){next=now+3600000;return {state:'already_checked'};}
   next=now+3600000;
   const id=d.youtubeVideoId;
   let state='readback_unavailable',catalogState='not_checked',publicVideoId=null;
   try{
    const live=await callApi(store,()=>youtube.getVideoVisibility(id),now);
    const current=await store.getDraft(ID);
    if(!valid(current)||current.youtubeVideoId!==id)state='receipt_changed';
    else if(publicReceipt(live,id)){
     state='public_verified';publicVideoId=id;
    }else state=!live?'video_not_returned':live.id!==id||live.snippet?.channelId!==CHANNEL?'identity_mismatch':['private','unlisted'].includes(live.status?.privacyStatus)?'no_longer_public':'visibility_unknown';
   }catch{state='readback_unavailable';}
   // Cached catalog evidence is independent of the current provider result.
   // A cached public entry never upgrades a missing live video to public.
   if(state!=='receipt_changed')try{
    const current=await store.getDraft(ID);
    if(!valid(current)||current.youtubeVideoId!==id){state='receipt_changed';publicVideoId=null;}
    else{
     const catalog=await store.getSeoVideo(id);
     catalogState=catalogClassification(catalog);
    }
   }catch{catalogState='catalog_read_unavailable';}
   const report={state,catalogState,readbackMethod:'minimal_snippet_status',receiptVideoId:state==='receipt_changed'?null:id,checkedAt:new Date(clock()).toISOString(),historicalReceipt:true,currentPublicVerified:state==='public_verified',publicVideoId,automaticBinding:false,automaticRetry:false,publication:false};
   await store.savePippinReport(report);
   const {receiptVideoId:privateReceiptId,...publicReport}=report;
   logger.info?.(JSON.stringify({event:'amaana_pippin_publication_readback',...publicReport}));
   return {state};
  }catch{return {state:'unavailable'};}finally{busy=false;}
 }
 return {run,status:async()=>{
  const live=await store.getPippinReport()||{state:'awaiting_first_check',currentPublicVerified:false};
  const local=typeof store.getPippinLocalReport==='function'?await store.getPippinLocalReport():null;
  return {...live,localAudit:local};
 }};
}
module.exports={createPippin,valid};
