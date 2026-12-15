'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {verifyPublishedMetadata,metadataMismatchFields,auditPublishedMetadata}=require('../src/seo-publication-readback');
const channelId='owned',applied={privacyStatus:'public',title:'Fortnite Battle Royale',description:'Original description',tags:['a','b'],at:'2026-12-12T04:00:00Z'};
const item={videoId:'v',source:{channelId,privacyStatus:'public'},applied};
const video={id:item.videoId,snippet:{channelId,title:applied.title,description:applied.description,tags:['b','a']},status:{privacyStatus:'public'}};
test('independent readback accepts exact copy and reordered tags, rejects mismatch and changed visibility',()=>{
 assert.equal(verifyPublishedMetadata(item,video,channelId),'verified');
 assert.equal(verifyPublishedMetadata(item,{...video,snippet:{...video.snippet,title:'Different'}},channelId),'metadata_mismatch');
 assert.equal(verifyPublishedMetadata(item,{...video,status:{privacyStatus:'private'}},channelId),'identity_or_visibility_changed');
 assert.equal(verifyPublishedMetadata({...item,source:{channelId:'foreign',privacyStatus:'public'}},video,channelId),'ineligible');
});
test('audit counts only persisted results and never writes to YouTube',async()=>{
 let reads=0,writes=0;
 const rows=[item,{...item,videoId:'v2'},{...item,videoId:'v3',source:{channelId:'foreign',privacyStatus:'public'}}];
 const store={listSeoReadbackCandidates:async(c,n)=>{assert.equal(c,channelId);assert.equal(n,10);return rows;},saveSeoReadback:async(i,c,r)=>{assert.equal(r.state,'verified');assert.equal(c,channelId);return i.videoId==='v';}};
 const youtube={getVideo:async(id)=>{reads++;return {...video,id};},updateVideoSeo:async()=>{writes++;throw Error('not allowed');}};
 const report=await auditPublishedMetadata({store,youtube,channelId,limit:100});
 assert.equal(report.reviewed,2);assert.equal(report.verified,1);assert.equal(reads,2);assert.equal(writes,0);
});
test('quota exhaustion stops all later reads without claiming a verification',async()=>{
 let reads=0,saved=0;
 const error=Object.assign(new Error('quotaExceeded'),{status:403,response:{status:403,data:{error:{errors:[{reason:'quotaExceeded'}]}}}});
 const store={listSeoReadbackCandidates:async()=>[item,{...item,videoId:'v2'}],saveSeoReadback:async()=>{saved++;return true;}};
 const r=await auditPublishedMetadata({store,youtube:{getVideo:async()=>{reads++;throw error;}},channelId});
 assert.equal(r.quotaBlocked,true);assert.equal(r.verified,0);assert.equal(reads,1);assert.equal(saved,0);
});

test('diagnostics distinguish title description and tags independently without relaxing verification',()=>{
 for(let mask=0;mask<8;mask++){
  const actual={...video,snippet:{...video.snippet,title:mask&1?'changed':applied.title,description:mask&2?'changed':applied.description,tags:mask&4?['changed']:['b','a']}};
  const fields=['title','description','tags'].filter((_,i)=>mask&(1<<i));
  assert.deepEqual(metadataMismatchFields(item,actual),fields);
  assert.equal(verifyPublishedMetadata(item,actual,channelId),mask?'metadata_mismatch':'verified');
 }
});
test('old mismatch is independently read and persisted with diagnostic fields',async()=>{
 let receipt;
 const old={...item,applied:{...applied,readback:{state:'metadata_mismatch'}}};
 const store={listSeoReadbackCandidates:async()=>[old],saveSeoReadback:async(i,c,r)=>{assert.equal(i,old);receipt=r;return true;}};
 const r=await auditPublishedMetadata({store,youtube:{getVideo:async()=>({...video,snippet:{...video.snippet,tags:['changed']}})},channelId});
 assert.equal(r.mismatch,1);assert.deepEqual(receipt.mismatchFields,['tags']);assert.equal(receipt.diagnosticVersion,4);assert.equal(receipt.tagDrift,'mixed');
});

test('50 independent receipts read in one API request; reordered results match exact identity',async()=>{
 const rows=Array.from({length:50},(_,i)=>({...item,videoId:String(i).padStart(11,'0')}));
 let requests=0,saved=0;
 const store={listSeoReadbackCandidates:async(c,n)=>{assert.equal(n,50);return rows;},saveSeoReadback:async(i,c,r)=>{assert.equal(r.state,'verified');saved++;return true;}};
 const youtube={videoMetadata:async(ids)=>{requests++;return ids.map(id=>({...video,id})).reverse();}};
 const report=await auditPublishedMetadata({store,youtube,channelId,limit:50});
 assert.equal(requests,1);assert.equal(report.verified,50);assert.equal(saved,50);
});
test('missing or foreign batch entries never become verified receipts',async()=>{
 const rows=[{...item,videoId:'abcdefghijk'},{...item,videoId:'abcdefghij2'}];
 let saved=0;
 const store={listSeoReadbackCandidates:async()=>rows,saveSeoReadback:async()=>{saved++;return true;}};
 const one=await auditPublishedMetadata({store,youtube:{videoMetadata:async()=>[{...video,id:rows[0].videoId}]},channelId,limit:50});
 assert.equal(one.verified,1);assert.equal(one.readErrors,1);assert.equal(one.other,1);assert.equal(saved,2);
 const bad=await auditPublishedMetadata({store,youtube:{videoMetadata:async()=>[{...video,id:'foreign0000'}]},channelId,limit:50});
 assert.equal(bad.verified,0);assert.equal(bad.readErrors,1);assert.equal(saved,2);
 const duplicate=await auditPublishedMetadata({store,youtube:{videoMetadata:async()=>[{...video,id:rows[0].videoId},{...video,id:rows[0].videoId}]},channelId,limit:50});
 assert.equal(duplicate.verified,0);assert.equal(duplicate.readErrors,1);assert.equal(saved,2);
});
test('batched quota failure persists no false verification',async()=>{
 const rows=[{...item,videoId:'abcdefghijk'}];let saved=0;
 const error=Object.assign(new Error('quotaExceeded'),{status:403,response:{status:403,data:{error:{errors:[{reason:'quotaExceeded'}]}}}});
 const store={listSeoReadbackCandidates:async()=>rows,saveSeoReadback:async()=>{saved++;return true;}};
 const r=await auditPublishedMetadata({store,youtube:{videoMetadata:async()=>{throw error;}},channelId,limit:50});
 assert.equal(r.quotaBlocked,true);assert.equal(r.verified,0);assert.equal(saved,0);
});

test('readback refuses wrong or missing video identity and missing metadata evidence',()=>{
 const empty={...item,applied:{...applied,description:'',tags:[]}};
 const exact={...video,snippet:{...video.snippet,description:'',tags:[]}};
 assert.equal(verifyPublishedMetadata(empty,exact,channelId),'verified');
 for(const id of ['wrong',undefined])assert.equal(verifyPublishedMetadata(empty,{...exact,id},channelId),'identity_or_visibility_changed');
 for(const field of ['title','description','tags']){
  const incomplete={...exact,snippet:{...exact.snippet}};delete incomplete.snippet[field];
  assert.equal(verifyPublishedMetadata(empty,incomplete,channelId),'incomplete_readback');
 }
 assert.equal(verifyPublishedMetadata(empty,{...exact,snippet:{...exact.snippet,tags:[null]}},channelId),'incomplete_readback');
});
test('single-video fallback cannot verify a different video from the same channel',async()=>{
 let receipt;
 const store={listSeoReadbackCandidates:async()=>[item],saveSeoReadback:async(i,c,r)=>{receipt=r;return true;}};
 const report=await auditPublishedMetadata({store,youtube:{getVideo:async()=>({...video,id:'other'})},channelId});
 assert.equal(report.verified,0);assert.equal(receipt.state,'identity_or_visibility_changed');
});

test('missing receipt lifecycle: persist uncertainty, wait, recover and verify without YouTube writes',async()=>{
 const a={...item,videoId:'abcdefghijk'},b={...item,videoId:'abcdefghij2'};
 const rows=[a,b];let clock=Date.parse('2026-12-13T19:00:00Z'),calls=0,writes=0,available=false;
 const store={
  listSeoReadbackCandidates:async()=>rows.filter(x=>!x.applied.readback||x.applied.readback.state==='video_not_returned'&&Date.parse(x.applied.readback.retryAfter)<=clock),
  saveSeoReadback:async(x,c,r)=>{assert.equal(c,channelId);x.applied={...x.applied,readback:r};return true;}
 };
 const youtube={videoMetadata:async(ids)=>{calls++;return ids.filter(id=>id!==a.videoId||available).map(id=>({...video,id}));},updateVideoSeo:async()=>{writes++;throw Error('no writes');}};
 const first=await auditPublishedMetadata({store,youtube,channelId,now:()=>clock});
 assert.equal(first.verified,1);assert.equal(first.other,1);
 assert.equal(a.applied.readback.state,'video_not_returned');
 assert.equal(b.applied.readback.state,'verified');
 const second=await auditPublishedMetadata({store,youtube,channelId,now:()=>clock});
 assert.equal(second.verified,0);assert.equal(calls,1);
 clock+=24*60*60*1000;available=true;
 const third=await auditPublishedMetadata({store,youtube,channelId,now:()=>clock});
 assert.equal(third.verified,1);assert.equal(a.applied.readback.state,'verified');
 assert.equal(calls,2);assert.equal(writes,0);
});


test('local quota hold on independent readback stops both read paths without recording false evidence',async()=>{
 const clock=Date.parse('2026-12-15T19:00:00Z'),retryAt=clock+3600000;
 const error=Object.assign(Error('Amaana general quota reserve reached'),{code:'AMAANA_LOCAL_QUOTA_RESERVE',status:429,localQuotaRetryAt:retryAt});
 for(const batched of [false,true]){
  let reads=0,saved=0;
  const read=async()=>{reads++;throw error;};
  const store={listSeoReadbackCandidates:async()=>[{...item,videoId:'abcdefghijk'},{...item,videoId:'abcdefghij2'}],saveSeoReadback:async()=>{saved++;return true;}};
  const result=await auditPublishedMetadata({store,youtube:batched?{videoMetadata:read}:{getVideo:read},channelId,now:()=>clock});
  assert.equal(result.localQuotaDeferred,true);assert.equal(result.localQuotaRetryAt,retryAt);
  assert.equal(result.quotaBlocked,false);assert.equal(result.verified,0);
  assert.equal(reads,1);assert.equal(saved,0);
 }
});
