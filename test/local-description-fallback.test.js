'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {localDescriptionEdit,localDescriptionPackage}=require('../src/local-description-fallback');
const {automaticVideoEdit}=require('../src/seo-publish');
const a='Here is a longer account of the session and some of our experiences during the evening.';
const b='ARC Raiders extraction takes us through the northern sector with our squad before the final encounter.';
const source={channelId:'owned',privacyStatus:'public',title:'ARC Raiders extraction',description:a+'\n\n'+b+'\n\nAffiliate disclosure: https://example.com',tags:['old keyword','@saevond']};
test('reorders verbatim lines, preserves all text and never invents metadata',()=>{
 const edit=localDescriptionEdit(source);
 assert.equal(edit.description,b+'\n\n'+a+'\n\nAffiliate disclosure: https://example.com');
 assert.equal(edit.title,source.title);assert.deepEqual(edit.tags,source.tags);
 assert.deepEqual(edit.description.split('\n').sort(),source.description.split('\n').sort());
 assert.equal(localDescriptionEdit({...source,...edit}),null);
});
test('does not cross disclosures, links, chapters, short lines or nonpublic content',()=>{
 for(const protectedText of ['Affiliate disclosure: paid link','https://example.com','00:00 - Introduction','Chapters','Subscribe for more','Short note']){
  assert.equal(localDescriptionEdit({...source,description:a+'\n'+protectedText+'\n'+b}),null);
 }
 assert.equal(localDescriptionEdit({...source,privacyStatus:'private'}),null);
 assert.equal(localDescriptionEdit({...source,description:b+'\n'+a}),null);
});
test('normal publisher revalidates the source-only package and existing owner review gates',()=>{
 const pkg=localDescriptionPackage(source);
 const item={source,package:pkg,status:'ready'};
 assert.deepEqual(automaticVideoEdit(item),localDescriptionEdit(source));
 assert.throws(()=>automaticVideoEdit({...item,package:{...pkg,description:'invented'}}),/evidence changed/);
 assert.throws(()=>automaticVideoEdit({...item,package:{...pkg,metadataCatalogComplete:false}}),/catalog is incomplete/i);
 assert.throws(()=>automaticVideoEdit({...item,package:{...pkg,metadataConflicts:[{kind:'title'}]}}),/owner review/i);
});

test('corroborated independent short sentences can be moved with exact text preservation',()=>{
 const first='The recording covers several different moments.';
 const topic='ARC Raiders extraction features a squad encounter.';
 const input={...source,tags:['ARC Raiders'],description:first+' '+topic+'\n\nAffiliate disclosure: https://example.com'};
 const pkg=localDescriptionPackage(input);
 assert.equal(pkg.description,topic+' '+first+'\n\nAffiliate disclosure: https://example.com');
 assert.equal(require('../src/local-seo-specialists').verifyDescriptionSwap(input,pkg,'owned'),true);
 assert.deepEqual(automaticVideoEdit({source:input,package:pkg,status:'ready'}),localDescriptionEdit(input));
 assert.equal(localDescriptionEdit({...input,tags:['unrelated']}),null);
 assert.equal(localDescriptionEdit({...input,description:first+' Then '+topic}),null);
 assert.equal(localDescriptionEdit({...input,description:'Affiliate disclosure for the recording. '+topic}),null);
 assert.equal(require('../src/local-seo-specialists').verifyDescriptionSwap({...input,tags:['unrelated']},pkg,'owned'),false);
});

test('multi-sentence openings preserve every sentence and independently verify only a unique corroborated improvement',()=>{
 const a='The recording includes various moments from the session.';
 const b='Several encounters appear throughout the original recording.';
 const topic='ARC Raiders extraction features a squad encounter.';
 const input={...source,tags:['ARC Raiders'],description:[a,b,topic].join(' ')+'\n\nAffiliate disclosure: https://example.com'};
 const pkg=localDescriptionPackage(input);
 assert.equal(pkg.description,[topic,a,b].join(' ')+'\n\nAffiliate disclosure: https://example.com');
 const verify=require('../src/local-seo-specialists').verifyDescriptionSwap;
 assert.equal(verify(input,pkg,'owned'),true);
 assert.deepEqual(automaticVideoEdit({source:input,package:pkg,status:'ready'}),localDescriptionEdit(input));
 assert.equal(verify(input,{...pkg,description:[topic,b,a].join(' ')+'\n\nAffiliate disclosure: https://example.com'},'owned'),false);
 assert.equal(localDescriptionEdit({...input,tags:['unrelated']}),null);
 assert.equal(localDescriptionEdit({...input,description:[a,'Then '+b,topic].join(' ')}),null);
 assert.equal(localDescriptionEdit({...input,description:[a,topic,'ARC Raiders extraction includes another squad encounter.'].join(' ')}),null);
});


test('deterministic rejection cache is bounded, owner scoped and invalidates on metadata changes',()=>{
 const {createDescriptionRejectionCache}=require('../src/local-description-fallback');
 const cache=createDescriptionRejectionCache({maxEntries:2});
 const owner='UC8C-RJ78JgAYHcNzptz2r7w';
 const row={videoId:'abcdefghijk',source:{channelId:owner,privacyStatus:'public',title:'ARC Raiders extraction',description:'Existing prose',tags:['ARC Raiders']}};
 cache.remember(row,owner);
 assert.equal(cache.has(row,owner),true);
 assert.equal(cache.has(row,'another-channel'),false);
 for(const patch of [{description:'Changed prose'},{title:'Changed title'},{tags:['Other']},{privacyStatus:'private'}]){
  assert.equal(cache.has({...row,source:{...row.source,...patch}},owner),false);
 }
 // View counter changes are irrelevant to deterministic description rejection.
 assert.equal(cache.has({...row,source:{...row.source,viewCount:'500'}},owner),true);
 cache.remember({...row,videoId:'abcdefghij2'},owner);
 cache.remember({...row,videoId:'abcdefghij3'},owner);
 assert.equal(cache.size(),2);assert.equal(cache.has(row,owner),false);
});
