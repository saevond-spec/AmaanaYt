'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
function fixture({owner='7',scopes=['channel:manage:clips','channel:manage:broadcast']}={}){
 const previous={access_token:'old-test-token',scope:['channel:manage:clips']};
 let saved=previous,calls=0;
 const source=fs.readFileSync(path.join(__dirname,'../src/twitch.js'),'utf8');
 const module={exports:{}};
 const store={saveTwitchTokens:async v=>{saved=v;calls++;},getTwitchTokens:async()=>saved};
 const context={module,exports:module.exports,require:n=>n==='./store'?store:n==='./highlight-validation'?{}:require(n),
 process:{env:{TWITCH_CLIENT_ID:'test-client',TWITCH_CLIENT_SECRET:'test-secret',BASE_URL:'https://example.test'}},
 URL,URLSearchParams,AbortSignal,Date,
 fetch:async url=>({ok:true,json:async()=>String(url).endsWith('/token')?
 {access_token:'new-test-token',refresh_token:'new-test-refresh',expires_in:3600}:
 {client_id:'test-client',user_id:owner,scopes,expires_in:3600}})};
 vm.runInNewContext(source,context);
 return {api:module.exports,previous,getSaved:()=>saved,getCalls:()=>calls};
}
test('dashboard broadcast consent is optional and never requests video deletion',()=>{
 const {api}=fixture();
 const base=new URL(api.authorizationUrl('state')).searchParams.get('scope');
 const extended=new URL(api.authorizationUrl('state',{broadcast:true})).searchParams.get('scope');
 assert.equal(base,'channel:manage:clips');
 assert.equal(extended,'channel:manage:clips channel:manage:broadcast');
 assert.equal(extended.includes('channel:manage:videos'),false);
});
test('existing connection survives wrong-account consent and incomplete grants',async()=>{
 for(const options of [{owner:'8'},{scopes:['channel:manage:clips']}]) {
   const f=fixture(options);
   await assert.rejects(()=>f.api.exchangeCode('code',{broadcast:true,expectedOwnerId:'7'}));
   assert.equal(f.getSaved(),f.previous);
   assert.equal(f.getCalls(),0);
 }
});
test('verified same-account consent preserves clips and grants broadcast scope',async()=>{
 const f=fixture();
 await f.api.exchangeCode('code',{broadcast:true,expectedOwnerId:'7'});
 assert.equal(f.getCalls(),1);
 assert.equal(f.getSaved().user_id,'7');
 assert.equal(f.getSaved().scope.join(' '),'channel:manage:clips channel:manage:broadcast');
});
