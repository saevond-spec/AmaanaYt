'use strict';
// Evidence-constrained, multi-perspective planning; no new provider calls or writes.
const count=v=>Number.isSafeInteger(v)&&v>=0?v:null;
const plans=[
 {id:'source_recovery',goal:'shorts',requires:['media'],action:'Recover an owned original and independently validate the footage',impact:5,effort:2,quota:0,risk:1},
 {id:'receipt_reconciliation',goal:'reliability',requires:['receipts'],action:'Reconcile ambiguous upload receipts before any new upload',impact:5,effort:2,quota:0,risk:1},
 {id:'description_evidence',goal:'seo',requires:['descriptions'],action:'Collect corroborated gameplay evidence and draft substantive descriptions',impact:5,effort:3,quota:0,risk:1},
 {id:'retention_experiment',goal:'growth',requires:['analytics'],action:'Compare matched videos using engaged views and retention, controlling for age and game',impact:4,effort:2,quota:0,risk:1},
 {id:'metadata_readback',goal:'seo',requires:['mismatches','quotaClear'],action:'Reconcile existing metadata changes against YouTube readback',impact:4,effort:2,quota:1,risk:1},
 {id:'quota_wait',goal:'reliability',requires:['quotaHold'],action:'Honor quota reset while preparing evidence-backed local work',impact:5,effort:1,quota:0,risk:0}
];
const concepts=[
 {id:'payoff_first',hook:'Show the verified outcome, then reveal how it happened',structure:['outcome','context','decisive action','payoff'],requires:['ownedFootage','verifiedOutcome'],metric:'stayed_to_watch'},
 {id:'mechanics_explainer',hook:'Ask a question about an observable game mechanic',structure:['question','demonstration','explanation','result'],requires:['ownedFootage','verifiedMechanic'],metric:'average_percentage_viewed'},
 {id:'challenge_arc',hook:'Present an actual gameplay constraint or challenge',structure:['constraint','attempt','turning point','result'],requires:['ownedFootage','verifiedChallenge'],metric:'engaged_views'},
 {id:'decision_fork',hook:'Explain a real choice and its consequence',structure:['choice','context','decision','consequence'],requires:['ownedFootage','verifiedDecision'],metric:'average_percentage_viewed'}
];
function councilReasoning(snap,stamp){
 const off=snap.offline||{},age=stamp-Date.parse(off.checkedAt||''),fresh=Number.isFinite(age)&&age>=0&&age<=900000;
 const p=fresh?off.privateReview:null,u=fresh?off.uploadReconciliation:null;
 const q=fresh?off.quotaBlockedUntil:undefined;
 const evidence={media:count(p?.shortDurationCandidates)>0&&p?.sourceMediaVerified!==true,receipts:count(u?.ambiguous)>0||count(u?.missingTimestampNoMatch)>0,descriptions:count(p?.descriptionMissing)>0,analytics:false,mismatches:count(snap.readback?.titleMismatches)>0,quotaClear:q===null,quotaHold:typeof q==='string'&&Date.parse(q)>stamp};
 const ranked=plans.map(p=>{
  const missing=p.requires.filter(k=>evidence[k]!==true);
  const feasible=missing.length===0;
  const score=feasible?Math.round(100*(p.impact/(p.effort+1))*(1-p.risk/10)/(1+p.quota)):null;
  return {id:p.id,goal:p.goal,action:p.action,feasible,missing,score,quota:p.quota};
 }).sort((a,b)=>Number(b.feasible)-Number(a.feasible)||(b.score||0)-(a.score||0)||a.id.localeCompare(b.id));
 // Generate distinct concepts, but never mistake a creative hypothesis for footage evidence.
 return {version:1,fresh,sourceAt:fresh?off.checkedAt:null,ranked,primary:ranked.find(p=>p.feasible)?.id||null,
 creative:concepts.map(c=>({...c,state:'hypothesis_requires_source_validation',publicationAllowed:false})),
 critique:{staleEvidence:!fresh,analyticsVerified:false,actualCreativePerformanceVerified:false,permissionGranted:false},
 additionalExternalApiCalls:0,publication:false};
}
module.exports={councilReasoning};
