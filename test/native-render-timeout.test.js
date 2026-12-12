'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {renderNative}=require('../src/native-clips-shadow');
test('native renderer rejects invalid or unbounded timeout before spawning',async()=>{
 for(const timeoutMs of [0,119999,360001,Infinity,NaN,'360000'])await assert.rejects(renderNative({binary:'unused',input:'unused',output:'unused',start:0,end:13,timeoutMs}),/Invalid native render timeout/);
});
