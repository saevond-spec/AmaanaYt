'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {openRibbonSession,resolveRibbonIdentity}=require('../src/ribbon-bluesky-session');
const did='did:plc:abcdefghijklmnopqrstuvwx',handle='fixture.bsky.social';
const args={enabled:true,ownerApproved:true,handle,expectedDid:did,appPassword:'test-test-test-test'};
function fixture(overrides={}){
 let calls=0;
 const data={did,handle,active:true,accessJwt:'fixture-access',didDoc:{id:did,service:[{id:'#atproto_pds',type:'AtprotoPersonalDataServer',serviceEndpoint:'https://fixture.bsky.network'}]},...overrides};
 return {get calls(){return calls},fetchImpl:async(url,opts)=>{calls++;assert.equal(url,'https://bsky.social/xrpc/com.atproto.server.createSession');assert.equal(opts.redirect,'error');return {ok:true,json:async()=>data};}};
}
test('session exchange requires explicit permission and expected DID',async()=>{
 const f=fixture();for(const patch of [{enabled:false},{ownerApproved:false},{expectedDid:undefined},{handle:'foreign.example'}])assert.equal((await openRibbonSession({...args,...patch,fetchImpl:f.fetchImpl})).state,'authorization_required');
 assert.equal(f.calls,0);
});
test('session exchange returns only approved in-memory session fields',async()=>{
 const f=fixture();const r=await openRibbonSession({...args,fetchImpl:f.fetchImpl});
 assert.deepEqual(r,{state:'connected',session:{did,origin:'https://fixture.bsky.network',accessToken:'fixture-access'}});
 assert.equal(f.calls,1);
});
test('session exchange rejects mismatched identity and unapproved PDS',async()=>{
 for(const [patch,state] of [[{did:'other'},'identity_unverified'],[{didDoc:{id:did,service:[{id:'#atproto_pds',type:'AtprotoPersonalDataServer',serviceEndpoint:'https://example.com'}]}},'pds_unverified']]){
 const f=fixture(patch);assert.equal((await openRibbonSession({...args,fetchImpl:f.fetchImpl})).state,state);
 }
});

test('public handle resolution sends no credentials and validates returned DID',async()=>{
 let calls=0;
 const fetchImpl=async(url,opts)=>{
  calls++;const u=new URL(url);assert.equal(u.origin,'https://public.api.bsky.app');
  assert.equal(u.searchParams.get('handle'),handle);assert.equal(opts.method,'GET');
  assert.equal(opts.headers.authorization,undefined);assert.equal(opts.body,undefined);
  return {ok:true,json:async()=>({did})};
 };
 assert.deepEqual(await resolveRibbonIdentity({handle,fetchImpl}),{state:'identity_resolved',handle,did});
 assert.equal((await resolveRibbonIdentity({handle:'foreign.example',fetchImpl})).state,'invalid_handle');
 assert.equal(calls,1);
 assert.equal((await resolveRibbonIdentity({handle,fetchImpl:async()=>({ok:true,json:async()=>({did:'bad'})})})).state,'identity_unverified');
 assert.equal((await resolveRibbonIdentity({handle,fetchImpl:async()=>{throw Error('network unavailable')}})).state,'identity_unavailable');
});

test('regional PDS compatibility retains strict origin and identity checks',async()=>{
 for(const [origin,state] of [
 ['https://fixture.us-east.host.bsky.network','connected'],
 ['https://fixture.eu-west.host.bsky.network','connected'],
 ['https://fixture.us-east.host.bsky.network.evil.example','pds_unverified'],
 ['https://fixture.us-east.host.bsky.network/extra','pds_unverified'],
 ['http://fixture.us-east.host.bsky.network','pds_unverified'],
 ['https://fixture.us-east.host.bsky.network:8080','pds_unverified'],
 ['https://user@fixture.us-east.host.bsky.network','pds_unverified']]){
  const f=fixture({didDoc:{id:did,service:[{id:'#atproto_pds',type:'AtprotoPersonalDataServer',serviceEndpoint:origin}]}});
  const r=await openRibbonSession({...args,fetchImpl:f.fetchImpl});
  assert.equal(r.state,state);if(state==='connected')assert.equal(r.session.origin,origin);
 }
});
