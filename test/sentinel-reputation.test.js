const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createSentinel,extract}=require('../src/sentinel-reputation');
const NOW=Date.parse('2026-12-15T08:00:00Z');
const post=(text,uri='at://did:plc:publicexample/app.bsky.feed.post/abc')=>({uri,record:{text,createdAt:new Date(NOW).toISOString()},author:{handle:'not-stored'}});
test('only recent exact gaming creator mentions qualify and raw authors are not retained',()=>{
 const r=extract('bluesky',{posts:[post('Great ARC Raiders gameplay @saevond'),post('saevond123 gaming'),post('Saevond is a restaurant')]},NOW);
 assert.equal(r.length,1);assert.equal(r[0].signal,'positive_signal');
 assert.equal(r[0].confidence,'unverified_keyword_signal');
 assert.ok(!JSON.stringify(r).includes('not-stored'));
 assert.ok(!JSON.stringify(r).includes('Great ARC Raiders'));
});
test('allegation remains an unverified review signal',()=>{
 const r=extract('bluesky',{posts:[post('Possible fake account of YouTube creator @saevond')]},NOW);
 assert.equal(r[0].signal,'identity_claim_review');assert.equal(r[0].confidence,'unverified_keyword_signal');
});
test('daily run persists new evidence, bounds requests, and deduplicates across restarts',async()=>{
 let now=NOW,day=null,report=null,calls=0;
 const store={claimSentinelDay:async d=>{if(day===d)return false;day=d;return true},getSentinelReport:async()=>report,saveSentinelReport:async r=>{report=r}};
 const fetcher=async url=>{calls++;return url.includes('bsky')?new Response(JSON.stringify({posts:[post('Great ARC Raiders gameplay @saevond')]})):new Response('',{status:403});};
 const make=()=>createSentinel({store,fetcher,clock:()=>now,logger:{}});
 const first=make();assert.equal((await first.run()).newMentions,1);assert.equal(calls,2);
 assert.equal((await make().run()).state,'already_checked');assert.equal(calls,2);
 const status=await first.status();assert.equal(status.sources[1].state,'unavailable');assert.equal(status.sources[1].matches,null);assert.equal(status.seen,undefined);
 now+=86400001;assert.equal((await make().run()).newMentions,0);assert.equal(calls,4);
});
test('storage admission failure prevents all external requests',async()=>{
 const worker=createSentinel({store:{claimSentinelDay:async()=>{throw Error('db')}},fetcher:async()=>{assert.fail('unexpected request')},clock:()=>NOW,logger:{}});
 assert.equal((await worker.run()).state,'unavailable');
});
