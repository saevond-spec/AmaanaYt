'use strict';
// Bounded, local-only motion ranking. Pixel change is a candidate signal, not gameplay proof.
const {spawn}=require('node:child_process');
const WIDTH=64,HEIGHT=36,FPS=2,FRAME=WIDTH*HEIGHT,MAX_SECONDS=60,MAX_BYTES=(MAX_SECONDS*FPS+2)*FRAME;
function frameMotion(buffer){
 if(!Buffer.isBuffer(buffer)||buffer.length<FRAME*2||buffer.length>MAX_BYTES||buffer.length%FRAME)throw Error('Invalid native frame sample');
 const scores=[];
 for(let i=FRAME;i<buffer.length;i+=FRAME){
  let total=0;for(let j=0;j<FRAME;j++)total+=Math.abs(buffer[i+j]-buffer[i-FRAME+j]);
  scores.push({time:i/FRAME/FPS,change:total/(FRAME*255)});
 }
 return scores;
}
function motionWindows(samples,duration){
 if(!Number.isFinite(duration)||duration<10||duration>MAX_SECONDS||!Array.isArray(samples)||samples.length>MAX_SECONDS*FPS+1)throw Error('Invalid native motion window input');
 const valid=samples.filter(s=>s&&Number.isFinite(s.time)&&s.time>=0&&s.time<=duration&&Number.isFinite(s.change)&&s.change>=0&&s.change<=1).sort((a,b)=>a.time-b.time);
 const ordered=valid.map(s=>s.change).sort((a,b)=>a-b);
 const median=ordered.length?ordered[Math.floor(ordered.length/2)]:0;
 const peak=ordered.length?ordered[ordered.length-1]:0;
 if(duration<=20||peak<0.015||!valid.length)return [{start:0,end:duration,score:0.5,signal:'full_window'}];
 const length=Math.min(20,duration),last=duration-length;
 const starts=[...new Set([0,last,...Array.from({length:Math.floor(last/2)+1},(_,i)=>i*2)])].sort((a,b)=>a-b);
 return starts.map(start=>{
  const end=start+length;
  const inside=valid.filter(s=>s.time>=start&&s.time<end);
  const average=inside.length?inside.reduce((a,s)=>a+s.change,0)/inside.length:0;
  const top=inside.reduce((a,s)=>Math.max(a,s.change),0);
  const hook=inside.filter(s=>s.time<start+4).reduce((a,s)=>Math.max(a,s.change),0);
  const norm=v=>Math.min(1,Math.max(0,(v-median)/Math.max(.015,peak-median)));
  return {start,end,score:Math.min(1,.05+.35*norm(average)+.35*norm(top)+.25*norm(hook)),signal:'pixel_motion'};
 });
}
function sampleMotion(binary,input,duration,start=0){
 if(!binary||!Number.isFinite(duration)||duration<10||duration>MAX_SECONDS||!Number.isFinite(start)||start<0)throw Error('Invalid native scan duration');
 return new Promise((resolve,reject)=>{
  const args=['-nostdin','-hide_banner','-loglevel','error','-threads','1','-ss',String(start),'-i',input,'-t',String(duration),'-map','0:v:0','-an','-sn','-dn','-filter_threads','1','-vf','fps=2,scale=64:36:flags=fast_bilinear,format=gray','-f','rawvideo','pipe:1'];
  const child=spawn(binary,args,{shell:false,stdio:['ignore','pipe','ignore']});
  const chunks=[];let size=0,failed=false;
  const timer=setTimeout(()=>{failed=true;child.kill('SIGKILL');},45000);
  child.stdout.on('data',chunk=>{size+=chunk.length;if(size>MAX_BYTES){failed=true;child.kill('SIGKILL');return;}if(!failed)chunks.push(chunk);});
  child.on('error',e=>{clearTimeout(timer);reject(e);});
  child.on('close',code=>{clearTimeout(timer);if(failed||code!==0)return reject(Error('Native motion scan failed'));try{resolve(frameMotion(Buffer.concat(chunks,size)));}catch(e){reject(e);}});
 });
}
module.exports={frameMotion,motionWindows,sampleMotion};
