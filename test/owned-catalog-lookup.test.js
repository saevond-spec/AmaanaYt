'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createOwnedCatalogLookup,CHANNEL}=require('../src/owned-catalog-lookup');
const rows=[{id:CHANNEL,contentDetails:{relatedPlaylists:{uploads:'UU'+CHANNEL.slice(2)}}}];
test('read-only catalog lookup coalesces 100 concurrent reads and expires after 60 seconds',async()=>{
 let at=1000,calls=0;
 const lookup=createOwnedCatalogLookup({now:()=>at});
 const creds={refresh_token:'test-refresh',access_token:'test-access'};
 const load=async()=>{calls++;return rows;};
 const result=await Promise.all(Array.from({length:100},()=>lookup(creds,load)));
 assert.equal(calls,1);assert.equal(result[0].id,CHANNEL);
 result[0].id='changed';assert.equal((await lookup(creds,load)).id,CHANNEL);
 at+=59999;await lookup(creds,load);assert.equal(calls,1);
 at+=1;await lookup(creds,load);assert.equal(calls,2);
 await lookup({...creds,access_token:'rotated'},load);assert.equal(calls,3);
});
test('catalog cache fails closed for missing credentials, foreign identity, ambiguous channels and failed requests',async()=>{
 const lookup=createOwnedCatalogLookup(),creds={refresh_token:'test'};
 let calls=0;
 await assert.rejects(lookup({},async()=>{calls++;return rows;}),/not connected/);
 assert.equal(calls,0);
 await assert.rejects(lookup(creds,async()=>[{...rows[0],id:'foreign'}]),/identity not verified/);
 await assert.rejects(lookup(creds,async()=>[...rows,...rows]),/identity not verified/);
 await assert.rejects(lookup(creds,async()=>{throw Error('quota');}),/quota/);
 assert.equal((await lookup(creds,async()=>rows)).id,CHANNEL);
 await assert.rejects(lookup({refresh_token:'other'},async()=>[]),/identity not verified/);
});
test('synthetic 60-second catalog scan with 40 pages and stable credentials needs one lookup, not 40',async()=>{
 let calls=0,at=0;
 const lookup=createOwnedCatalogLookup({now:()=>at});
 for(let i=0;i<40;i++){at=i*1000;await lookup({refresh_token:'test'},async()=>{calls++;return rows;});}
 assert.equal(calls,1);
});
