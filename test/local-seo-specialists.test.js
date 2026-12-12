'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {marketRank,rankCandidates,verifyDescriptionSwap}=require('../src/local-seo-specialists');
const {localDescriptionPackage}=require('../src/local-description-fallback');
const now=Date.parse('2026-12-12T12:00:00Z');
const a='Here is a longer account of the session and some of our experiences during the evening.';
const b='ARC Raiders extraction takes us through the northern sector with our squad before the final encounter.';
const source={channelId:'owned',privacyStatus:'public',title:'ARC Raiders extraction gameplay',description:a+'\n\n'+b+'\n\nhttps://example.com',tags:['@saevond']};
test('independent verifier rejects changes to protected fields',()=>{
 const pkg=localDescriptionPackage(source);
 for(let mask=0;mask<64;mask++){
  const s={...source,channelId:mask&1?'foreign':'owned',privacyStatus:mask&2?'private':'public'};
  const p={...pkg,titles:mask&4?{search:['invented']}:pkg.titles,tags:mask&8?['invented']:pkg.tags,
   description:mask&16?pkg.description+'\nnew text':pkg.description,thumbnails:mask&32?[{}]:[]};
  assert.equal(verifyDescriptionSwap(s,p,'owned'),mask===0);
 }
});
test('market role ranks only grounded public titles and respects expiry',()=>{
 const matched={source},neutral={source:{...source,title:'Unrelated gameplay'}},foreign={source:{...source,privacyStatus:'private'}};
 assert.ok(marketRank(source,now)>0);assert.equal(marketRank(neutral.source,now),0);assert.equal(marketRank(foreign.source,now),0);
 assert.equal(marketRank(source,Date.parse('2026-12-19')),0);
 assert.deepEqual(rankCandidates([neutral,matched,foreign],now),[matched,neutral,foreign]);
 assert.deepEqual(rankCandidates([neutral,matched],Date.parse('2026-12-19')),[neutral,matched]);
});
