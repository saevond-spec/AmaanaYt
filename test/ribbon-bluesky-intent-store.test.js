'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {tid,reserveIntent}=require('../src/ribbon-bluesky-intent-store');
const accountDid='did:plc:abcdefghijklmnopqrstuvwx',videoId='abcdefghijk',at=new Date('2026-12-13T20:40:00Z');
function fixture(){
 const rows=[],calls=[];
 const client={async query(sql,args=[]){
  calls.push(sql);
  if(sql.startsWith('SELECT video_id'))return {rows:rows.filter(r=>r.account_did===args[1]&&r.video_id===args[2])};
  if(sql.startsWith('SELECT 1 FROM'))return {rows:rows.filter(r=>r.account_did===args[1])};
  if(sql==='SELECT NOW() AS at')return {rows:[{at}]};
  if(sql.startsWith('INSERT INTO')){const row={account_did:args[1],video_id:args[2],rkey:args[3],created_at:args[4]};rows.push(row);return {rows:[row]};}
  return {rows:[]};
 },release(){calls.push('release');}};
 return {rows,calls,pool:{async connect(){return client;}}};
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
