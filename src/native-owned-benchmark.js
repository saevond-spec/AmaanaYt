'use strict';
const fs=require('node:fs/promises'),path=require('node:path');
const {performance}=require('node:perf_hooks');
const {createHash}=require('node:crypto');
const {connectionOptions,renderNative,selectHighlights}=require('./native-clips-shadow');
const {sampleMotion,motionWindows}=require('./native-motion');
const {inspectBounds}=require('./native-benchmark-bounds');
async function claim(env,run,Pool=require('pg').Pool){
 const p=new Pool(connectionOptions(env));
 try{const r=await p.query('SELECT public.amaana_claim_media_benchmark($1) AS claimed',[run]);return r.rows[0]?.claimed===true;}finally{await p.end();}
}
async function benchmark({env=process.env,root,twitch,store,video,binary,claimRun=claim,logger=console}){
 const run=env.AMAANA_NATIVE_BENCHMARK_RUN;
 if(!/^owned-media-v[0-9]{1,3}$/.test(run||''))return;
 const log=x=>logger.info(JSON.stringify({event:'amaana_owned_media_benchmark',run,...x,published:false,visionCalls:0}));
 let work,stage='claim',stageStart=performance.now(),facts={};
 const mark=(name)=>{stage=name;stageStart=performance.now();};
 const elapsed=()=>Math.round(performance.now()-stageStart);
 try{
 if(!await claimRun(env,run))return;
 const started=performance.now();
 mark('archive_discovery');
 const snapshot=await twitch.listRecentArchivedVods({first:30,maxPages:1,includeSnapshot:true});
 const owner=String(snapshot.ownerId||'');
 if(!/^\d+$/.test(owner))throw Error('owner_unverified');
 let selected,archive,verified;
 let scanned=0,refsChecked=0,returnedClips=0;
 const excluded=new Set();
 const eligible=c=>String(c.broadcaster_id)===owner&&Number(c.duration)>=10&&Number(c.duration)<=60&&/^[A-Za-z0-9_-]{1,100}$/.test(c.id||'');
 const score=c=>Math.log1p(Math.max(0,Number(c.view_count)||0))+.5*(Number(c.duration)>=20?1:0);
 const refs=new Map();
 if(store?.listDrafts){
  mark('draft_lookup');
  const drafts=await store.listDrafts();
  for(const d of drafts)if(d.status==='excluded_by_owner'&&d.vodId)excluded.add(String(d.vodId));
  for(const d of drafts){
   if(d.status==='excluded_by_owner'||excluded.has(String(d.vodId||'')))continue;
   const add=(id,ownerId,vodId,proof)=>{if(String(ownerId)!==owner||!proof||!/^[A-Za-z0-9_-]{1,100}$/.test(id||''))return;if(!refs.has(id))refs.set(id,{id,vodId:String(vodId||'')});};
   add(d.twitchClipId,d.twitchBroadcasterId,d.vodId,d.visualGameplayVerification?.verified===true);
   for(const clip of Array.isArray(d.twitchClips)?d.twitchClips:[])add(clip.id,clip.broadcasterId,clip.requestedVodId||d.vodId,clip.timestampVerification?.verified===true&&clip.visualGameplayVerification?.verified===true);
  }
  for(const ref of [...refs.values()].slice(0,12)){
   mark('stored_clip_lookup');refsChecked++;let actual;
   try{actual=await twitch.getClip(ref.id);}catch(e){if([404,425].includes(Number(e.status)))continue;throw e;}
   if(!eligible(actual)||actual.id!==ref.id||actual.video_id&&ref.vodId&&String(actual.video_id)!==ref.vodId)continue;
   selected=actual;verified=actual;archive={id:String(actual.video_id||ref.vodId||'')};break;
  }
 }
 if(!selected)for(const vod of snapshot.videos.slice(0,12)){
  if(String(vod.user_id)!==owner||excluded.has(String(vod.id)))continue;
  mark('archive_clip_lookup');scanned++;
  const clips=await twitch.listClipsForVod(vod,{maxPages:1});returnedClips+=clips.length;
  const candidates=clips.filter(c=>eligible(c)&&String(c.video_id)===String(vod.id)).sort((a,b)=>score(b)-score(a));
  if(candidates.length){selected=candidates[0];archive=vod;break;}
 }
 if(!selected){log({state:'no_eligible_owned_clip',archivesScanned:scanned,refsChecked,returnedClips,archivesAvailable:snapshot.videos.length});return;}
 mark('ownership_verification');
 if(!verified)verified=await twitch.getClip(selected.id);
 if(!eligible(verified)||verified.id!==selected.id||verified.video_id&&String(verified.video_id)!==String(archive.id)||!refs.has(selected.id)&&String(verified.video_id)!==String(archive.id))throw Error('ownership_changed');
 mark('workspace');
 work=await fs.mkdtemp(path.join(await fs.realpath(root),'.owned-benchmark-'));
 const source=path.join(work,'source.mp4'),output=path.join(work,'native.mp4'),legacy=path.join(work,'legacy.mp4');
 const downloadStart=performance.now();
 mark('download_url');
 const d=await twitch.waitForClipDownload({clipId:selected.id,broadcasterId:owner,editorId:owner,maxAttempts:2,pollIntervalMs:500});
 if(!d.landscape_download_url)throw Error('landscape_unavailable');
 mark('download_media');
 await twitch.downloadClip(d.landscape_download_url,source,{maxBytes:80*1024*1024});
 const downloadMs=Math.round(performance.now()-downloadStart),st=await fs.stat(source);
 mark('source_inspection');
 const media=await video.inspectMedia(source);
 const bounds=inspectBounds(media,verified.duration);
 if(!bounds.ok){log({state:'blocked',reason:bounds.reason,clipId:selected.id,vodId:String(archive.id),sourceBytes:st.size,downloadMs,archivesScanned:scanned,refsChecked,returnedClips,...bounds});return;}
 const analysisDuration=bounds.analysisDuration;
 facts={sourceBytes:st.size,sourceDuration:media.durationSeconds,sourceWidth:media.width,sourceHeight:media.height,reportedDuration:bounds.reportedDuration,analysisDuration,downloadMs};
 log({state:'source_verified',...facts,clipId:selected.id});
 if(env.AMAANA_TREND_AUDIO_BENCHMARK==='fast'){
  const mixed=path.join(work,'trend-preview.mp4'),at=performance.now();
  const receipt=await require('./trend-audio-editor').editOwnedPreview({binary,input:source,output:mixed,work,onStage:name=>{mark(name);log({state:'trend_preview_stage',stage:name,...facts});}});
  mark('trend_preview_validation');
  const checked=await video.validateShort(mixed,10);
  if(checked.width!==360||checked.height!==640||Math.abs(checked.durationSeconds-10)>.3)throw Error('preview_validation_failed');
  const digest=createHash('sha256');for await(const chunk of require('node:fs').createReadStream(mixed))digest.update(chunk);
  log({state:'trend_audio_render_verified',...receipt,clipId:selected.id,width:checked.width,height:checked.height,duration:checked.durationSeconds,editedBytes:(await fs.stat(mixed)).size,sha256:digest.digest('hex'),editMs:Math.round(performance.now()-at)});
  return;
 }
 const scanStart=performance.now();
 mark('motion_sampling');
 let samples=[],scanFallback=false;
 if(analysisDuration>20){try{samples=await sampleMotion(binary,source,analysisDuration);}catch{scanFallback=true;log({state:'motion_scan_unavailable',stage,elapsedMs:elapsed(),...facts});}}
 mark('window_selection');
 const windows=scanFallback?[{start:0,end:20,score:.5,signal:'fixed_window_fallback'}]:motionWindows(samples,analysisDuration);
 const [best]=selectHighlights(windows,analysisDuration,1);
 const scanMs=Math.round(performance.now()-scanStart);
 if(!best)throw Error('no_candidate');
 const length=best.end-best.start;
 const t=performance.now();
 mark('native_render_decode');
 await renderNative({binary,input:source,output,start:best.start,end:best.end});
 mark('native_validation');
 const nativeMedia=await video.validateShort(output,length),nativeMs=Math.round(performance.now()-t);
 const nativeBytes=(await fs.stat(output)).size;
 facts={...facts,nativeMs,nativeBytes,nativeWidth:nativeMedia.width,nativeHeight:nativeMedia.height,nativeDuration:nativeMedia.durationSeconds,windowStart:best.start,windowEnd:best.end,signal:best.signal,scanMs};
 log({state:'native_render_verified',...facts,clipId:selected.id});
 if(env.AMAANA_TREND_AUDIO_BENCHMARK==='true'){
  mark('trend_audio_edit');
  const mixed=path.join(work,'trend-audio.mp4'),at=performance.now();
  const receipt=await require('./trend-audio-editor').edit({binary,input:output,output:mixed,duration:nativeMedia.durationSeconds,work});
  const checked=await video.validateShort(mixed,length);
  const editedBytes=(await fs.stat(mixed)).size;
  const digest=createHash('sha256');for await(const chunk of require('node:fs').createReadStream(mixed))digest.update(chunk);
  log({state:'trend_audio_render_verified',...receipt,clipId:selected.id,width:checked.width,height:checked.height,duration:checked.durationSeconds,editedBytes,sha256:digest.digest('hex'),editMs:Math.round(performance.now()-at)});
 }
 const l=performance.now();
 mark('legacy_render');
 await video.shortFromHighlight(source,best.start,length,legacy);
 mark('legacy_decode');
 await require('node:util').promisify(require('node:child_process').execFile)(binary,['-nostdin','-v','error','-xerror','-i',legacy,'-f','null','-'],{timeout:120000,maxBuffer:65536});
 mark('legacy_validation');
 const legacyMedia=await video.validateShort(legacy,length),legacyMs=Math.round(performance.now()-l);
 mark('receipt');
 const legacyBytes=(await fs.stat(legacy)).size;
 const hash=createHash('sha256');for await(const chunk of require('node:fs').createReadStream(output))hash.update(chunk);
 log({state:'verified_owned_media_render',clipId:selected.id,vodId:String(archive.id),archivesScanned:scanned,refsChecked,returnedClips,sourceBytes:st.size,sourceDuration:media.durationSeconds,reportedDuration:bounds.reportedDuration,analysisDuration,sourceWidth:media.width,sourceHeight:media.height,downloadMs,scanMs,sampledChanges:samples.length,candidates:windows.length,signal:best.signal,windowStart:best.start,windowEnd:best.end,nativeMs,legacyMs,nativeBytes,legacyBytes,nativeWidth:nativeMedia.width,nativeHeight:nativeMedia.height,nativeDuration:nativeMedia.durationSeconds,legacyDuration:legacyMedia.durationSeconds,sha256:hash.digest('hex'),totalMs:Math.round(performance.now()-started),gameplaySemanticsVerified:false});
 }catch(e){log({state:'blocked',reason:/^(owner_unverified|ownership_changed|landscape_unavailable|media_outside_bounds|no_candidate)$/.test(e.message)?e.message:'media_or_runtime_error',httpStatus:Number(e.status)||null,stage,elapsedMs:elapsed(),...facts,code:typeof e.code==='string'&&/^[A-Z0-9_]{1,24}$/.test(e.code)?e.code:null});}
 finally{if(work)await fs.rm(work,{recursive:true,force:true}).catch(()=>{});}
}
module.exports={benchmark};
