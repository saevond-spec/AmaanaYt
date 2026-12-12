'use strict';
// Render one evidence-selected, owner-only preview. No upload or extra vision call.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {planInventory,planDraft}=require('./evidence-first-edit-planner');
const {renderNative}=require('./native-clips-shadow');
const {isNonGameplayTestClip}=require('./gameplay-intake-guard');
const TTL=24*60*60*1000;
const numeric=x=>/^\d+$/.test(String(x||''));
function sourceMatches(d,plan,clip,owner,drafts){
 if(!numeric(owner)||!d||!plan||!clip||!numeric(d.vodId)||d.id!==plan.draftId||
   d.twitchClipId!==plan.clipId||clip.id!==plan.clipId||String(clip.broadcaster_id)!==String(owner)||
   String(d.twitchBroadcasterId)!==String(owner)||String(d.twitchEditorId)!==String(owner)||
   !Number.isFinite(Number(clip.duration))||Math.abs(Number(clip.duration)-Number(d.duration))>.3||
   (clip.video_id&&String(clip.video_id)!==String(d.vodId))||
   isNonGameplayTestClip({clipTitle:clip.title,streamTitle:d.streamTitle}))return false;
 if(drafts.some(x=>(x.status==='excluded_by_owner'||x.publicationStatus==='excluded')&&
   (String(x.vodId||'')===String(d.vodId)||x.twitchClipId===plan.clipId)))return false;
 const fresh=planDraft(d);
 return Boolean(fresh&&fresh.clipId===plan.clipId&&fresh.start===plan.start&&fresh.end===plan.end);
}
function createEvidencePreview({root,store,twitch,video,binary,env=process.env,now=Date.now,logger=console,render=renderNative}){
 let state='pending',attempted=false,running=false;
 let evidence=null;
 const artifact=require('./approved-short-artifact').createArtifactStore({env});
 const target=()=>path.join(root,'.evidence-preview','selected.mp4');
 const log=(s,extra={})=>{state=s;logger.info(JSON.stringify({event:'amaana_evidence_selected_preview',state:s,...extra}));};
 async function available(){
  try{
   const file=target(),st=await fs.lstat(file);
   if(!st.isFile()||st.isSymbolicLink()||st.size<=0||st.size>20*1024*1024||now()-st.mtimeMs>TTL)return null;
   if(await fs.realpath(file)!==file)return null;
   return file;
  }catch{return null;}
 }
 async function status(){return (await available())?'ready':state==='ready'?'expired':state;}
 async function run(){
  if(env.AMAANA_EVIDENCE_EDIT_PLANNER!=='true'||attempted||running)return;
  attempted=true;running=true;let work,stage='inventory';
  try{
   const cached=await artifact.load().catch(()=>{log('artifact_restore_unavailable');return null;});
   if(cached){
    const drafts=await store.listDrafts(),e=cached.evidence,d=drafts.find(x=>x.id===e.plan.draftId);
    const identity=await twitch.connectionStatus(),clip=await twitch.getClip(e.plan.clipId);
    if(!identity.connected||String(identity.ownerId)!==e.owner||!sourceMatches(d,e.plan,clip,e.owner,drafts)){log('cached_source_rejected');return;}
    const base=await fs.realpath(root),dest=path.join(base,'.evidence-preview');
    await fs.mkdir(dest,{recursive:true,mode:0o700});
    if(await fs.realpath(dest)!==dest)throw Error('workspace');
    work=await fs.mkdtemp(path.join(base,'.evidence-preview-work-'));
    const restored=path.join(work,'selected.mp4');
    await fs.writeFile(restored,cached.bytes,{mode:0o600,flag:'wx'});
    const media=await video.validateShort(restored,e.plan.end-e.plan.start);
    if(media.width!==720||media.height!==1280||Math.abs(media.durationSeconds-e.duration)>.02)throw Error('restored media mismatch');
    await fs.rename(restored,target());evidence=e;
    log('ready',{width:media.width,height:media.height,duration:media.durationSeconds,bytes:cached.bytes.length,sha256:e.sha256,persistentRestore:true,published:false,additionalVisionCalls:0});
    return;
   }
   const drafts=await store.listDrafts(),plan=planInventory(drafts).plans[0];
   if(!plan){log('no_verified_candidate');return;}
   const d=drafts.find(x=>x.id===plan.draftId);
   stage='owner_check';
   const identity=await twitch.connectionStatus(),owner=String(identity.ownerId||'');
   const clip=await twitch.getClip(plan.clipId);
   if(!identity.connected||!sourceMatches(d,plan,clip,owner,drafts)){log('source_rejected');return;}
   const base=await fs.realpath(root),dest=path.join(base,'.evidence-preview');
   await fs.mkdir(dest,{recursive:true,mode:0o700});
   if(await fs.realpath(dest)!==dest)throw Error('workspace');
   work=await fs.mkdtemp(path.join(base,'.evidence-preview-work-'));
   const input=path.join(work,'source.mp4'),output=path.join(work,'selected.mp4');
   stage='download';
   const dl=await twitch.waitForClipDownload({clipId:plan.clipId,broadcasterId:owner,editorId:owner,maxAttempts:2,pollIntervalMs:500});
   if(!dl.landscape_download_url)throw Error('source unavailable');
   await twitch.downloadClip(dl.landscape_download_url,input,{maxBytes:80*1024*1024});
   stage='media_validation';
   const m=await video.inspectMedia(input);
   if(!Number.isFinite(m.durationSeconds)||Math.abs(m.durationSeconds-Number(d.duration))>.3||
    !Number.isFinite(m.width)||!Number.isFinite(m.height)||m.height<=0||m.width/m.height<1.6||
    plan.end>m.durationSeconds)throw Error('media mismatch');
   stage='render';
   log('rendering',{eventType:plan.eventType,duration:plan.end-plan.start});
   await render({binary,input,output,start:plan.start,end:plan.end,timeoutMs:360000});
   const v=await video.validateShort(output,plan.end-plan.start),st=await fs.stat(output);
   if(v.width!==720||v.height!==1280||Math.abs(v.durationSeconds-(plan.end-plan.start))>.3||
    st.size<=0||st.size>20*1024*1024)throw Error('output mismatch');
   stage='final_owner_check';
   const current=await store.listDrafts(),fresh=current.find(x=>x.id===d.id);
   if(!sourceMatches(fresh,plan,clip,owner,current))throw Error('source changed');
   const hash=crypto.createHash('sha256');for await(const b of require('node:fs').createReadStream(output))hash.update(b);
   await fs.chmod(output,0o600);await fs.rename(output,target());
   evidence={plan,owner,sha256:hash.digest('hex'),duration:v.durationSeconds};
   const persisted=await artifact.save(target(),evidence).catch(()=>false);
   log(persisted?'artifact_persisted':'artifact_not_persisted',{sha256:evidence.sha256});
   log('ready',{width:v.width,height:v.height,duration:v.durationSeconds,bytes:st.size,sha256:evidence.sha256,published:false,additionalVisionCalls:0});
  }catch(e){log('blocked',{stage,httpStatus:Number(e.status)||null,reason:stage==='render'&&/^Native FFmpeg failed (?:null|\\d+)$/.test(String(e.message))?String(e.message):'stage_failed'});}
  finally{if(work)await fs.rm(work,{recursive:true,force:true}).catch(()=>{});running=false;}
 }
 async function publicationEvidence(){
  if(!evidence)return null;
  const file=await available();if(!file)return null;
  const drafts=await store.listDrafts(),d=drafts.find(x=>x.id===evidence.plan.draftId);
  const identity=await twitch.connectionStatus();
  if(!identity.connected||String(identity.ownerId)!==evidence.owner)return null;
  const clip=await twitch.getClip(evidence.plan.clipId);
  if(!sourceMatches(d,evidence.plan,clip,evidence.owner,drafts))return null;
  return {...evidence,file,vodId:String(d.vodId)};
 }
 return {run,status,available,publicationEvidence};
}
module.exports={sourceMatches,createEvidencePreview};
