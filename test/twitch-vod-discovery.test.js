'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createTwitchVodDiscovery}=require('../src/twitch-vod-discovery');
test('Twitch VOD discovery is read-only, bounded, deduplicated and measures genuine view velocity',async()=>{
 let t=1800000000000,state=null,calls=0,views=20;
 const item={id:'123',user_id:'7',type:'archive',viewable:'public',title:'  GTA 6   stream ',description:' Original text  ',language:'en',created_at:new Date(t-48*3600000).toISOString(),view_count:views};
 const store={getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{state=s;}};
 const twitch={isConnected:async()=>true,listRecentArchivedVods:async options=>{calls++;assert.deepEqual(options,{first:100,maxPages:2});const row={...item,view_count:views};return [row,row,{...row,id:'124',viewable:'private'},{...row,id:'125',type:'highlight'},{...row,id:'126',view_count:-1}];}};
 const w=createTwitchVodDiscovery({store,twitch,now:()=>t,logger:{}});
 await w.run();let s=await w.status();assert.equal(s.discovered,1);assert.equal(s.draftsReady,1);assert.equal(s.automaticWrites,false);
 assert.equal(s.items[0].recentViewsPerHour,null);assert.equal(s.items[0].viewsPerDay,10);
 assert.deepEqual(s.items[0].proposedChanges,{title:'GTA 6 stream',description:'Original text'});
 await w.run();assert.equal(calls,1);
 t+=3600000;views=24;await w.run();s=await w.status();assert.equal(s.items[0].recentViewsPerHour,4);assert.equal(s.measuredVelocity,1);
 assert.equal(s.items[0].metadataApplied,false);assert.equal(s.items[0].marketVerified,false);
});
test('Twitch VOD scan fails closed on account changes',async()=>{
 const t=1800000000000,state={ownerId:'7',nextAt:0};let saves=0;
 const w=createTwitchVodDiscovery({store:{getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async()=>{saves++;}},twitch:{isConnected:async()=>true,listRecentArchivedVods:async()=>[{user_id:'8'}]},now:()=>t});
 await assert.rejects(()=>w.run(),/owner mismatch/);assert.equal(saves,0);
});
