'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {publishOne}=require('../src/ribbon-bluesky-publisher');
const {CHANNEL}=require('../src/community-outreach');
const now=Date.parse('2026-12-13T20:40:00Z'),did='did:plc:abcdefghijklmnopqrstuvwx';
const row={videoId:'abcdefghijk',source:{channelId:CHANNEL,privacyStatus:'public',title:'GTA VI gameplay',publishedAt:new Date(now-86400000).toISOString()}};
const destination={kind:'owned_channel',platform:'bluesky',ownerApproved:true,creatorLinksAllowed:true,game:'Grand Theft Auto VI',rulesUrl:'https://bsky.social/about/support/community-guidelines',rulesCheckedAt:new Date(now).toISOString(),accountDid:did};
const session={did,origin:'https://test.bsky.network',accessToken:'fixture-token'};
const uri='at://'+did+'/app.bsky.feed.post/3jzfcijpj2z2a';
function fixture({wrongIdentity=false,missingPublic=false,ambiguous=false}={}){
 const calls=[];let record=null;
 const fetchImpl=async(url,opts)=>{
  const u=new URL(url),method=u.pathname.split('/').pop();
  calls.push({method,auth:opts.headers.authorization,origin:u.origin});
  let status=200,data={};
  if(method==='com.atproto.server.getSession')data={did:wrongIdentity?'did:plc:other':did};
  else if(method==='com.atproto.repo.getRecord'){
   if(record)data={uri,cid:'fixture-cid',value:record};
   else{status=400;data={error:'RecordNotFound'};}
  }else if(method==='com.atproto.repo.createRecord'){
   const body=JSON.parse(opts.body);assert.equal(body.rkey,'3jzfcijpj2z2a');
   record=body.record;
   assert.match(record.text,/#GTA6 #Gaming/);
   assert.deepEqual(record.facets.filter(x=>x.features[0].$type==='app.bsky.richtext.facet#tag').map(x=>x.features[0].tag),['GTA6','Gaming']);
   for(const facet of record.facets){
    const value=Buffer.from(record.text).subarray(facet.index.byteStart,facet.index.byteEnd).toString('utf8');
    const feature=facet.features[0];assert.equal(value,feature.tag?'#'+feature.tag:feature.uri);
   }
   if(ambiguous)throw Error('response lost');
   data={uri,cid:'fixture-cid'};
  }else if(method==='app.bsky.feed.getPosts'){
   assert.equal(opts.headers.authorization,undefined);
   data={posts:missingPublic?[]:[{uri,cid:'fixture-cid',author:{did},record}]};
  }else throw Error('unexpected request');
  return {ok:status===200,status,json:async()=>data};
 };
 return {calls,fetchImpl};
}
const intent={videoId:row.videoId,accountDid:did,rkey:'3jzfcijpj2z2a',createdAt:new Date(now).toISOString()};
const args=f=>({row,destination,session,intent,now,enabled:true,claimWrite:async()=>true,fetchImpl:f.fetchImpl});
test('disabled, unapproved, foreign and unsafe-origin requests make no network calls',async()=>{
 const f=fixture();
 for(const patch of [{enabled:false},{destination:{...destination,ownerApproved:false}},{destination:{...destination,kind:'designated_showcase'}},{session:{...session,origin:'https://evil.example'}},{row:{...row,source:{...row.source,channelId:'foreign'}}}]){
  assert.equal((await publishOne({...args(f),...patch})).publicationVerified,false);
 }
 assert.equal(f.calls.length,0);
});
test('identity mismatch stops before record read or write',async()=>{
 const f=fixture({wrongIdentity:true});assert.equal((await publishOne(args(f))).state,'identity_unverified');
 assert.equal(f.calls.length,1);
});
test('public record verifies with no token sent to public endpoint; repeating does not create again',async()=>{
 const f=fixture();const a=await publishOne(args(f)),b=await publishOne(args(f));
 assert.equal(a.publicationVerified,true);assert.equal(b.existing,true);
 assert.equal(a.permalink,'https://bsky.app/profile/'+did+'/post/3jzfcijpj2z2a');
 assert.equal(f.calls.filter(x=>x.method==='com.atproto.repo.createRecord').length,1);
});
test('unindexed post is not counted as published',async()=>{
 const f=fixture({missingPublic:true});assert.equal((await publishOne(args(f))).state,'public_verification_pending');
});
test('ambiguous write can reconcile by reading stable record key without duplicate write',async()=>{
 const f=fixture({ambiguous:true});assert.equal((await publishOne(args(f))).state,'write_unverified');
 assert.equal((await publishOne(args(f))).publicationVerified,true);
 assert.equal(f.calls.filter(x=>x.method==='com.atproto.repo.createRecord').length,1);
});

test('invalid or missing durable publication intent stops without network calls',async()=>{
 const f=fixture();for(const bad of [null,{...intent,rkey:'ribbon-abcdefghijk'},{...intent,videoId:'different01'},{...intent,accountDid:'did:plc:foreign'}])assert.equal((await publishOne({...args(f),intent:bad})).state,'durable_intent_required');
 assert.equal(f.calls.length,0);
});

test('missing or denied durable write grant prevents record creation',async()=>{
 for(const claimWrite of [undefined,async()=>false]){const f=fixture();assert.equal((await publishOne({...args(f),claimWrite})).state,'write_grant_required');assert.equal(f.calls.filter(x=>x.method==='com.atproto.repo.createRecord').length,0);}
});
