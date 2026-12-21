'use strict';
// Only a bounded, recently persisted review lead can cross into the existing
// authorized originals lane. Provider observations never prove source identity,
// exact timing, exceptional gameplay, or permission to publish.
const types=new Set(['funny','clutch','unexpected','comeback','rare_loot','skill','combat']);
function selectLensHandoff(receipt,candidates,now){
 if(!receipt||receipt.sourcePlatform!=='youtube'||receipt.state!=='provider_visual_candidate_review_required'||
    receipt.providerReportedVisualEvidence!==true||receipt.sourceMediaVerified!==false||
    receipt.exactTimestampsVerified!==false||receipt.exceptionalGameplayVerified!==false||
    receipt.publication!==false||receipt.providerCalls!==1||!Number.isFinite(receipt.confidence)||
    receipt.confidence<.85||receipt.confidence>1||!types.has(receipt.type))return null;
 const age=now-Date.parse(receipt.checkedAt);
 const start=receipt.startSeconds,end=receipt.endSeconds;
 if(!Number.isFinite(age)||age<0||age>86400000||!/^[A-Za-z0-9_-]{11}$/.test(receipt.videoId||'')||
    !Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end-start<5||end-start>60)return null;
 const phases=receipt.phases;
 if(!Array.isArray(phases)||phases.length!==3)return null;
 let prev=-1;
 for(const [i,p] of phases.entries()){
  if(p?.phase!==['setup','event','payoff'][i]||!Number.isFinite(p.estimatedSourceSeconds)||
     p.estimatedSourceSeconds<start||p.estimatedSourceSeconds>end||p.estimatedSourceSeconds<=prev||
     !Number.isFinite(p.confidence)||p.confidence<.85||p.confidence>1||
     typeof p.evidence!=='string'||p.evidence.trim().length<12||p.evidence.length>240)return null;
  prev=p.estimatedSourceSeconds;
 }
 if(new Set(phases.map(p=>p.evidence.trim().toLowerCase())).size!==3)return null;
 const matches=(Array.isArray(candidates)?candidates:[]).filter(c=>c.videoId===receipt.videoId);
 if(matches.length!==1||!(/^[a-f0-9]{64}$/.test(matches[0].contentHash||'')))return null;
 return {candidate:matches[0],range:{startSeconds:start,endSeconds:end,type:receipt.type},
  receiptAt:new Date(receipt.checkedAt).toISOString(),state:'review_lead_received',
  sourceMediaVerified:false,publication:false};
}
module.exports={selectLensHandoff};
