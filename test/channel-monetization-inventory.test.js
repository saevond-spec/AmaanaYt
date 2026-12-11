'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createChannelMonetizationInventory } = require('../src/channel-monetization-inventory');

async function exerciseInventory(assert,create){
  const target='UC8C-RJ78JgAYHcNzptz2r7w',channel={id:target,uploads:'UU-test'},a='aaaaaaaaaaa',b='bbbbbbbbbbb',c='ccccccccccc',d='ddddddddddd';
  let state=null,t=1_800_000_000_000,fail=false,calls=0;
  const clone=x=>JSON.parse(JSON.stringify(x));
  const store={async getMonetizationInventory(){return state&&clone(state);},async saveMonetizationInventory(x){state=clone(x);}};
  const youtube={async uploadsPage(_p,token){calls++;if(fail)throw Error('temporary');return token?{ids:[c,d],nextPageToken:null}:{ids:[a,b],nextPageToken:'p2'};},async videoMetadata(ids){return ids.filter(id=>id!==d).map(id=>({id,snippet:{channelId:target},status:{privacyStatus:id===c?'private':'public'}}));}};
  const make=()=>create({store,youtube,callApi:fn=>fn(),now:()=>t});
  const broadcast={id:a,snippet:{channelId:target},status:{privacyStatus:'public'},monetizationDetails:{eligibleForAdsMonetization:true,adsMonetizationStatus:'on'}};
  let w=make();
  await assert.rejects(()=>w.step({id:'other',uploads:'x'}),/mismatch/);assert.equal(calls,0);
  await w.step(channel,[broadcast],[a]);let s=await w.status();
  assert.equal(s.monetized,1);assert.equal(s.unverified,1);assert.equal(s.coveragePercent,null);assert.equal(state.cursor,'p2');assert.equal(s.newlyMonetized,1);
  t+=300_000;w=make();await w.step(channel,[broadcast]);s=await w.status();
  assert.equal(s.inventoryComplete,true);assert.equal(s.totalDiscovered,4);assert.equal(s.nonpublic,1);assert.equal(s.visibilityUnknown,1);assert.equal(s.coveragePercent,null);
  t+=300_000;await w.step(channel,[broadcast]);assert.equal(calls,2);
  w.requestFullScan();fail=true;await assert.rejects(()=>w.step(channel,[broadcast]),/temporary/);
  assert.equal(state.cursor,null);assert.equal(state.error,'inventory_page_failed');assert.ok(state.nextAt>t);
  fail=false;t+=300_000;await w.step(channel,[broadcast]);assert.equal(state.cursor,'p2');
  t+=300_000;await w.step(channel,[]);s=await w.status();assert.equal(s.totalDiscovered,4);
  t+=86_400_001;s=await w.status();assert.equal(s.monetized,0);assert.equal(s.unverified,2);
}

test('inventory resumes, deduplicates, backs off and expires evidence',()=>exerciseInventory(assert,createChannelMonetizationInventory));
