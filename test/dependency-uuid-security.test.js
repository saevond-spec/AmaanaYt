'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createRequire}=require('node:module');
test('Google API dependency paths resolve patched UUID and retain CommonJS compatibility',()=>{
  for(const parent of ['gaxios','googleapis-common']){
    const local=createRequire(require.resolve(parent));
    const uuid=local('uuid');
    assert.equal(local('uuid/package.json').version,'11.1.1');
    for(let n=0;n<100;n++)assert.equal(uuid.validate(uuid.v4()),true);
    const ns=uuid.DNS||uuid.v5.DNS;
    for(const offset of [-1,1,8,16,100]){
      assert.throws(()=>uuid.v5('test',ns,new Uint8Array(16),offset),RangeError);
      assert.throws(()=>uuid.v3('test',ns,new Uint8Array(16),offset),RangeError);
    }
    const buffer=new Uint8Array(16);
    uuid.v5('test',ns,buffer,0);
    assert.equal(uuid.validate(uuid.stringify(buffer)),true);
  }
  const {google}=require('googleapis');
  assert.equal(typeof google.youtube({version:'v3'}).videos.list,'function');
  assert.equal(typeof google.youtube({version:'v3'}).liveBroadcasts.update,'function');
  assert.equal(typeof google.youtubeAnalytics({version:'v2'}).reports.query,'function');
});
