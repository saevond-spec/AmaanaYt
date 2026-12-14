'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createRibbonWordPressRoutes}=require('../src/ribbon-wordpress-routes');
const {SITE_ID,SITE_ORIGIN}=require('../src/ribbon-wordpress-oauth');
const env={AMAANA_RIBBON_WORDPRESS_AUTH_ENABLED:'true',AMAANA_RIBBON_WORDPRESS_CLIENT_ID:'123',AMAANA_RIBBON_WORDPRESS_CLIENT_SECRET:'fixture-secret'};
function response(){return {code:200,body:'',headers:{},set(k,v){this.headers[k]=v;return this;},status(n){this.code=n;return this;},send(s){this.body=s;return this;},redirect(s){this.code=302;this.body=s;return this;}};}
test('WordPress OAuth routes fail closed without owner session or configured authorization',async()=>{
 let calls=0;const store={saveRibbonWordPressToken:async()=>{calls++;}};const routes=createRibbonWordPressRoutes({store,env});
 const r=response();await routes.start({session:{}},r);assert.equal(r.code,401);
 const c=response();await routes.callback({session:{},query:{}},c);assert.equal(c.code,401);
 const d=response();await createRibbonWordPressRoutes({store,env:{}}).start({session:{adminAuthenticated:true}},d);assert.equal(d.code,503);assert.equal(calls,0);
});
test('valid owner callback consumes session grant and persists scoped token without exposing it',async()=>{
 let calls=0;const saved=[];const now=()=>Date.parse('2026-12-13T23:00:00Z');
 const routes=createRibbonWordPressRoutes({env,now,store:{saveRibbonWordPressToken:async t=>saved.push(t)},fetchImpl:async()=>{calls++;return new Response(JSON.stringify({blog_id:SITE_ID,blog_url:SITE_ORIGIN,scope:'posts',token_type:'bearer',access_token:'fixture-token'}));}});
 const req={session:{adminAuthenticated:true,save:cb=>cb()},query:{}};
 const a=response();await routes.start(req,a);assert.equal(a.code,302);assert.equal(a.headers['Cache-Control'],'no-store');assert.ok(req.session.ribbonWordPressGrant);
 req.query={state:req.session.ribbonWordPressGrant.state,code:'fixture-code'};
 const b=response();await routes.callback(req,b);assert.equal(b.code,302);assert.equal(b.body,'/?ribbon_wordpress=connected');assert.equal(req.session.ribbonWordPressGrant,undefined);assert.equal(saved.length,1);assert.equal(saved[0].siteId,SITE_ID);assert.equal(saved[0].accessToken,'fixture-token');
 const c=response();await routes.callback(req,c);assert.equal(c.code,400);assert.equal(calls,1);
});


test('WordPress status requires owner and verifies only pinned site edit-context reads',async()=>{
 let reads=0;const routes=createRibbonWordPressRoutes({env,store:{getRibbonWordPressToken:async()=>({siteId:SITE_ID,accessToken:'fixture-token'})},fetchImpl:async(url,opts)=>{reads++;assert.equal(url,'https://public-api.wordpress.com/wp/v2/sites/'+SITE_ID+'/posts?context=edit&per_page=1&_fields=id,status');assert.equal(opts.method,'GET');assert.equal(opts.headers.Authorization,'Bearer fixture-token');return new Response(JSON.stringify([{id:4,status:'publish'}]));}});
 const reply=()=>Object.assign(response(),{json(value){this.body=value;return this;}});
 const denied=reply();await routes.status({session:{}},denied);assert.equal(denied.code,401);assert.equal(reads,0);
 const ok=reply();await routes.status({session:{adminAuthenticated:true}},ok);assert.deepEqual(ok.body,{connected:true,state:'site_post_read_verified',siteId:SITE_ID});assert.equal(reads,1);assert.ok(!JSON.stringify(ok.body).includes('fixture-token'));
 const invalid=reply();await createRibbonWordPressRoutes({env,store:{getRibbonWordPressToken:async()=>({siteId:'another',accessToken:'fixture-token'})},fetchImpl:async()=>{throw Error('unexpected read');}}).status({session:{adminAuthenticated:true}},invalid);assert.equal(invalid.body.state,'authorization_required');
 const rejected=reply();await createRibbonWordPressRoutes({env,store:{getRibbonWordPressToken:async()=>({siteId:SITE_ID,accessToken:'fixture-token'})},fetchImpl:async()=>new Response('',{status:403})}).status({session:{adminAuthenticated:true}},rejected);assert.equal(rejected.body.state,'authorization_rejected');
});


test('configuration diagnostics distinguish missing credentials and malformed IDs without disclosing values',async()=>{
 const cases=[
 [{},'authorization_flag_disabled'],
 [{AMAANA_RIBBON_WORDPRESS_CLIENT_ID:''},'client_id_missing'],
 [{AMAANA_RIBBON_WORDPRESS_CLIENT_ID:'not-a-number'},'client_id_not_numeric'],
 [{AMAANA_RIBBON_WORDPRESS_CLIENT_SECRET:'  '},'client_secret_missing'],
 [{AMAANA_RIBBON_WORDPRESS_CLIENT_ID:' 123 '},'ready']
 ];
 for(const [patch,expected] of cases){
  const config=Object.keys(patch).length?{...env,...patch}:{};
  const routes=createRibbonWordPressRoutes({env:config});
  assert.equal(routes.configuration(),expected);
  if(expected!=='ready'){
   const r=Object.assign(response(),{json(v){this.body=v;return this;}});
   await routes.status({session:{adminAuthenticated:true}},r);
   assert.deepEqual(r.body,{connected:false,state:'configuration_required',reason:expected});
  }
 }
});


test('native WordPress compatibility probe requires exact site and positive edit and publish capabilities',async()=>{
 const cases=[
 [200,{site_ID:SITE_ID,ID:4,capabilities:{edit_post:true,publish_post:true}},true,'site_post_read_verified'],
 [200,{site_ID:SITE_ID,ID:4},false,'authorization_rejected'],
 [200,{site_ID:SITE_ID,ID:4,capabilities:{edit_post:true,publish_post:false}},false,'authorization_rejected'],
 [200,{site_ID:'other',ID:4,capabilities:{edit_post:true,publish_post:true}},false,'verification_unavailable'],
 [200,{site_ID:SITE_ID,ID:5,capabilities:{edit_post:true,publish_post:true}},false,'verification_unavailable'],
 [403,{},false,'authorization_rejected'],
 [429,{},false,'verification_unavailable']
 ];
 for(const [code,body,connected,state] of cases){
  let reads=0;
  const routes=createRibbonWordPressRoutes({env,store:{getRibbonWordPressToken:async()=>({siteId:SITE_ID,accessToken:'fixture-token'})},fetchImpl:async(url,opts)=>{
   assert.equal(opts.method,'GET');assert.equal(opts.redirect,'error');assert.equal(opts.headers.Authorization,'Bearer fixture-token');
   if(++reads===1){assert.ok(url.includes('/wp/v2/sites/'+SITE_ID+'/posts?'));return new Response('',{status:403});}
   assert.equal(url,'https://public-api.wordpress.com/rest/v1.1/sites/'+SITE_ID+'/posts/4?context=edit&fields=ID,site_ID,capabilities');
   return new Response(JSON.stringify(body),{status:code});
  }});
  const r=Object.assign(response(),{json(v){this.body=v;return this;}});
  await routes.status({session:{adminAuthenticated:true}},r);
  assert.equal(r.body.connected,connected);assert.equal(r.body.state,state);assert.equal(reads,2);assert.ok(!JSON.stringify(r.body).includes('fixture-token'));
 }
});


test('internal startup probe uses stored site token read-only and needs no HTTP session',async()=>{
 let reads=0;
 const routes=createRibbonWordPressRoutes({env,store:{getRibbonWordPressToken:async()=>({siteId:SITE_ID,accessToken:'fixture-token'})},fetchImpl:async(url,opts)=>{
  reads++;assert.equal(opts.method,'GET');assert.equal(opts.redirect,'error');assert.equal(opts.headers.Authorization,'Bearer fixture-token');assert.ok(url.startsWith('https://public-api.wordpress.com/wp/v2/sites/'+SITE_ID+'/posts?'));
  return new Response(JSON.stringify([{id:4,status:'publish'}]));
 }});
 const result=await routes.verifyStoredAuthorization();
 assert.deepEqual(result,{connected:true,state:'site_post_read_verified',siteId:SITE_ID});assert.equal(reads,1);assert.ok(!JSON.stringify(result).includes('fixture-token'));
 const missing=createRibbonWordPressRoutes({env,store:{getRibbonWordPressToken:async()=>null},fetchImpl:async()=>{throw Error('must not fetch');}});
 assert.deepEqual(await missing.verifyStoredAuthorization(),{connected:false,state:'authorization_required'});
 const unauthorized=response();await routes.status({session:{}},unauthorized);assert.equal(unauthorized.code,401);assert.equal(reads,1);
});
