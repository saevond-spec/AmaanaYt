'use strict';
// Conservative decoded-pixel screening only. Not a semantic, aesthetic,
// OCR, originality or CTR classifier. Never authorizes publication.
const {thumbnailSourceSignal}=require('./thumbnail-output-verification');
const WIDTH=64,HEIGHT=36,N=WIDTH*HEIGHT;
function gray(rgb){
 if(!Buffer.isBuffer(rgb)||rgb.length!==N*3)throw Error('Invalid thumbnail screen sample');
 const out=Buffer.alloc(N);
 for(let i=0;i<N;i++)out[i]=Math.round(.2126*rgb[3*i]+.7152*rgb[3*i+1]+.0722*rgb[3*i+2]);
 return out;
}
function distance(a,b){let n=0;for(let i=0;i<a.length;i++)n+=Math.abs(a[i]-b[i]);return n/a.length;}
function screenCandidates(source,samples){
 gray(source);
 if(!Array.isArray(samples)||samples.length!==3)throw Error('Three candidate samples required');
 const ratings=samples.map((rgb,index)=>{
  const luma=gray(rgb),signal=thumbnailSourceSignal(luma,WIDTH,HEIGHT);
  const clipped=luma.reduce((n,v)=>n+Number(v<=5||v>=250),0)/N;
  const editDelta=distance(source,rgb);
  const reasons=[];
  if(!signal.nonBlankSignal)reasons.push('flat_or_low_detail');
  if(clipped>.85)reasons.push('extreme_luminance_clipping');
  if(editDelta<2)reasons.push('near_unchanged');
  return {index,passed:!reasons.length,reasons,editDelta:Number(editDelta.toFixed(3)),
   clippedFraction:Number(clipped.toFixed(4)),luminanceSpread:signal.luminanceSpread,edgeFraction:Number(signal.edgeFraction.toFixed(4))};
 });
 // Rejected images cannot serve as distinct alternatives. Each eligible
 // candidate must have a genuinely different, technically valid peer.
 for(const r of ratings){
  r.distinctPassedPeers=r.passed?ratings.filter(q=>q.passed&&q.index!==r.index&&
    distance(samples[r.index],samples[q.index])>=2).map(q=>q.index):[];
  r.comparisonEligible=r.passed&&r.distinctPassedPeers.length>0;
 }
 return {method:'decoded_rgb64x36_screen_v2',ratings,reviewEligible:ratings.some(r=>r.comparisonEligible),
  semanticGameplayVerified:false,visualQualityVerified:false,publicationAuthorized:false,marketPerformanceVerified:false};
}
module.exports={screenCandidates};
