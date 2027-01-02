'use strict';
const {LOCAL_PREFLIGHT_VERSION,localMetadataPreflight}=require('./seo-local-preflight');
const {localMetadataDraft}=require('./seo-local-draft');
const {getYouTubeDataApiQuotaBlock}=require('./youtube-quota');
const {createCooperativeWorkers}=require('./offline-gemma-workers');
const {recoverLocalDraft,RECOVERY_VERSION}=require('./offline-evidence-recovery');
const TARGET='UC8C-RJ78JgAYHcNzptz2r7w';
const CAMPAIGN_TARGET=1000,MAX_BATCH=100,LOCAL_BUDGET_MS=60000,INTERVAL=5*60*1000,MAX_LIVE_AGE=12*60*1000;
function streamAdmission(live,now){
 const age=now-Date.parse(live?.lastLiveRunAt||'');
 const evidenceAgeMs=Number.isFinite(age)&&age>=0?age:null;
 const result=(mode,reason)=>({mode,reason,evidenceAgeMs,scanRunning:live?.liveRunning===true});
 if(live?.liveRunning)return result('stream_status_unverified','scan_in_progress');
 if(live?.lastLiveRunError)return result('stream_status_unverified','scan_failed');
 if(live?.lastLiveRunResult?.notConnected)return result('stream_status_unverified','not_connected');
 if(!Number.isFinite(age)||age<0)return result('stream_status_unverified','missing_or_invalid_timestamp');
 if(age>MAX_LIVE_AGE)return result('stream_status_unverified','stale_observation');
 if(live.lastLiveRunResult?.live===true)return result('twitch_live','live_confirmed');
 if(live.lastLiveRunResult?.status==='not_live'&&live.lastLiveRunResult?.live===false)return result('offline','offline_confirmed');
 return result('stream_status_unverified','unconfirmed_scan_result');
}
function offlineMode(live,now){return streamAdmission(live,now).mode;}
function createOfflineYoutubeWorker({store,youtube,seo,monetization,channelTags,liveStatus,env=process.env,now=Date.now,logger=console,quotaBlock=getYouTubeDataApiQuotaBlock}){
 const enabled=env.AMAANA_OFFLINE_YOUTUBE_WORKER==='true';
 const channelWide=env.AMAANA_CHANNEL_WIDE_COVERAGE==='true';
 const fullDrain=channelWide&&env.AMAANA_FULL_PUBLIC_DRAIN==='true';
 const team=createCooperativeWorkers({store,env,now});
 let retryTimer=null,retryCount=0,windowStarted=null;
 let running=false,timer=null,lastStart=null,last={enabled,mode:enabled?'not_checked':'disabled'};
 let continuityLoaded=false,previousReceipt=null;
 async function loadContinuity(){
  if(continuityLoaded)return;
  continuityLoaded=true;
  if(typeof store.getOfflineContinuityReceipt!=='function')return;
  try{
   const prior=await store.getOfflineContinuityReceipt(TARGET);
   const finished=Date.parse(prior?.finishedAt||''),gap=now()-finished;
   if(Number.isFinite(gap)&&gap>=0){
    previousReceipt={previousFinishedAt:prior.finishedAt,observedGapMs:gap,continuousExecutionVerified:false};
    logger.info(JSON.stringify({event:'amaana_offline_continuity',...previousReceipt,publication:false}));
   }
  }catch{logger.warn?.('Offline continuity receipt unavailable');}
 }
 const status=()=>({...last,running});
 const safeCount=n=>Number.isSafeInteger(n)&&n>=0?n:null;
 async function run(retry=false){
  if(!enabled||running||(!retry&&windowStarted!==null&&now()-windowStarted<INTERVAL))return status();
  if(retry===true){if(!timer||retryCount>=2||last.mode!=='stream_status_unverified')return status();retryCount++;}
  else{windowStarted=now();retryCount=0;if(retryTimer){clearTimeout(retryTimer);retryTimer=null;}}
  running=true;lastStart=now();
  let report={enabled,checkedAt:new Date(lastStart).toISOString(),mode:'checking',localInspected:0,localSaved:0,localDraftsReady:0,inlineRecovered:0,inlineCachedTerms:0,dispatch:[],directYouTubeApiCalls:0};
  async function check(){
   report.streamAdmission=streamAdmission(liveStatus(),now());
   report.mode=report.streamAdmission.mode;
   report.databaseAdmission=store.pool?{connections:store.pool.totalCount,idle:store.pool.idleCount,waiting:store.pool.waitingCount}:null;
   if(report.mode!=='offline')return;
   const state=await store.getSeoSyncState();
   if(state?.channelId!==TARGET||!await youtube.isConnected()){report.mode='youtube_identity_unverified';return;}
   // Optional network-admission evidence must not prevent local preparation.
   // Unknown quota is fail-closed for dispatch, never interpreted as available.
   const [queue,counts,inventory,quotaEvidence]=await Promise.all([
    store.seoQueueEligibility(TARGET),store.seoCounts(),
    Promise.resolve().then(()=>monetization.inventoryStatus()).catch(()=>null),
    Promise.resolve().then(()=>quotaBlock(store,now())).then(block=>({known:true,block}),()=>({known:false,block:null}))
   ]);
   const block=quotaEvidence.block;
   report.quotaStatusKnown=quotaEvidence.known;
   report.queue={seoPending:safeCount(queue?.total),seoRunnable:safeCount(queue?.runnableNow),seoDeferred:safeCount(queue?.retryDeferred),seoGenerating:safeCount(queue?.generating),seoExcluded:safeCount(queue?.excluded),seoApplied:safeCount(counts?.appliedTotal),monetizationDiscovered:safeCount(inventory?.totalDiscovered),monetizedVerified:safeCount(inventory?.monetized),monetizationEligibleOff:safeCount(inventory?.eligibleOff),monetizationUnverified:safeCount(inventory?.unverified),monetizationInventoryComplete:inventory?.inventoryComplete===true};
   const resumeAt=block?block.blockedUntil+(/daily quota/i.test(block.reason||'')?60000:0):0;
   // Omit the timestamp when unknown: existing consumers treat null as confirmed clear.
   if(quotaEvidence.known)report.quotaBlockedUntil=resumeAt>now()?new Date(resumeAt).toISOString():null;
   // Private metadata preparation is local-only, bounded and separate from
   // public dispatch. Respect pause, offline state and the existing full-drain mode.
   if(state.enabled!==false&&channelWide&&typeof store.reviewPrivateCatalog==='function'){
    try{
     let saved=0,batches=0;
     const deadline=now()+15000;
     for(let page=0;page<(fullDrain?3:1)&&now()<deadline&&offlineMode(liveStatus(),now())==='offline';page++){
      const batch=await store.reviewPrivateCatalog(TARGET,200);
      saved+=batch.saved||0;batches++;
      report.privateReview={...batch,saved,batches,catalogScanComplete:state.completed===true,
       metadataCoverageComplete:state.completed===true&&batch.total===batch.reviewed};
      if(!batch.saved||batch.total===batch.reviewed)break;
     }
    }catch{report.privateReview={...report.privateReview,state:'audit_failed',publication:false,automaticMetadataWrite:false,additionalYoutubeApiCalls:0,additionalAiCalls:0};}
   }
   // Independent, bounded local work remains admitted even during quota holds.
   if(state.enabled!==false&&channelWide&&typeof store.listLocalWorkerPreparation==='function'&&typeof store.saveLocalWorkerPreparation==='function'){
    const deadline=now()+10000;
    try{report.localWorkerPreparation=await require('./local-worker-preparation').runLocalPreparation({store,
     canWork:()=>now()<deadline&&offlineMode(liveStatus(),now())==='offline'});}
    catch{report.localWorkerPreparation={state:'unavailable',automaticPublication:false,additionalYoutubeApiCalls:0};}
   }
   const localDeadline=now()+LOCAL_BUDGET_MS;
   let progress=await store.offlineYoutubeProgress(TARGET);
   const summarize=p=>({target:CAMPAIGN_TARGET,prepared:p.prepared,draftsReady:p.draftsReady,noChange:p.noChange,held:p.held,remaining:Math.max(0,CAMPAIGN_TARGET-p.prepared)});
   report.campaign=summarize(progress);
   const priorityRecovery=channelWide&&typeof store.saveOfflineRecoveryBatch==='function'&&typeof store.listOfflineRecoveryCandidates==='function';
   const canWork=()=>now()<localDeadline&&offlineMode(liveStatus(),now())==='offline';
   if(state.enabled!==false&&priorityRecovery){
    report.recovery={reviewed:0,saved:0,draftsReady:0,stillHeld:0,cachedTermsReused:0,aiCalls:0};
    const held=await store.listOfflineRecoveryCandidates(TARGET,RECOVERY_VERSION,100);
    for(let offset=0;offset<held.length&&canWork();offset+=25){
     const batch=held.slice(offset,offset+25).filter(item=>item.source?.channelId===TARGET&&item.source?.privacyStatus==='public')
       .map(item=>({item,result:recoverLocalDraft(item.source,item.analysis)}));
     report.recovery.reviewed+=batch.length;
     if(!canWork())break;
     const saved=new Set(await store.saveOfflineRecoveryBatch(batch,TARGET));
     for(const {item,result} of batch)if(saved.has(item.videoId)){
      report.recovery.saved++;
      if(result.state==='draft_ready'){report.recovery.draftsReady++;report.recovery.cachedTermsReused+=result.evidence.cachedAnalysisTermsReused;}
      else report.recovery.stillHeld++;
     }
    }
   }
   if(state.enabled!==false&&channelWide&&typeof store.listRecentPublicReview==='function'&&typeof store.saveRecentPublicReview==='function'&&typeof store.recentPublicReviewProgress==='function'){
    report.recentPublic={target:200,reviewedThisCycle:0,savedThisCycle:0,aiCalls:0};
    if(canWork()){
     const recent=await store.listRecentPublicReview(TARGET,200);
     for(let offset=0;offset<recent.length&&canWork();offset+=25){
      const batch=recent.slice(offset,offset+25).filter(item=>item.source?.channelId===TARGET&&item.source?.privacyStatus==='public').map(item=>{
       const result=require('./recent-seo-draft').recentSeoDraft(item.source,item.context,item.analysis);
       return {item,result};
      });
      report.recentPublic.reviewedThisCycle+=batch.length;
      if(!canWork())break;
      const saved=await store.saveRecentPublicReview(batch,TARGET);
      report.recentPublic.savedThisCycle+=saved.length;
     }
    }
    Object.assign(report.recentPublic,await store.recentPublicReviewProgress(TARGET));
   }
   // Complete the same substantive review for the entire owned public catalog.
   // Recent work shares fingerprints and is not reprocessed in the archive lane.
   if(state.enabled!==false&&channelWide&&typeof store.listRecentPublicReview==='function'&&typeof store.saveRecentPublicReview==='function'&&typeof store.recentPublicReviewProgress==='function'){
    report.publicCopyCoverage={reviewedThisCycle:0,savedThisCycle:0,aiCalls:0};
    if(canWork()){
     const pageCap=fullDrain?4:1;
     for(let page=0;page<pageCap&&canWork();page++){
      const archive=await store.listRecentPublicReview(TARGET,500,true);
      if(!archive.length)break;
      const before=report.publicCopyCoverage.savedThisCycle;
      for(let offset=0;offset<archive.length&&canWork();offset+=25){
       const batch=archive.slice(offset,offset+25).filter(item=>item.source?.channelId===TARGET&&item.source?.privacyStatus==='public')
         .map(item=>({item,result:require('./recent-seo-draft').recentSeoDraft(item.source,item.context,item.analysis)}));
       report.publicCopyCoverage.reviewedThisCycle+=batch.length;
       if(!canWork())break;
       const saved=new Set(await store.saveRecentPublicReview(batch,TARGET,true));
       for(const entry of batch)if(saved.has(entry.item.videoId))report.publicCopyCoverage.savedThisCycle++;
      }
      if(archive.length<500||report.publicCopyCoverage.savedThisCycle===before)break;
     }
    }
    Object.assign(report.publicCopyCoverage,await store.recentPublicReviewProgress(TARGET,true));
    report.publicCopyCoverage.catalogScanComplete=state.completed===true;
    report.publicCopyCoverage.discoveredCoverageComplete=report.publicCopyCoverage.discovered>0&&report.publicCopyCoverage.reviewed===report.publicCopyCoverage.discovered;
    report.publicCopyCoverage.fullDrainEnabled=fullDrain;
   }

   if(priorityRecovery){
    report.campaign=summarize(await store.offlineYoutubeProgress(TARGET));
    if(typeof store.offlineHeldReasons==='function')report.heldReasons=await store.offlineHeldReasons(TARGET,RECOVERY_VERSION);
   }
   if(state.enabled!==false&&queue?.total>0&&(channelWide||progress.prepared<CAMPAIGN_TARGET)){
    const limit=channelWide?MAX_BATCH:Math.min(MAX_BATCH,CAMPAIGN_TARGET-progress.prepared);
    const pageCap=fullDrain&&typeof store.saveOfflinePublicBatch==='function'?16:1;
    for(let page=0;page<pageCap&&canWork();page++){
    const before=report.localSaved;
    const items=await store.listOfflineYoutubeCandidates(TARGET,LOCAL_PREFLIGHT_VERSION,limit,channelWide);
    if(!items.length)break;
    const bulk=channelWide&&typeof store.saveOfflinePublicBatch==='function';
    const prepared=[];
    const record=(entry)=>{
     report.localSaved++;
     if(entry.result.localDraft.state==='draft_ready')report.localDraftsReady++;
     if(entry.recovered){report.inlineRecovered++;report.inlineCachedTerms+=entry.recovered.evidence.cachedAnalysisTermsReused;}
    };
    const flush=async()=>{
     if(!prepared.length)return;
     if(now()>=localDeadline||offlineMode(liveStatus(),now())!=='offline'){prepared.length=0;return;}
     const batch=prepared.splice(0);
     const saved=new Set(await store.saveOfflinePublicBatch(batch,TARGET));
     for(const entry of batch)if(saved.has(entry.item.videoId))record(entry);
     report.bulkTransactions=(report.bulkTransactions||0)+1;
    };
    for(const item of items.slice(0,limit)){
     if(now()>=localDeadline)break;
     if(offlineMode(liveStatus(),now())!=='offline')break;
     if(item.source?.channelId!==TARGET||item.source?.privacyStatus!=='public')continue;
     const result=localMetadataPreflight(item.source,item.context);
     result.localDraft=localMetadataDraft(item.source,item.context);
     let recovered=null;
     if(result.localDraft.state==='needs_evidence'){
      const candidate=recoverLocalDraft(item.source,item.analysis);
      if(candidate.state==='draft_ready'){recovered=candidate;result.localDraft={...candidate,recoveryVersion:RECOVERY_VERSION};}
     }
     report.localInspected++;
     const entry={item,result,recovered};
     if(bulk){prepared.push(entry);if(prepared.length>=25)await flush();}
     else if(await store.saveOfflineYoutubePreparation(item,result,TARGET,channelWide))record(entry);
    }
    if(bulk)await flush();
    if(items.length<limit||report.localSaved===before)break;
    }
   }
   report.campaign=summarize(await store.offlineYoutubeProgress(TARGET));
   if(offlineMode(liveStatus(),now())!=='offline'){report.mode='stream_state_changed';return;}
   if(!priorityRecovery) {
   if(state.enabled!==false&&typeof store.listOfflineRecoveryCandidates==='function'&&typeof store.saveOfflineRecovery==='function'){
    report.recovery={reviewed:0,saved:0,draftsReady:0,stillHeld:0,cachedTermsReused:0,aiCalls:0};
    const held=await store.listOfflineRecoveryCandidates(TARGET,RECOVERY_VERSION,25);
    for(const item of held.slice(0,25)){
     if(now()>=localDeadline||offlineMode(liveStatus(),now())!=='offline')break;
     if(item.source?.channelId!==TARGET||item.source?.privacyStatus!=='public')continue;
     const result=recoverLocalDraft(item.source,item.analysis);
     report.recovery.reviewed++;
     if(!await store.saveOfflineRecovery(item,result,TARGET))continue;
     report.recovery.saved++;
     if(result.state==='draft_ready'){report.recovery.draftsReady++;report.recovery.cachedTermsReused+=result.evidence.cachedAnalysisTermsReused;}
     else report.recovery.stillHeld++;
    }
    report.campaign=summarize(await store.offlineYoutubeProgress(TARGET));
    if(typeof store.offlineHeldReasons==='function')report.heldReasons=await store.offlineHeldReasons(TARGET,RECOVERY_VERSION);
   }
   }
   if(offlineMode(liveStatus(),now())!=='offline'){report.mode='stream_state_changed';return;}
   if(state.enabled!==false&&env.AMAANA_GEMMA_WORKERS==='true'){
    try{report.cooperative=await team.run(TARGET,()=>offlineMode(liveStatus(),now())==='offline');}catch{report.cooperative={state:'cooperative_worker_error'};}
   }
   if(offlineMode(liveStatus(),now())!=='offline'){report.mode='stream_state_changed';return;}
   if(channelWide&&typeof store.offlineChannelCoverage==='function'){
    report.channelCoverage={...await store.offlineChannelCoverage(TARGET,LOCAL_PREFLIGHT_VERSION),catalogScanComplete:state.completed===true,mode:'all_discovered_public_queue'};
   }
   if(channelWide&&env.AMAANA_VIDIQ_TREND_PRIORITY==='true'&&typeof store.vidiqTrendCoverage==='function'){
    try{report.vidiqTrendCoverage=await store.vidiqTrendCoverage(TARGET);}catch{report.vidiqTrendCoverage={state:'audit_failed'};}
   }
   if(channelWide&&env.AMAANA_MILLION_VIEW_CAMPAIGN==='true'&&typeof store.millionViewCampaignCoverage==='function'){
    try{report.millionViewCampaign=await store.millionViewCampaignCoverage(TARGET);}catch{report.millionViewCampaign={state:'audit_failed'};}
   }
   if(channelWide&&env.AMAANA_MILLION_VIEW_CAMPAIGN==='true'&&typeof store.auditAmbiguousUploadCandidates==='function'){
    try{report.uploadReconciliation=await store.auditAmbiguousUploadCandidates(TARGET,state.completed===true);}
    catch{report.uploadReconciliation={state:'audit_failed',automaticBinding:false,automaticRetry:false};}
   }
   if(channelWide&&typeof store.offlineViralBenchmark==='function'){
    try{report.viralBenchmark=await store.offlineViralBenchmark(TARGET);}catch{report.viralBenchmark={state:'audit_failed'};}
   }
   if(typeof store.youtubeQuotaAttemptSummary==='function'){
    try{report.quotaAccounting=await store.youtubeQuotaAttemptSummary(require('./youtube-quota').youtubeQuotaDate(now()));}
    catch{report.quotaAccounting={state:'unavailable'};}
   }
   if(!report.quotaStatusKnown){report.mode='offline_local_only_quota_unknown';return;}
   // The persisted provider pause is separate from the application's daily
   // reserve. Use the same general bucket limit as the network admission layer.
   // Local draft work above is unaffected.
   if(typeof store.youtubeQuotaAttemptSummary==='function'){
    const q=report.quotaAccounting,quota=require('./youtube-quota');
    const rows=q?.methods;
    const valid=q?.date===quota.youtubeQuotaDate(now())&&Array.isArray(rows)&&rows.every(r=>
     ['general','search','upload'].includes(r?.bucket)&&Number.isSafeInteger(r.estimatedUnits)&&r.estimatedUnits>=0);
    const general=valid?rows.filter(r=>r.bucket==='general').reduce((n,r)=>n+r.estimatedUnits,0):null;
    if(!Number.isSafeInteger(general)){report.mode='offline_local_only_quota_unknown';return;}
    const limit=quota.quotaAdmissionLimit('general');
    report.localQuotaAdmission={generalEstimatedUnits:general,limit,scope:'application_attempts_only',blocked:general>=limit};
    if(general>=limit){
     report.localQuotaAdmission.retryAt=new Date(quota.nextYoutubeQuotaReset(now())).toISOString();
     report.mode='offline_local_only_reserve';return;
    }
   }

   if(report.quotaBlockedUntil){report.mode='offline_local_only_quota';return;}
   // Private SEO has separate owner opt-in and per-video receipts. The catalog
   // review above remains local even during a quota pause.
   if (env.AMAANA_PRIVATE_SEO_CHANNEL===TARGET && channelWide && state.enabled!==false &&
       report.privateReview && report.privateReview.state!=='audit_failed' &&
       report.localQuotaAdmission?.blocked===false) {
    report.privateSeo=await require('./private-seo').runPrivateSeo({
     store,youtube,enabled:true,admit:()=>offlineMode(liveStatus(),now())==='offline'
    });
    report.directYouTubeApiCalls+=report.privateSeo.requests;
    logger.info(JSON.stringify({event:'amaana_private_seo',...report.privateSeo}));
   }
   if(state.enabled!==false&&(queue?.runnableNow>0||!state.completed)){
    if(seo.scheduleOfflineBacklog())report.dispatch.push('seo_backlog');
   }
   // Use existing throttled schedulers; never force a rescan or bypass permissions.
   if(monetization.status().enabled&&!monetization.status().authorizationBlocked){monetization.schedule();report.dispatch.push('monetization_scheduler_checked');}
   if(channelTags.enabled){channelTags.schedule();report.dispatch.push('channel_tags_scheduler_checked');}
   report.mode='offline_queue_checked';
  }
  try{await loadContinuity();await check();}catch{report.mode='check_failed';}
  finally{
   try{
    if(typeof store.saveOfflineContinuityReceipt==='function'){
     const receipt={checkedAt:report.checkedAt,finishedAt:new Date(now()).toISOString(),mode:report.mode,
      localSaved:report.localSaved,publicReviewSaved:report.publicCopyCoverage?.savedThisCycle||0};
     report.continuityReceiptSaved=await store.saveOfflineContinuityReceipt(TARGET,receipt)===true;
    }
   }catch{report.continuityReceiptSaved=false;}
   finally{running=false;last=report;logger.info(JSON.stringify({event:'amaana_offline_youtube_queue',...report}));}
  }
  if(timer&&report.mode==='stream_status_unverified'&&report.streamAdmission?.reason==='scan_in_progress'&&retryCount<2&&!retryTimer){
   retryTimer=setTimeout(()=>{retryTimer=null;void run(true);},15000);retryTimer.unref?.();
  }
  return status();
 }
 function start(){if(!enabled||timer)return;timer=setInterval(()=>{void run();},INTERVAL);timer.unref?.();const initial=setTimeout(()=>{void run();},15000);initial.unref?.();}
 return {start,run,status};
}
module.exports={createOfflineYoutubeWorker,offlineMode,streamAdmission,TARGET};
