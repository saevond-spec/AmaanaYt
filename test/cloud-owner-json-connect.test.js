'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {validateJsonConnect}=require('../src/cloud-owner-oauth');
const base={origin:'https://amaana-yt.onrender.com',fetchSite:'same-origin',header:'amaana-owner-connect-v1',contentType:'application/json',folder:true,key:'exampleAppKey'};
test('same-origin JSON initiation does not depend on a page nonce',()=>{
 for(const origin of [undefined,'null',base.origin])assert.equal(validateJsonConnect({...base,origin}),null);
 for(const patch of [{origin:'https://foreign.example'},{fetchSite:'cross-site'},{header:undefined},{contentType:'application/x-www-form-urlencoded'},{folder:'yes'},{key:'bad'}])assert.ok(validateJsonConnect({...base,...patch}));
});
test('actual mobile client submits JSON and navigates only to Dropbox authorization',async()=>{
 const source=fs.readFileSync(require.resolve('../public/cloud-owner-connect-v1.js'),'utf8');
 for(const target of ['https://www.dropbox.com/oauth2/authorize?state=test','https://foreign.example/oauth2/authorize']){
  const handlers={},button={disabled:true,addEventListener:(name,cb)=>handlers[name]=cb},status={textContent:''};
  const form={reportValidity:()=>true,elements:{namedItem:n=>n==='key'?{value:'exampleAppKey'}:{checked:true}},addEventListener:(name,cb)=>handlers[name]=cb};
  let destination=null,calls=0;
  vm.runInNewContext(source,{URL,Error,document:{getElementById:id=>({cloudConnect:form,cloudConnectButton:button,cloudConnectStatus:status}[id])},window:{location:{assign:url=>destination=url}},fetch:async(url,opts)=>{
   calls++;assert.equal(url,'/api/cloud-originals/connect');assert.equal(opts.credentials,'same-origin');assert.equal(opts.headers['X-Amaana-Cloud-Connect'],'amaana-owner-connect-v1');assert.deepEqual(JSON.parse(opts.body),{key:'exampleAppKey',folder:true});return {ok:true,status:200,json:async()=>({authorizationUrl:target})};
  }});
  await handlers.click({preventDefault(){}});
  assert.equal(calls,1);assert.equal(destination,target.startsWith('https://www.dropbox.com/')?target:null);
 }
});
