'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {newFormToken,validateForm}=require('../src/cloud-owner-oauth');
const expected=newFormToken(),now=1000000,base={folder:'yes',token:expected,expected,createdAt:now,now};
test('mobile form with missing or null Origin requires valid session-bound token',()=>{
 for(const origin of [undefined,'null','https://amaana-yt.onrender.com'])assert.equal(validateForm({...base,origin}),null);
 for(const token of [undefined,'wrong','é'.repeat(43),newFormToken()])assert.ok(validateForm({...base,origin:'null',token}));
});
test('foreign origin, missing folder confirmation and expired form fail closed',()=>{
 assert.ok(validateForm({...base,origin:'https://foreign.example'}));
 assert.ok(validateForm({...base,folder:undefined}));
 assert.ok(validateForm({...base,now:now+600001}));
 assert.ok(validateForm({...base,createdAt:now+1}));
});
