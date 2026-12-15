function evidenceGapCount(candidate) {
  if (candidate.status === 'ready') return 0;
  return Number.isSafeInteger(candidate.missingEvidenceCount) && candidate.missingEvidenceCount >= 0
    ? candidate.missingEvidenceCount : Number.MAX_SAFE_INTEGER;
}

function generatedTime(candidate) {
  const value = candidate.generatedAt instanceof Date
    ? candidate.generatedAt.getTime() : Date.parse(candidate.generatedAt || '');
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

function isFreshUpload(candidate, now) {
  const publishedAt = Date.parse(candidate?.publishedAt || '');
  const windowMs = 14 * 24 * 60 * 60 * 1000;
  return Number.isFinite(publishedAt) && publishedAt <= now + 24 * 60 * 60 * 1000 &&
    publishedAt >= now - windowMs;
}

function viewCount(candidate) {
  const value = String(candidate?.viewCount ?? '');
  if (!/^\d+$/.test(value)) return null;
  try { return BigInt(value); } catch { return null; }
}

function compareViewCounts(left, right) {
  const a = viewCount(left);
  const b = viewCount(right);
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Fresh uploads go first. Older candidates retain the ready/low-view order,
 * with unknown counts last and evidence gaps, age, and ID breaking ties.
 */
function prioritizeSeoAutoCandidates(candidates, limit = 20, now = Date.now()) {
  const safeLimit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(50, limit)) : 20;
  return [...(Array.isArray(candidates) ? candidates : [])]
    .sort((left, right) => {
      const freshOrder = Number(isFreshUpload(right, now)) - Number(isFreshUpload(left, now));
      if (freshOrder) return freshOrder;
      if (isFreshUpload(left, now) && isFreshUpload(right, now)) {
        const publishedOrder = Date.parse(right.publishedAt) - Date.parse(left.publishedAt);
        if (publishedOrder) return publishedOrder;
      }
      const statusOrder = (left.status === 'ready' ? 0 : 1) - (right.status === 'ready' ? 0 : 1);
      if (statusOrder) return statusOrder;
      const viewOrder = compareViewCounts(left, right);
      if (viewOrder) return viewOrder;
      const gapOrder = evidenceGapCount(left) - evidenceGapCount(right);
      if (gapOrder) return gapOrder;
      const timeOrder = generatedTime(left) - generatedTime(right);
      if (timeOrder) return timeOrder;
      return String(left.videoId || '').localeCompare(String(right.videoId || ''));
    })
    .slice(0, safeLimit)
    .map(({ videoId }) => ({ videoId }));
}

// Reserve at most one slot when the durable store reports a usable review
// budget. This is a bounded two-lane scheduler, not an audience forecast.
// The existing metadata ordering is unchanged for every other slot.
function prioritizeWithCreativeSlot(candidates,limit=20,now=Date.now()){
 const baseline=prioritizeSeoAutoCandidates(candidates,limit,now);
 if(baseline.length<2)return baseline;
 const {creativePlan}=require('./thumbnail-creative-styles');
 const eligible=(Array.isArray(candidates)?candidates:[]).filter(c=>
  c.thumbnailReviewEligible===true&&c.status==='ready'&&
  c.channelId==='UC8C-RJ78JgAYHcNzptz2r7w'&&
  viewCount(c)!==null&&viewCount(c)>=1000n&&
  creativePlan({title:c.title,privacyStatus:'public'},c.videoId));
 const score=c=>{
  const views=Math.min(1e12,Number(viewCount(c)));
  const generated=generatedTime(c);
  const age=Number.isFinite(generated)&&generated<=now?Math.min(90,(now-generated)/86400000):0;
  return Math.log1p(views)+age/15;
 };
 eligible.sort((a,b)=>score(b)-score(a)||generatedTime(a)-generatedTime(b)||
  String(a.videoId).localeCompare(String(b.videoId)));
 if(!eligible.length)return baseline;
 const first={videoId:eligible[0].videoId};
 return [first,...baseline.filter(c=>c.videoId!==first.videoId)].slice(0,baseline.length);
}

module.exports = { prioritizeSeoAutoCandidates, isFreshUpload, prioritizeWithCreativeSlot };
