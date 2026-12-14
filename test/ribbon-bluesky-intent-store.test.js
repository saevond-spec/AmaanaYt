'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {tid,reserveIntent,saveVerifiedReceipt}=require('../src/ribbon-bluesky-intent-store');
const accountDid='did:plc:abcdefghijklmnopqrstuvwx',videoId='abcdefghijk',at=new Date('2026-12-13T20:40:00Z');
function fixture(){
 const rows=[],calls=[];let clock=at.getTime();
 const client={async query(sql,args=[]){
  calls.push(sql);
  if(sql.startsWith('SELECT video_id'))return {rows:rows.filter(r=>r.account_did===args[1]&&r.video_id===args[2])};
  if(sql.startsWith('SELECT 1 FROM')){assert.match(sql,/INTERVAL '12 hours'/);return {rows:rows.filter(r=>r.account_did===args[1]&&Date.parse(r.created_at)>clock-12*3600000)};}
  if(sql==='SELECT NOW() AS at')return {rows:[{at:new Date(clock)}]};
  if(sql.startsWith('INSERT INTO')){const row={account_did:args[1],video_id:args[2],rkey:args[3],created_at:args[4]};rows.push(row);return {rows:[row]};}
  return {rows:[]};
 },release(){calls.push('release');}};
 return {rows,calls,advance:ms=>{clock+=ms;},pool:{async connect(){return client;}}};
}
test('TID is fixed length, valid and ordered',()=>{
 const a=tid(at.getTime(),0),b=tid(at.getTime()+1,0);
 assert.match(a,/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/);
 assert.ok(a<b);assert.notEqual(a,tid(at.getTime(),1));
 assert.throws(()=>tid(-1));assert.throws(()=>tid(at.getTime(),1024));
});
test('unauthorized reservations cannot access the database',async()=>{
 const f=fixture();assert.equal((await reserveIntent({pool:f.pool,accountDid,videoId})).state,'not_authorized');
 assert.equal(f.calls.length,0);
});
test('repeat uses same durable intent; second video is held by daily budget',async()=>{
 const f=fixture(),a={pool:f.pool,accountDid,videoId,enabled:true,ownerApproved:true};
 const first=await reserveIntent(a),second=await reserveIntent(a);
 assert.equal(first.state,'reserved');assert.deepEqual(first,second);
 assert.equal((await reserveIntent({...a,videoId:'abcdefghij2'})).state,'daily_limit');
 assert.equal(f.rows.length,1);
 assert.equal(f.calls.filter(x=>x.includes('pg_advisory_xact_lock')).length,3);
});

test('only matching verified receipt is written, and conflict is not accepted',async()=>{
 const intent={videoId,accountDid,rkey:tid(at.getTime(),0)};
 const uri='at://'+accountDid+'/app.bsky.feed.post/'+intent.rkey;
 const receipt={state:'public_verified',publicationVerified:true,uri,cid:'fixture-cid',permalink:'https://bsky.app/profile/'+accountDid+'/post/'+intent.rkey};
 let calls=0;const pool={async query(sql,args){
  calls++;assert.match(sql,/verified_cid IS NULL OR verified_cid=\$5/);
  assert.deepEqual(args.slice(1),[accountDid,videoId,intent.rkey,receipt.cid]);return {rowCount:1};
 }};
 const a={pool,intent,receipt,enabled:true,ownerApproved:true};
 for(const patch of [{enabled:false},{receipt:{...receipt,publicationVerified:false}},{receipt:{...receipt,uri:uri+'x'}},{receipt:{...receipt,permalink:'https://example.com'}}]){
  assert.equal(await saveVerifiedReceipt({...a,...patch}),false);
 }
 assert.equal(calls,0);assert.equal(await saveVerifiedReceipt(a),true);assert.equal(calls,1);
 assert.equal(await saveVerifiedReceipt({...a,pool:{query:async()=>({rowCount:0})}}),false);
});

test('new outreach cadence allows the second distinct video only after twelve hours',async()=>{
 const f=fixture(),a={pool:f.pool,accountDid,videoId,enabled:true,ownerApproved:true};
 assert.equal((await reserveIntent(a)).state,'reserved');
 f.advance(12*3600000-1);
 assert.equal((await reserveIntent({...a,videoId:'abcdefghij2'})).state,'daily_limit');
 f.advance(1);
 assert.equal((await reserveIntent({...a,videoId:'abcdefghij2'})).state,'reserved');
 assert.equal((await reserveIntent({...a,videoId:'abcdefghij3'})).state,'daily_limit');
 assert.equal(f.rows.length,2);
});
