const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createShortsChannel}=require('../src/shorts-channel');
const MAIN='UC8C-RJ78JgAYHcNzptz2r7w';
const ID='UC_test_shorts';
const requestId='f45b8c30-7024-4e40-a3d0-d4ae83a7bd8f';
function fixture(){
  let pending=null,blocked=false,connection=null,selected=ID,title='Saevond Shorts',readId=ID,privacy='private',inserts=0,refresh=true;
  const receipts=new Map();
  const store={getPendingShortsGrant:async()=>pending,savePendingShortsGrant:async v=>{pending=v},getShortsConnection:async()=>connection,saveShortsConnection:async c=>{connection=c},claimShortsUpload:async(id,v)=>{if(receipts.has(id))return false;receipts.set(id,v);return true},saveShortsUpload:async(id,v)=>receipts.set(id,v),getShortsUpload:async id=>receipts.get(id)};
  const service={channels:{list:async()=>{if(blocked)throw Object.assign(new Error('YouTube Data API paused'),{code:'YOUTUBE_DATA_API_QUOTA_PAUSED'});return {data:{items:[{id:selected,snippet:{title}}]}}}},videos:{insert:async args=>{inserts++;assert.equal(args.requestBody.status.privacyStatus,'private');return {data:{id:'video-test'}}},list:async()=>({data:{items:[{id:'video-test',snippet:{channelId:readId},status:{privacyStatus:privacy}}]}})}};
  const clientFactory=()=>({generateAuthUrl:o=>o,getToken:async()=>({tokens:{access_token:'fake',...(refresh?{refresh_token:'fake-refresh'}:{})}}),setCredentials:()=>{}});
  const channel=createShortsChannel({store,clientFactory,serviceFactory:()=>service,streamFactory:()=>null});
  return {channel,receipts,block:v=>{blocked=v},select:(id,t)=>{selected=id;title=t},read:(id,p)=>{readId=id;privacy=p},disableRefresh:()=>{refresh=false},inserts:()=>inserts,getConnection:()=>connection};
}
const payload={requestId,expectedId:ID,filePath:'fake',title:'Gaming clip',description:'Actual gameplay',madeForKids:false};
test('separate connection starts unconnected and binds owned Shorts identity',async()=>{
 const f=fixture();assert.equal((await f.channel.status()).connected,false);await f.channel.exchangeCode('code');assert.equal((await f.channel.status()).channel.id,ID);
 assert.equal((await f.channel.authorizationUrl('state')).state,'state');
});
test('main channel and wrong first account rejected before storing',async()=>{
 const f=fixture();f.select(MAIN,'Saevond Shorts');await assert.rejects(f.channel.exchangeCode('code'),/main channel/);f.select('other','Other channel');await assert.rejects(f.channel.exchangeCode('code'),/Choose/);assert.equal(f.getConnection(),null);
});
test('reconnect cannot change the bound identity or reuse another account refresh token',async()=>{
 const f=fixture();await f.channel.exchangeCode('code');f.select('other','Saevond Shorts');f.disableRefresh();await assert.rejects(f.channel.exchangeCode('code'),/previously authorized/);assert.equal(f.getConnection().channel.id,ID);
});
test('no offline token is rejected on first grant',async()=>{const f=fixture();f.disableRefresh();await assert.rejects(f.channel.exchangeCode('code'),/offline access/);});
test('private upload verifies target and records receipt, duplicate cannot insert again',async()=>{
 const f=fixture();await f.channel.exchangeCode('code');assert.equal((await f.channel.uploadPrivate(payload)).state,'verified_private');await assert.rejects(f.channel.uploadPrivate(payload),/already exists/);assert.equal(f.inserts(),1);
});
test('wrong current channel fails before inserting',async()=>{
 const f=fixture();await f.channel.exchangeCode('code');f.select('other','Other');await assert.rejects(f.channel.uploadPrivate(payload),/mismatch/);assert.equal(f.inserts(),0);
});
test('readback mismatch retained as uncertain and not retried',async()=>{
 const f=fixture();await f.channel.exchangeCode('code');f.read(MAIN,'private');await assert.rejects(f.channel.uploadPrivate(payload),/readback/);assert.equal(f.receipts.get(requestId).state,'uploaded_unverified');await assert.rejects(f.channel.uploadPrivate(payload),/already exists/);assert.equal(f.inserts(),1);
});
test('reject explicit main target and missing audience',async()=>{
 const f=fixture();await f.channel.exchangeCode('code');await assert.rejects(f.channel.uploadPrivate({...payload,expectedId:MAIN}),/Explicit/);await assert.rejects(f.channel.uploadPrivate({...payload,madeForKids:undefined}),/Invalid/);assert.equal(f.inserts(),0);
});

test('quota pause preserves offline grant without enabling uploads, then verifies after reset',async()=>{
 const f=fixture();f.block(true);assert.equal((await f.channel.exchangeCode('code')).pending,true);
 assert.equal((await f.channel.status()).connected,false);assert.equal((await f.channel.status()).pendingVerification,true);
 await assert.rejects(f.channel.uploadPrivate(payload),/Explicit/);
 await assert.rejects(f.channel.verifyPending(),/paused/);assert.equal((await f.channel.status()).pendingVerification,true);
 f.block(false);assert.equal((await f.channel.verifyPending()).channel.id,ID);
 assert.equal((await f.channel.status()).pendingVerification,false);
});
test('pending wrong channel is rejected and never promoted',async()=>{
 const f=fixture();f.select(MAIN,'Saevond');f.block(true);await f.channel.exchangeCode('code');
 f.block(false);await assert.rejects(f.channel.verifyPending(),/main channel/);
 assert.equal((await f.channel.status()).connected,false);assert.equal((await f.channel.status()).pendingVerification,false);
});

test('full recovery simulation: quota pause, grant verification, interrupted readback, exact reconciliation and idempotence',async()=>{
 const f=fixture();f.block(true);assert.equal((await f.channel.exchangeCode('code')).pending,true);
 await assert.rejects(f.channel.uploadPrivate(payload),/Explicit/);assert.equal(f.inserts(),0);
 f.block(false);await f.channel.verifyPending();
 f.read(MAIN,'private');await assert.rejects(f.channel.uploadPrivate(payload),/readback/);
 assert.equal(f.receipts.get(requestId).state,'uploaded_unverified');
 f.block(true);await assert.rejects(f.channel.reconcileUpload(requestId),/paused/);
 f.block(false);f.read(ID,'private');
 assert.equal((await f.channel.reconcileUpload(requestId)).state,'verified_private');
 assert.equal((await f.channel.reconcileUpload(requestId)).state,'verified_private');
 await assert.rejects(f.channel.uploadPrivate(payload),/already exists/);assert.equal(f.inserts(),1);
});
test('unknown intent cannot initiate any upload or infer an identity',async()=>{
 const f=fixture();f.receipts.set(requestId,{state:'intent',channelId:ID});
 assert.deepEqual(await f.channel.reconcileUpload(requestId),{state:'manual_review',reason:'unknown_video_id'});assert.equal(f.inserts(),0);
});
test('reconciliation rejects wrong destination and public visibility',async()=>{
 const f=fixture();await f.channel.exchangeCode('code');
 f.receipts.set(requestId,{state:'uploaded_unverified',channelId:ID,videoId:'video-test'});
 f.read(ID,'public');await assert.rejects(f.channel.reconcileUpload(requestId),/readback/);
 f.select('other','Other');await assert.rejects(f.channel.reconcileUpload(requestId),/mismatch/);
 assert.equal(f.receipts.get(requestId).state,'uploaded_unverified');assert.equal(f.inserts(),0);
});
test('unknown receipt and invalid request are rejected',async()=>{
 const f=fixture();await assert.rejects(f.channel.reconcileUpload(requestId),/No upload receipt/);
 await assert.rejects(f.channel.reconcileUpload('bad'),/Invalid request ID/);assert.equal(f.inserts(),0);
});
