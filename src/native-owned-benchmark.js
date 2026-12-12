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
 let work;
 try{
 if(!await claimRun(env,run))return;
 const started=performance.now();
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
  const drafts=await store.listDrafts();
  for(const d of drafts)if(d.status==='excluded_by_owner'&&d.vodId)excluded.add(String(d.vodId));
  for(const d of drafts){
   if(d.status==='excluded_by_owner'||excluded.has(String(d.vodId||'')))continue;
   const add=(id,ownerId,vodId,proof)=>{if(String(ownerId)!==owner||!proof||!/^[A-Za-z0-9_-]{1,100}$/.test(id||''))return;if(!refs.has(id))refs.set(id,{id,vodId:String(vodId||'')});};
   add(d.twitchClipId,d.twitchBroadcasterId,d.vodId,d.visualGameplayVerification?.verified===true);
   for(const clip of Array.isArray(d.twitchClips)?d.twitchClips:[])add(clip.id,clip.broadcasterId,clip.requestedVodId||d.vodId,clip.timestampVerification?.verified===true&&clip.visualGameplayVerification?.verified===true);
  }
  for(const ref of [...refs.values()].slice(0,12)){
   refsChecked++;let actual;
   try{actual=await twitch.getClip(ref.id);}catch(e){if([404,425].includes(Number(e.status)))continue;throw e;}
   if(!eligible(actual)||actual.id!==ref.id||actual.video_id&&ref.vodId&&String(actual.video_id)!==ref.vodId)continue;
   selected=actual;verified=actual;archive={id:String(actual.video_id||ref.vodId||'')};break;
  }
 }
 if(!selected)for(const vod of snapshot.videos.slice(0,12)){
  if(String(vod.user_id)!==owner||excluded.has(String(vod.id)))continue;
  scanned++;
  const clips=await twitch.listClipsForVod(vod,{maxPages:1});returnedClips+=clips.length;
  const candidates=clips.filter(c=>eligible(c)&&String(c.video_id)===String(vod.id)).sort((a,b)=>score(b)-score(a));
  if(candidates.length){selected=candidates[0];archive=vod;break;}
 }
 if(!selected){log({state:'no_eligible_owned_clip',archivesScanned:scanned,refsChecked,returnedClips,archivesAvailable:snapshot.videos.length});return;}
 if(!verified)verified=await twitch.getClip(selected.id);
 if(!eligible(verified)||verified.id!==selected.id||verified.video_id&&String(verified.video_id)!==String(archive.id)||!refs.has(selected.id)&&String(verified.video_id)!==String(archive.id))throw Error('ownership_changed');
 work=await fs.mkdtemp(path.join(await fs.realpath(root),'.owned-benchmark-'));
 const source=path.join(work,'source.mp4'),output=path.join(work,'native.mp4'),legacy=path.join(work,'legacy.mp4');
 const downloadStart=performance.now();
 const d=await twitch.waitForClipDownload({clipId:selected.id,broadcasterId:owner,editorId:owner,maxAttempts:2,pollIntervalMs:500});
 if(!d.landscape_download_url)throw Error('landscape_unavailable');
 await twitch.downloadClip(d.landscape_download_url,source,{maxBytes:80*1024*1024});
 const downloadMs=Math.round(performance.now()-downloadStart),st=await fs.stat(source);
 const media=await video.inspectMedia(source);
 const bounds=inspectBounds(media,verified.duration);
 if(!bounds.ok){log({state:'blocked',reason:bounds.reason,clipId:selected.id,vodId:String(archive.id),sourceBytes:st.size,downloadMs,archivesScanned:scanned,refsChecked,returnedClips,...bounds});return;}
 const analysisDuration=bounds.analysisDuration;
 const scanStart=performance.now();
 const samples=analysisDuration>20?await sampleMotion(binary,source,analysisDuration):[],windows=motionWindows(samples,analysisDuration);
 const [best]=selectHighlights(windows,analysisDuration,1);
 const scanMs=Math.round(performance.now()-scanStart);
 if(!best)throw Error('no_candidate');
 const length=best.end-best.start;
 const t=performance.now();
 await renderNative({binary,input:source,output,start:best.start,end:best.end});
 const nativeMedia=await video.validateShort(output,length),nativeMs=Math.round(performance.now()-t);
 const l=performance.now();
 await video.shortFromHighlight(source,best.start,length,legacy);
 await require('node:util').promisify(require('node:child_process').execFile)(binary,['-nostdin','-v','error','-xerror','-i',legacy,'-f','null','-'],{timeout:120000,maxBuffer:65536});
 const legacyMedia=await video.validateShort(legacy,length),legacyMs=Math.round(performance.now()-l);
 const nativeBytes=(await fs.stat(output)).size,legacyBytes=(await fs.stat(legacy)).size;
 const hash=createHash('sha256');for await(const chunk of require('node:fs').createReadStream(output))hash.update(chunk);
 log({state:'verified_owned_media_render',clipId:selected.id,vodId:String(archive.id),archivesScanned:scanned,refsChecked,returnedClips,sourceBytes:st.size,sourceDuration:media.durationSeconds,reportedDuration:bounds.reportedDuration,analysisDuration,sourceWidth:media.width,sourceHeight:media.height,downloadMs,scanMs,sampledChanges:samples.length,candidates:windows.length,signal:best.signal,windowStart:best.start,windowEnd:best.end,nativeMs,legacyMs,nativeBytes,legacyBytes,nativeWidth:nativeMedia.width,nativeHeight:nativeMedia.height,nativeDuration:nativeMedia.durationSeconds,legacyDuration:legacyMedia.durationSeconds,sha256:hash.digest('hex'),totalMs:Math.round(performance.now()-started),gameplaySemanticsVerified:false});
 }catch(e){log({state:'blocked',reason:/^(owner_unverified|ownership_changed|landscape_unavailable|media_outside_bounds|no_candidate)$/.test(e.message)?e.message:'media_or_runtime_error',httpStatus:Number(e.status)||null});}
 finally{if(work)await fs.rm(work,{recursive:true,force:true}).catch(()=>{});}
}
module.exports={benchmark};
