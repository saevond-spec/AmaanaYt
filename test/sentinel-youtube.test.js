const {test}=require('node:test');
const assert=require('node:assert/strict');
const {summarize,createSentinelYoutube}=require('../src/sentinel-youtube');
const now=Date.parse('2026-12-15T08:05:00Z');
const row={videoId:'abcdefghijk',commentId:'comment_1',date:new Date(now).toISOString(),text:'Great gameplay'};
test('comments on owned public videos do not need to mention the creator by name',()=>{
 const r=summarize([row,{...row,videoId:'invalid'},{...row,commentId:'old',date:'2020-01-01'}],now,null);
 assert.equal(r.reviewed,1);assert.equal(r.counts.positive_signal,1);
 assert.equal(r.newMentions[0].confidence,'unverified_keyword_signal');
 assert.ok(!JSON.stringify(r).includes(row.text));
 assert.equal(summarize([row],now,r).newMentions.length,0);
});
test('quota hold does not consume daily admission; reset allows one bounded read',async()=>{
 let time=now,hold=true,claimed=false,report=null,calls=0;
 const store={claimSentinelYoutubeDay:async()=>{if(claimed)return false;claimed=true;return true},getSentinelYoutubeReport:async()=>report,saveSentinelYoutubeReport:async r=>{report=r}};
 const options={store,youtube:{sentinelPublicComments:async()=>{calls++;return [row]}},clock:()=>time,quotaBlock:async()=>hold?{}:null,logger:{}};
 const worker=createSentinelYoutube(options);
 assert.equal((await worker.run()).state,'quota_hold');assert.equal(claimed,false);assert.equal(calls,0);
 hold=false;time+=16*60000;
 assert.equal((await worker.run()).state,'observed');assert.equal(calls,1);
 assert.equal((await createSentinelYoutube(options).run()).state,'already_checked');assert.equal(calls,1);
 assert.equal((await worker.status()).seen,undefined);
});
test('quota storage failure stops before reading comments',async()=>{
 const w=createSentinelYoutube({store:{},youtube:{sentinelPublicComments:async()=>assert.fail('unexpected read')},quotaBlock:async()=>{throw Error('storage')},clock:()=>now,logger:{}});
 assert.equal((await w.run()).state,'unavailable');
});
