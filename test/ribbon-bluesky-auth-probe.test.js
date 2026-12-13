'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {probeRibbonConnection}=require('../src/ribbon-bluesky-auth-probe');
const did='did:plc:abcdefghijklmnopqrstuvwx',handle='fixture.bsky.social';
const env={AMAANA_RIBBON_BLUESKY_AUTH_PROBE:'true',AMAANA_RIBBON_BLUESKY_HANDLE:handle,AMAANA_RIBBON_BLUESKY_ACCOUNT_DID:did,AMAANA_RIBBON_BLUESKY_APP_PASSWORD:'test-test-test-test'};
test('disabled startup probe performs no requests',async()=>{
 let calls=0;const r=await probeRibbonConnection({env:{},fetchImpl:async()=>{calls++;}});
 assert.deepEqual(r,{state:'disabled'});assert.equal(calls,0);
});
test('startup probe verifies session using only official hosts and returns no credentials',async()=>{
 const calls=[];const fetchImpl=async(url,opts)=>{
  calls.push({url,method:opts.method});
  assert.equal(opts.redirect,'error');
  if(calls.length===1){
   assert.equal(url,'https://bsky.social/xrpc/com.atproto.server.createSession');
   return {ok:true,json:async()=>({did,handle,accessJwt:'fixture-token',didDoc:{id:did,service:[{id:'#atproto_pds',type:'AtprotoPersonalDataServer',serviceEndpoint:'https://fixture.bsky.network'}]}})};
  }
  assert.equal(url,'https://fixture.bsky.network/xrpc/com.atproto.server.getSession');
  assert.equal(opts.headers.authorization,'Bearer fixture-token');
  return {ok:true,json:async()=>({did,handle})};
 };
 assert.deepEqual(await probeRibbonConnection({env,fetchImpl}),{state:'authenticated_verified'});
 assert.deepEqual(calls.map(x=>x.method),['POST','GET']);
});
test('failed authentication does not attempt session readback or leak error bodies',async()=>{
 let calls=0;
 const r=await probeRibbonConnection({env,fetchImpl:async()=>{calls++;return {ok:false,status:401,json:async()=>({message:'sensitive fixture'})};}});
 assert.deepEqual(r,{state:'authentication_rejected'});assert.equal(calls,1);
});

test('existing Render Bluesky secret alias is accepted without returning its value',async()=>{
 const aliasEnv={...env,Bluesky:'test-test-test-test'};delete aliasEnv.AMAANA_RIBBON_BLUESKY_APP_PASSWORD;
 let calls=0;
 const result=await probeRibbonConnection({env:aliasEnv,fetchImpl:async(url,opts)=>{
  calls++;
  assert.equal(JSON.parse(opts.body).password,'test-test-test-test');
  return {ok:false,status:401};
 }});
 assert.equal(calls,1);assert.deepEqual(result,{state:'authentication_rejected'});
});
