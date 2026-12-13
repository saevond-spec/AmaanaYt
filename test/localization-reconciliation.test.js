'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {localizationObservation}=require('../src/localization-reconciliation');
test('observes localization separately from title language and never attributes changes to Work',()=>{
 for(const observed of [true,false])for(const title of ['English Gameplay','日本語の実況','東京','GTA 6 日本語プレイ'])for(const language of ['en','ja','zh',undefined])for(const localizations of [undefined,{ja:{title:'実況',description:''}},{ja:{title:'',description:''}}]){
  const result=localizationObservation({snippet:{title,defaultLanguage:language},localizations,amaanaLocalizationObserved:observed});
  assert.equal(result.jaLocalization,localizations?.ja?.title?'present':observed?'not_returned':'unknown');
  assert.equal(result.attribution,'unverified');
  assert.equal(result.languageReview,language==='en'&&/[\u3041-\u3096\u30a1-\u30fa]/u.test(title));
 }
});
