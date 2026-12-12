'use strict';
// Native renderer for already verified batch segments. Existing upload/publish fences remain authoritative.
const fs=require('node:fs/promises');
const path=require('node:path');
const {promisify}=require('node:util');
const exec=promisify(require('node:child_process').execFile);
const {renderNative}=require('./native-clips-shadow');
const finite=n=>typeof n==='number'&&Number.isFinite(n);
function verifiedSegment(clip){
 const v=clip?.visualGameplayVerification;
 return clip?.timestampVerification?.verified===true&&v?.verified===true&&
 Number.isInteger(v.totalFrames)&&v.totalFrames>=5&&Number.isInteger(v.activeGameplayFrames)&&
 v.activeGameplayFrames>=Math.ceil(.8*v.totalFrames)&&v.activeGameplayFrames<=v.totalFrames&&
 finite(v.confidence)&&v.confidence>=.8&&v.confidence<=1;
}
async function extractCaptions(binary,input,output,length){
 // Only an actual embedded subtitle stream is accepted. No generated or guessed speech.
 try{
  await exec(binary,['-nostdin','-v','error','-i',input,'-map','0:s:0','-t',String(length),'-c:s','srt',output],{timeout:15000,maxBuffer:65536});
  const st=await fs.stat(output);
  if(st.size<8||st.size>65536)return false;
  const s=await fs.readFile(output,'utf8');
  return /\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}/.test(s);
 }catch{return false;}
}
function createNativeBatchShort({env=process.env,video,binary,ready=()=>false,logger=console,render=renderNative}={}){
 return async function nativeBatchShort({source,shortPath,length,clip,directory}={}){
  if(env.AMAANA_NATIVE_CLIPS_BATCH_MODE!=='native'||!ready()||!verifiedSegment(clip)||!finite(length)||length<10||length>60||!binary)return false;
  let work,ownsOutput=false;
  try{
   const base=await fs.realpath(directory),src=await fs.realpath(source);
   if(path.dirname(src)!==base||!/^source-\d+\.mp4$/.test(path.basename(src))||
      path.dirname(path.resolve(shortPath))!==base||!/^short-\d+\.mp4$/.test(path.basename(shortPath))||
      !(await fs.stat(src)).isFile())return false;
   // Do not substitute a different timeline or clip length for an existing batch.
   const media=await video.inspectMedia(src);
   if(media.width/media.height<1.6||!finite(media.durationSeconds)||Math.abs(media.durationSeconds-length)>.25)return false;
   // Unique private work directory. Do not overwrite pre-existing output.
   work=await fs.mkdtemp(path.join(base,'.native-batch-'));
   const temp=path.join(work,'short.mp4'),sub=path.join(work,'caption.srt');
   let captioned=await extractCaptions(binary,src,sub,length);
   try{await render({binary,input:src,output:temp,start:0,end:length,subtitlePath:captioned?sub:undefined});}
   catch(e){if(!captioned)throw e;captioned=false;await fs.rm(temp,{force:true});await render({binary,input:src,output:temp,start:0,end:length});}
   const checked=await video.validateShort(temp,length);
   if(checked.width!==720||checked.height!==1280||Math.abs(checked.durationSeconds-length)>.3)throw Error('Native batch output timeline mismatch');
   // Exclusive link makes the checked output visible atomically; no partial MP4 is exposed.
   await fs.link(temp,shortPath);ownsOutput=true;
   logger.info(JSON.stringify({event:'amaana_native_batch_render',state:'verified',duration:checked.durationSeconds,captioned,captionSource:captioned?'embedded_subtitle':'none',additionalVisionCalls:0,additionalUploads:0}));
   return true;
  }catch{
   if(ownsOutput)await fs.rm(shortPath,{force:true}).catch(()=>{});
   logger.warn(JSON.stringify({event:'amaana_native_batch_render',state:'fallback'}));
   return false;
  }finally{if(work)await fs.rm(work,{recursive:true,force:true}).catch(()=>{});}
 };
}
module.exports={verifiedSegment,extractCaptions,createNativeBatchShort};
