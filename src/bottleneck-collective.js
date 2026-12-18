'use strict';
const {taskForRole}=require('./bottleneck-role-tasks');
const {ids:seoSubtaskIds}=require('./collective-seo-tasks');
const {personalityForRole}=require('./bottleneck-personalities');
// Each role owns exactly one audit finding. No role receives secrets, creates
// provider clients, or grants itself new write permissions. Existing workers
// remain the only executors and retain their quota/consent safeguards.
const definitions = [
[1,'monetization-permission','monetization','regularVideoAction','studio_required','blocked'],
[2,'japanese-provider','localization','status','error','blocked'],
[3,'shorts-publication','native','publishing',false,'blocked'],
[4,'native-clips-activation','native','active',false,'blocked'],
[5,'youtube-source-media','external',null,null,'unverified'],
[6,'legacy-upload-reconciliation','uploads','missingTimestampNoMatch',0,'remaining'],
[7,'historical-short-receipt','external',null,null,'unverified'],
[8,'video-analysis-permission','external',null,null,'unverified'],
[9,'campaign-growth','campaign','currentLifetimeViews',null,'missing'],
[10,'twitch-vod-write','external',null,null,'unsupported'],
[11,'monetization-inventory','monetization','unverified',0,'remaining'],
[12,'seo-publication-backlog','queue','seoRunnable',0,'remaining'],
[13,'seo-substantive-quality','copy','narrowDrafts',0,'remaining'],
[14,'footage-analysis-coverage','coverage','cachedAnalysis',null,'observed'],
[15,'gta-playlist-cap','external',null,null,'unverified'],
[16,'archive-throttling','archive','throttled',0,'remaining'],
[17,'stale-seo-receipts','coverage','staleReceipts',0,'remaining'],
[18,'translation-backoff','localization','retryAfter',null,'retry'],
[19,'shared-quota','offline','quotaBlockedUntil',null,'retry'],
[20,'hosting-continuity','external',null,null,'risk'],
[21,'shorts-1080p-quality','external',null,null,'unverified'],
[22,'seo-title-mismatch','readback','titleMismatches',0,'remaining'],
[23,'seo-readback-completeness','readback','unresolved',0,'remaining'],
[24,'safe-incremental-change','held','no_safe_incremental_change',0,'remaining'],
[25,'topic-evidence','held','insufficient_topic_evidence',0,'remaining'],
[26,'source-constraints','held','source_constraints',0,'remaining'],
[27,'tag-budget','held','tag_budget',0,'remaining'],
[28,'work-coordination','external',null,null,'risk'],
[29,'japanese-subtitles-dubbing','external',null,null,'unverified'],
[30,'future-monetization-defaults','external',null,null,'unverified'],
[31,'repository-exposure','external',null,null,'risk'],
[32,'single-instance-hosting','external',null,null,'risk'],
[33,'memory-pressure','process','rssBytes',null,'observed'],
[34,'cpu-allocation','external',null,null,'risk'],
[35,'database-identity','external',null,null,'unverified'],
[36,'database-pool','external',null,null,'risk'],
[37,'deployment-continuity','process','uptimeSeconds',null,'observed'],
[38,'http-metrics','external',null,null,'unverified'],
[39,'tiktok-delivery','external',null,null,'unverified'],
[40,'owner-session-lifetime','external',null,null,'risk'],
[41,'source-security-audit','external',null,null,'unverified'],
[42,'studio-action-queue','monetization','regularVideoAction','studio_required','blocked']
];
const scheduledIds = new Set([2,11]);
const triggerIds = new Set([4,9,10,12,16,20,24]);
const safeScalar = v => typeof v==='number'&&Number.isFinite(v) || typeof v==='boolean' ||
  typeof v==='string'&&(/^[a-z_]{1,40}$/.test(v)||/^\d{4}-\d\d-\d\dT[0-9:.+Z-]+$/.test(v));
function evaluateRole(def,snap,stamp){
 const [id,name,group,key,expected,mode]=def;
 const source=snap[group];
 let value=key&&source?source[key]:undefined;
 const offlineGroup=['offline','uploads','campaign','queue','copy','coverage','held'].includes(group);
 const age=Number.isFinite(stamp)?stamp-Date.parse(snap.offline?.checkedAt||''):null;
 if(offlineGroup&&age!==null&&(!Number.isFinite(age)||age<0||age>900000))value=undefined;
 let state='unverified';
 if(group==='external') state=mode;
 else if(value===undefined) state='unverified';
 else if(mode==='missing') state=value===null?'blocked':safeScalar(value)?'observed':'unverified';
 else if(mode==='retry') state=value===null?'no_current_hold':safeScalar(value)?'hold_recorded':'unverified';
 else if(mode==='remaining') state=typeof value==='number'&&value>=0?(value>0?'remaining':'none_reported'):'unverified';
 else if(mode==='observed') state=safeScalar(value)?'observed':'unverified';
 else if(mode==='blocked') state=value===expected?'blocked':safeScalar(value)?'observed':'unverified';
 return {id,name,mode:scheduledIds.has(id)?'existing_worker_dispatch':triggerIds.has(id)?'existing_trigger_delegate':seoSubtaskIds.includes(id)?'existing_subtask_delegate':'diagnostic',state,
   ...(safeScalar(value)||value===null?{value}:{}),
   ...(group==='offline'||['uploads','campaign','queue','copy','coverage','held'].includes(group)?{observedAt:snap.offline?.checkedAt||null}:{})};
}
// Ranking is advisory; no score can grant a permission or force a write.
// Explicit evidence handoffs, never dispatches or permission grants.
function shortsHandoffs(off,native,stamp){
 const age=stamp-Date.parse(off?.checkedAt||''),fresh=Number.isFinite(age)&&age>=0&&age<=900000;
 const count=v=>Number.isSafeInteger(v)&&v>=0?v:null;
 const p=fresh?off.privateReview:null,u=fresh?off.uploadReconciliation:null;
 const reviewed=count(p?.reviewed),total=count(p?.total),short=count(p?.shortDurationCandidates),long=count(p?.longSourceCandidates);
 const privateReady=reviewed!==null&&total!==null&&reviewed<=total&&p?.publication===false;
 const ambiguous=count(u?.reviewed);
 const quota=fresh&&off.quotaBlockedUntil===null?'clear_observed':fresh&&Date.parse(off.quotaBlockedUntil)>stamp?'hold':'unverified';
 return {sourceAt:fresh?off.checkedAt:null,fresh,privateReview:privateReady?{reviewed,total,shortDurationCandidates:short,longSourceCandidates:long,sourceMediaVerified:false}:null,
  links:[
   {from:5,to:4,state:privateReady?'metadata_candidates_only':'await_evidence',nextAction:'obtain_authorized_original_media'},
   {from:4,to:21,state:native?.ready===true?'renderer_ready_no_source_proof':'await_renderer',nextAction:'verify_real_gameplay_render'},
   {from:21,to:3,state:'await_visual_and_source_verification',nextAction:'require_exact_media_receipt'},
   {from:6,to:3,state:ambiguous===null?'await_evidence':ambiguous>0?'unresolved_uploads':'no_unresolved_in_receipt',reviewed:ambiguous,nextAction:'never_retry_uncertain_upload'},
   {from:19,to:3,state:quota,nextAction:'respect_shared_quota'},
   {from:3,to:9,state:'await_verified_publication',nextAction:'track_only_confirmed_uploads'}
  ],additionalExternalApiCalls:0,publication:false};
}
function rankRoles(roles){
 const stateWeight={blocked:5,unsupported:5,remaining:4,hold_recorded:4,risk:3,unverified:2,observed:1,none_reported:0,no_current_hold:0};
 const impact=id=>id<=10?5:id<=20?4:id<=30?3:2;
 return roles.map(role=>{
  const weight=stateWeight[role.state]??0;
  const delegate=role.mode==='existing_worker_dispatch'||role.mode==='existing_trigger_delegate'||role.mode==='existing_subtask_delegate';
  const action=weight===0?'monitor':role.state==='blocked'||role.state==='unsupported'?'resolve_dependency':role.state==='hold_recorded'?'respect_hold':role.state==='remaining'&&delegate?'existing_delegate_only':'investigate';
  return {id:role.id,score:impact(role.id)*weight,action};
 }).sort((a,b)=>b.score-a.score||a.id-b.id);
}

// Turn existing owned-worker observations into bounded, actionable evidence
// receipts. Absence/staleness is never interpreted as zero outstanding work.
function snapshotRoleReceipts(snap,stamp,priorProcess){
 const receipts={};
 const count=(v)=>Number.isSafeInteger(v)&&v>=0?v:null;
 const at=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))?new Date(v).toISOString():null;
 const observed=at(snap.offline?.checkedAt),age=observed?stamp-Date.parse(observed):Infinity;
 const fresh=age>=0&&age<=15*60*1000;
 const put=(id,sourceAt,data)=>{receipts[id]=data?{state:'worker_returned',sourceAt,...data}:{state:'await_local_execution',reason:'missing_or_stale_evidence'};};
 const selected=(obj,keys)=>{const out={};for(const key of keys){const n=count(obj?.[key]);if(n!==null)out[key]=n;}return out;};
 const u=snap.uploads;
 const upload=fresh&&u?.automaticBinding===false&&u?.automaticRetry===false&&count(u.reviewed)!==null?selected(u,['reviewed','uniqueReviewCandidates','metadataOnlyReviewCandidates','nonprivateReviewCandidates','missingTimestampNoMatch','ambiguous','noCachedMatch','insufficientEvidence']):null;
 put(6,observed,upload&&{...upload,automaticBinding:false,automaticRetry:false,nextAction:upload.reviewed===0?'monitor':'owner_receipt_review'});
 const copy=snap.copy, c=fresh&&count(copy?.narrowDrafts)!==null?selected(copy,['discovered','reviewed','narrowDrafts','substantiveDrafts','unreviewed','insufficientTopicEvidence','noSubstantiveEvidenceSupportedChange']):null;
 put(13,observed,c&&{...c,nextAction:c.narrowDrafts>0?'prioritize_substantive_rework':'monitor',published:false});
 const hold=(value)=>value===null?{holdUntil:null,active:false,nextAction:'respect_existing_scheduler'}:at(value)?{holdUntil:at(value),active:Date.parse(value)>stamp,nextAction:Date.parse(value)>stamp?'respect_hold':'existing_scheduler_only'}:null;
 put(18,new Date(stamp).toISOString(),hold(snap.localization?.retryAfter));
 put(19,observed,fresh?hold(snap.offline?.quotaBlockedUntil):null);
 const rb=snap.readback,n=count(rb?.titleMismatches);
 put(22,new Date(stamp).toISOString(),n===null?null:{...selected(rb,['titleMismatches','verified','mismatch','unchecked']),nextAction:n>0?'review_title_mismatches':'monitor',automaticOverwrite:false});
 for(const [id,key,nextAction] of [[25,'insufficient_topic_evidence','seek_corroborated_topic_evidence'],[26,'source_constraints','preserve_source_claims'],[27,'tag_budget','preserve_substantive_tags']]){
  const n=fresh&&Array.isArray(snap.offline?.heldReasons)?count(snap.held?.[key]??0):null;
  put(id,observed,n===null?null:{heldCount:n,nextAction:n>0?nextAction:'monitor',automaticOverride:false});
 }
 const rss=count(snap.process?.rssBytes),uptime=count(snap.process?.uptimeSeconds);
 const previousRss=count(priorProcess?.rssBytes),previousUptime=count(priorProcess?.uptimeSeconds);
 put(33,new Date(stamp).toISOString(),rss===null?null:{rssBytes:rss,deltaBytes:previousRss===null?null:rss-previousRss,hostMemoryLimitVerified:false,nextAction:'observe_memory_trend'});
 put(37,new Date(stamp).toISOString(),uptime===null?null:{uptimeSeconds:uptime,deltaSeconds:previousUptime===null?null:uptime-previousUptime,hostUptimeVerified:false,nextAction:'observe_process_continuity'});
 return receipts;
}


function remainingRoleReceipts(snap,stamp,runtime={},db=null){
 const at=new Date(stamp).toISOString(),out={};
 const count=v=>Number.isSafeInteger(v)&&v>=0?v:null;
 const pick=(obj,keys)=>Object.fromEntries(keys.filter(k=>count(obj?.[k])!==null).map(k=>[k,obj[k]]));
 const put=(id,data,state='worker_returned')=>{out[id]=data?{state,sourceAt:at,...data}:{state:'await_local_execution',reason:'evidence_unavailable'};};
 const mon=snap.monetization||{},known=mon.regularVideoAction==='studio_required';
 const inv=pick(mon,['totalDiscovered','publicVideos','monetized','eligibleOff','unverified','restricted','visibilityUnknown']);
 put(1,known?{...inv,studioRequired:true,regularVideoPermissionVerified:false,nextAction:'owner_studio_access'}:null,'dependency_blocked');
 const nat=snap.native||{};
 put(3,typeof nat.publishing==='boolean'?{nativePublishing:nat.publishing,renderReady:nat.ready===true,shortsPublicationVerified:false,nextAction:'reconcile_existing_publication_receipts'}:null,nat.publishing===false?'dependency_blocked':'worker_returned');
 const u=snap.uploads,age=stamp-Date.parse(snap.offline?.checkedAt||'');
 put(7,age>=0&&age<=900000&&u?.automaticBinding===false&&u?.automaticRetry===false&&count(u.reviewed)!==null?{...pick(u,['reviewed','missingTimestampNoMatch','noCachedMatch','ambiguous','insufficientEvidence']),automaticRetry:false,historicalIdentityVerified:false,nextAction:'owner_receipt_review'}:null);
 const v=runtime.vision;
 put(8,typeof v?.enabled==='boolean'?{configured:v.enabled,providerCount:Array.isArray(v.configuredProviders)?v.configuredProviders.length:null,providerPermissionVerified:false,nextAction:'existing_provider_probe_only'}:null,v?.enabled===false?'dependency_blocked':'worker_returned');
 const rb=snap.readback||{};
 put(28,count(rb.titleMismatches)!==null?{...pick(rb,['titleMismatches','descriptionMismatches','tagMismatches','unchecked']),workAttributionVerified:false,automaticOverwrite:false,nextAction:'reconcile_before_regeneration'}:null);
 put(30,known?{studioRequired:true,defaultsVerified:false,nextAction:'verify_defaults_in_studio'}:null,'dependency_blocked');
 const p=runtime.publicAudit;
 put(31,p?.state==='observed'?{...pick(p,['checked','riskyNames','symlinks']),repositoryVisibilityVerified:false,nextAction:'review_public_asset_exposure'}:null);
 const uptime=count(snap.process?.uptimeSeconds);
 put(32,uptime===null?null:{uptimeSeconds:uptime,instanceCountVerified:false,hostContinuityVerified:false,nextAction:'observe_restart_and_host_evidence'});
 put(35,db&&typeof db.configuredIdentityMatches==='boolean'?{...db,exactProjectIdentityVerified:false,nextAction:'verify_configured_database_identity'}:null,db?.configuredIdentityMatches===false?'dependency_blocked':'worker_returned');
 const h=runtime.http;
 put(38,count(h?.completed)>0?{...pick(h,['completed','serverErrors','clientErrors']),meanMs:Number.isFinite(h.meanMs)?h.meanMs:null,maxMs:Number.isFinite(h.maxMs)?h.maxMs:null,scope:'current_process_completed_requests',hostMetricsVerified:false}:null);
 const r=runtime.ribbon;
 put(39,r&&/^[a-z_]{1,60}$/.test(r.state||'')&&Number.isFinite(Date.parse(r.at))?{sourceAt:r.at,deliveryState:r.state,publicationVerified:r.publicationVerified===true,receiptPersisted:r.receiptPersisted===true,externalPlatform:'bluesky',tiktokVerified:false}:null);
 const s=runtime.session;
 put(40,s&&count(s.maxAgeMs)!==null?{httpOnly:s.httpOnly===true,secure:s.secure===true,sameSiteLax:s.sameSiteLax===true,maxAgeMs:s.maxAgeMs,rolling:s.rolling===true,saveUninitialized:s.saveUninitialized===true,secretConfigured:s.secretConfigured===true,sessionSecurityAuditComplete:false}:null);
 put(41,p?.state==='observed'&&s?{riskyNames:count(p.riskyNames),symlinks:count(p.symlinks),helmetInstalled:runtime.helmetInstalled===true,trustProxyConfigured:runtime.trustProxy===true,sessionHttpOnly:s.httpOnly===true,sessionSecure:s.secure===true,fullSecurityAuditVerified:false,nextAction:'review_runtime_controls'}:null);
 put(42,known?{...inv,studioRequired:true,inventoryComplete:mon.inventoryComplete===true,shortsModuleVerified:false,nextAction:'resolve_studio_action_queue'}:null,'dependency_blocked');
 return out;
}

// Review-only catalog leads. Private IDs never enter the shared role receipt or logs.
async function ownedMomentCandidates(pool){
 const {rows}=await pool.query(`SELECT q."videoId",v.visibility,q.moments,q.highlights,q."hasAnalysis"
 FROM (VALUES ('public'),('private')) v(visibility)
 CROSS JOIN LATERAL (
  SELECT p.video_id AS "videoId",
   CASE WHEN jsonb_typeof(a.analysis->'moments')='array' THEN jsonb_array_length(a.analysis->'moments') ELSE 0 END AS moments,
   CASE WHEN jsonb_typeof(a.analysis->'gameplayHighlights')='array' THEN jsonb_array_length(a.analysis->'gameplayHighlights') ELSE 0 END AS highlights,
   a.video_id IS NOT NULL AS "hasAnalysis"
  FROM amaana_seo_packages p LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
  WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'=v.visibility
   AND p.video_id ~ '^[A-Za-z0-9_-]{11}{japanese,monetization,offline,native,seo,shortViewCheck,existingTriggers={},localReadback,archiveStatus,backlogStore,accessibility,runtimeEvidence,clock=Date.now,
 setTimer=setInterval,clearTimer=clearInterval,logger=console}={}){
 if(!japanese?.schedule||!monetization?.schedule||!offline?.status||!native?.status)throw Error('Collective requires existing AmaanaYT workers');
 let timers=[],lastDispatch={},assessment=null,inFlight=null,backlog=null,backlogFlight=null,backlogError=false;
 const ASSESSMENT_TTL=300000;
 // Local role execution on the existing ledger cadence; no new timers or providers.
 let momentReview=null;
 let localExecution=null,lastLocalExecution=null,previousCpu=null,lastPoolSample=null,pressureSamples=0,previousProcess=null,lumenReceipt=null,hanaReceipt=null,dbReceipt=null;
 async function executeLocalRoles(){
  if(!backlogStore?.pool?.query)return;
  // Sample on the existing five-minute tick. Optional catalog work must not
  // compete with startup or the existing publication/verification queues.
  const pool=backlogStore.pool,stamp=clock();
  const known=[pool.totalCount,pool.idleCount,pool.waitingCount].every(v=>Number.isSafeInteger(v)&&v>=0)&&pool.idleCount<=pool.totalCount;
  const busy=!known||pool.waitingCount>0||(pool.totalCount>0&&pool.idleCount===0);
  if(lastPoolSample!==null&&stamp-lastPoolSample<300000)return;
  const startup=lastPoolSample===null;lastPoolSample=stamp;
  pressureSamples=busy?pressureSamples+1:0;
  const allowCatalog=!startup&&!busy&&(lastLocalExecution===null||stamp-lastLocalExecution>=1800000);
  logger.info?.(JSON.stringify({event:'amaana_flow_admission',phase:startup?'startup':'steady_sample',connections:known?pool.totalCount:null,idle:known?pool.idleCount:null,waiting:known?pool.waitingCount:null,consecutiveBusySamples:pressureSamples,catalogAdmitted:allowCatalog,additionalExternalApiCalls:0}));
  const at=new Date(stamp).toISOString(),results={...(localExecution?.results||{})};
  const note=(id,state,data)=>{results[id]={state,...data};lastDispatch[id]={at,state,finishedAt:new Date(clock()).toISOString()};};
  if(allowCatalog){lastLocalExecution=stamp;
  try{
   const groups=await ownedMomentCandidates(pool);
   momentReview={checkedAt:at,groups};
   const pub=momentCandidateCounts(groups.public),priv=momentCandidateCounts(groups.private);
   note(5,'worker_returned',{cachedPublicCandidates:pub.cachedAdvisoryCandidates,privateReviewCandidates:priv.candidates,sourceMediaVerified:false});
   note(14,'worker_returned',{sourcePlatform:'youtube',scope:'owned_public_and_private_catalog_review',sampleLimitPerVisibility:10,
    public:pub,private:priv,candidatesWithApproximateMoments:pub.candidatesWithApproximateMoments+priv.candidatesWithApproximateMoments,
    candidatesWithGameplayHighlights:pub.candidatesWithGameplayHighlights+priv.candidatesWithGameplayHighlights,
    approximateGameplayHighlightCount:pub.approximateGameplayHighlightCount+priv.approximateGameplayHighlightCount,
    videoIds:groups.public.filter(r=>r.moments>0||r.highlights>0).map(r=>r.videoId),
    clipTimestampsVerified:false,sourceMediaVerified:false,automaticPublication:false});
  }catch{momentReview=null;note(5,'read_errors',{});note(14,'read_errors',{});}
  // Only query the already configured AmaanaYT pool; never log identity strings.
  try{
   const configured=new URL(backlogStore.pool.options?.connectionString);
   const {rows}=await backlogStore.pool.query("SELECT current_database() AS db,current_user AS role,COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls");
   if(rows.length!==1||typeof rows[0].tls!=='boolean')throw Error('database identity evidence unavailable');
   const expectedDb=decodeURIComponent(configured.pathname.replace(/^\//,'')),expectedRole=decodeURIComponent(configured.username);
   if(!expectedDb||!expectedRole)throw Error('configured identity unavailable');
   dbReceipt={sourceAt:at,configuredIdentityMatches:rows[0].db===expectedDb&&rows[0].role===expectedRole,tls:rows[0].tls};
  }catch{dbReceipt=null;}
  }
  try{
   const {totalCount,idleCount,waitingCount}=backlogStore.pool;
   if(![totalCount,idleCount,waitingCount].every(v=>Number.isSafeInteger(v)&&v>=0)||idleCount>totalCount)throw Error('Pool counters unavailable');
   note(36,'worker_returned',{connections:totalCount,idle:idleCount,waiting:waitingCount,consecutiveBusySamples:pressureSamples,phase:startup?'startup':'steady_sample',catalogAdmitted:allowCatalog});
  }catch{note(36,'read_errors',{});}
  try{
   const cpu=process.cpuUsage(),now=clock(),elapsed=previousCpu?now-previousCpu.at:0;
   const percent=elapsed>0?Math.round(1000*((cpu.user+cpu.system)-(previousCpu.user+previousCpu.system))/(elapsed*1000))/10:null;
   previousCpu={...cpu,at:now};
   note(34,'worker_returned',{processCpuPercent:Number.isFinite(percent)&&percent>=0?percent:null,rssBytes:process.memoryUsage().rss,hostCpuVerified:false});
  }catch{note(34,'read_errors',{});}
  localExecution={at,results,catalogAdmitted:allowCatalog,catalogLastAttemptAt:lastLocalExecution===null?null:new Date(lastLocalExecution).toISOString(),additionalExternalApiCalls:0,publication:false,repairVerified:false};
  logger.info?.(JSON.stringify({event:'amaana_collective_local_execution',...localExecution}));
 }
 function dispatch(id,worker){
  try{worker.schedule();lastDispatch[id]={at:new Date(clock()).toISOString(),state:'scheduler_checked'};}
  catch{lastDispatch[id]={at:new Date(clock()).toISOString(),state:'dispatch_failed'};logger.warn?.('Collective scheduler check failed for role '+id);}
 }
 function delegate(id){
  const action=id===9?shortViewCheck:id===12?()=>seo.schedule():id===24?()=>offline.start():Object.prototype.hasOwnProperty.call(existingTriggers,id)?existingTriggers[id]:null;
  if(!triggerIds.has(id)||typeof action!=='function')throw Error('Unknown collective trigger');
  try{const result=action();lastDispatch[id]={at:new Date(clock()).toISOString(),state:'scheduler_checked'};
   if(result&&typeof result.then==='function')return result.then(value=>{lastDispatch[id]={at:new Date(clock()).toISOString(),state:'worker_returned'};return value;},error=>{lastDispatch[id]={at:new Date(clock()).toISOString(),state:'dispatch_failed'};throw error;});
   return result;}
  catch(error){lastDispatch[id]={at:new Date(clock()).toISOString(),state:'dispatch_failed'};throw error;}
 }
 function checkAccessibility(){
  if(!accessibility?.run)return;
  void Promise.resolve().then(()=>accessibility.run()).then(result=>{
   lastDispatch[29]={at:new Date(clock()).toISOString(),state:result.state==='observed'?'worker_returned':result.state==='blocked'||result.state==='quota_hold'?'dependency_blocked':result.state==='retry'||result.state==='receipt_not_saved'?'read_errors':'scheduler_checked'};
   const state=lastDispatch[29].state;
   hanaReceipt={state:state==='scheduler_checked'?'await_local_execution':state,sourceAt:lastDispatch[29].at,studioFeaturesVerified:false,publication:false};
   if(['observed','blocked','retry','receipt_not_saved'].includes(result.state))logger.info?.(JSON.stringify({event:'amaana_hana_execution_receipt',state:result.state}));
  }).catch(()=>logger.warn?.('Accessibility audit unavailable'));
 }
 // Probe installed capabilities once per process; do not download a font,
 // modify configuration, publish a thumbnail or invoke external providers.
 let japaneseFontProbeStarted=false;
 async function probeJapaneseThumbnailCapability(){
  if(japaneseFontProbeStarted)return;
  japaneseFontProbeStarted=true;
  const result={event:'amaana_lumen_japanese_capability',fontPresent:false,pinnedFontVerified:false,drawtextAvailable:false,renderVerified:false,visualReviewVerified:false,publication:false,additionalExternalApiCalls:0};
  let tmp=null;
  const fs=require('node:fs/promises'),path=require('node:path');
  try{
   const pinned=require('../scripts/provision-japanese-font');
   try{
    result.pinnedFontVerified=pinned.validFont(await fs.readFile(pinned.fontPath))&&pinned.validLicense(await fs.readFile(pinned.licensePath));
   }catch{}
   result.fontPresent=result.pinnedFontVerified;
   const candidates=['/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc','/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc','/usr/share/fonts/truetype/noto/NotoSansJP-Regular.ttf'];
   if(!result.fontPresent)for(const file of candidates){
    try{const info=await fs.stat(file);if(info.isFile()&&info.size>0){result.fontPresent=true;break;}}catch{}
   }
   const ffmpeg=require('ffmpeg-static');
   const exec=require('node:util').promisify(require('node:child_process').execFile);
   if(ffmpeg){
    const {stdout}=await exec(ffmpeg,['-hide_banner','-filters'],{timeout:5000,maxBuffer:262144});
    result.drawtextAvailable=/\bdrawtext\b/.test(stdout);
   }
   result.rasterizerVerified=false;
   try{result.rasterizerVerified=(await fs.readFile(path.join(path.dirname(pinned.fontPath),'renderer','verified'),'utf8')).trim()==='0.1.80';}catch{}
   result.state=!result.pinnedFontVerified?'pinned_font_unavailable':!result.rasterizerVerified?'rasterizer_unavailable':'synthetic_render_pending';
   if(result.pinnedFontVerified&&result.rasterizerVerified&&ffmpeg){
    tmp=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'amaana-lumen-jp-'));
    const source=path.join(tmp,'source.jpg'),out=path.join(tmp,'synthetic.jpg');
    await exec(ffmpeg,['-nostdin','-v','error','-xerror','-f','lavfi','-i','color=c=0x202020:s=1280x720:d=0.04','-frames:v','1','-threads','1','-q:v','3','-y',source],{timeout:15000,maxBuffer:262144});
    const quality=await require('./video').createJapaneseThumbnailFromImage(source,out,{headline:'GTA 6 ゲーム実況'});
    result.renderVerified=quality.width===1280&&quality.height===720&&quality.decoded===true&&quality.lightPixels>=100;
    result.width=quality.width;result.height=quality.height;result.bytes=quality.bytes;result.lightPixels=quality.lightPixels;result.renderer=quality.renderer;
    result.state=result.renderVerified?'synthetic_render_decoded':'synthetic_render_verification_failed';
   }
  }catch{result.state='probe_unavailable';}
  finally{if(tmp)await fs.rm(tmp,{recursive:true,force:true}).catch(()=>{});}
  lumenReceipt={state:result.renderVerified?'worker_returned':'dependency_blocked',sourceAt:new Date(clock()).toISOString(),renderVerified:result.renderVerified===true,syntheticOnly:true,visualReviewVerified:false,publication:false};
  lastDispatch[21]={at:lumenReceipt.sourceAt,state:lumenReceipt.state};
  logger.info?.(JSON.stringify(result));
 }
 function start(){
  if(timers.length)return;
  void probeJapaneseThumbnailCapability();
  // Replace the two existing periodic timers, preserving their original
  // cadence. Never force a worker, never retry a publication.
  for(const [id,worker,ms] of [[2,japanese,900000],[11,monetization,300000]]){
   const timer=setTimer(()=>{dispatch(id,worker);if(id===11)checkAccessibility();if(id===11)void (backlogStore?.saveCollectiveRoleBacklog?refreshBacklog():status()).then(report=>logger.info?.(JSON.stringify({event:'amaana_collective_assessment',roles:report.roleCount,states:report.roles.reduce((out,r)=>(out[r.state]=(out[r.state]||0)+1,out),{}),priorities:report.priorities.slice(0,5)}))).catch(()=>logger.warn?.('Collective assessment unavailable'));},ms);timer?.unref?.();timers.push(timer);
  }
  checkAccessibility();
  if(backlogStore?.saveCollectiveRoleBacklog)void refreshBacklog();
 }
 function stop(){for(const t of timers)clearTimer(t);timers=[];}
 async function evaluateAll(){
  const get=async f=>{try{return await f()||{};}catch{return {};}};
  const off=await get(()=>offline.status());
  const ja=await get(()=>japanese.getState());
  const mon=await get(()=>monetization.inventoryStatus());
  const nat=await get(()=>native.status());
  const readback=typeof localReadback==='function'?await get(localReadback):{};
  const archive=typeof archiveStatus==='function'?await get(archiveStatus):{};
  if(Number.isSafeInteger(readback.unchecked)&&Number.isSafeInteger(readback.other))readback.unresolved=readback.unchecked+readback.other;
  const held=Object.fromEntries((Array.isArray(off.heldReasons)?off.heldReasons:[])
    .filter(r=>typeof r.reason==='string'&&Number.isFinite(r.count)).map(r=>[r.reason,r.count]));
  const snap={offline:off,localization:ja,monetization:mon,native:nat,readback,archive,uploads:off.uploadReconciliation,
   campaign:off.millionViewCampaign,queue:off.queue,copy:off.publicCopyCoverage,coverage:off.channelCoverage,
   held,process:{rssBytes:process.memoryUsage().rss,uptimeSeconds:Math.floor(process.uptime())}};
  if(backlogStore?.pool?.query){
   const stamp=clock(),at=new Date(stamp).toISOString(),results=snapshotRoleReceipts(snap,stamp,previousProcess);
   previousProcess={...snap.process};
   let runtime={};try{if(typeof runtimeEvidence==='function')runtime=runtimeEvidence()||{};}catch{}
   Object.assign(results,remainingRoleReceipts(snap,stamp,runtime,dbReceipt));
   results[21]=lumenReceipt||{state:'await_local_execution',reason:'render_probe_pending'};
   results[29]=hanaReceipt||{state:'await_local_execution',reason:'accessibility_receipt_pending'};
   for(const [id,result] of Object.entries(results)){
    // Observations are not dispatches. Preserve the actual scheduler receipt;
    // expose fresh evidence separately so stale observations cannot overwrite it.
    if(['worker_returned','dependency_blocked','read_errors'].includes(result.state)&&
       (!lastDispatch[id]||lastDispatch[id].origin==='snapshot')&&
       Date.parse(result.sourceAt||at)>=Date.parse(lastDispatch[id]?.at||'1970-01-01T00:00:00Z'))
      lastDispatch[id]={at:result.sourceAt||at,state:result.state,origin:'snapshot'};
    else if(result.state==='await_local_execution'&&lastDispatch[id]?.origin==='snapshot')delete lastDispatch[id];
   }
   localExecution={...localExecution,at,results:{...localExecution?.results,...results},additionalExternalApiCalls:0,publication:false,repairVerified:false};
   logger.info?.(JSON.stringify({event:'amaana_collective_snapshot_execution',at,results,additionalExternalApiCalls:0,publication:false,repairVerified:false}));
  }
  const handoffs=shortsHandoffs(off,nat,clock());
  logger.info?.(JSON.stringify({event:'amaana_shorts_handoffs',...handoffs}));
  const roles=definitions.map(d=>({...evaluateRole(d,snap,clock()),...(lastDispatch[d[0]]?{dispatch:lastDispatch[d[0]]}:{})}));
  const reasoning=require('./evidence-reasoning').councilReasoning(snap,clock());
  const adaptive=require('./adaptive-reasoning').adaptiveReasoning(reasoning,snap,clock());
  logger.info?.(JSON.stringify({event:'amaana_adaptive_reasoning',primary:adaptive.primary,eligible:adaptive.ranked.filter(p=>p.eligible).length,creativeVariants:adaptive.variants.length,learning:adaptive.learning,externalApiCalls:0}));
  logger.info?.(JSON.stringify({event:'amaana_reasoning_council',primary:reasoning.primary,fresh:reasoning.fresh,feasible:reasoning.ranked.filter(p=>p.feasible).length,creativeHypotheses:reasoning.creative.length,additionalExternalApiCalls:0}));
  const forge=require('./forge-diagnostics').forgeDiagnostics(snap,clock());
  logger.info?.(JSON.stringify({event:'amaana_forge_diagnostics',findings:forge.findings,codeRepairRecipes:forge.codeRepairRecipes,automaticMerge:false}));
  return {version:3,reasoning,adaptive,forge,roleCount:roles.length,scheduledRoleCount:scheduledIds.size,triggerRoleCount:triggerIds.size,subtaskRoleCount:seoSubtaskIds.length,diagnosticRoleCount:roles.length-scheduledIds.size-triggerIds.size-seoSubtaskIds.length,
   checkedAt:new Date(clock()).toISOString(),running:timers.length>0,additionalExternalApiCalls:0,roles,handoffs,priorities:rankRoles(roles),tasks:roles.map(taskForRole)};
 }
 async function status(){
  if(!assessment||clock()-Date.parse(assessment.checkedAt)>=ASSESSMENT_TTL){
   if(!inFlight)inFlight=evaluateAll().then(result=>{assessment=result;return result;}).finally(()=>{inFlight=null;});
   await inFlight;
  }
  const subtasks=seo?.collectiveTaskStatus?.()||{};
  const roles=assessment.roles.map(r=>{
   const {dispatch:cached,...base}=r;
   const candidate=lastDispatch[r.id],subtask=seoSubtaskIds.includes(r.id)?subtasks[r.id]:null;
   const receipt=subtask&&(!candidate||Date.parse(subtask.at)>=Date.parse(candidate.at))?subtask:candidate;
   return {...base,...(receipt?{dispatch:receipt}:{})};
  });
  return {...assessment,running:timers.length>0,...(localExecution?{localExecution}:{}),...(backlogStore?{backlog,backlogPersistence:backlogError?'unavailable':backlog?'persisted':'pending'}:{}),roles:roles.map(role=>({...role,personality:personalityForRole(role)})),tasks:roles.map(taskForRole)};
 }
 async function refreshBacklog(){
  if(!backlogStore?.saveCollectiveRoleBacklog)return status();
  if(backlogFlight)return backlogFlight;
  backlogFlight=(async()=>{
   await executeLocalRoles();
   const report=await status();
   try{
    backlog=await backlogStore.saveCollectiveRoleBacklog(report);
    backlogError=false;
    logger.info?.(JSON.stringify({event:'amaana_collective_backlog_saved',roleCount:backlog.roleCount,pendingRoleCount:backlog.pendingRoleCount,executableRoleCount:backlog.executableRoleCount,counts:backlog.counts,completedRepairCount:backlog.completedRepairCount}));
   }catch{
    backlogError=true;
    logger.warn?.('Collective backlog persistence unavailable');
   }
   // Optional diagnostics must not add to an already saturated production pool.
   // Keep the persisted backlog and all publication/admission gates unchanged.
   const diagnosticPool=backlogStore.pool;
   const diagnosticRoom=()=>!diagnosticPool||(Number.isSafeInteger(diagnosticPool.waitingCount)&&
     Number.isSafeInteger(diagnosticPool.idleCount)&&diagnosticPool.waitingCount===0&&diagnosticPool.idleCount>0);
   if(!diagnosticRoom()){
    logger.info?.(JSON.stringify({event:'amaana_optional_diagnostics_deferred',reason:'database_pool_busy',additionalExternalApiCalls:0}));
    return status();
   }
   if(typeof backlogStore.localizationReconciliationCoverage==='function'){
    try{
     const evidence=await backlogStore.localizationReconciliationCoverage('UC8C-RJ78JgAYHcNzptz2r7w');
     logger.info?.(JSON.stringify({event:'amaana_work_localization_reconciliation',...evidence}));
    }catch{logger.warn?.('Localization reconciliation unavailable');}
   }
   if(diagnosticRoom()&&typeof backlogStore.growthTrackingCoverage==='function'){
    try{const growth=await backlogStore.growthTrackingCoverage('UC8C-RJ78JgAYHcNzptz2r7w');logger.info?.(JSON.stringify({event:'amaana_bloom_growth_tracking',...growth}));}
    catch{logger.warn?.('Growth tracking unavailable');}
   }
   if(diagnosticRoom()&&typeof backlogStore.communityOutreachCandidates==='function'){
    try{
     const candidates=await backlogStore.communityOutreachCandidates('UC8C-RJ78JgAYHcNzptz2r7w');
     logger.info?.(JSON.stringify({event:'amaana_ribbon_outreach_candidates',state:'destination_permission_required',candidateCount:candidates.length,games:[...new Set(candidates.map(c=>c.game))],postingEnabled:false}));
    }catch{logger.warn?.('Community outreach candidate preparation unavailable');}
   }
   return status();
  })().finally(()=>{backlogFlight=null;});
  return backlogFlight;
 }
 function ownerMomentReview(){
  const age=clock()-Date.parse(momentReview?.checkedAt||'');
  if(!Number.isFinite(age)||age<0||age>3600000)return {state:'awaiting_fresh_catalog_review',automaticPublication:false};
  return {state:'review_only',checkedAt:momentReview.checkedAt,groups:momentReview.groups,automaticPublication:false,sourceMediaVerified:false};
 }
 return {start,stop,status,delegate,refreshBacklog,ownerMomentReview};
}
module.exports={createBottleneckCollective,evaluateRole,definitions,rankRoles,snapshotRoleReceipts,remainingRoleReceipts,shortsHandoffs,ownedMomentCandidates,momentCandidateCounts};

  ORDER BY highlights DESC,moments DESC,a.analyzed_at DESC NULLS LAST,p.source->>'publishedAt' DESC NULLS LAST,p.video_id
  LIMIT 10
 ) q`,['UC8C-RJ78JgAYHcNzptz2r7w']);
 const groups={public:[],private:[]},seen=new Set();
 for(const r of rows){
  if(!r||!['public','private'].includes(r.visibility)||!(/^[A-Za-z0-9_-]{11}$/).test(r.videoId||'')||
   seen.has(r.videoId)||typeof r.hasAnalysis!=='boolean'||!Number.isSafeInteger(r.moments)||r.moments<0||
   !Number.isSafeInteger(r.highlights)||r.highlights<0||(!r.hasAnalysis&&(r.moments||r.highlights))||groups[r.visibility].length>=10)continue;
  seen.add(r.videoId);groups[r.visibility].push({videoId:r.videoId,visibility:r.visibility,
   moments:r.moments,highlights:r.highlights,evidence:r.hasAnalysis?'cached_advisory':'catalog_only',
   sourceMediaVerified:false,clipTimestampsVerified:false,nextAction:'obtain_authorized_media_for_visual_review'});
 }
 return groups;
}
function momentCandidateCounts(items){
 return {candidates:items.length,cachedAdvisoryCandidates:items.filter(r=>r.evidence==='cached_advisory').length,
 catalogOnlyCandidates:items.filter(r=>r.evidence==='catalog_only').length,
 candidatesWithApproximateMoments:items.filter(r=>r.moments>0).length,
 candidatesWithGameplayHighlights:items.filter(r=>r.highlights>0).length,
 approximateGameplayHighlightCount:items.reduce((sum,r)=>sum+r.highlights,0)};
}

function createBottleneckCollective({japanese,monetization,offline,native,seo,shortViewCheck,existingTriggers={},localReadback,archiveStatus,backlogStore,accessibility,runtimeEvidence,clock=Date.now,
 setTimer=setInterval,clearTimer=clearInterval,logger=console}={}){
 if(!japanese?.schedule||!monetization?.schedule||!offline?.status||!native?.status)throw Error('Collective requires existing AmaanaYT workers');
 let timers=[],lastDispatch={},assessment=null,inFlight=null,backlog=null,backlogFlight=null,backlogError=false;
 const ASSESSMENT_TTL=300000;
 // Local role execution on the existing ledger cadence; no new timers or providers.
 let localExecution=null,lastLocalExecution=null,previousCpu=null,lastPoolSample=null,pressureSamples=0,previousProcess=null,lumenReceipt=null,hanaReceipt=null,dbReceipt=null;
 async function executeLocalRoles(){
  if(!backlogStore?.pool?.query)return;
  // Sample on the existing five-minute tick. Optional catalog work must not
  // compete with startup or the existing publication/verification queues.
  const pool=backlogStore.pool,stamp=clock();
  const known=[pool.totalCount,pool.idleCount,pool.waitingCount].every(v=>Number.isSafeInteger(v)&&v>=0)&&pool.idleCount<=pool.totalCount;
  const busy=!known||pool.waitingCount>0||(pool.totalCount>0&&pool.idleCount===0);
  if(lastPoolSample!==null&&stamp-lastPoolSample<300000)return;
  const startup=lastPoolSample===null;lastPoolSample=stamp;
  pressureSamples=busy?pressureSamples+1:0;
  const allowCatalog=!startup&&!busy&&(lastLocalExecution===null||stamp-lastLocalExecution>=1800000);
  logger.info?.(JSON.stringify({event:'amaana_flow_admission',phase:startup?'startup':'steady_sample',connections:known?pool.totalCount:null,idle:known?pool.idleCount:null,waiting:known?pool.waitingCount:null,consecutiveBusySamples:pressureSamples,catalogAdmitted:allowCatalog,additionalExternalApiCalls:0}));
  const at=new Date(stamp).toISOString(),results={...(localExecution?.results||{})};
  const note=(id,state,data)=>{results[id]={state,...data};lastDispatch[id]={at,state,finishedAt:new Date(clock()).toISOString()};};
  if(allowCatalog){lastLocalExecution=stamp;
  try{
   const {rows}=await backlogStore.pool.query(`SELECT p.video_id AS "videoId",
    CASE WHEN jsonb_typeof(a.analysis->'moments')='array' THEN jsonb_array_length(a.analysis->'moments') ELSE 0 END AS moments,
    CASE WHEN jsonb_typeof(a.analysis->'gameplayHighlights')='array' THEN jsonb_array_length(a.analysis->'gameplayHighlights') ELSE 0 END AS highlights
    FROM amaana_seo_packages p JOIN amaana_video_analysis a ON a.video_id=p.video_id
    WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
    AND p.video_id ~ '^[A-Za-z0-9_-]{11}$'
    ORDER BY highlights DESC,moments DESC,a.analyzed_at DESC,p.video_id LIMIT 10`,
    ['UC8C-RJ78JgAYHcNzptz2r7w']);
   const candidates=rows.filter(r=>/^[A-Za-z0-9_-]{11}$/.test(r.videoId||'')&&Number.isSafeInteger(r.moments)&&r.moments>=0);
   note(5,'worker_returned',{cachedPublicCandidates:candidates.length,sourceMediaVerified:false});
   note(14,'worker_returned',{sourcePlatform:'youtube',scope:'owned_public_cached_analysis_sample',sampleLimit:10,candidatesWithApproximateMoments:candidates.filter(r=>r.moments>0).length,candidatesWithGameplayHighlights:candidates.filter(r=>Number.isSafeInteger(r.highlights)&&r.highlights>0).length,approximateGameplayHighlightCount:candidates.reduce((sum,r)=>sum+(Number.isSafeInteger(r.highlights)&&r.highlights>=0?r.highlights:0),0),videoIds:candidates.filter(r=>r.moments>0||(Number.isSafeInteger(r.highlights)&&r.highlights>0)).map(r=>r.videoId),clipTimestampsVerified:false,sourceMediaVerified:false});
  }catch{note(5,'read_errors',{});note(14,'read_errors',{});}
  // Only query the already configured AmaanaYT pool; never log identity strings.
  try{
   const configured=new URL(backlogStore.pool.options?.connectionString);
   const {rows}=await backlogStore.pool.query("SELECT current_database() AS db,current_user AS role,COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls");
   if(rows.length!==1||typeof rows[0].tls!=='boolean')throw Error('database identity evidence unavailable');
   const expectedDb=decodeURIComponent(configured.pathname.replace(/^\//,'')),expectedRole=decodeURIComponent(configured.username);
   if(!expectedDb||!expectedRole)throw Error('configured identity unavailable');
   dbReceipt={sourceAt:at,configuredIdentityMatches:rows[0].db===expectedDb&&rows[0].role===expectedRole,tls:rows[0].tls};
  }catch{dbReceipt=null;}
  }
  try{
   const {totalCount,idleCount,waitingCount}=backlogStore.pool;
   if(![totalCount,idleCount,waitingCount].every(v=>Number.isSafeInteger(v)&&v>=0)||idleCount>totalCount)throw Error('Pool counters unavailable');
   note(36,'worker_returned',{connections:totalCount,idle:idleCount,waiting:waitingCount,consecutiveBusySamples:pressureSamples,phase:startup?'startup':'steady_sample',catalogAdmitted:allowCatalog});
  }catch{note(36,'read_errors',{});}
  try{
   const cpu=process.cpuUsage(),now=clock(),elapsed=previousCpu?now-previousCpu.at:0;
   const percent=elapsed>0?Math.round(1000*((cpu.user+cpu.system)-(previousCpu.user+previousCpu.system))/(elapsed*1000))/10:null;
   previousCpu={...cpu,at:now};
   note(34,'worker_returned',{processCpuPercent:Number.isFinite(percent)&&percent>=0?percent:null,rssBytes:process.memoryUsage().rss,hostCpuVerified:false});
  }catch{note(34,'read_errors',{});}
  localExecution={at,results,catalogAdmitted:allowCatalog,catalogLastAttemptAt:lastLocalExecution===null?null:new Date(lastLocalExecution).toISOString(),additionalExternalApiCalls:0,publication:false,repairVerified:false};
  logger.info?.(JSON.stringify({event:'amaana_collective_local_execution',...localExecution}));
 }
 function dispatch(id,worker){
  try{worker.schedule();lastDispatch[id]={at:new Date(clock()).toISOString(),state:'scheduler_checked'};}
  catch{lastDispatch[id]={at:new Date(clock()).toISOString(),state:'dispatch_failed'};logger.warn?.('Collective scheduler check failed for role '+id);}
 }
 function delegate(id){
  const action=id===9?shortViewCheck:id===12?()=>seo.schedule():id===24?()=>offline.start():Object.prototype.hasOwnProperty.call(existingTriggers,id)?existingTriggers[id]:null;
  if(!triggerIds.has(id)||typeof action!=='function')throw Error('Unknown collective trigger');
  try{const result=action();lastDispatch[id]={at:new Date(clock()).toISOString(),state:'scheduler_checked'};
   if(result&&typeof result.then==='function')return result.then(value=>{lastDispatch[id]={at:new Date(clock()).toISOString(),state:'worker_returned'};return value;},error=>{lastDispatch[id]={at:new Date(clock()).toISOString(),state:'dispatch_failed'};throw error;});
   return result;}
  catch(error){lastDispatch[id]={at:new Date(clock()).toISOString(),state:'dispatch_failed'};throw error;}
 }
 function checkAccessibility(){
  if(!accessibility?.run)return;
  void Promise.resolve().then(()=>accessibility.run()).then(result=>{
   lastDispatch[29]={at:new Date(clock()).toISOString(),state:result.state==='observed'?'worker_returned':result.state==='blocked'||result.state==='quota_hold'?'dependency_blocked':result.state==='retry'||result.state==='receipt_not_saved'?'read_errors':'scheduler_checked'};
   const state=lastDispatch[29].state;
   hanaReceipt={state:state==='scheduler_checked'?'await_local_execution':state,sourceAt:lastDispatch[29].at,studioFeaturesVerified:false,publication:false};
   if(['observed','blocked','retry','receipt_not_saved'].includes(result.state))logger.info?.(JSON.stringify({event:'amaana_hana_execution_receipt',state:result.state}));
  }).catch(()=>logger.warn?.('Accessibility audit unavailable'));
 }
 // Probe installed capabilities once per process; do not download a font,
 // modify configuration, publish a thumbnail or invoke external providers.
 let japaneseFontProbeStarted=false;
 async function probeJapaneseThumbnailCapability(){
  if(japaneseFontProbeStarted)return;
  japaneseFontProbeStarted=true;
  const result={event:'amaana_lumen_japanese_capability',fontPresent:false,pinnedFontVerified:false,drawtextAvailable:false,renderVerified:false,visualReviewVerified:false,publication:false,additionalExternalApiCalls:0};
  let tmp=null;
  const fs=require('node:fs/promises'),path=require('node:path');
  try{
   const pinned=require('../scripts/provision-japanese-font');
   try{
    result.pinnedFontVerified=pinned.validFont(await fs.readFile(pinned.fontPath))&&pinned.validLicense(await fs.readFile(pinned.licensePath));
   }catch{}
   result.fontPresent=result.pinnedFontVerified;
   const candidates=['/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc','/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc','/usr/share/fonts/truetype/noto/NotoSansJP-Regular.ttf'];
   if(!result.fontPresent)for(const file of candidates){
    try{const info=await fs.stat(file);if(info.isFile()&&info.size>0){result.fontPresent=true;break;}}catch{}
   }
   const ffmpeg=require('ffmpeg-static');
   const exec=require('node:util').promisify(require('node:child_process').execFile);
   if(ffmpeg){
    const {stdout}=await exec(ffmpeg,['-hide_banner','-filters'],{timeout:5000,maxBuffer:262144});
    result.drawtextAvailable=/\bdrawtext\b/.test(stdout);
   }
   result.rasterizerVerified=false;
   try{result.rasterizerVerified=(await fs.readFile(path.join(path.dirname(pinned.fontPath),'renderer','verified'),'utf8')).trim()==='0.1.80';}catch{}
   result.state=!result.pinnedFontVerified?'pinned_font_unavailable':!result.rasterizerVerified?'rasterizer_unavailable':'synthetic_render_pending';
   if(result.pinnedFontVerified&&result.rasterizerVerified&&ffmpeg){
    tmp=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'amaana-lumen-jp-'));
    const source=path.join(tmp,'source.jpg'),out=path.join(tmp,'synthetic.jpg');
    await exec(ffmpeg,['-nostdin','-v','error','-xerror','-f','lavfi','-i','color=c=0x202020:s=1280x720:d=0.04','-frames:v','1','-threads','1','-q:v','3','-y',source],{timeout:15000,maxBuffer:262144});
    const quality=await require('./video').createJapaneseThumbnailFromImage(source,out,{headline:'GTA 6 ゲーム実況'});
    result.renderVerified=quality.width===1280&&quality.height===720&&quality.decoded===true&&quality.lightPixels>=100;
    result.width=quality.width;result.height=quality.height;result.bytes=quality.bytes;result.lightPixels=quality.lightPixels;result.renderer=quality.renderer;
    result.state=result.renderVerified?'synthetic_render_decoded':'synthetic_render_verification_failed';
   }
  }catch{result.state='probe_unavailable';}
  finally{if(tmp)await fs.rm(tmp,{recursive:true,force:true}).catch(()=>{});}
  lumenReceipt={state:result.renderVerified?'worker_returned':'dependency_blocked',sourceAt:new Date(clock()).toISOString(),renderVerified:result.renderVerified===true,syntheticOnly:true,visualReviewVerified:false,publication:false};
  lastDispatch[21]={at:lumenReceipt.sourceAt,state:lumenReceipt.state};
  logger.info?.(JSON.stringify(result));
 }
 function start(){
  if(timers.length)return;
  void probeJapaneseThumbnailCapability();
  // Replace the two existing periodic timers, preserving their original
  // cadence. Never force a worker, never retry a publication.
  for(const [id,worker,ms] of [[2,japanese,900000],[11,monetization,300000]]){
   const timer=setTimer(()=>{dispatch(id,worker);if(id===11)checkAccessibility();if(id===11)void (backlogStore?.saveCollectiveRoleBacklog?refreshBacklog():status()).then(report=>logger.info?.(JSON.stringify({event:'amaana_collective_assessment',roles:report.roleCount,states:report.roles.reduce((out,r)=>(out[r.state]=(out[r.state]||0)+1,out),{}),priorities:report.priorities.slice(0,5)}))).catch(()=>logger.warn?.('Collective assessment unavailable'));},ms);timer?.unref?.();timers.push(timer);
  }
  checkAccessibility();
  if(backlogStore?.saveCollectiveRoleBacklog)void refreshBacklog();
 }
 function stop(){for(const t of timers)clearTimer(t);timers=[];}
 async function evaluateAll(){
  const get=async f=>{try{return await f()||{};}catch{return {};}};
  const off=await get(()=>offline.status());
  const ja=await get(()=>japanese.getState());
  const mon=await get(()=>monetization.inventoryStatus());
  const nat=await get(()=>native.status());
  const readback=typeof localReadback==='function'?await get(localReadback):{};
  const archive=typeof archiveStatus==='function'?await get(archiveStatus):{};
  if(Number.isSafeInteger(readback.unchecked)&&Number.isSafeInteger(readback.other))readback.unresolved=readback.unchecked+readback.other;
  const held=Object.fromEntries((Array.isArray(off.heldReasons)?off.heldReasons:[])
    .filter(r=>typeof r.reason==='string'&&Number.isFinite(r.count)).map(r=>[r.reason,r.count]));
  const snap={offline:off,localization:ja,monetization:mon,native:nat,readback,archive,uploads:off.uploadReconciliation,
   campaign:off.millionViewCampaign,queue:off.queue,copy:off.publicCopyCoverage,coverage:off.channelCoverage,
   held,process:{rssBytes:process.memoryUsage().rss,uptimeSeconds:Math.floor(process.uptime())}};
  if(backlogStore?.pool?.query){
   const stamp=clock(),at=new Date(stamp).toISOString(),results=snapshotRoleReceipts(snap,stamp,previousProcess);
   previousProcess={...snap.process};
   let runtime={};try{if(typeof runtimeEvidence==='function')runtime=runtimeEvidence()||{};}catch{}
   Object.assign(results,remainingRoleReceipts(snap,stamp,runtime,dbReceipt));
   results[21]=lumenReceipt||{state:'await_local_execution',reason:'render_probe_pending'};
   results[29]=hanaReceipt||{state:'await_local_execution',reason:'accessibility_receipt_pending'};
   for(const [id,result] of Object.entries(results)){
    // Observations are not dispatches. Preserve the actual scheduler receipt;
    // expose fresh evidence separately so stale observations cannot overwrite it.
    if(['worker_returned','dependency_blocked','read_errors'].includes(result.state)&&
       (!lastDispatch[id]||lastDispatch[id].origin==='snapshot')&&
       Date.parse(result.sourceAt||at)>=Date.parse(lastDispatch[id]?.at||'1970-01-01T00:00:00Z'))
      lastDispatch[id]={at:result.sourceAt||at,state:result.state,origin:'snapshot'};
    else if(result.state==='await_local_execution'&&lastDispatch[id]?.origin==='snapshot')delete lastDispatch[id];
   }
   localExecution={...localExecution,at,results:{...localExecution?.results,...results},additionalExternalApiCalls:0,publication:false,repairVerified:false};
   logger.info?.(JSON.stringify({event:'amaana_collective_snapshot_execution',at,results,additionalExternalApiCalls:0,publication:false,repairVerified:false}));
  }
  const handoffs=shortsHandoffs(off,nat,clock());
  logger.info?.(JSON.stringify({event:'amaana_shorts_handoffs',...handoffs}));
  const roles=definitions.map(d=>({...evaluateRole(d,snap,clock()),...(lastDispatch[d[0]]?{dispatch:lastDispatch[d[0]]}:{})}));
  const reasoning=require('./evidence-reasoning').councilReasoning(snap,clock());
  const adaptive=require('./adaptive-reasoning').adaptiveReasoning(reasoning,snap,clock());
  logger.info?.(JSON.stringify({event:'amaana_adaptive_reasoning',primary:adaptive.primary,eligible:adaptive.ranked.filter(p=>p.eligible).length,creativeVariants:adaptive.variants.length,learning:adaptive.learning,externalApiCalls:0}));
  logger.info?.(JSON.stringify({event:'amaana_reasoning_council',primary:reasoning.primary,fresh:reasoning.fresh,feasible:reasoning.ranked.filter(p=>p.feasible).length,creativeHypotheses:reasoning.creative.length,additionalExternalApiCalls:0}));
  const forge=require('./forge-diagnostics').forgeDiagnostics(snap,clock());
  logger.info?.(JSON.stringify({event:'amaana_forge_diagnostics',findings:forge.findings,codeRepairRecipes:forge.codeRepairRecipes,automaticMerge:false}));
  return {version:3,reasoning,adaptive,forge,roleCount:roles.length,scheduledRoleCount:scheduledIds.size,triggerRoleCount:triggerIds.size,subtaskRoleCount:seoSubtaskIds.length,diagnosticRoleCount:roles.length-scheduledIds.size-triggerIds.size-seoSubtaskIds.length,
   checkedAt:new Date(clock()).toISOString(),running:timers.length>0,additionalExternalApiCalls:0,roles,handoffs,priorities:rankRoles(roles),tasks:roles.map(taskForRole)};
 }
 async function status(){
  if(!assessment||clock()-Date.parse(assessment.checkedAt)>=ASSESSMENT_TTL){
   if(!inFlight)inFlight=evaluateAll().then(result=>{assessment=result;return result;}).finally(()=>{inFlight=null;});
   await inFlight;
  }
  const subtasks=seo?.collectiveTaskStatus?.()||{};
  const roles=assessment.roles.map(r=>{
   const {dispatch:cached,...base}=r;
   const candidate=lastDispatch[r.id],subtask=seoSubtaskIds.includes(r.id)?subtasks[r.id]:null;
   const receipt=subtask&&(!candidate||Date.parse(subtask.at)>=Date.parse(candidate.at))?subtask:candidate;
   return {...base,...(receipt?{dispatch:receipt}:{})};
  });
  return {...assessment,running:timers.length>0,...(localExecution?{localExecution}:{}),...(backlogStore?{backlog,backlogPersistence:backlogError?'unavailable':backlog?'persisted':'pending'}:{}),roles:roles.map(role=>({...role,personality:personalityForRole(role)})),tasks:roles.map(taskForRole)};
 }
 async function refreshBacklog(){
  if(!backlogStore?.saveCollectiveRoleBacklog)return status();
  if(backlogFlight)return backlogFlight;
  backlogFlight=(async()=>{
   await executeLocalRoles();
   const report=await status();
   try{
    backlog=await backlogStore.saveCollectiveRoleBacklog(report);
    backlogError=false;
    logger.info?.(JSON.stringify({event:'amaana_collective_backlog_saved',roleCount:backlog.roleCount,pendingRoleCount:backlog.pendingRoleCount,executableRoleCount:backlog.executableRoleCount,counts:backlog.counts,completedRepairCount:backlog.completedRepairCount}));
   }catch{
    backlogError=true;
    logger.warn?.('Collective backlog persistence unavailable');
   }
   // Optional diagnostics must not add to an already saturated production pool.
   // Keep the persisted backlog and all publication/admission gates unchanged.
   const diagnosticPool=backlogStore.pool;
   const diagnosticRoom=()=>!diagnosticPool||(Number.isSafeInteger(diagnosticPool.waitingCount)&&
     Number.isSafeInteger(diagnosticPool.idleCount)&&diagnosticPool.waitingCount===0&&diagnosticPool.idleCount>0);
   if(!diagnosticRoom()){
    logger.info?.(JSON.stringify({event:'amaana_optional_diagnostics_deferred',reason:'database_pool_busy',additionalExternalApiCalls:0}));
    return status();
   }
   if(typeof backlogStore.localizationReconciliationCoverage==='function'){
    try{
     const evidence=await backlogStore.localizationReconciliationCoverage('UC8C-RJ78JgAYHcNzptz2r7w');
     logger.info?.(JSON.stringify({event:'amaana_work_localization_reconciliation',...evidence}));
    }catch{logger.warn?.('Localization reconciliation unavailable');}
   }
   if(diagnosticRoom()&&typeof backlogStore.growthTrackingCoverage==='function'){
    try{const growth=await backlogStore.growthTrackingCoverage('UC8C-RJ78JgAYHcNzptz2r7w');logger.info?.(JSON.stringify({event:'amaana_bloom_growth_tracking',...growth}));}
    catch{logger.warn?.('Growth tracking unavailable');}
   }
   if(diagnosticRoom()&&typeof backlogStore.communityOutreachCandidates==='function'){
    try{
     const candidates=await backlogStore.communityOutreachCandidates('UC8C-RJ78JgAYHcNzptz2r7w');
     logger.info?.(JSON.stringify({event:'amaana_ribbon_outreach_candidates',state:'destination_permission_required',candidateCount:candidates.length,games:[...new Set(candidates.map(c=>c.game))],postingEnabled:false}));
    }catch{logger.warn?.('Community outreach candidate preparation unavailable');}
   }
   return status();
  })().finally(()=>{backlogFlight=null;});
  return backlogFlight;
 }
 return {start,stop,status,delegate,refreshBacklog};
}
module.exports={createBottleneckCollective,evaluateRole,definitions,rankRoles,snapshotRoleReceipts,remainingRoleReceipts,shortsHandoffs};
