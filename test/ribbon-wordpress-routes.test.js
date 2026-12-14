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
