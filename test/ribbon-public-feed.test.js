'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {CHANNEL}=require('../src/community-outreach');
const {parseFeed,readPublicFeed,lookupPublicRibbonVideo}=require('../src/ribbon-public-feed');
const {runRibbonBlueskyOnce}=require('../src/ribbon-bluesky-worker');
const videoId='abcdefghijk',title='GTA VI gameplay & more',did='did:plc:abcdefghijklmnopqrstuvwx',now=Date.parse('2026-12-13T20:40:00Z');
const xml=(entryChannel=CHANNEL,feedChannel=CHANNEL)=>`<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015"><yt:channelId>${feedChannel}</yt:channelId><entry><yt:videoId>${videoId}</yt:videoId><yt:channelId>${entryChannel}</yt:channelId><title>GTA VI gameplay &amp; more</title><published>2026-12-12T20:40:00Z</published></entry></feed>`;
const embed={provider_name:'YouTube',type:'video',title,html:'<iframe src="https://www.youtube.com/embed/'+videoId+'?feature=oembed"></iframe>'};
function fixture({feed=xml(),oembed=embed,age='0',status=200}={}){
 const calls=[];
 const fetchImpl=async(url,opts)=>{
  calls.push(url);assert.equal(opts.method,'GET');assert.equal(opts.headers.authorization,undefined);assert.equal(opts.redirect,'error');
  const u=new URL(url);assert.equal(u.origin,'https://www.youtube.com');
  if(u.pathname==='/feeds/videos.xml'){assert.equal(u.searchParams.get('channel_id'),CHANNEL);return new Response(feed,{headers:{'content-type':'application/atom+xml','age':age}});}
  if(u.pathname==='/oembed'){assert.equal(u.searchParams.get('url'),'https://www.youtube.com/watch?v='+videoId);return new Response(JSON.stringify(oembed),{status,headers:{'content-type':'application/json'}});}
  throw Error('unexpected endpoint');
 };return {calls,fetchImpl};
}
test('feed parser requires matching pinned channel and rejects unsafe XML',()=>{
 const rows=parseFeed(xml());assert.equal(rows.length,1);assert.equal(rows[0].source.title,title);
 assert.equal(parseFeed(xml(CHANNEL,CHANNEL.slice(2))).length,1);
 assert.deepEqual(parseFeed(xml(CHANNEL.slice(2),CHANNEL.slice(2))),[]);
 assert.deepEqual(parseFeed(xml('foreign')),[]);assert.deepEqual(parseFeed(xml(CHANNEL,'foreign')),[]);
 assert.deepEqual(parseFeed('<!DOCTYPE feed>'+xml()),[]);assert.deepEqual(parseFeed(xml().replace('</feed>','')),[]);
});
test('public lookup uses two bounded credential-free reads and rejects stale or mismatched evidence',async()=>{
 const f=fixture();const row=await lookupPublicRibbonVideo(videoId,{fetchImpl:f.fetchImpl});
 assert.equal(row.publicEvidence,'channel_atom_feed_and_oembed');assert.equal(f.calls.length,2);
 for(const opts of [{feed:xml('foreign')},{age:'301'},{status:404},{oembed:{...embed,title:'different'}},{oembed:{...embed,html:'<iframe src="https://www.youtube.com/embed/abcdefghij2"></iframe>'}}]){
  const x=fixture(opts);assert.equal(await lookupPublicRibbonVideo(videoId,{fetchImpl:x.fetchImpl}),null);
 }
 const bad=fixture();assert.equal(await lookupPublicRibbonVideo('bad',{fetchImpl:bad.fetchImpl}),null);assert.equal(bad.calls.length,0);
});
test('public-only mode performs no YouTube Data API requests and does not publish from ambiguous privacy evidence',async()=>{
 const keys=['AMAANA_RIBBON_PUBLIC_FEED_ONLY','AMAANA_RIBBON_BLUESKY_ENABLED','AMAANA_RIBBON_BLUESKY_ACCOUNT_DID'];
 const before=keys.map(k=>process.env[k]);let api=0,writes=0;const f=fixture();
 try{
  process.env[keys[0]]='true';process.env[keys[1]]='true';process.env[keys[2]]=did;
  const result=await runRibbonBlueskyOnce({enabled:true,now,videoId,session:{did},destination:{ownerApproved:true,kind:'owned_channel',platform:'bluesky',accountDid:did},youtube:{videoMetadata:async()=>{api++;throw Error('quota');}},store:{reserveRibbonBlueskyIntent:async()=>{writes++;}},fetchImpl:f.fetchImpl});
  assert.equal(result.state,'public_candidate_verified');assert.equal(result.publicationVerified,false);
  assert.equal(api,0);assert.equal(writes,0);assert.equal(f.calls.length,2);
 }finally{keys.forEach((k,i)=>{if(before[i]===undefined)delete process.env[k];else process.env[k]=before[i];});}
});
