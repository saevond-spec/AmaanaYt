const { test } = require('node:test');
const assert = require('node:assert/strict');
const { localMetadataPreflight } = require('../src/seo-local-preflight');

const source = {title:'NARAKA duel strategy', privacyStatus:'public', durationSeconds:180,
  description:'During the NARAKA duel strategy recording, the player practices defensive movement, carefully observes spacing, adjusts positioning, studies opponent attacks, and compares timing during exchanges. The footage demonstrates practice sequences with deliberate pauses between encounters and different approaches to recovery. Several rounds illustrate how movement decisions affect the available opportunities.',
  tags:['NARAKA','duel']};
const owner = {takeaways:'The NARAKA duel strategy footage shows defensive practice, deliberate movement, positioning, recovery timing, opponent observation, and careful spacing. The recorded sequence contains several distinct practice rounds comparing approach choices and pauses between encounters.'};

test('local preflight requires substantive owner evidence before omitting footage analysis', () => {
  const withOwner = localMetadataPreflight(source, owner);
  assert.equal(withOwner.lane, 'substantial_text');
  assert.equal(withOwner.skipFootage, true);
  assert.equal(localMetadataPreflight(source, {}).skipFootage, false);
  assert.equal(localMetadataPreflight({...source,privacyStatus:'private'}, owner).skipFootage,false);
  assert.equal(withOwner.scope,'metadata_only_not_full_seo');
});
test('local preflight rejects boilerplate and missing evidence', () => {
  const result=localMetadataPreflight({...source,description:'Subscribe and follow me on social media https://example.com\n#Gaming #NARAKA\n'+ 'NARAKA duel '.repeat(100)}, {});
  assert.equal(result.lane,'needs_evidence');
  assert.equal(result.skipFootage,false);
  assert.ok(result.warnings.includes('footage_evidence_needed'));
});
test('local preflight is deterministic and does not mutate metadata', () => {
  const before=JSON.stringify(source);
  assert.deepEqual(localMetadataPreflight(source, owner),localMetadataPreflight({...source,viewCount:'12345'},owner));
  assert.equal(JSON.stringify(source),before);
});
test('local preflight records warnings without inventing chapters', () => {
  const result=localMetadataPreflight({title:'Short video',privacyStatus:'public',durationSeconds:100,description:'',tags:[]});
  assert.ok(result.warnings.includes('limited_description'));
  assert.ok(result.warnings.includes('no_existing_tags'));
  assert.ok(result.warnings.includes('no_valid_existing_chapter_structure'));
  assert.equal(result.skipFootage,false);
});
