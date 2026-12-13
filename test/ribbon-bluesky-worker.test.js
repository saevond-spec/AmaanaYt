'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {runRibbonBlueskyOnce,lookupRibbonVideo}=require('../src/ribbon-bluesky-worker');
const {CHANNEL}=require('../src/community-outreach');
const {tid}=require('../src/ribbon-bluesky-intent-store');
const did='did:plc:abcdefghijklmnopqrstuvwx',videoId='abcdefghijk',now=Date.parse('2026-12-13T20:40:00Z');
const row={videoId,source:{channelId:CHANNEL,privacyStatus:'public',title:'GTA VI gameplay',publishedAt:new Date(now-86400000).toISOString()}};
const destination={kind:'owned_channel',platform:'bluesky',ownerApproved:true,creatorLinksAllowed:true,game:'Grand Theft Auto VI',rulesUrl:'https://bsky.social/about/support/community-guidelines',rulesCheckedAt:new Date(now).toISOString(),accountDid:did};
test('worker stays off by default and rejects private live video before reservations',async()=>{
 const a=process.env.AMAANA_RIBBON_BLUESKY_ENABLED,b=process.env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID;
 let lookup=0,reservations=0;
 const args={destination,session:{did},videoId,now,enabled:true,liveVideoLookup:async()=>{lookup++;return {...row,source:{...row.source,privacyStatus:'private'}};},store:{reserveRibbonBlueskyIntent:async()=>{reservations++;}}};
 try{
  delete process.env.AMAANA_RIBBON_BLUESKY_ENABLED;
  assert.equal((await runRibbonBlueskyOnce(args)).state,'not_authorized');
  assert.equal(lookup,0);
  process.env.AMAANA_RIBBON_BLUESKY_ENABLED='true';process.env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID=did;
  assert.equal((await runRibbonBlueskyOnce(args)).state,'ineligible');
  assert.equal(lookup,1);assert.equal(reservations,0);
 }finally{
  if(a===undefined)delete process.env.AMAANA_RIBBON_BLUESKY_ENABLED;else process.env.AMAANA_RIBBON_BLUESKY_ENABLED=a;
  if(b===undefined)delete process.env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID;else process.env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID=b;
 }
});
test('worker verifies public record and persists exact receipt, with one durable write grant',async()=>{
 const a=process.env.AMAANA_RIBBON_BLUESKY_ENABLED,b=process.env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID;
 const intent={videoId,accountDid:did,rkey:tid(now,0),createdAt:new Date(now).toISOString()};
 const uri='at://'+did+'/app.bsky.feed.post/'+intent.rkey;
 let record,granted=false,writes=0,saves=0;
 const pool={connect:async()=>({query:async(sql)=>{if(sql.startsWith('UPDATE')){const available=!granted;granted=true;return {rowCount:available?1:0};}return {rows:[]};},release(){}}),query:async()=>{saves++;return {rowCount:1};}};
 const store={pool,reserveRibbonBlueskyIntent:async()=>({state:'reserved',intent})};
 const fetchImpl=async(url,opts)=>{
  const m=new URL(url).pathname.split('/').pop();let status=200,data={};
  if(m==='com.atproto.server.getSession')data={did};
  else if(m==='com.atproto.repo.getRecord'){if(record)data={uri,cid:'fixture-cid',value:record};else{status=400;data={error:'RecordNotFound'};}}
  else if(m==='com.atproto.repo.createRecord'){writes++;record=JSON.parse(opts.body).record;data={uri,cid:'fixture-cid'};}
  else if(m==='app.bsky.feed.getPosts')data={posts:[{uri,cid:'fixture-cid',author:{did},record}]};
  else throw Error('unexpected');
  return {ok:status===200,status,json:async()=>data};
 };
 try{
  process.env.AMAANA_RIBBON_BLUESKY_ENABLED='true';process.env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID=did;
  const args={store,liveVideoLookup:async()=>row,videoId,destination,session:{did,origin:'https://test.bsky.network',accessToken:'fixture'},now,enabled:true,fetchImpl};
  const first=await runRibbonBlueskyOnce(args),second=await runRibbonBlueskyOnce(args);
  assert.equal(first.publicationVerified,true);assert.equal(first.receiptPersisted,true);
  assert.equal(second.existing,true);assert.equal(writes,1);assert.equal(saves,2);
 }finally{
  if(a===undefined)delete process.env.AMAANA_RIBBON_BLUESKY_ENABLED;else process.env.AMAANA_RIBBON_BLUESKY_ENABLED=a;
  if(b===undefined)delete process.env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID;else process.env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID=b;
 }
});

test('existing YouTube interface performs exactly one bounded read and rejects mismatched IDs',async()=>{
 let reads=0;
 const item={id:videoId,snippet:{channelId:CHANNEL,title:row.source.title,publishedAt:row.source.publishedAt},status:{privacyStatus:'public'}};
 const youtube={videoMetadata:async(ids)=>{reads++;assert.deepEqual(ids,[videoId]);return [item];}};
 const mapped=await lookupRibbonVideo(youtube,videoId);
 assert.equal(mapped.videoId,videoId);assert.equal(mapped.source.channelId,CHANNEL);
 assert.equal(mapped.source.privacyStatus,'public');assert.equal(reads,1);
 assert.equal(await lookupRibbonVideo(youtube,'bad'),null);assert.equal(reads,1);
 assert.equal(await lookupRibbonVideo({videoMetadata:async()=>[{...item,id:'different01'}]},videoId),null);
 assert.equal(await lookupRibbonVideo({videoMetadata:async()=>[]},videoId),null);
});
