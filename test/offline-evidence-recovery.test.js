'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {recoverLocalDraft}=require('../src/offline-evidence-recovery');
const source={privacyStatus:'public',title:'Fortnite Battle Royale Ranked Match',description:'',tags:['Fortnite','Fortnite',' Battle Royale ']};
test('sparse descriptions allow narrow cleanup without claiming footage verification',()=>{
 const r=recoverLocalDraft(source);
 assert.equal(r.state,'draft_ready');
 assert.equal(r.proposal.description,source.description);
 assert.equal(r.proposal.title,source.title);
 assert.deepEqual(r.proposal.tags,['Fortnite','Battle Royale','@saevond']);
 assert.equal(r.automaticPublication,false);
 assert.equal(r.evidence.footageVerified,false);
});
test('cached analysis adds only corroborated phrases in existing public title',()=>{
 const r=recoverLocalDraft(source,{schemaVersion:1,primaryKeyword:'Fortnite Battle Royale',keywords:['GTA 6 confirmed','Fortnite Battle'],tags:['unverified victory']});
 assert.equal(r.state,'draft_ready');assert.equal(r.evidence.cachedAnalysisTermsReused,2);
 assert.ok(r.proposal.tags.includes('Fortnite Battle Royale'));
 assert.ok(!r.proposal.tags.includes('GTA 6 confirmed'));
 assert.ok(!r.proposal.tags.includes('unverified victory'));
});
test('weak evidence, private metadata, placeholders and invalid constraints remain held',()=>{
 for(const item of [{...source,title:'Gameplay',tags:[]},{...source,privacyStatus:'private'},{...source,title:'test upload Fortnite Battle Royale'},{...source,description:'x'.repeat(5001)}]){
  assert.equal(recoverLocalDraft(item).state,'held');
 }
});
test('no safe change remains held rather than falsely counting complete SEO',()=>{
 const r=recoverLocalDraft({...source,tags:['Fortnite','Battle Royale','@saevond']});
 assert.equal(r.state,'held');assert.equal(r.reason,'no_safe_incremental_change');
});
