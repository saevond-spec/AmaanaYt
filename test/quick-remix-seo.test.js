'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {buildPackage,resultPage}=require('../src/quick-remix-seo');
const live={id:'AbCdEf123_-',snippet:{channelId:'UC8C-RJ78JgAYHcNzptz2r7w',liveBroadcastContent:'none',title:'ARC Raiders escape',description:'An escape in ARC Raiders.',tags:['ARC Raiders']},status:{privacyStatus:'public'},contentDetails:{duration:'PT15S'}};
test('returns copy-ready source-grounded SEO even without media',()=>{
 const p=buildPackage(live,null);
 assert.equal(p.title,live.snippet.title);
 assert.ok(p.tags.includes('@saevond'));
 assert.ok(p.description.includes('#Shorts'));
 assert.equal(p.automaticPublication,false);
 assert.ok(resultPage(p,{reason:'Original unavailable'}).includes('Video not prepared'));
});
test('rejects foreign or nonpublic sources',()=>{
 assert.throws(()=>buildPackage({...live,snippet:{...live.snippet,channelId:'other'}},null));
 assert.throws(()=>buildPackage({...live,status:{privacyStatus:'private'}},null));
});
test('highlight avoids unsupported full-video event claims',()=>{
 const p=buildPackage(live,null,'highlight');
 assert.equal(p.title,'Gameplay highlight | Saevond');
 assert.ok(p.description.includes(live.id));
});
test('escapes HTML and exposes only validated private token',()=>{
 const p=buildPackage(live,null);p.title='</textarea><script>alert(1)</script>';
 const page=resultPage(p,{token:'f'.repeat(48)});
 assert.ok(!page.includes('<script>'));
 assert.ok(page.includes('&lt;/textarea&gt;'));
 assert.ok(page.includes('/quick-remix/media/'+'f'.repeat(48)));
 assert.ok(!resultPage(p,{token:'bad'}).includes('/quick-remix/media/'));
});
test('stale SEO is not treated as verified',()=>{
 const p=buildPackage(live,{videoId:live.id,status:'ready',source:{channelId:live.snippet.channelId,privacyStatus:'public',title:'Old title'},package:{missingEvidence:[],titles:{hybrid:['Fake event']},description:'Wrong clip'}});
 assert.equal(p.title,live.snippet.title);
});
