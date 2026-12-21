'use strict';
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w',MAX_BYTES=128*1024*1024,MAX_PAGES=4;
function config(env){
 if(env.AMAANA_CLOUD_ORIGINALS_ENABLED!=='true')return null;
 const key=env.AMAANA_DROPBOX_APP_KEY,secret=env.AMAANA_DROPBOX_APP_SECRET,refresh=env.AMAANA_DROPBOX_REFRESH_TOKEN;
 if(!key||!secret||!refresh||env.AMAANA_DROPBOX_APP_FOLDER_CONFIRMED!=='true')throw Error('Dedicated app folder authorization required');
 return {key,secret,refresh};
}
function selectCandidates(entries,folder='/Originals'){
 if(folder!=='/Originals'&&folder!=='')return [];
 const prefix=folder.toLowerCase()+'/';
 const seen=new Map();
 for(const x of entries){
  if(x?.['.tag']!=='file'||typeof x.name!=='string')continue;
  const m=/^([A-Za-z0-9_-]{11})\.mp4$/.exec(x.name);
  if(!m||x.path_lower!==prefix+x.name.toLowerCase()||!/^id:[A-Za-z0-9_-]+$/.test(x.id||'')||!/^[a-f0-9]{64}$/.test(x.content_hash||'')||!Number.isSafeInteger(x.size)||x.size<=0||x.size>MAX_BYTES||typeof x.rev!=='string'||!x.rev)continue;
  const id=m[1];
  if(seen.has(id)){seen.set(id,null);continue;}
  seen.set(id,{videoId:id,fileId:x.id,revision:x.rev,bytes:x.size,contentHash:x.content_hash,...(folder===''?{sourceFolder:'app_root'}:{})});
 }
 return [...seen.values()].filter(Boolean);
}
function createCloudInbox({store,env=process.env,fetcher=fetch,clock=Date.now,logger=console,video,youtube,canRender=()=>false}){
 let busy=false,next=0,report={state:'awaiting_probe',publication:false},access=null;
 async function call(url,options){
  const res=await fetcher(url,{...options,redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!res.ok){
   let kind='provider_error';
   if(res.status===401||res.status===403)kind='authorization_rejected';
   else if(res.status===429)kind='provider_rate_limited';
   else if(res.status===409&&url==='https://api.dropboxapi.com/2/files/list_folder'){
    const body=await res.json().catch(()=>null);
    if(body?.error?.['.tag']==='path'&&body.error.path?.['.tag']==='not_found')kind='originals_folder_missing';
   }
   throw Object.assign(Error('Cloud provider request failed'),{cloudKind:kind});
  }
  return res.json();
 }
 async function token(c){
  if(access&&access.key===c.key&&access.refresh===c.refresh&&clock()<access.expires)return access.value;
  const r=await call('https://api.dropboxapi.com/oauth2/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',refresh_token:c.refresh,client_id:c.key,...(c.secret?{client_secret:c.secret}:{})})});
  if(typeof r.access_token!=='string'||!r.access_token||!Number.isFinite(r.expires_in)||r.expires_in<60)throw Error('Invalid cloud token response');
  access={key:c.key,refresh:c.refresh,value:r.access_token,expires:clock()+Math.min(r.expires_in-30,14400)*1000};return access.value;
 }
 async function run(){
  const now=clock();if(busy||now<next)return {state:'not_due'};
  busy=true;next=now+3600000;
  let stage='configuration',refreshVerified=false;
  try{
   let c=config(env);
   if(!c&&env.AMAANA_CLOUD_ORIGINALS_ENABLED!=='false'&&typeof store.getCloudOwnerGrant==='function'){
    const grant=await store.getCloudOwnerGrant();
    if(grant?.appFolderConfirmed===true&&typeof grant.refresh==='string'&&grant.refresh&&require('./cloud-owner-oauth').validKey(grant.key))c={key:grant.key,refresh:grant.refresh};
   }
   if(!c){next=now+300000;report={state:'disabled',publication:false};return report;}
   if(store.pool&&store.pool.waitingCount>0){next=now+300000;return {state:'storage_busy'};}
   stage='token_refresh';
   const bearer=await token(c),headers={Authorization:'Bearer '+bearer,'Content-Type':'application/json'};
   refreshVerified=true;stage='folder_listing';
   async function list(folder){
    let entries=[],cursor=null,complete=false;
    for(let i=0;i<MAX_PAGES;i++){
     const r=await call('https://api.dropboxapi.com/2/files/list_folder'+(i?'/continue':''),{method:'POST',headers,body:JSON.stringify(i?{cursor}:{path:folder,recursive:false,limit:100,include_deleted:false})});
     if(!Array.isArray(r.entries)||typeof r.has_more!=='boolean'||r.entries.length>100)throw Error('Invalid cloud listing');
     entries.push(...r.entries);
     if(!r.has_more){complete=true;break;}
     if(typeof r.cursor!=='string'||!r.cursor||r.cursor===cursor)throw Error('Invalid cloud cursor');cursor=r.cursor;
    }
    return {entries,complete};
   }
   let folder='/Originals',listing;
   try{listing=await list(folder);}catch(error){
    if(error.cloudKind!=='originals_folder_missing')throw error;
    // The verified App Folder grant scopes root to AmaanaYT only.
    // Do not recurse, enumerate other folders, or access the Dropbox account root.
    folder='';listing=await list(folder);
   }
   const {entries,complete}=listing;
   stage='candidate_inventory';
   const candidates=complete?selectCandidates(entries,folder):[];
   const scoped=[];
   for(const x of candidates.slice(0,25)){
    const v=await store.getSeoVideo(x.videoId);
    if(v?.source?.channelId===CHANNEL&&v.source.privacyStatus==='public')scoped.push(x);
   }
   report={state:complete?(folder===''&&!candidates.length?'originals_folder_missing':'inbox_observed'):'listing_limit',sourceFolder:folder===''?'app_root':'originals',refreshVerified:true,checkedAt:new Date(clock()).toISOString(),entries:entries.length,filenameCandidates:candidates.length,inspected:Math.min(candidates.length,25),cachedOwnedCandidates:scoped.length,sourceBytesVerified:false,liveOwnershipVerified:false,additionalYoutubeApiCalls:0,publication:false};
   // Only inspect archives explicitly placed in the dedicated AmaanaYT folder.
   // No cross-app listing, extraction, or automatic upload.
   if(complete&&folder==='/Originals'){
    const zip=require('./cloud-takeout-archive'),archives=zip.selectArchives(entries);
    report.takeout={archives:archives.length,state:archives.length?'awaiting_index':'awaiting_archive'};
    if(archives.length){
     try{
      const selected=zip.chooseArchive(archives,now);
      const index=await zip.inspectArchive({archive:selected.archive,bearer,fetcher});
      report.takeout={archives:archives.length,archiveIndex:selected.index,state:'directory_observed',...index};
     }catch{report.takeout.state='archive_index_unavailable';}
    }
   }
   // Opt-in transfer probe; no device download, disk file, or publish operation.
   if(env.AMAANA_CLOUD_INTEGRITY_PROBE_ENABLED==='true'&&scoped.length&&typeof store.claimCloudIntegrityProbe==='function'){
    let candidate=scoped[0];
    // Prefer a new authorized original over repeatedly rendering the first
    // completed or ambiguous hash. Existing claims are never discarded.
    if(env.AMAANA_CLOUD_PRIVATE_UPLOAD_ENABLED==='true'&&typeof store.getCloudUpload==='function'){
     for(const x of scoped){
      if(require('./cloud-private-upload').approvedSource(env,x)&&!await store.getCloudUpload(x.contentHash)){candidate=x;break;}
     }
    }
    const prior=await store.getCloudIntegrityReport();
    const renderRequested=env.AMAANA_CLOUD_RENDER_PROBE_ENABLED==='true';
    // Read the producer's existing encrypted receipt only within the authorized
    // originals lane. Explicit owner-approved uploads retain their priority.
    let directHandoff=null;
    if(renderRequested&&env.AMAANA_CLOUD_PRIVATE_UPLOAD_ENABLED!=='true'&&typeof store.getLensDirectReview==='function'&&(!store.pool||store.pool.waitingCount===0)){
     try{
      directHandoff=require('./lens-cloud-handoff').selectLensHandoff(await store.getLensDirectReview(),scoped,now);
      if(directHandoff){
       candidate=directHandoff.candidate;
       report.lensHandoff={state:directHandoff.state,receiptAt:directHandoff.receiptAt,sourceMediaVerified:false,publication:false};
      }
     }catch{report.lensHandoff={state:'receipt_read_deferred',sourceMediaVerified:false,publication:false};}
    }
    const uploadRequested=renderRequested&&Boolean(youtube)&&Boolean(require('./cloud-private-upload').approvedSource(env,candidate));
    // Advisory analysis only; never use a private/non-owned source or another project.
    let reviewRange=directHandoff?.range||null;
    if(!reviewRange&&renderRequested&&!uploadRequested&&typeof store.getVideoAnalysis==='function'){
     try{reviewRange=require('./lens-owned-temporal-review').chooseReviewRange(candidate.videoId,(await store.getVideoAnalysis(candidate.videoId))?.analysis);}catch{}
    }
    const sameReview=reviewRange&&prior?.gameplayReview?.range?.startSeconds===reviewRange.startSeconds&&prior.gameplayReview.range.endSeconds===reviewRange.endSeconds&&prior.gameplayReview.distinctFrameCount===5;
    const renderComplete=reviewRange?sameReview:prior?.renderProbe==='decoded_hd_preview';
    if(renderRequested&&(!video||!await canRender()))report.integrityProbe='render_resource_gate_closed';
    else if(prior?.storageBytesVerified===true&&prior.videoId===candidate.videoId&&prior.revision===candidate.revision&&prior.contentHash===candidate.contentHash&&(!renderRequested||renderComplete)&&(!uploadRequested||['verified_private','upload_uncertain','existing_upload_intent'].includes(prior.uploadStage))){
     report.integrityProbe='previously_verified';
    }else if(await store.claimCloudIntegrityProbe(new Date(now).toISOString().slice(0,10))){
     try{
      const result=renderRequested
       ?await require('./cloud-verified-render-probe').probeCloudRender({candidate,bearer,fetcher,video,canRender,reviewRange,env,onRendered:uploadRequested?args=>require('./cloud-private-upload').stageCloudUpload({...args,store,youtube,env,canRender,clock}):undefined})
       :await require('./cloud-original-integrity').verifyCloudOriginal({candidate,bearer,fetcher});
      await store.saveCloudIntegrityReport({...result,checkedAt:new Date(clock()).toISOString()});
      report.integrityProbe=result.renderProbe||'storage_bytes_verified';
      if(directHandoff)report.lensHandoff.consumerResult=result.gameplayReview?.state||'review_unavailable';
      report.uploadStage=result.uploadStage||'not_requested';
      if(result.gameplayReview)report.gameplayReview={state:result.gameplayReview.state,decodedFrames:result.gameplayReview.frames?.length||0,distinctFrameCount:result.gameplayReview.distinctFrameCount||0,semanticGameplayVerified:result.gameplayReview.semanticGameplayVerified===true,exceptionalGameplayVerified:false,exactTimestampsVerified:false,paidProviderCalls:0,publication:false};
      if(uploadRequested)report.additionalYoutubeApiCalls=null;
     }catch{report.integrityProbe='unavailable_or_mismatch';}
    }else report.integrityProbe='daily_probe_limit';
   }
   if(report.lensHandoff?.state==='review_lead_received')report.lensHandoff.integrityOutcome=report.integrityProbe||'not_attempted';
   stage='receipt_storage';
   await store.saveCloudInboxReport({...report,candidates:scoped});
   logger.info?.(JSON.stringify({event:'amaana_cloud_original_inbox',...report}));
   return report;
  }catch(error){
   access=null;next=now+300000;
   const kind=['originals_folder_missing','authorization_rejected','provider_rate_limited','provider_error'].includes(error?.cloudKind)?error.cloudKind:'unavailable';
   if(kind==='provider_rate_limited')next=now+3600000;
   report={state:kind,stage,refreshVerified,checkedAt:new Date(clock()).toISOString(),publication:false};
   logger.info?.(JSON.stringify({event:'amaana_cloud_original_inbox',...report}));return report;
  }
  finally{busy=false;}
 }
 return {run,status:()=>report};
}
module.exports={createCloudInbox,selectCandidates,config};
