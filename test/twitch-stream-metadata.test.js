'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createStreamMetadataAutopilot,planStreamMetadata}=require('../src/twitch-stream-metadata');
function snapshot(){return {channel:{broadcaster_id:'7',title:'Live',game_id:'12',game_name:'Example Game',tags:[]},stream:{id:'123',user_id:'7',title:'Live',game_id:'12',game_name:'Example Game'}};}
test('metadata planner enriches generic titles and preserves user tags and specific titles',()=>{
 const s=snapshot();
 assert.deepEqual(planStreamMetadata(s),{title:'Example Game | Live',tags:['ExampleGame']});
 s.channel.title=s.stream.title='My custom challenge';s.channel.tags=['Existing'];
 assert.deepEqual(planStreamMetadata(s),{});
 s.channel.game_id='99';assert.deepEqual(planStreamMetadata(s),{});
 assert.deepEqual(planStreamMetadata({channel:s.channel,stream:null}),{});
});
test('metadata worker verifies saved changes, skips repeated writes, survives restart',async()=>{
 let t=1800000000000,state=null,s=snapshot(),writes=0;
 const store={getTwitchVodDiscoveryState:async()=>({ownerId:'7'}),getTwitchStreamMetadataState:async()=>state,saveTwitchStreamMetadataState:async v=>{state=structuredClone(v);}};
 const twitch={ownedStreamMetadata:async()=>structuredClone(s),updateOwnedStreamMetadata:async(owner,patch)=>{assert.equal(owner,'7');assert.equal(state.status,'write_pending');writes++;Object.assign(s.channel,patch);}};
 let w=createStreamMetadataAutopilot({store,twitch,now:()=>t,logger:{}});
 await w.run();assert.equal(state.status,'verified_updated');assert.equal(state.verifiedUpdates,1);assert.equal(writes,1);
 t+=3600000;w=createStreamMetadataAutopilot({store,twitch,now:()=>t,logger:{}});await w.run();assert.equal(state.status,'already_attempted');assert.equal(writes,1);
});
test('metadata worker rejects concurrent changes and never retries an ambiguous write',async()=>{
 for(const variant of ['race','unverified','error','offline']){
  let t=1800000000000,state=null,s=snapshot(),reads=0,writes=0;
  if(variant==='offline')s.stream=null;
  const store={getTwitchVodDiscoveryState:async()=>({ownerId:'7'}),getTwitchStreamMetadataState:async()=>state,saveTwitchStreamMetadataState:async v=>{state=structuredClone(v);}};
  const twitch={ownedStreamMetadata:async()=>{reads++;if(variant==='race'&&reads===2)s.channel.title='Owner edit';return structuredClone(s);},updateOwnedStreamMetadata:async()=>{writes++;if(variant==='error')throw Error('ambiguous timeout');}};
  const w=createStreamMetadataAutopilot({store,twitch,now:()=>t,logger:{}});
  await w.run();
  assert.equal(state.status,variant==='race'?'concurrent_change':variant==='offline'?'offline':'write_unverified');
  assert.equal(state.verifiedUpdates||0,0);
  assert.equal(writes,['unverified','error'].includes(variant)?1:0);
  if(writes){t+=7200000;await w.run();assert.equal(writes,1);}
 }
});

test('database read failure never overwrites durable write history',async()=>{
 const saved={ownerId:'7',attemptedStreamId:'123',verifiedUpdates:1};
 let writes=0,saves=0;
 const w=createStreamMetadataAutopilot({store:{getTwitchVodDiscoveryState:async()=>({ownerId:'7'}),getTwitchStreamMetadataState:async()=>{throw Error('db read failed');},saveTwitchStreamMetadataState:async()=>{saves++;}},twitch:{updateOwnedStreamMetadata:async()=>{writes++;}},logger:{}});
 await w.run();assert.equal(saves,0);assert.equal(writes,0);assert.equal(saved.attemptedStreamId,'123');
});
test('ambiguous durable reservation is not overwritten or followed by a Twitch write',async()=>{
 let state=null,saves=0,writes=0;
 const s=snapshot(),store={getTwitchVodDiscoveryState:async()=>({ownerId:'7'}),getTwitchStreamMetadataState:async()=>state,saveTwitchStreamMetadataState:async v=>{state=structuredClone(v);saves++;throw Error('db commit response lost');}};
 const w=createStreamMetadataAutopilot({store,twitch:{ownedStreamMetadata:async()=>structuredClone(s),updateOwnedStreamMetadata:async()=>{writes++;}},logger:{}});
 await w.run();assert.equal(saves,1);assert.equal(writes,0);assert.equal(state.status,'write_pending');assert.equal(state.attemptedStreamId,'123');
});
test('same-stream readback handles normalized tag case and rejects a changed stream',async()=>{
 for(const replaced of [false,true]){
  let state=null,s=snapshot();
  const store={getTwitchVodDiscoveryState:async()=>({ownerId:'7'}),getTwitchStreamMetadataState:async()=>state,saveTwitchStreamMetadataState:async v=>{state=structuredClone(v);}};
  const w=createStreamMetadataAutopilot({store,twitch:{ownedStreamMetadata:async()=>structuredClone(s),updateOwnedStreamMetadata:async(owner,patch)=>{Object.assign(s.channel,patch);s.channel.tags=s.channel.tags.map(t=>t.toLowerCase());if(replaced)s.stream.id='456';}},logger:{}});
  await w.run();assert.equal(state.status,replaced?'write_unverified':'verified_updated');assert.equal(state.verifiedUpdates,replaced?0:1);
 }
});
