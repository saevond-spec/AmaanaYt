'use strict';
const {uploadEvidence}=require('./upload-intent-evidence');
// Legacy uploads have no unique server-side intent marker. Even a unique
// metadata match is evidence for review, not proof of upload identity.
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
   state,candidateVideoId:reviewable?id:null,candidateVisibility:reviewable?visibility:null};
 });
 return {reviewed:rows.length,uniqueReviewCandidates:rows.filter(r=>r.state==='owner_review_candidate').length,
  metadataOnlyReviewCandidates:rows.filter(r=>r.state==='metadata_only_review_candidate').length,
  nonprivateReviewCandidates:rows.filter(r=>r.state==='nonprivate_review_candidate').length,
  missingTimestampNoMatch:rows.filter(r=>r.state==='missing_timestamp_no_match').length,
  ambiguous:rows.filter(r=>r.state==='multiple_or_shared_candidates').length,
  noCachedMatch:rows.filter(r=>r.state==='no_cached_match').length,
  insufficientEvidence:rows.filter(r=>r.state==='insufficient_evidence').length,
  catalogComplete:catalogComplete===true,automaticBinding:false,automaticRetry:false,rows};
}
module.exports={reviewUploadCandidates};
