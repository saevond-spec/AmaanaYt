'use strict';
// Owner-only review, exact previously benchmarked clip, no YouTube API calls.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {resolveBenchmarkSource}=require('./benchmark-source-identity');
const {edit,editOwnedPreview}=require('./trend-audio-editor');
const {renderNative}=require('./native-clips-shadow');
const CLIP='InnocentBrightMosquitoNotATK-S7RBJAdurl1Z1wes',TTL=24*60*60*1000;
const files=Object.freeze({fast:'fast.mp4',hd:'hd.mp4'});
function reviewPath(root,kind){return Object.hasOwn(files,kind)?path.join(root,'.owner-edit-review',files[kind]):null;}
function reviewSourceMatches(m,size){return size===47452273&&m?.width===1920&&m?.height===1080&&Math.abs(m.durationSeconds-60.01)<=.1;}
function createEditReview({root,store,twitch,video,binary,env=process.env,now=Date.now,logger=console}){
 let running=false,attempted=false,states={fast:'pending',hd:'pending'};
 const log=(state,extra={})=>logger.info(JSON.stringify({event:'amaana_owner_edit_review',state,...extra}));
 async function available(kind){
  const file=reviewPath(root,kind);if(!file)return null;
  try{const st=await fs.lstat(file);if(!st.isFile()||st.isSymbolicLink()||st.size<=0||st.size>20*1024*1024)return null;
  if(now()-st.mtimeMs>TTL){await fs.rm(file,{force:true});return null;}return file;}catch{return null;}
 }
 async function status(){return Object.fromEntries(await Promise.all(Object.keys(files).map(async k=>[k,(await available(k))?'ready':states[k]==='ready'?'expired':states[k]])));}
 async function run(){
  if(env.AMAANA_OWNER_EDIT_REVIEW!=='dec12-v147-v148'||running||attempted)return;
  running=true;attempted=true;let work,stage='source_lookup';
  try{
   const snap=await twitch.listRecentArchivedVods({first:30,maxPages:1,includeSnapshot:true}),owner=String(snap.ownerId||''),clip=await twitch.getClip(CLIP);
   const source=resolveBenchmarkSource(clip,owner,await store.listDrafts(),snap.videos||[]);
   if(!source.ok){log('source_rejected',{reason:source.reason});throw Error('source_identity_unverified');}
   const vodId=source.vodId;
   log('source_identity_verified',{proof:source.proof});
   stage='workspace';
   const base=await fs.realpath(root),dest=path.join(base,'.owner-edit-review');
   await fs.mkdir(dest,{recursive:true,mode:0o700});
   if(await fs.realpath(dest)!==dest)throw Error('review_workspace_mismatch');
   work=await fs.mkdtemp(path.join(base,'.review-work-'));
   const input=path.join(work,'source.mp4');
   stage='download_url';
   const dl=await twitch.waitForClipDownload({clipId:CLIP,broadcasterId:owner,editorId:owner,maxAttempts:2,pollIntervalMs:500});
   if(!dl.landscape_download_url)throw Error('source_unavailable');
   stage='download_media';
   await twitch.downloadClip(dl.landscape_download_url,input,{maxBytes:80*1024*1024});
   stage='source_inspection';
   if(!reviewSourceMatches(await video.inspectMedia(input),(await fs.stat(input)).size))throw Error('source_changed');
   for(const kind of ['fast','hd']){
    states[kind]='rendering';log('rendering',{kind});
    try{
     const output=path.join(work,files[kind]),duration=kind==='fast'?10:20;
     let receipt;
     if(kind==='fast')receipt=await editOwnedPreview({binary,input,output,work});
     else{
      const native=path.join(work,'native.mp4');
      await renderNative({binary,input,output:native,start:0,end:20});
      receipt=await edit({binary,input:native,output,duration,work});
     }
     const m=await video.validateShort(output,duration);
     if(m.width!==(kind==='fast'?360:720)||m.height!==(kind==='fast'?640:1280)||Math.abs(m.durationSeconds-duration)>.3||!receipt.sourceAudioPreserved)throw Error('review_validation_failed');
     if((await store.listDrafts()).some(d=>String(d.vodId||'')===vodId&&d.status==='excluded_by_owner'))throw Error('source_excluded');
     const st=await fs.stat(output);if(st.size<=0||st.size>20*1024*1024)throw Error('review_size_invalid');
     const hash=crypto.createHash('sha256');for await(const b of require('node:fs').createReadStream(output))hash.update(b);
     await fs.chmod(output,0o600);
     await fs.rename(output,reviewPath(base,kind));
     states[kind]='ready';log('playback_ready',{kind,width:m.width,height:m.height,duration:m.durationSeconds,bytes:st.size,sha256:hash.digest('hex')});
    }catch{states[kind]='failed';log('render_failed',{kind});}
   }
  }catch(e){for(const k of Object.keys(states))if(states[k]!=='ready')states[k]='failed';log('source_or_runtime_blocked',{stage,httpStatus:Number(e.status)||null,reason:['source_identity_unverified','source_unavailable','source_changed','review_workspace_mismatch'].includes(e.message)?e.message:'runtime_error'});}
  finally{if(work)await fs.rm(work,{recursive:true,force:true}).catch(()=>{});running=false;}
 }
 return {run,status,available};
}
module.exports={createEditReview,reviewPath,reviewSourceMatches};
