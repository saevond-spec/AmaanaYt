'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {parseShort,prepare}=require('../src/quick-remix');
const id='AbCdEf123_-';
test('accepts owned-video link formats and rejects foreign origins or paths',()=>{
 for(const value of [id,'https://youtube.com/shorts/'+id+'?si=example','https://www.youtube.com/watch?v='+id,'https://youtu.be/'+id])assert.equal(parseShort(value),id);
 for(const value of ['https://youtube.com.evil.test/shorts/'+id,'https://youtube.com@evil.test/shorts/'+id,'http://youtube.com/shorts/'+id,'https://youtube.com:8443/shorts/'+id,'https://youtube.com/shorts/../'+id,'https://youtube.com/shorts/'+id+'/other',null])assert.equal(parseShort(value),null);
});
test('resource guard stops all provider work',async()=>{
 await assert.rejects(prepare({id,mode:'full',canRender:()=>false,fetcher:()=>assert.fail('network called')}),{quickRemixStatus:409});
});
test('missing original does not spend YouTube quota',async()=>{
 let calls=0;
 await assert.rejects(prepare({id,mode:'full',canRender:()=>true,env:{},store:{getCloudOwnerGrant:async()=>({appFolderConfirmed:true,key:'dedicated_key',refresh:'test'})},fetcher:async(url,options)=>{
  calls++;
  if(calls===1)return {ok:true,json:async()=>({access_token:'test'})};
  assert.equal(url,'https://api.dropboxapi.com/2/files/get_metadata');
  assert.equal(JSON.parse(options.body).path,'/Originals/'+id+'.mp4');
  return {ok:false,status:409};
 },checkOwner:()=>assert.fail('YouTube called')}),{quickRemixStatus:404});
 assert.equal(calls,2);
});
test('invalid input is rejected before provider work',async()=>{
 await assert.rejects(prepare({id:'../invalid',mode:'full',canRender:()=>assert.fail('resource checked')}),{quickRemixStatus:400});
});
