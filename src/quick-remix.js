'use strict';
const fs=require('node:fs/promises'),path=require('node:path');
const {config,selectCandidates}=require('./cloud-original-inbox');
const {validKey}=require('./cloud-owner-oauth');
const {verifyCloudOriginal}=require('./cloud-original-integrity');
const ID=/^[A-Za-z0-9_-]{11}$/;
function parseShort(value){
 if(typeof value!=='string'||value.length>2048)return null;
 const raw=value.trim();if(ID.test(raw))return raw;
 try{
  const u=new URL(raw);
  if(u.protocol!=='https:'||u.username||u.password||u.port)return null;
  let id;
  if(['www.youtube.com','youtube.com','m.youtube.com'].includes(u.hostname)){
   const m=/^\/shorts\/([A-Za-z0-9_-]{11})\/?$/.exec(u.pathname);
   id=m?.[1]||(u.pathname==='/watch'?u.searchParams.get('v'):null);
  }else if(u.hostname==='youtu.be')id=/^\/([A-Za-z0-9_-]{11})\/?$/.exec(u.pathname)?.[1];
  return ID.test(id||'')?id:null;
 }catch{return null;}
}
const fail=(message,status=422)=>Object.assign(Error(message),{quickRemixStatus:status});
async function prepare({id,mode,store,video,root,checkOwner,canRender,env=process.env,fetcher=fetch}){
 if(!ID.test(id||'')||!['full','highlight'].includes(mode))throw fail('Invalid video link or edit mode.',400);
 if(!await canRender())throw fail('Renderer is busy. No media processed.',409);
 let c=config(env);
 if(!c&&env.AMAANA_CLOUD_ORIGINALS_ENABLED!=='false'){
  const g=await store.getCloudOwnerGrant();
  if(g?.appFolderConfirmed===true&&validKey(g.key)&&typeof g.refresh==='string'&&g.refresh)c={key:g.key,refresh:g.refresh};
 }
 if(!c)throw fail('Connect the dedicated AmaanaYT Dropbox originals folder first.',409);
 const t=await fetcher('https://api.dropboxapi.com/oauth2/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',refresh_token:c.refresh,client_id:c.key,...(c.secret?{client_secret:c.secret}:{})})});
 if(!t.ok)throw fail('Dedicated Dropbox authorization unavailable.',503);
 const bearer=(await t.json()).access_token;
 if(typeof bearer!=='string'||!bearer)throw fail('Dropbox authorization unavailable.',503);
 const lookup=folder=>fetcher('https://api.dropboxapi.com/2/files/get_metadata',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+bearer,'Content-Type':'application/json'},body:JSON.stringify({path:folder+'/'+id+'.mp4'})});
 let folder='/Originals',response=await lookup(folder);
 if(response.status===409){
  const missing=await response.json().catch(()=>null);
  if(missing?.error?.['.tag']==='path'&&missing.error.path?.['.tag']==='not_found'){
   folder='';response=await lookup(folder);
  }else throw fail('Original lookup conflict. No alternate location was searched.',409);
 }
 if(response.status===409){
  const missing=await response.json().catch(()=>null);
  if(missing?.error?.['.tag']==='path'&&missing.error.path?.['.tag']==='not_found')throw fail('Original not found in the dedicated AmaanaYT media folder.',404);
  throw fail('Original lookup conflict.',409);
 }
 if(!response.ok)throw fail('Original lookup unavailable.',503);
 const candidate=selectCandidates([await response.json()],folder)[0];
 if(!candidate||candidate.videoId!==id)throw fail('Original metadata is invalid or exceeds 128 MiB.');
 // Live channel ownership check is quota-gated; the Dropbox name is not proof of YouTube byte identity.
 const owned=await checkOwner(id);
 if(!owned)throw fail('Public, completed Saevond video ownership could not be verified.',403);
 if(!await canRender())throw fail('Renderer is busy.',409);
 const work=await fs.mkdtemp(path.join(root,'.quick-remix-'));
 const cleanup=()=>fs.rm(work,{recursive:true,force:true});
 try{
  const input=path.join(work,'source.mp4'),output=path.join(work,'remix.mp4');
  const h=await fs.open(input,'wx',0o600);
  try{await verifyCloudOriginal({candidate,bearer,fetcher,onChunk:async chunk=>{
   if(!await canRender())throw fail('Renderer is busy.',409);
   await h.writeFile(chunk);
  }});}finally{await h.close();}
  const m=await video.inspectMedia(input);
  if(!Number.isFinite(m.durationSeconds)||m.durationSeconds<10)throw fail('Original must contain at least 10 seconds of HD footage.');
  if(mode==='full'&&m.durationSeconds>60.05)throw fail('Full mode supports 10–60 seconds. Select highlight for a longer original.');
  const plan=mode==='highlight'?await video.planOwnedHdShort(input,{maxLength:20}):{start:0,length:Math.min(60,m.durationSeconds)};
  if(!await canRender())throw fail('Renderer is busy.',409);
  const receipt=await video.renderOwnedHdShort(input,output,plan);
  const s=await fs.stat(output);
  if(receipt?.decoded!==true||receipt.width!==1080||receipt.height!==1920||!Number.isFinite(receipt.durationSeconds)||Math.abs(receipt.durationSeconds-plan.length)>.3||!s.isFile()||s.size<=0||s.size>128*1024*1024)throw fail('Rendered media failed validation.');
  return {output,cleanup,receipt};
 }catch(e){await cleanup();throw e;}
}
const PAGE='<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>AmaanaYT Quick Remix</title><link rel="stylesheet" href="/edit-review.css"></head><body><main><h1>Quick Remix</h1><p>Paste your own YouTube Short link. AmaanaYT prepares a private video from the matching HD original in its dedicated Dropbox folder.</p><form method="post" action="/quick-remix"><p><label>Short link or video ID <input name="link" required maxlength="2048" autocapitalize="none" autocomplete="off" spellcheck="false" style="display:block;width:100%;font-size:16px"></label></p><p><label>Edit <select name="mode"><option value="full">Keep full Short (10–60s)</option><option value="highlight">Motion-ranked highlight (up to 20s)</option></select></label></p><button type="submit">Prepare video</button></form><p>Your result includes copy-ready SEO and a private MP4 link when the matching original is available. Save the MP4 to Photos or Files, then open YouTube, tap +, select the video, and Add sound. Nothing is published automatically. The original gameplay audio is retained.</p><p>Video preparation requires a matching &lt;video ID&gt;.mp4 in the dedicated /Originals folder or app-folder root (128 MiB maximum). A filename and storage hash do not establish identity with the published YouTube bytes. <a href="/cloud-originals/connect">Connect originals</a> · <a href="/">Dashboard</a></p></main></body></html>';
module.exports={parseShort,prepare,PAGE};
