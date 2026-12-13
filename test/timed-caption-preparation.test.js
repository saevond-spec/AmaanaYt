'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {parseSrt,validateTranslatedSrt,selectCaptionTranslation}=require('../src/timed-caption-preparation');
const source='1\n00:00:01,000 --> 00:00:03,000\nHello\n\n2\n00:00:04,000 --> 00:00:06,000\nGoodbye';
const translated=source.replace('Hello','こんにちは').replace('Goodbye','さようなら');
test('accepts translated cues with original timing',()=>assert.deepEqual(validateTranslatedSrt(source,translated),{cueCount:2,timingVerified:true,semanticQuality:'unverified'}));
test('rejects changed, missing, empty and untranslated cues',()=>{
 for(const invalid of [translated.replace('00:00:03','00:00:02'),translated.split('\n\n')[0],source,'',translated.replace('こんにちは','')])assert.throws(()=>validateTranslatedSrt(source,invalid));
 assert.throws(()=>parseSrt(source.replace('00:00:01','00:60:01')));
});
test('does not target existing drafts or unsupported source tracks',()=>{
 const track=(id,language,kind='standard',draft=false)=>({id,snippet:{videoId:'abcdefghijk',language,status:'serving',trackKind:kind,isDraft:draft}});
 const en=track('a','en'),ja=track('b','ja','standard',true);
 assert.deepEqual(selectCaptionTranslation('abcdefghijk',[en,ja],['en','ja','es']),{sourceId:'a',sourceLanguage:'en',targetLanguage:'es'});
 assert.equal(selectCaptionTranslation('abcdefghijk',[track('c','en','ASR')],['en','ja']),null);
 assert.equal(selectCaptionTranslation('different',[en],['en','ja']),null);
});
