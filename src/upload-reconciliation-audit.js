'use strict';
// Legacy uploads have no unique server-side intent marker. Even a unique
// metadata match is evidence for review, not proof of upload identity.
function reviewUploadCandidates(drafts, videos, channelId, catalogComplete) {
 const reports=[];
 const claims=new Map();
 for(const draft of drafts){
  const t=Date.parse(draft.youtubeUploadIntentCreatedAt||'');
  const duration=Number(draft.duration);
  const usable=typeof draft.title==='string'&&draft.title.trim()&&
    typeof draft.description==='string'&&draft.description.trim()&&
    Number.isFinite(t)&&duration>0&&Number.isFinite(duration);
  const matches=usable?videos.filter(v=>{
   const s=v.source||{},at=Date.parse(s.publishedAt||'');
   return /^[A-Za-z0-9_-]{11}$/.test(v.videoId||'')&&s.channelId===channelId&&
    s.privacyStatus==='private'&&!v.linked&&s.title===draft.title&&
    s.description===draft.description&&Number.isFinite(at)&&
    at>=t-120000&&at<=t+86400000&&s.durationSeconds!=null&&
    Math.abs(Number(s.durationSeconds)-duration)<=2;
  }).map(v=>v.videoId):[];
  const ids=[...new Set(matches)];
  for(const id of ids)claims.set(id,(claims.get(id)||0)+1);
  reports.push({draftId:draft.id,usable:Boolean(usable),ids});
 }
 const rows=reports.map(r=>({draftId:r.draftId,candidateCount:r.ids.length,
  state:!r.usable?'insufficient_evidence':r.ids.length===0?'no_cached_match':
   r.ids.length!==1||claims.get(r.ids[0])!==1?'multiple_or_shared_candidates':
   catalogComplete!==true?'catalog_incomplete':'owner_review_candidate',
  candidateVideoId:r.ids.length===1&&claims.get(r.ids[0])===1&&catalogComplete===true?r.ids[0]:null}));
 return {reviewed:rows.length,uniqueReviewCandidates:rows.filter(r=>r.state==='owner_review_candidate').length,
  ambiguous:rows.filter(r=>r.state==='multiple_or_shared_candidates').length,
  noCachedMatch:rows.filter(r=>r.state==='no_cached_match').length,
  insufficientEvidence:rows.filter(r=>r.state==='insufficient_evidence').length,
  catalogComplete:catalogComplete===true,automaticBinding:false,automaticRetry:false,rows};
}
module.exports={reviewUploadCandidates};
