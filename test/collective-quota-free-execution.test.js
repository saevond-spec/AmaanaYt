'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createQuotaFreeExecution}=require('../src/collective-quota-free-execution');
const {CHANNEL}=require('../src/community-outreach');
const id='abcdefghijk';
function feed(channel=CHANNEL,views='42'){
 return '<feed><yt:channelId>'+CHANNEL.slice(2)+'</yt:channelId><entry><yt:videoId>'+id+'</yt:videoId><yt:channelId>'+channel+'</yt:channelId><title>GTA VI gameplay</title><published>2026-12-13T10:00:00Z</published><media:group><media:statistics views="'+views+'"/></media:group></entry></feed>';
}
test('Bloom saves only explicitly reported owned public counters; Grove prepares bounded game groups',async()=>{
 let calls=0,stored=null,clock=100;
 const store={recordGrowthSamples:async(channel,samples)=>{assert.equal(channel,CHANNEL);stored=samples;return 1;},listRecognizedGamePlaylistCandidates:async(n,privacy,channel)=>{assert.equal(n,50);assert.equal(privacy,'public');assert.equal(channel,CHANNEL);return [{videoId:id,source:{channelId:CHANNEL,privacyStatus:'public',title:'GTA VI gameplay'}},{videoId:id,source:{channelId:CHANNEL,privacyStatus:'public',title:'GTA VI gameplay'}},{videoId:'abcdefghij2',source:{channelId:'foreign',privacyStatus:'public',title:'GTA VI gameplay'}}];}};
 const worker=createQuotaFreeExecution({store,clock:()=>clock,fetchImpl:async(url,opts)=>{calls++;assert.match(url,/youtube\.com\/feeds\/videos\.xml/);assert.equal(opts.headers.authorization,undefined);return new Response(feed(),{headers:{'content-type':'application/atom+xml'}});}});
 const result=await worker.run();
 assert.deepEqual(stored,[{subjectId:id,views:'42',subscribers:null,publicVideos:null}]);
 assert.equal(result.bloom.samplesSaved,1);assert.equal(result.grove.eligibleBatch,1);
 assert.deepEqual(result.grove.gameCounts,{'GTA 6':1});assert.equal(result.youtubeDataApiCalls,0);
 assert.equal(await worker.run(),null);assert.equal(calls,1);
});
test('missing public counters are not fabricated; Grove remains independent of Bloom failure',async()=>{
 let writes=0;
 const worker=createQuotaFreeExecution({store:{recordGrowthSamples:async()=>{writes++;},listRecognizedGamePlaylistCandidates:async()=>[]},fetchImpl:async()=>new Response(feed(CHANNEL,'unknown'),{headers:{'content-type':'application/atom+xml'}})});
 const result=await worker.run();assert.equal(writes,0);assert.equal(result.bloom.state,'counters_unavailable');assert.equal(result.grove.state,'local_queue_reviewed');
});
