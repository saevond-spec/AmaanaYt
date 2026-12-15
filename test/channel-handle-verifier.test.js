'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {TARGET,TTL,createHandleVerifier}=require('../src/channel-handle-verifier');
test('1096 simultaneous lookups share one successful public resolution',async()=>{
 let calls=0;
 const v=createHandleVerifier({resolve:async()=>{calls++;await Promise.resolve();return [{id:TARGET}];}});
 await Promise.all(Array.from({length:1096},()=>v.verify(TARGET,'@saevond')));
 assert.equal(calls,1);
});
test('1096 evenly distributed lookups over one hour require at most 12 resolutions',async()=>{
 let now=0,calls=0;
 const v=createHandleVerifier({clock:()=>now,resolve:async()=>{calls++;return [{id:TARGET}];}});
 for(let i=0;i<1096;i++){now=Math.floor(i*3600000/1096);await v.verify(TARGET,'@saevond');}
 assert.ok(calls<=12);
});
test('foreign IDs or handles never use cached successful resolution',async()=>{
 let calls=0;
 const v=createHandleVerifier({resolve:async()=>{calls++;return [{id:TARGET}];}});
 await v.verify(TARGET,'@saevond');
 await assert.rejects(v.verify('foreign','@saevond'),{status:403});
 await assert.rejects(v.verify(TARGET,'@foreign'),{status:403});
 assert.equal(calls,1);
});
test('expired, ambiguous or mismatched public results are rejected and not cached',async()=>{
 let now=0,calls=0,items=[{id:TARGET}];
 const v=createHandleVerifier({clock:()=>now,resolve:async()=>{calls++;return items;}});
 await v.verify(TARGET,'saevond');
 now=TTL;items=[{id:TARGET},{id:'other'}];
 await assert.rejects(v.verify(TARGET,'saevond'),{status:403});
 items=[{id:'other'}];await assert.rejects(v.verify(TARGET,'saevond'),{status:403});
 items=[{id:TARGET}];await v.verify(TARGET,'saevond');assert.equal(calls,4);
});
test('quota and permission failures propagate and do not poison the next request',async()=>{
 let calls=0;
 const error=Object.assign(Error('quota hold'),{code:'YOUTUBE_DATA_API_QUOTA_PAUSED'});
 const v=createHandleVerifier({resolve:async()=>{if(++calls===1)throw error;return [{id:TARGET}];}});
 await assert.rejects(v.verify(TARGET,'@saevond'),e=>e===error);
 await v.verify(TARGET,'@saevond');assert.equal(calls,2);
});
