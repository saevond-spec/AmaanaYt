'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{createHash}=require('node:crypto');
const {begin,exchange,REDIRECT}=require('../src/cloud-owner-oauth');
const {createCloudInbox}=require('../src/cloud-original-inbox');
const now=1000000;
test('PKCE uses fixed callback, read-only scopes and offline grant',()=>{
 const f=begin('exampleAppKey',now),u=new URL(f.url);
 assert.equal(u.origin,'https://www.dropbox.com');
 assert.equal(u.searchParams.get('redirect_uri'),REDIRECT);
 assert.equal(u.searchParams.get('token_access_type'),'offline');
 assert.equal(u.searchParams.get('scope'),'files.metadata.read files.content.read');
 assert.equal(u.searchParams.get('code_challenge'),createHash('sha256').update(f.pending.verifier).digest('base64url'));
 assert.equal(u.searchParams.has('client_secret'),false);
 assert.throws(()=>begin('https://evil.invalid',now));
});
test('exchange checks state and scopes and returns renewable grant without secret',async()=>{
 const {pending}=begin('exampleAppKey',now);
 const result=await exchange({pending,state:pending.state,code:'test-code',now,fetcher:async(url,opts)=>{
  assert.equal(url,'https://api.dropboxapi.com/oauth2/token');
  assert.equal(opts.redirect,'error');assert.equal(opts.body.get('code_verifier'),pending.verifier);assert.equal(opts.body.has('client_secret'),false);
  return {ok:true,json:async()=>({scope:'files.content.read files.metadata.read',refresh_token:'test-refresh'})};
 }});
 assert.equal(result.refresh,'test-refresh');
 assert.equal(result.appFolderConfirmed,true);
 for(const p of [{state:'wrong'},{now:now+600001}]){
  await assert.rejects(exchange({pending,state:pending.state,code:'test-code',now,fetcher:()=>{throw Error('Unexpected network')},...p}));
 }
 await assert.rejects(exchange({pending,state:pending.state,code:'test-code',now,fetcher:async()=>({ok:true,json:async()=>({scope:'files.content.read files.metadata.read files.content.write',refresh_token:'test'})})}));
});
test('stored grant enables read-only discovery; explicit disable prevents network',async()=>{
 let calls=0;
 const store={getCloudOwnerGrant:async()=>({key:'exampleAppKey',refresh:'test-refresh',appFolderConfirmed:true}),saveCloudInboxReport:async()=>{}};
 const fetcher=async(url,opts)=>{
  calls++;
  if(url.endsWith('/token')){assert.equal(opts.body.has('client_secret'),false);return {ok:true,json:async()=>({access_token:'test',expires_in:3600})};}
  return {ok:true,json:async()=>({entries:[],has_more:false})};
 };
 const worker=createCloudInbox({store,env:{},fetcher,clock:()=>now,logger:{}});
 const r=await worker.run();assert.equal(r.state,'inbox_observed');assert.equal(r.publication,false);assert.equal(calls,2);
 const off=createCloudInbox({store,env:{AMAANA_CLOUD_ORIGINALS_ENABLED:'false'},fetcher,clock:()=>now,logger:{}});
 assert.equal((await off.run()).state,'disabled');assert.equal(calls,2);
});
