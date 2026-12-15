const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createShortsChannel}=require('../src/shorts-channel');
const MAIN='UC8C-RJ78JgAYHcNzptz2r7w';
const ID='UC_test_shorts';
const requestId='f45b8c30-7024-4e40-a3d0-d4ae83a7bd8f';
function fixture(){
  let connection=null,selected=ID,title='Saevond Shorts',readId=ID,privacy='private',inserts=0,refresh=true;
  const receipts=new Map();
  const store={getShortsConnection:async()=>connection,saveShortsConnection:async c=>{connection=c},claimShortsUpload:async(id,v)=>{if(receipts.has(id))return false;receipts.set(id,v);return true},saveShortsUpload:async(id,v)=>receipts.set(id,v)};
  const service={channels:{list:async()=>({data:{items:[{id:selected,snippet:{title}}]}})},videos:{insert:async args=>{inserts++;assert.equal(args.requestBody.status.privacyStatus,'private');return {data:{id:'video-test'}}},list:async()=>({data:{items:[{id:'video-test',snippet:{channelId:readId},status:{privacyStatus:privacy}}]}})}};
  const clientFactory=()=>({generateAuthUrl:o=>o,getToken:async()=>({tokens:{access_token:'fake',...(refresh?{refresh_token:'fake-refresh'}:{})}}),setCredentials:()=>{}});
  const channel=createShortsChannel({store,clientFactory,serviceFactory:()=>service,streamFactory:()=>null});
  return {channel,receipts,select:(id,t)=>{selected=id;title=t},read:(id,p)=>{readId=id;privacy=p},disableRefresh:()=>{refresh=false},inserts:()=>inserts,getConnection:()=>connection};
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
