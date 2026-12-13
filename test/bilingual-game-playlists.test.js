'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {titles,planBilingualGamePlaylist,verifyBilingualReadback}=require('../src/bilingual-game-playlists');
const target='UC8C-RJ78JgAYHcNzptz2r7w';
const item=(title,description='',defaultLanguage='en')=>({id:'PL1',channelId:target,title,description,defaultLanguage,privacyStatus:'public',localizations:{es:{title:'Juego',description:''}}});
test('all known canonical game titles have reversible bounded bilingual plans without provider calls',()=>{
 for(const [en,ja] of Object.entries(titles)){
  const source=item(en);
  const plan=planBilingualGamePlaylist(source);
  assert.equal(plan.patch.en.title,en);assert.equal(plan.patch.ja.title,ja);
  const other=item(ja,'','ja');
  assert.equal(planBilingualGamePlaylist(other).patch.en.title,en);
  assert.equal(planBilingualGamePlaylist({...source,localizations:{...source.localizations,...plan.patch}}),null);
 }
});
test('arbitrary descriptions are never replaced by guessed translations',()=>{
 const source=item('GTA 6','Original description https://example.com');
 const plan=planBilingualGamePlaylist(source);
 assert.deepEqual(plan.patch,{en:{title:'GTA 6',description:source.description}});
 assert.equal(planBilingualGamePlaylist(item('GTA 6 Shorts')),null);
 assert.equal(planBilingualGamePlaylist(item('Best of 2026')),null);
 const known=planBilingualGamePlaylist(item('GTA 6','Public Grand Theft Auto VI videos from Saevond.'));
 assert.match(known.patch.ja.description,/Saevond/);
});
test('verification requires same playlist, original fields, visibility and preserved languages',()=>{
 const source=item('GTA 6'),plan=planBilingualGamePlaylist(source);
 const actual={...source,localizations:{...source.localizations,...plan.patch}};
 assert.equal(verifyBilingualReadback(source,actual,plan),true);
 assert.equal(verifyBilingualReadback(source,{...actual,id:'different'},plan),false);
 assert.equal(verifyBilingualReadback(source,{...actual,privacyStatus:'private'},plan),false);
 assert.equal(verifyBilingualReadback(source,{...actual,localizations:plan.patch},plan),false);
 assert.equal(verifyBilingualReadback(source,{...actual,title:'Changed'},plan),false);
});
