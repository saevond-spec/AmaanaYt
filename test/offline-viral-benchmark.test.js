'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {auditDraft,benchmark}=require('../src/offline-viral-benchmark');
const source={privacyStatus:'public',title:'Fortnite Battle Royale',description:'Original footage description',tags:['Fortnite'],viewCount:'120'};
const draft={state:'draft_ready',automaticPublication:false,proposal:{title:source.title,description:source.description,tags:['Fortnite','@saevond','Fortnite Battle Royale']}};
test('draft audit rejects unsupported changes, preserves source tags and does not certify publication',()=>{
 assert.equal(auditDraft(source,draft).ok,true);
 for(const proposal of [{...draft.proposal,title:'Guaranteed victory'},{...draft.proposal,description:'Invented description'},{...draft.proposal,tags:['@saevond']},{...draft.proposal,tags:['Fortnite','@saevond','GTA 6']}]){
  assert.equal(auditDraft(source,{...draft,proposal}).ok,false);
 }
 assert.equal(auditDraft({...source,privacyStatus:'private'},draft).ok,false);
 assert.equal(auditDraft(source,{...draft,automaticPublication:true}).ok,false);
});
test('366 synthetic supported drafts preserve missing baselines and separate sensitivity from actual views',()=>{
 const rows=Array.from({length:366},(_,i)=>({source,draft,youtubeSearchViews:i<100?'20':null,googleImpressions:i<50?'100':null,googleClicks:i<50?'5':null}));
 const r=benchmark(rows);
 assert.equal(r.validated,366);assert.equal(r.tagOnly,366);assert.equal(r.rejected,0);
 assert.equal(r.searchBaselineVideos,100);assert.equal(r.youtubeSearchViews28d,2000);
 assert.equal(r.googleBaselineVideos,50);assert.equal(r.googleImpressions28d,5000);
 assert.equal(r.googleClicks28d,250);assert.equal(r.scenarios[2].additionalYoutubeSearchViews28d,200);
 assert.equal(r.viralProbability,null);assert.equal(r.newlyPublished,0);assert.equal(r.fullSeoVerified,0);
});
test('missing historical data is unknown, not predicted zero performance',()=>{
 const r=benchmark([{source,draft,youtubeSearchViews:null}]);
 assert.equal(r.searchBaselineVideos,0);assert.equal(r.scenarios,null);assert.equal(r.viralProbability,null);
 const q=benchmark([{source,draft:null}],366);
 assert.equal(q.reviewed,1);assert.equal(q.totalDraftReceipts,366);assert.equal(q.rejected,1);
});
