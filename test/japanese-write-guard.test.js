const test = require('node:test');
const assert = require('node:assert/strict');
const {canLocalize} = require('../src/japanese-write-guard');
const expected={id:'v',etag:'catalog'};
const snippet={channelId:'owner',title:'game',description:'replay'};
const source={...expected,snippet};
const current={id:'v',etag:'live',snippet,localizations:{ko:{title:'K'}}};
test('catalog projections may differ, manual edits require exact version',()=>{
  assert.ok(canLocalize(expected,current,source));
  assert.ok(!canLocalize(expected,current));
  assert.ok(canLocalize(expected,{...current,etag:expected.etag}));
  assert.ok(canLocalize(expected,current,{...expected,...snippet}));
});
test('reject changed translation inputs, identity, missing version, or Japanese entry',()=>{
  for(const change of [{title:'changed'},{description:'changed'},{channelId:'different'},{defaultLanguage:'fr'}])
    assert.ok(!canLocalize(expected,{...current,snippet:{...snippet,...change}},source));
  for(const change of [{etag:null},{id:'other'},{localizations:{ja:{title:'existing'}}}])
    assert.ok(!canLocalize(expected,{...current,...change},source));
});
