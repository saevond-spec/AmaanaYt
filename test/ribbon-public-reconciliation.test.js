'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {reconcileRibbonPublicPost}=require('../src/ribbon-public-reconciliation');
const did='did:plc:abcdefghijklmnopqrstuvwx',video='abcdefghijk',rkey='3abcdefghijkl',created='2026-12-13T23:29:25.000Z';
const uri='at://'+did+'/app.bsky.feed.post/'+rkey,link='https://www.youtube.com/watch?v='+video;
const prefix='My GTA VI gameplay: 日本語\n',text=prefix+link;
const post={uri,cid:'fixturecid',author:{did},record:{$type:'app.bsky.feed.post',text,createdAt:created,facets:[{index:{byteStart:Buffer.byteLength(prefix),byteEnd:Buffer.byteLength(text)},features:[{$type:'app.bsky.richtext.facet#link',uri:link}]}]}};
function fixture(p=post){
 let saves=0,reads=0;
 const pool={query:async(sql,args)=>{
  if(sql.startsWith('SELECT'))return {rows:[{video_id:video,account_did:did,rkey,created_at:created}]};
  assert.ok(sql.includes('UPDATE amaana_ribbon_bluesky_intents'));assert.equal(args[1],did);assert.equal(args[2],video);assert.equal(args[3],rkey);assert.equal(args[4],'fixturecid');saves++;return {rowCount:1};
 }};
 const fetchImpl=async(url,opts)=>{reads++;assert.equal(opts.method,'GET');assert.equal(opts.headers.authorization,undefined);assert.equal(new URL(url).searchParams.get('uris'),uri);return new Response(JSON.stringify({posts:[p]}),{headers:{'content-type':'application/json'}});};
 return {pool,fetchImpl,counts:()=>({saves,reads})};
}
test('existing pending write reconciles publicly without credentials or another post',async()=>{
 const f=fixture();const r=await reconcileRibbonPublicPost({pool:f.pool,accountDid:did,fetchImpl:f.fetchImpl});
 assert.equal(r.state,'public_verified');assert.equal(r.receiptPersisted,true);assert.equal(r.permalink,'https://bsky.app/profile/'+did+'/post/'+rkey);assert.deepEqual(f.counts(),{saves:1,reads:1});
});
test('reconciliation refuses wrong author, link, timestamp and byte offsets',async()=>{
 for(const p of [{...post,author:{did:'other'}},{...post,record:{...post.record,text:prefix+'https://www.youtube.com/watch?v=abcdefghij2'}},{...post,record:{...post.record,createdAt:'2026-12-12T23:29:25Z'}},{...post,record:{...post.record,facets:[]}}]){
  const f=fixture(p);assert.equal((await reconcileRibbonPublicPost({pool:f.pool,accountDid:did,fetchImpl:f.fetchImpl})).state,'public_verification_pending');assert.equal(f.counts().saves,0);
 }
});
test('no pending write causes no network request',async()=>{
 const r=await reconcileRibbonPublicPost({pool:{query:async()=>({rows:[]})},accountDid:did,fetchImpl:async()=>{throw Error('unexpected request');}});
 assert.equal(r.state,'no_pending_public_receipt');
});
