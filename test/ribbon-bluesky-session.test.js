'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {openRibbonSession}=require('../src/ribbon-bluesky-session');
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
