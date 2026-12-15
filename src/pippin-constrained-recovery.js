'use strict';
const {uploadEvidence}=require('./upload-intent-evidence');
const generic=new Set('game gaming gameplay clip clips highlight highlights short shorts video live stream saevond the and with for from this'.split(' '));
function terms(title){
 if(typeof title!=='string'||title.length>200)return new Set();
 return new Set((title.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]).filter(t=>t.length>=2&&!generic.has(t)));
}
function canonicalLocator(description){
 if(typeof description!=='string'||description.length>5000)return null;
 const found=new Set();
 for(const raw of description.match(/https:\/\/(?:www\.)?(?:twitch\.tv|clips\.twitch\.tv)\/[^\s<>"']+/gi)||[]){
  try{
   const u=new URL(raw.replace(/[.,;!)]+$/u,''));
   if(u.username||u.password||u.port||u.hash)continue;
   const clip=u.hostname==='clips.twitch.tv'?/^\/([A-Za-z0-9_-]+)\/?$/.exec(u.pathname):/^\/[A-Za-z0-9_]+\/clip\/([A-Za-z0-9_-]+)\/?$/.exec(u.pathname);
   if(clip){found.add('clip:'+clip[1]);continue;}
   const vod=/^\/videos\/(\d+)\/?$/.exec(u.pathname),ts=u.searchParams.getAll('t');
   if(!vod||ts.length!==1||!/^(?:\d+s?|\d+h(?:\d+m)?(?:\d+s)?|\d+m(?:\d+s)?)$/.test(ts[0]))continue;
   const t=ts[0],seconds=/^\d+$/.test(t)?Number(t):[...t.matchAll(/(\d+)([hms])/g)].reduce((a,m)=>a+Number(m[1])*({h:3600,m:60,s:1}[m[2]]),0);
   if(Number.isSafeInteger(seconds)&&seconds>=0)found.add('vod:'+vod[1]+':'+seconds);
  }catch{}
 }
 return found.size===1?[...found][0]:null;
}
function score(e,s){
 const a=terms(e.title),b=terms(s.title),shared=[...a].filter(t=>b.has(t)).length,union=new Set([...a,...b]).size;
 const similarity=union?shared/union:0;
 const x=canonicalLocator(e.description),y=canonicalLocator(s.description);
 // Contradictory explicit source locators are a hard rejection.
 if(x&&y&&x!==y)return null;
 const locatorMatch=Boolean(x&&x===y);
 const delta=Math.abs(Number(e.duration)-Number(s.durationSeconds));
 if(!Number.isFinite(delta)||delta>2)return null;
 if(!locatorMatch&&(shared<3||similarity<0.8||delta>1))return null;
 return {locatorMatch,titleSimilarity:Math.round(similarity*1000)/1000,durationDelta:delta};
}
function reviewConstrainedCandidates(drafts,videos,channelId,catalogComplete,prior){
 const disabled={state:'incomplete_or_over_limit',reviewed:0,uniqueReviewCandidates:0,identityVerified:false,automaticBinding:false,automaticRetry:false,rows:[]};
 if(catalogComplete!==true||!Array.isArray(drafts)||drafts.length>100||!Array.isArray(videos)||videos.length>5000||!prior?.rows)return disabled;
 const claims=new Map(),edges=new Map(),eligible=new Set(prior.rows.filter(r=>r.state==='missing_timestamp_no_match'&&r.locatorReview?.state!=='owner_review_only').map(r=>r.draftId));
 // Evaluate every receipt against candidates to prevent cross-receipt collisions.
 for(const d of drafts){
  const e=uploadEvidence(d),matches=new Map();
  if(!e.missing.some(m=>m!=='intent_time'))for(const v of videos){
   const s=v.source||{};
   if(!/^[A-Za-z0-9_-]{11}$/.test(v.videoId||'')||v.linked||s.channelId!==channelId||!['private','public','unlisted'].includes(s.privacyStatus)||!Number.isFinite(Date.parse(s.publishedAt||''))||s.durationSeconds==null||Number(s.durationSeconds)<=0)continue;
   const at=Date.parse(e.intentAt||''),published=Date.parse(s.publishedAt);
   if(Number.isFinite(at)&&(published<at-120000||published>at+86400000))continue;
   const evidence=score(e,s);
   // Reserve exact metadata matches even when generic wording is too weak
   // for the secondary score; they must not be reassigned to another receipt.
   if(!evidence&&!(s.title===e.title&&s.description===e.description))continue;
   if(matches.has(v.videoId)){matches.get(v.videoId).conflict=true;continue;}
   matches.set(v.videoId,{videoId:v.videoId,visibility:s.privacyStatus,...evidence,weakScoreEligible:Boolean(evidence)});
  }
  for(const id of matches.keys())claims.set(id,(claims.get(id)||0)+1);
  edges.set(d.id,[...matches.values()]);
 }
 const rows=[...eligible].map(draftId=>{
  const candidates=edges.get(draftId)||[],c=candidates[0];
  const unique=candidates.length===1&&c.weakScoreEligible&&!c.conflict&&claims.get(c.videoId)===1;
  return {draftId,state:unique?'owner_review_only':candidates.length?'ambiguous_or_shared':'no_candidate',candidateCount:candidates.length,candidate:unique?c:null,identityVerified:false,automaticBinding:false,automaticRetry:false};
 });
 return {...disabled,state:'reviewed',reviewed:rows.length,uniqueReviewCandidates:rows.filter(r=>r.state==='owner_review_only').length,rows};
}
module.exports={canonicalLocator,reviewConstrainedCandidates};
