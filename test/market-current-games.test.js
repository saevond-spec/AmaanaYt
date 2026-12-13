'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {detectGame,researchSeedGames}=require('../src/seo-market');
test('market research recognizes GTA VI without confusing GTA V or ambiguous titles',()=>{
 for(const [title,description,expected] of [
 ['GTA 6 gameplay','','Grand Theft Auto VI'],['Grand Theft Auto VI funny moments','','Grand Theft Auto VI'],
 ['GTA V funny moments','GTA VI discussion','Grand Theft Auto V'],['GTA 5 vs GTA 6','',null],
 ['Game stream','Grand Theft Auto VI','Grand Theft Auto VI'],['GTA 60','',null],
 ['Fortnite gameplay','','Fortnite'],['Call of Duty Modern Warfare IV','','Call of Duty: Modern Warfare 4'],
 ['ARC Raiders','','ARC Raiders'],['Gaming','GTA 5 and Fortnite',null]
 ])assert.equal(detectGame({title,description}),expected);
});
test('dated external chart evidence expires without permanent market bias',()=>{
 for(const [date,active] of [['2026-12-12T23:59:59Z',false],['2026-12-13T00:00:00Z',true],['2026-12-19T23:59:59Z',true],['2026-12-20T00:00:00Z',false]]){
  const games=researchSeedGames(Date.parse(date));
  assert.equal(games.includes('Grand Theft Auto VI'),active);assert.ok(games.length<=3);
 }
});
