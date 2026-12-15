'use strict';
// AmaanaYT-only Native Clips first host port. No public routes, external vision calls or publishing.
const fs=require('node:fs/promises');
const path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const {sampleMotion,motionWindows}=require('./native-motion');
const CAP=12;
const finite=n=>typeof n==='number'&&Number.isFinite(n);
function selectHighlights(candidates,duration,count=3){
 if(!finite(duration)||duration<=0||!Number.isInteger(count)||count<1||count>10||!Array.isArray(candidates)||candidates.length>2000)throw Error('Invalid candidate selection');
 const items=candidates.filter(c=>c&&finite(c.start)&&finite(c.end)&&finite(c.score)&&c.score>=0&&c.score<=1&&c.start>=0&&c.end<=duration&&c.end-c.start>=10&&c.end-c.start<=60).sort((a,b)=>a.end-b.end||a.start-b.start);
 const n=items.length,dp=Array.from({length:n+1},()=>Array(count+1).fill(0)),take=Array.from({length:n+1},()=>Array(count+1).fill(false));
 const prev=items.map((c,i)=>{let lo=0,hi=i;while(lo<hi){const m=(lo+hi)>>1;if(items[m].end<=c.start)lo=m+1;else hi=m;}return lo;});
 for(let i=1;i<=n;i++)for(let k=1;k<=count;k++){const score=items[i-1].score+dp[prev[i-1]][k-1];dp[i][k]=dp[i-1][k];if(score>dp[i][k]+1e-10){dp[i][k]=score;take[i][k]=true;}}
 const chosen=[];for(let i=n,k=count;i>0&&k>0;){if(take[i][k]){chosen.push(items[i-1]);i=prev[i-1];k--;}else i--;}
 return chosen.sort((a,b)=>b.score-a.score||a.start-b.start);
}
function connectionOptions(env){
 const u=new URL(env.AMAANA_NATIVE_CLIPS_DATABASE_URL);
 if(!['postgres:','postgresql:'].includes(u.protocol)||!env.AMAANA_NATIVE_CLIPS_DATABASE_HOST||u.hostname!==env.AMAANA_NATIVE_CLIPS_DATABASE_HOST||!u.hostname.endsWith('.neon.tech')||decodeURIComponent(u.pathname)!=='/amaana_native_clips'||decodeURIComponent(u.username)!=='amaana_clips_runtime'||!u.password||!['require','verify-full'].includes(u.searchParams.get('sslmode')))throw Error('Native database identity mismatch');
 return {host:u.hostname,port:Number(u.port||5432),database:'amaana_native_clips',user:'amaana_clips_runtime',password:decodeURIComponent(u.password),ssl:{rejectUnauthorized:true},max:1,connectionTimeoutMillis:5000,statement_timeout:5000};
}
async function openRuntime(env,Pool){
 const pool=new Pool(connectionOptions(env));pool.on?.('error',()=>{});
 try{
 const r=await pool.query("SELECT current_database() AS db,current_user AS role,has_function_privilege(current_user,'public.amaana_reserve_vision(text,integer)','EXECUTE') AS reserve_allowed,has_table_privilege(current_user,'public.amaana_native_vision_budget','UPDATE') AS direct_update");
 const v=r.rows?.[0];if(r.rows?.length!==1||v.db!=='amaana_native_clips'||v.role!=='amaana_clips_runtime'||v.reserve_allowed!==true||v.direct_update!==false)throw Error('Native database identity or permissions mismatch');
 const snapshot=await pool.query('SELECT used,cap FROM public.amaana_snapshot_vision($1)',[new Date().toISOString().slice(0,10)]);
 if(!Array.isArray(snapshot.rows)||snapshot.rows.length>1||snapshot.rows.some(x=>x.cap!==CAP||!Number.isInteger(x.used)||x.used<0||x.used>CAP))throw Error('Native budget mismatch');
 return {close:()=>pool.end(),used:snapshot.rows[0]?.used??0};
 }catch(e){await pool.end();throw e;}
}
function runFfmpeg(binary,args,timeout=120000){
 return new Promise((resolve,reject)=>{
 const child=spawn(binary,args,{shell:false,stdio:['ignore','ignore','pipe']});let err='';const timer=setTimeout(()=>child.kill('SIGKILL'),timeout);
 child.stderr.on('data',c=>{err=(err+c).slice(-2000);});
 child.on('error',e=>{clearTimeout(timer);reject(e);});
 child.on('close',code=>{clearTimeout(timer);if(code===0)resolve();else reject(Error('Native FFmpeg failed '+code));});
 });
}
async function sha256(file){
 const h=createHash('sha256');for await(const b of require('node:fs').createReadStream(file))h.update(b);return h.digest('hex');
}
async function renderNative({binary,input,output,start,end,subtitlePath,timeoutMs=120000}){
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<120000||timeoutMs>360000)throw Error('Invalid native render timeout');
 if(!binary||!finite(start)||!finite(end)||start<0||end-start<10||end-start>60)throw Error('Invalid native clip window');
 if(subtitlePath&&(start!==0||!/^\/[A-Za-z0-9_./-]+\.srt$/.test(subtitlePath)))throw Error('Invalid native subtitle path');
 const filter='scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black,setsar=1'+(subtitlePath?',subtitles='+subtitlePath:'');
 await runFfmpeg(binary,['-nostdin','-hide_banner','-loglevel','error','-ss',String(start),'-i',input,'-t',String(end-start),'-map','0:v:0','-map','0:a:0?','-vf',filter,'-filter_threads','1','-c:v','libx264','-threads','1','-preset','veryfast','-crf','22','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',output],timeoutMs);
 await runFfmpeg(binary,['-nostdin','-v','error','-xerror','-i',output,'-f','null','-'],timeoutMs);
}
function createNativeClips({env=process.env,root,video,Pool,binary,verifyExisting,render=renderNative,logger=console,clock=Date.now}={}){
 const mode=env.AMAANA_NATIVE_CLIPS_MODE||'off';
 let ready=false,active=false,checked=false,used=0,last='not_checked',probing=null,nextProbeAt=0,failures=0;
 const status=()=>({version:'0.19-host-phase3',mode:['off','probe','shadow'].includes(mode)?mode:'invalid',ready,checked,active,used,dailyCap:CAP,last,publishing:false,additionalVisionCalls:0,probeFailures:failures,nextProbeAt:nextProbeAt?new Date(nextProbeAt).toISOString():null});
 async function probe(){
  if(probing)return probing;
  if(ready||checked&&(!['probe','shadow'].includes(mode)||clock()<nextProbeAt))return status();
  checked=true;
  if(mode==='off'){last='disabled';return status();}
  if(!['probe','shadow'].includes(mode)){last='invalid_mode';return status();}
  const attempt=(async()=>{
   try{
    const runtime=await openRuntime(env,Pool||require('pg').Pool);
    try{used=runtime.used;if(!binary)throw Error('FFmpeg missing');await runFfmpeg(binary,['-version'],5000);}
    finally{await runtime.close();}
    ready=true;last='database_and_ffmpeg_ready';failures=0;nextProbeAt=0;
   }catch{
    ready=false;last='readiness_failed';failures++;
    nextProbeAt=clock()+Math.min(60*60000,5*60000*2**Math.min(failures-1,4));
   }
   logger.info(JSON.stringify({event:'amaana_native_clips_readiness',...status()}));return status();
  })();
  probing=attempt;
  try{return await attempt;}finally{if(probing===attempt)probing=null;}
 }
 async function shadow({draft,input}={}){
  if(mode!=='shadow'||!ready)return {state:'disabled',published:false};
  if(active)return {state:'busy',published:false};
  if(draft?.sourceType!=='twitch_vod'||draft.discoverySource!=='twitch_community_clip'||!verifyExisting?.(draft.visualGameplayVerification)||!/^[a-f0-9-]{36}$/i.test(draft.id||'')||!/^\d+$/.test(String(draft.twitchBroadcasterId||''))||String(draft.twitchBroadcasterId)!==String(draft.twitchEditorId||''))return {state:'unverified_source',published:false};
  active=true;let work;
  try{
   const base=await fs.realpath(root),src=await fs.realpath(input);
   if(path.dirname(src)!==base||path.basename(src)!==draft.id+'-source.mp4'||!(await fs.stat(src)).isFile())throw Error('Native source outside trusted workspace');
   const media=await video.inspectMedia(src),duration=Number(draft.duration);
   if(!finite(duration)||duration<10||duration>60||media.width/media.height<1.6||Math.abs(media.durationSeconds-duration)>1.5)return {state:'unsupported_media',published:false};
   const end=Math.min(duration,media.durationSeconds);
   const samples=end>20?await sampleMotion(binary,src,end):[];
   const candidates=motionWindows(samples,end);
   const [candidate]=selectHighlights(candidates,media.durationSeconds,1);
   if(!candidate)return {state:'no_candidate',published:false};
   work=await fs.mkdtemp(path.join(base,'.native-shadow-'));const output=path.join(work,randomUUID()+'.mp4');
   await render({binary,input:src,output,start:candidate.start,end:candidate.end});
   const result=await video.validateShort(output,candidate.end-candidate.start),bytes=(await fs.stat(output)).size,hash=await sha256(output);
   if(result.width!==720||result.height!==1280||bytes<=0)throw Error('Native output verification failed');
   last='render_verified';logger.info(JSON.stringify({event:'amaana_native_clip_shadow',state:last,bytes,sha256:hash,duration:result.durationSeconds,width:result.width,height:result.height,windowStart:candidate.start,windowEnd:candidate.end,signal:candidate.signal,candidateCount:candidates.length,sampledChanges:samples.length,published:false}));
   return {state:last,published:false,bytes,sha256:hash,windowStart:candidate.start,windowEnd:candidate.end,signal:candidate.signal};
  }catch{last='shadow_failed';logger.warn(JSON.stringify({event:'amaana_native_clip_shadow',state:last,published:false}));return {state:last,published:false};}
  finally{try{if(work)await fs.rm(work,{recursive:true,force:true});}finally{active=false;}}
 }
 return Object.freeze({probe,status,shadow});
}
module.exports={selectHighlights,connectionOptions,openRuntime,renderNative,createNativeClips};
