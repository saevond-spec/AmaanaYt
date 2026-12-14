'use strict';
const {uploadEvidence}=require('./upload-intent-evidence');
// Legacy uploads have no unique server-side intent marker. Even a unique
// metadata match is evidence for review, not proof of upload identity.

// Exact source locators are separate review clues, never upload identity.
function sourceLocator(description){
 if(typeof description!=='string'||description.length>5000)return null;
 const links=description.match(/https:\/\/(?:www\.)?(?:twitch\.tv|clips\.twitch\.tv)\/[^\s<>"']+/gi)||[];
 const found=new Set();
 for(const link of links){
  const clip=/^https:\/\/(?:www\.)?clips\.twitch\.tv\/([A-Za-z0-9_-]+)$/i.exec(link);
  const vod=/^https:\/\/(?:www\.)?twitch\.tv\/videos\/(\d+)\?t=(\d+s)$/i.exec(link);
  if(clip)found.add('clip:'+clip[1]);else if(vod)found.add('vod:'+vod[1]+':'+vod[2]);
 }
 return found.size===1?[...found][0]:null;
}

function reviewUploadCandidates(drafts, videos, channelId, catalogComplete) {
 const reports=[];
 const visibilities=new Map();
 const claims=new Map();
 for(const draft of drafts){
  const evidence=uploadEvidence(draft);
  const t=Date.parse(evidence.intentAt||'');
  const duration=Number(evidence.duration);
  const usable=evidence.missing.length===0;
  const timestampMissing=evidence.missing.length===1&&evidence.missing[0]==='intent_time';
  const matches=(usable||timestampMissing)?videos.filter(v=>{
   const s=v.source||{},at=Date.parse(s.publishedAt||'');
   return /^[A-Za-z0-9_-]{11}$/.test(v.videoId||'')&&s.channelId===channelId&&
    ['private','public','unlisted'].includes(s.privacyStatus)&&!v.linked&&s.title===evidence.title&&
    s.description===evidence.description&&Number.isFinite(at)&&
    (timestampMissing||(at>=t-120000&&at<=t+86400000))&&s.durationSeconds!=null&&Number.isFinite(Number(s.durationSeconds))&&Number(s.durationSeconds)>0&&
    Math.abs(Number(s.durationSeconds)-duration)<=2;
  }).map(v=>{
   const kinds=visibilities.get(v.videoId)||new Set();
   kinds.add(v.source.privacyStatus);visibilities.set(v.videoId,kinds);
   return v.videoId;
  }):[];
  const ids=[...new Set(matches)];
  for(const id of ids)claims.set(id,(claims.get(id)||0)+1);
  reports.push({draftId:draft.id,usable:Boolean(usable),timestampMissing,ids,missingEvidence:evidence.missing,descriptionProvenance:evidence.descriptionProvenance});
 }
 // Keep weaker locator clues distinct; exclude exact-match candidates.
 const clues=new Map(),clueClaims=new Map();
 for(let i=0;i<reports.length;i++){
  const r=reports[i],e=uploadEvidence(drafts[i]);
  if(r.ids.length||!r.timestampMissing||e.descriptionProvenance!=='reconstructed_review_only')continue;
  const locator=sourceLocator(e.description);
  if(!locator)continue;
  const candidates=videos.filter(v=>{
   const s=v.source||{};
   return /^[A-Za-z0-9_-]{11}$/.test(v.videoId||'')&&s.channelId===channelId&&
    ['private','public','unlisted'].includes(s.privacyStatus)&&!v.linked&&!claims.has(v.videoId)&&
    Number.isFinite(Date.parse(s.publishedAt||''))&&
    s.durationSeconds!=null&&Number.isFinite(Number(s.durationSeconds))&&Number(s.durationSeconds)>0&&
    Math.abs(Number(s.durationSeconds)-Number(e.duration))<=2&&sourceLocator(s.description)===locator;
  });
  const ids=[...new Set(candidates.map(v=>v.videoId))];
  clues.set(r.draftId,{ids,candidates});
  for(const id of ids)clueClaims.set(id,(clueClaims.get(id)||0)+1);
 }
 const rows=reports.map(r=>{
  const id=r.ids[0],kinds=visibilities.get(id);
  const unique=r.ids.length===1&&claims.get(id)===1&&kinds?.size===1;
  const visibility=unique?[...kinds][0]:null;
  const reviewable=Boolean((r.usable||r.timestampMissing)&&unique&&catalogComplete===true);
  const state=!(r.usable||r.timestampMissing)?'insufficient_evidence':!r.ids.length?
   (r.timestampMissing?'missing_timestamp_no_match':'no_cached_match'):!unique?'multiple_or_shared_candidates':
   catalogComplete!==true?'catalog_incomplete':visibility!=='private'?'nonprivate_review_candidate':
   r.timestampMissing?'metadata_only_review_candidate':'owner_review_candidate';
  return {draftId:r.draftId,candidateCount:r.ids.length,missingEvidence:r.missingEvidence,descriptionProvenance:r.descriptionProvenance,
   state,candidateVideoId:reviewable?id:null,candidateVisibility:reviewable?visibility:null,
   ...(()=>{const clue=clues.get(r.draftId);if(!clue)return {};
    const cid=clue.ids[0],vis=new Set(clue.candidates.map(v=>v.source.privacyStatus));
    const unique=clue.ids.length===1&&clueClaims.get(cid)===1&&vis.size===1&&catalogComplete===true;
    return {locatorReview:{state:unique?'owner_review_only':clue.ids.length?'ambiguous_or_incomplete':'no_locator_match',
      candidateCount:clue.ids.length,videoId:unique?cid:null,visibility:unique?[...vis][0]:null,
      exactTitleMatch:unique?clue.candidates.every(v=>v.source.title===uploadEvidence(drafts.find(d=>d.id===r.draftId)).title):null,
      identityVerified:false,automaticBinding:false,automaticRetry:false}};
   })()};
 });
 return {reviewed:rows.length,uniqueReviewCandidates:rows.filter(r=>r.state==='owner_review_candidate').length,
  metadataOnlyReviewCandidates:rows.filter(r=>r.state==='metadata_only_review_candidate').length,
  nonprivateReviewCandidates:rows.filter(r=>r.state==='nonprivate_review_candidate').length,
  missingTimestampNoMatch:rows.filter(r=>r.state==='missing_timestamp_no_match').length,
  ambiguous:rows.filter(r=>r.state==='multiple_or_shared_candidates').length,
  noCachedMatch:rows.filter(r=>r.state==='no_cached_match').length,
  insufficientEvidence:rows.filter(r=>r.state==='insufficient_evidence').length,
  locatorReviewCandidates:rows.filter(r=>r.locatorReview?.state==='owner_review_only').length,
  locatorAmbiguousOrIncomplete:rows.filter(r=>r.locatorReview?.state==='ambiguous_or_incomplete').length,
  locatorNoMatch:rows.filter(r=>r.locatorReview?.state==='no_locator_match').length,
  catalogComplete:catalogComplete===true,automaticBinding:false,automaticRetry:false,rows};
}
module.exports={reviewUploadCandidates,sourceLocator};
