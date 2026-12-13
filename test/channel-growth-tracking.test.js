'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {CHANNEL,channelSample,videoSamples,summarizeGrowth}=require('../src/channel-growth-tracking');
const now=Date.parse('2026-12-13T15:00:00Z');
const row=(subjectId,views,hours,extra={})=>({subjectId,views:String(views),sampledAt:new Date(now-hours*3600000).toISOString(),...extra});
test('growth samples preserve privacy, ownership, missing counters and hidden subscribers',()=>{
 const channel={id:CHANNEL,statistics:{viewCount:'100',subscriberCount:'500',hiddenSubscriberCount:true,videoCount:'10'}};
 assert.equal(channelSample(channel).subscribers,null);assert.equal(channelSample({...channel,id:'other'}),null);
 const item={id:'abcdefghijk',snippet:{channelId:CHANNEL},status:{privacyStatus:'public'},statistics:{viewCount:'0'}};
 assert.equal(videoSamples(CHANNEL,[item,item,{...item,id:'bcdefghijkl',status:{privacyStatus:'private'}},{...item,id:'cdefghijklm',snippet:{channelId:'other'}}]).length,1);
 assert.equal(videoSamples(CHANNEL,[{...item,statistics:{}}]).length,0);
});
test('growth comparisons require same subject and sufficient elapsed time',()=>{
 const stats=summarizeGrowth([row(CHANNEL,1000,0),row(CHANNEL,900,24),row('abcdefghijk',300,0),row('abcdefghijk',100,48),row('bcdefghijkl',40,0),row('bcdefghijkl',50,24),row('cdefghijklm',999,0),row('cdefghijklm',1,2),row('defghijklmn',100,72)],now);
 assert.equal(stats.channel.netCounterChange,100);
 assert.equal(stats.freshPublicVideoSamples,3);
 assert.equal(stats.comparablePublicVideoSamples,2);
 assert.equal(stats.matchedSampleNetChangePerDay,90);
 assert.equal(stats.negativeCounterChanges,1);
 assert.equal(stats.topGrowingVideos[0].videoId,'abcdefghijk');
 assert.equal(stats.ctr,null);
});
test('a single baseline is never presented as growth',()=>{
 const stats=summarizeGrowth([row(CHANNEL,200,0),row('abcdefghijk',100,0)],now);
 assert.equal(stats.channel.netCounterChange,null);assert.equal(stats.matchedSampleNetChangePerDay,null);assert.equal(stats.comparablePublicVideoSamples,0);
});
