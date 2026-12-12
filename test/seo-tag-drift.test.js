'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {classifyTagDrift,losslessCreatorNormalization,acceptedSnippetReceipt}=require('../src/seo-tag-drift');
test('distinguishes exact, normalization, drift and missing evidence',()=>{
 const examples=[ [['a','b'],['b','a'],'exact'],[['A'],[' a '],'case_or_whitespace'],[['a','saevond'],['a','@saevond'],'creator_normalization'],[['a'],['a','b'],'added_only'],[['a','b'],['a'],'removed_only'],[['a'],['b'],'mixed'],[['a','a'],['a'],'multiplicity_changed'],[['a'],null,'missing_tag_evidence'] ];
 for(const [a,b,state] of examples)assert.equal(classifyTagDrift(a,b),state);
});
test('provider response cannot establish an independent readback',()=>{
 const snippet={channelId:'c',title:'t',description:'d',tags:['a']};
 for(let mask=0;mask<16;mask++){
  const result=acceptedSnippetReceipt({id:mask&1?'other':'v',snippet:{...snippet,channelId:mask&2?'other':'c',title:mask&4?null:'t',tags:mask&8?null:['a']}},'v','c');
  assert.equal(Boolean(result),mask===0);
 }
});

test('lossless creator equivalence preserves all noncreator tags exactly',()=>{
 assert.equal(losslessCreatorNormalization(['a','saevond'],['@saevond','a']),true);
 assert.equal(losslessCreatorNormalization(['a','@saevond','saevond'],['a','@saevond']),true);
 assert.equal(losslessCreatorNormalization(['a','b','saevond'],['a','@saevond']),false);
 assert.equal(losslessCreatorNormalization(['a','a','saevond'],['a','@saevond']),false);
 assert.equal(losslessCreatorNormalization(['a','saevond'],['A','@saevond']),false);
 assert.equal(losslessCreatorNormalization(['a','@saevond'],['@saevond','a']),false);
 assert.equal(losslessCreatorNormalization(['a'],['a','@saevond','saevond']),false);
});
