'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {signForm,validateSignedForm}=require('../src/cloud-owner-oauth');
const sessionId='synthetic-session-a',secret='synthetic-secret-at-least-16',now=1000000;
const base={sessionId,secret,now,folder:'yes'};
test('multiple fresh forms remain valid across concurrent GETs and session writes',()=>{
 const first=signForm(base),second=signForm({...base,now:now+1});
 assert.notEqual(first,second);
 for(const token of [first,second])for(const origin of [undefined,'null','https://amaana-yt.onrender.com'])assert.equal(validateSignedForm({...base,now:now+2,token,origin}),null);
});
test('reject tampering, different session, missing consent, expired or foreign form',()=>{
 const token=signForm(base);
 for(const patch of [{token:token.slice(0,-1)+'!'},{sessionId:'other-session'},{secret:'other-secret-at-least-16'},{folder:undefined},{now:now+1200001},{now:now-1},{origin:'https://foreign.invalid'},{token:undefined}]){
  assert.ok(validateSignedForm({...base,token,...patch}));
 }
});
