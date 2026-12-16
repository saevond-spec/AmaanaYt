'use strict';
// Spread the same 60-second decode budget over a long source.
// Pixel motion is only a candidate signal, not semantic or viral verification.
function scanWindows(duration){
 if(!Number.isFinite(duration)||duration<10)throw Error('Invalid source duration');
 if(duration<=60)return [{start:0,length:duration}];
 const length=20,last=duration-length;
 return [0,Math.floor(last/2*10)/10,Math.floor(last*10)/10].map(start=>({start,length}));
}
function coveredSamples(samples,length){
 if(!Array.isArray(samples)||samples.length>121)return null;
 const valid=[...new Map(samples.filter(s=>Number.isFinite(s?.time)&&s.time>=0&&s.time<=length&&
  Number.isFinite(s.change)&&s.change>=0&&s.change<=1).map(s=>[s.time,s])).values()].sort((a,b)=>a.time-b.time);
 // Partial decodes and duplicate timestamps cannot count as completed scans.
 return valid.length>=Math.floor(length*2*.75)&&valid[0]?.time<=1.5&&
  valid.at(-1)?.time>=length-1.5&&!valid.some((s,i)=>i>0&&s.time-valid[i-1].time>2)?valid:null;
}
function rankWindows(scans,duration,maxLength=60){
 if(!Number.isFinite(maxLength)||maxLength<10||maxLength>60)throw Error('Invalid preview length');
 if(!Array.isArray(scans)||scans.length>3)throw Error('Invalid scan set');
 const candidates=[];
 for(const scan of scans){
  if(!Number.isFinite(scan.start)||!Number.isFinite(scan.length)||scan.start<0||scan.start+scan.length>duration+.001||!Array.isArray(scan.samples)||scan.samples.length>121)continue;
  const valid=coveredSamples(scan.samples,scan.length);
  if(!valid)continue;
  const clipLength=Math.min(maxLength,scan.length,20);
  const last=scan.length-clipLength;
  const windows=maxLength<scan.length?[...new Set([0,last,...Array.from({length:Math.floor(last)+1},(_,i)=>i)])]
    .map(start=>({start,end:start+clipLength})):require('./native-motion').motionWindows(valid,scan.length);
  for(const c of windows){
   const inside=valid.filter(s=>s.time>=c.start&&s.time<c.end);
   const average=inside.length?inside.reduce((a,s)=>a+s.change,0)/inside.length:0;
   const peak=inside.reduce((a,s)=>Math.max(a,s.change),0);
   const hook=inside.filter(s=>s.time<c.start+4).reduce((a,s)=>Math.max(a,s.change),0);
   // Sustained local contrast beats constant camera motion; an isolated flash is not evidence.
   const ordered=inside.map(s=>s.change).sort((a,b)=>a-b);
   const baseline=ordered.length?ordered[Math.floor(ordered.length/2)]:0;
   const sustained=inside.reduce((best,s,i)=>i>0&&s.time-inside[i-1].time<=1?Math.max(best,Math.min(s.change,inside[i-1].change)):best,0);
   const contrast=Math.max(0,sustained-baseline);
   const score=.30*average+.15*peak+.10*hook+.45*Math.min(1,contrast/.20);
   const motionProspect=sustained>=.06&&contrast>=.04;
   candidates.push({start:scan.start+c.start,end:scan.start+c.end,score,signal:inside.length?'distributed_pixel_motion':'unscored_window',
    motionProspect,contrast,sustained,semanticGameplayVerified:false});
  }
 }
 return candidates.sort((a,b)=>b.score-a.score||a.start-b.start);
}
async function distributedPlan({duration,sample,maxLength=60}){
 if(!Number.isFinite(maxLength)||maxLength<10||maxLength>60)throw Error('Invalid preview length');
 const windows=scanWindows(duration),scans=[];
 for(const w of windows){
  try{const samples=await sample(w.start,w.length);if(!coveredSamples(samples,w.length))continue;scans.push({...w,samples});}
  catch{/* skip failed window, never pretend it was scanned */}
 }
 if(duration<=20&&!scans.length)return {start:0,length:Math.min(duration,maxLength),signal:'full_window_unscored',scannedSeconds:0,windowsScanned:0,windowsAttempted:windows.length,candidateCount:1,coverageFraction:0,motionProspects:[],reviewRequired:true,viralProbability:null,semanticGameplayVerified:false,publication:false};
 if(!scans.length)throw Error('No motion scan completed');
 const ranked=rankWindows(scans,duration,maxLength),best=ranked[0];
 if(!best)throw Error('No suitable preview window');
 const scannedSeconds=scans.reduce((n,w)=>n+w.length,0),prospects=[];
 // Do not report overlapping windows as independent events. These are review candidates only.
 for(const candidate of ranked){
  if(!candidate.motionProspect||prospects.some(p=>p.start<candidate.end&&candidate.start<p.end))continue;
  prospects.push(candidate);
  if(prospects.length===3)break;
 }
 return {start:best.start,length:best.end-best.start,signal:best.signal,scannedSeconds,coverageFraction:Math.min(1,scannedSeconds/duration),
  windowsScanned:scans.length,windowsAttempted:windows.length,candidateCount:ranked.length,motionProspects:prospects,
  reviewRequired:true,viralProbability:null,semanticGameplayVerified:false,publication:false};
}
module.exports={scanWindows,rankWindows,distributedPlan};
