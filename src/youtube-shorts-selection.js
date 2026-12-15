'use strict';
// Spread the same 60-second decode budget over a long source.
// Pixel motion is only a candidate signal, not semantic or viral verification.
function scanWindows(duration){
 if(!Number.isFinite(duration)||duration<10)throw Error('Invalid source duration');
 if(duration<=60)return [{start:0,length:duration}];
 const length=20,last=duration-length;
 return [0,Math.floor(last/2*10)/10,Math.floor(last*10)/10].map(start=>({start,length}));
}
function rankWindows(scans,duration){
 if(!Array.isArray(scans)||scans.length>3)throw Error('Invalid scan set');
 const candidates=[];
 for(const scan of scans){
  if(!Number.isFinite(scan.start)||!Number.isFinite(scan.length)||scan.start<0||scan.start+scan.length>duration+.001||!Array.isArray(scan.samples)||scan.samples.length>121)continue;
  const valid=scan.samples.filter(s=>Number.isFinite(s?.time)&&s.time>=0&&s.time<=scan.length&&Number.isFinite(s.change)&&s.change>=0&&s.change<=1);
  const windows=require('./native-motion').motionWindows(valid,scan.length);
  for(const c of windows){
   const inside=valid.filter(s=>s.time>=c.start&&s.time<c.end);
   const average=inside.length?inside.reduce((a,s)=>a+s.change,0)/inside.length:0;
   const peak=inside.reduce((a,s)=>Math.max(a,s.change),0);
   const hook=inside.filter(s=>s.time<c.start+4).reduce((a,s)=>Math.max(a,s.change),0);
   const score=.45*average+.35*peak+.2*hook;
   candidates.push({start:scan.start+c.start,end:scan.start+c.end,score,signal:inside.length?'distributed_pixel_motion':'unscored_window'});
  }
 }
 return candidates.sort((a,b)=>b.score-a.score||a.start-b.start);
}
async function distributedPlan({duration,sample}){
 const windows=scanWindows(duration),scans=[];
 for(const w of windows){
  try{const samples=await sample(w.start,w.length);if(!Array.isArray(samples)||!samples.length)continue;scans.push({...w,samples});}
  catch{/* skip failed window, never pretend it was scanned */}
 }
 if(duration<=20&&!scans.length)return {start:0,length:duration,signal:'full_window_unscored',scannedSeconds:0,windowsScanned:0,windowsAttempted:windows.length,candidateCount:1,semanticGameplayVerified:false,publication:false};
 if(!scans.length)throw Error('No motion scan completed');
 const ranked=rankWindows(scans,duration),best=ranked[0];
 if(!best)throw Error('No suitable preview window');
 return {start:best.start,length:best.end-best.start,signal:best.signal,scannedSeconds:scans.reduce((n,w)=>n+w.length,0),windowsScanned:scans.length,windowsAttempted:windows.length,candidateCount:ranked.length,semanticGameplayVerified:false,publication:false};
}
module.exports={scanWindows,rankWindows,distributedPlan};
