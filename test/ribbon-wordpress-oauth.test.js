'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {SITE_ID,SITE_ORIGIN,CALLBACK,authorizationRequest,validState,exchangeSiteCode}=require('../src/ribbon-wordpress-oauth');
const now=Date.parse('2026-12-13T23:00:00Z');
test('WordPress authorization requests posts only for the pinned Ribbon site',()=>{
 const a=authorizationRequest({clientId:'12345',now}),b=authorizationRequest({clientId:'12345',now});
 const u=new URL(a.url);
 assert.equal(u.origin,'https://public-api.wordpress.com');assert.equal(u.pathname,'/oauth2/authorize');
 assert.equal(u.searchParams.get('blog'),SITE_ID);assert.equal(u.searchParams.get('scope'),'posts');
 assert.equal(u.searchParams.get('redirect_uri'),CALLBACK);assert.notEqual(a.pending.state,b.pending.state);
 assert.ok(validState(a.pending,a.pending.state,now));assert.ok(!validState(a.pending,b.pending.state,now));assert.ok(!validState(a.pending,a.pending.state,now+600001));
 assert.throws(()=>authorizationRequest({clientId:'bad'}));
});
test('state failure never makes a token request',async()=>{
 const {pending}=authorizationRequest({clientId:'12345',now});let calls=0;
 const r=await exchangeSiteCode({pending,state:'wrong',now,fetchImpl:async()=>{calls++;throw Error('unexpected')}});
 assert.equal(r.reason,'state_invalid');assert.equal(calls,0);
});
test('token exchange permits only the exact site and posts scope',async()=>{
 const {pending}=authorizationRequest({clientId:'12345',now});const base={blog_id:SITE_ID,blog_url:SITE_ORIGIN,scope:'posts',token_type:'bearer',access_token:'test-token'};
 for(const patch of [{},{blog_id:'123'},{blog_url:'https://other.wordpress.com'},{scope:'global'},{scope:'posts media'},{access_token:''}]){
 const r=await exchangeSiteCode({clientId:'12345',clientSecret:'fixture-secret',code:'fixture-code',pending,state:pending.state,now,fetchImpl:async(url,opts)=>{
 assert.equal(url,'https://public-api.wordpress.com/oauth2/token');assert.equal(opts.redirect,'error');assert.equal(opts.body.get('grant_type'),'authorization_code');assert.equal(opts.body.get('redirect_uri'),CALLBACK);
 return new Response(JSON.stringify({...base,...patch}),{status:200});
 }});
 if(Object.keys(patch).length){assert.equal(r.connected,false);assert.equal(r.accessToken,undefined);}
 else{assert.equal(r.connected,true);assert.equal(r.siteId,SITE_ID);}
 }
});
