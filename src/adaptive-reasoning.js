'use strict';
// Context-adaptive planning and independent rejection checks. No model or API calls.
const integer=v=>Number.isSafeInteger(v)&&v>=0?v:null;
const freshAt=(s,t)=>{const n=Date.parse(s||'');return Number.isFinite(n)&&n<=t&&t-n<=900000;};
const pressure=n=>n===null?0:Math.min(3,Math.log10(1+n));
function critique(candidate,{fresh,quotaClear,ambiguous}){
 const reasons=[];
 if(!fresh)reasons.push('stale_evidence');
 if(!Number.isFinite(candidate.score)||candidate.score<0)reasons.push('invalid_score');
 if(candidate.quota>0&&!quotaClear)reasons.push('quota_unverified_or_held');
 if(candidate.requiresPublication===true)reasons.push('publication_not_authorized');
 if(candidate.id==='new_upload'&&ambiguous!==0)reasons.push('unresolved_uploads');
 return {accepted:reasons.length===0,reasons};
}
function adaptiveReasoning(base,snap,stamp){
 const off=snap.offline||{},fresh=freshAt(off.checkedAt,stamp);
 const privateReview=fresh?off.privateReview:null,receipts=fresh?off.uploadReconciliation:null;
 const ambiguous=integer(receipts?.ambiguous),descriptions=integer(privateReview?.descriptionMissing),source=integer(privateReview?.shortDurationCandidates);
 const context={fresh,quotaClear:fresh&&off.quotaBlockedUntil===null,ambiguous};
 const severity={source_recovery:pressure(source),receipt_reconciliation:pressure(ambiguous),description_evidence:pressure(descriptions)};
 const ranked=base.ranked.map(p=>{
  const adjusted=p.feasible?Math.round(p.score*(1+(severity[p.id]||0)/10)):null;
  const result=critique({...p,score:adjusted},context);
  return {...p,adjustedScore:adjusted,critique:result,eligible:p.feasible&&result.accepted};
 }).sort((a,b)=>Number(b.eligible)-Number(a.eligible)||(b.adjustedScore||0)-(a.adjustedScore||0)||a.id.localeCompare(b.id));
 const styles=[['fast','Open on a real action or result, then compress context'],['explanatory','Open with a grounded question, then demonstrate the answer']];
 const variants=base.creative.flatMap(c=>styles.map(([style,direction])=>({id:c.id+'_'+style,concept:c.id,style,direction,structure:c.structure,requires:c.requires,metric:c.metric,state:'unvalidated_hypothesis',publicationAllowed:false})));
 const campaign=fresh?snap.campaign:null;
 const samples=integer(campaign?.freshViewSamples);
 return {version:2,sourceAt:fresh?off.checkedAt:null,ranked,primary:ranked.find(p=>p.eligible)?.id||null,
  variants,learning:{freshViewSamples:samples,formatOutcomeReceipts:0,state:'await_attributed_engagement',weightsUpdated:false},
  externalApiCalls:0,publication:false};
}
module.exports={adaptiveReasoning,critique};
