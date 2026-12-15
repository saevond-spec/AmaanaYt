'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const server=fs.readFileSync(require.resolve('../src/server'),'utf8'),client=fs.readFileSync(require.resolve('../public/app.js'),'utf8');
test('unauthenticated cloud connection redirects to fixed owner login route',()=>{
 const route=server.slice(server.indexOf("app.get('/cloud-originals/connect'"),server.indexOf("app.post('/cloud-originals/connect'"));
 assert.match(route,/req\.session\?\.adminAuthenticated!==true/);
 assert.match(route,/res\.redirect\(303,'\/\?connect=dropbox'\)/);
 assert.match(route,/getCloudOwnerGrant/);
});
test('login checks session before fixed return to Dropbox connection',()=>{
 assert.match(client,/confirmedSession = await api\('\/api\/admin\/session'\)/);
 assert.match(client,/if \(!confirmedSession\.authenticated\) throw new Error/);
 assert.match(client,/get\('connect'\) === 'dropbox'/);
 assert.match(client,/window\.location\.replace\('\/cloud-originals\/connect'\)/);
});
