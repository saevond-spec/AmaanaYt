const {test}=require('node:test');
const assert=require('node:assert/strict');
const {localMetadataDraft}=require('../src/seo-local-draft');
const source={title:'NARAKA duel strategy',privacyStatus:'public',durationSeconds:180,
description:'During the NARAKA duel strategy recording, the player practices defensive movement, carefully observes spacing, adjusts positioning, studies opponent attacks, and compares timing during exchanges. The footage demonstrates practice sequences with deliberate pauses between encounters and different approaches to recovery. Several rounds illustrate how movement decisions affect the available opportunities.\nAffiliate disclosure: https://example.com',
tags:['NARAKA','duel','naraka']};
test('local drafts preserve source description and claims while deduplicating tags',()=>{
const before=JSON.stringify(source);
const result=localMetadataDraft(source,{});
assert.equal(result.state,'draft_ready');
assert.equal(result.proposal.title,source.title);
assert.equal(result.proposal.description,source.description);
assert.deepEqual(result.proposal.tags,['NARAKA','duel','@saevond']);
assert.equal(result.evidence.footageVerified,false);
assert.equal(result.automaticPublication,false);
assert.equal(JSON.stringify(source),before);
});
test('no changes are reported when local metadata already meets the rules',()=>{
assert.equal(localMetadataDraft({...source,tags:['NARAKA','duel','@saevond']}).state,'no_change');
});
test('unsupported owner keyword cannot introduce a new title or tag claim',()=>{
const result=localMetadataDraft(source,{primaryKeyword:'GTA 6 leak'});
assert.equal(result.proposal.title,source.title);
assert.ok(!result.proposal.tags.includes('GTA 6 leak'));
});
test('local drafts exclude nonpublic and insufficient-text videos',()=>{
assert.equal(localMetadataDraft({...source,privacyStatus:'private'}).state,'ineligible');
assert.equal(localMetadataDraft({...source,privacyStatus:'unlisted'}).state,'ineligible');
assert.equal(localMetadataDraft({...source,description:'Subscribe now!'}).state,'needs_evidence');
});
test('tag limits fail closed rather than deleting legitimate tags',()=>{
const tags=Array.from({length:30},(_,i)=>'tag'+i);
assert.equal(localMetadataDraft({...source,tags}).reason,'tag_budget');
});
test('metadata draft is deterministic across rescans',()=>{
assert.deepEqual(localMetadataDraft(source),localMetadataDraft({...source,viewCount:'999'}));
});
