'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {TARGET}=require('../src/private-metadata-review');
const {plan,runPrivateSeo,journal}=require('../src/private-seo');
const id='abcdefghijk';
const source={channelId:TARGET,privacyStatus:'private',title:'Apex Legends rooftop rescue',description:'',tags:['existing']};
function fake(){
 const rows=new Map();
 const video={id,etag:'v1',status:{privacyStatus:'private',uploadStatus:'processed'},
  snippet:{channelId:TARGET,categoryId:'20',defaultAudioLanguage:'ja',defaultLanguage:'en',
   title:source.title,description:'',tags:['existing'],liveBroadcastContent:'none'}};
 const writes=[];
 const input={enabled:true,delay:async()=>{},admit:()=>true,store:{getSeoSyncState:async()=>({channelId:TARGET})},
  book:{list:async()=>[{id,source,prior:rows.get(id)}],
   skip:async(k,reason)=>rows.set(k,{state:'skipped',reason}),
   claim:async(k,expected)=>{if(rows.has(k))return false;rows.set(k,{state:'pending',expected});return true;},
   finish:async(k,expected,state)=>{assert.equal(rows.get(k).expected,expected);rows.set(k,{state,expected});}},
  youtube:{canApprove:async()=>true,ownedChannel:async()=>({id:TARGET}),getVideo:async()=>structuredClone(video),
   updateVideoSeo:async(k,v,edit)=>{
    assert.equal(k,id);assert.equal(v.etag,'v1');
    assert.deepEqual(Object.keys(edit).sort(),['description','tags','title']);
    writes.push(edit);Object.assign(video.snippet,edit);
   }}};
 return {input,writes,rows,video};
}
test('local plans use specific supported facts and never publish a title seed',()=>{
 assert.deepEqual(plan(source),{title:source.title,description:'A rooftop rescue in Apex Legends.',tags:['existing','Apex Legends','rooftop rescue']});
 for(const title of ['2026-12-27','GTA 5 vs GTA 6','test GTA 6','GTA 6 #giveaway','untitled Apex Legends'])assert.equal(plan({...source,title}),null);
 for(const privacyStatus of ['unlisted','public',null])assert.equal(plan({...source,privacyStatus}),null);
 assert.equal(plan({...source,channelId:'other'}),null);
 assert.equal(plan({...source,defaultLanguage:'ja'}).description,'');
 assert.equal(plan({...source,title:'GTA VI downtown'}).description,'');
 assert.equal(plan({...source,description:'Keep this exact copy.'}).description,'Keep this exact copy.');
 assert.equal(plan({...source,...plan(source)}),null);
 assert.equal(plan({...source,tags:['x'.repeat(501)]}),null);
});
test('one verified private edit, no replay, no publication',async()=>{
 const {input,writes,video}=fake();
 const result=await runPrivateSeo(input);
 assert.equal(result.verified,1);assert.equal(result.attempted,1);assert.equal(result.publication,false);
 assert.equal(video.status.privacyStatus,'private');assert.equal(video.snippet.defaultAudioLanguage,'ja');
 await runPrivateSeo(input);assert.equal(writes.length,1);
});
test('fail closed before any write for missing ownership, pause, permissions, stale data, live or scheduled uploads',async()=>{
 for (const mutate of [
  f=>f.input.enabled=false,f=>f.input.admit=()=>false,f=>f.input.youtube.canApprove=async()=>false,
  f=>f.input.youtube.ownedChannel=async()=>({id:'other'}),f=>f.input.store.getSeoSyncState=async()=>({channelId:TARGET,enabled:false}),
  f=>f.video.id='other',f=>f.video.snippet.channelId='other',f=>f.video.status.privacyStatus='public',
  f=>f.video.status.privacyStatus='unlisted',f=>f.video.status.publishAt='2030-01-01',f=>f.video.snippet.liveBroadcastContent='live',
  f=>delete f.video.etag,f=>delete f.video.snippet.defaultAudioLanguage,f=>f.video.status.uploadStatus='uploaded',
  f=>f.video.snippet.title='changed',f=>f.video.snippet.description='changed',f=>f.video.snippet.tags.push('changed')
 ]) {const f=fake();mutate(f);const r=await runPrivateSeo(f.input);assert.equal(f.writes.length,0);assert.equal(r.verified,0);}
});
test('bad authorization fails before a claim',async()=>{
 const f=fake();f.input.youtube.ownedChannel=async()=>{throw Error('invalid_grant');};
 assert.equal((await runPrivateSeo(f.input)).state,'reconnect_required');assert.equal(f.rows.size,0);
});
test('uncertain response reconciles by readback, no second update',async()=>{
 const f=fake(),save=f.input.youtube.updateVideoSeo;
 f.input.youtube.updateVideoSeo=async(...a)=>{await save(...a);throw Error('timeout');};
 assert.equal((await runPrivateSeo(f.input)).state,'await_readback');
 assert.equal((await runPrivateSeo(f.input)).verified,1);
 assert.equal(f.writes.length,1);
});
test('readback must match metadata, language and privacy',async()=>{
 for(const mutate of [v=>v.status.privacyStatus='unlisted',v=>v.snippet.defaultLanguage='fr',v=>v.snippet.tags=[],v=>v.snippet.description='different']){
  const f=fake(),save=f.input.youtube.updateVideoSeo;
  f.input.youtube.updateVideoSeo=async(...a)=>{await save(...a);mutate(f.video);};
  const r=await runPrivateSeo(f.input);assert.equal(r.state,'review_required');assert.equal(r.verified,0);
 }
});
test('claims prevent concurrent updates',async()=>{
 const f=fake();await Promise.all([runPrivateSeo(f.input),runPrivateSeo(f.input)]);
 assert.equal(f.writes.length,1);
});
test('journal selects reviewed private rows, writes its own state only',async()=>{
 const calls=[];const j=journal({query:async(sql,args)=>{calls.push({sql,args});return {rowCount:1,rows:[]};}});
 await j.list();await j.claim(id,'expected');await j.finish(id,'expected','verified');
 assert.match(calls[0].sql,/privacyStatus'='private'/);assert.equal(calls[0].args[0],TARGET);
 assert.match(calls[1].sql,/WHERE amaana_state.value->>'state' IN \('source_changed_or_ineligible','skipped'\)/);
 assert.match(calls[2].sql,/UPDATE amaana_state/);
 assert.equal(calls[1].args[0],calls[2].args[0]);
});
test('a stale item cannot starve the next eligible private video',async()=>{
 const f=fake();
 f.input.book.list=async()=>[{id:'staleAAAAAA',source},{id,source},{id:'otherAAAAAA',source}];
 const read=f.input.youtube.getVideo;
 f.input.youtube.getVideo=async k=>k===id?read():null;
 const r=await runPrivateSeo(f.input);
 assert.equal(r.skipped.identity_visibility_or_availability,1);
 assert.equal(r.verified,1);assert.equal(f.writes.length,1);
});
test('lookahead stops at eight, counts reasons, and never forces an audio default',async()=>{
 const f=fake();
 f.input.book.list=async()=>Array.from({length:20},(_,i)=>({id:String(i).padStart(11,'0'),source}));
 delete f.video.snippet.defaultAudioLanguage;
 f.input.youtube.getVideo=async k=>({...f.video,id:k});
 const r=await runPrivateSeo(f.input);
 assert.equal(r.skipped.audio_language_unset,8);assert.equal(r.requests,9);
 assert.equal(r.attempted,0);assert.equal(r.state,'held_for_review');
});
test('language exception requires a closed owner review window and unchanged historical audio skips',async()=>{
 const {approvalWindow}=require('../src/private-seo');
 const now=Date.parse('2027-01-03T00:00:00Z');
 for(const w of [undefined,'','no','start,end','2027-01-02,2027-01-01','2027-01-02,2027-01-03','2027-01-01,2027-01-02'])assert.equal(approvalWindow(w,now),null);
 const win=approvalWindow('2027-01-01T00:00:00Z,2027-01-01T00:06:00Z',now);
 assert.equal(win.length,2);
 const j=journal({query:async(sql,args)=>{
  assert.deepEqual(args.slice(2,4),win);
  for(const gate of ["value->>'reason'='audio_language_unset'",'a.fp=r.fingerprint','a.cohort_size<=16','r.reviewed_at < $3','updated_at BETWEEN'])assert.ok(sql.includes(gate));
  return {rows:[]};
 }},win);await j.list();
});
test('approved cohort only fills missing audio, verifies each save and stops before unrelated IDs',async()=>{
 const f=fake();
 const ids=['record00001','record00002','record00003'];
 const videos=ids.map((id,i)=>({...structuredClone(f.video),id}));
 delete videos[0].snippet.defaultAudioLanguage;
 f.input.book.list=async()=>ids.map((id,i)=>({id,source,englishApproved:i<2}));
 f.input.youtube.getVideo=async k=>structuredClone(videos[ids.indexOf(k)]);
 const langs=[];
 f.input.youtube.updateVideoSeo=async(k,video,edit)=>{
  langs.push(video.snippet.defaultAudioLanguage);
  Object.assign(videos[ids.indexOf(k)].snippet,edit,{defaultAudioLanguage:video.snippet.defaultAudioLanguage});
 };
 const r=await runPrivateSeo(f.input);
 assert.deepEqual(langs,['en-US','ja']);assert.equal(r.verified,2);assert.equal(r.englishDefaultsVerified,1);assert.equal(r.descriptionsFilled,2);assert.equal(r.tagUpdatesVerified,2);
});
test('a readback mismatch stops an approved batch immediately',async()=>{
 const f=fake();delete f.video.snippet.defaultAudioLanguage;
 f.input.book.list=async()=>[id,'otherAAAAAA'].map(id=>({id,source,englishApproved:true}));
 const r=await runPrivateSeo(f.input);assert.equal(r.verified,0);assert.equal(r.state,'review_required');assert.equal(r.requests,5);assert.deepEqual(r.differences,['defaultAudioLanguage']);
});
test('delayed provider visibility retries a read only',async()=>{
 const f=fake(),original=structuredClone(f.video),read=f.input.youtube.getVideo;
 let reads=0;
 f.input.youtube.getVideo=async()=>++reads===2?original:read();
 const r=await runPrivateSeo(f.input);
 assert.equal(r.verified,1);assert.equal(reads,3);assert.equal(f.writes.length,1);
});
test('recheck prior mismatch without repeating the write or leaking metadata',async()=>{
 const f=fake(),save=f.input.youtube.updateVideoSeo;
 f.input.youtube.updateVideoSeo=async(...args)=>{await save(...args);f.video.snippet.tags=[];};
 const a=await runPrivateSeo(f.input);
 assert.equal(a.privateConfirmed,true);assert.deepEqual(a.differences,['tags']);
 const b=await runPrivateSeo(f.input);
 assert.equal(b.verified,0);assert.deepEqual(b.differences,['tags']);assert.equal(b.attempted,0);
 assert.equal(JSON.stringify(b).includes(source.title),false);
 f.video.snippet.tags=plan(source).tags;
 const c=await runPrivateSeo(f.input);
 assert.equal(c.reconciled,1);assert.equal(c.verified,1);assert.equal(f.writes.length,1);
});
test('reordered tags are equivalent, missing or extra values require review',async()=>{
 for(const mode of ['reorder','missing','extra','duplicate']){
  const f=fake(),save=f.input.youtube.updateVideoSeo;
  f.input.youtube.updateVideoSeo=async(...args)=>{
    await save(...args);
    const tags=f.video.snippet.tags=[...f.video.snippet.tags];
    if(mode==='reorder')tags.reverse();
    if(mode==='missing')tags.pop();
    if(mode==='extra')tags.push('different');
    if(mode==='duplicate')tags.push(tags[0]);
  };
  const r=await runPrivateSeo(f.input);
  assert.equal(r.verified,Number(mode==='reorder'));
  if(mode!=='reorder')assert.equal(r.tagDifference.originalIntact,true);
 }
});
test('catalog refresh after write can verify reordered additions only with the prior digest',async()=>{
 const f=fake(),save=f.input.youtube.updateVideoSeo;
 f.input.youtube.updateVideoSeo=async(...a)=>{await save(...a);throw Error('timeout');};
 await runPrivateSeo(f.input);
 const tags=[...f.video.snippet.tags].reverse();
 f.video.snippet.tags=tags;
 const refreshed={...source,...f.video.snippet};
 f.input.book.list=async()=>[{id,source:refreshed,prior:f.rows.get(id)}];
 const r=await runPrivateSeo(f.input);
 assert.equal(r.reconciled,1);assert.equal(r.reordered,1);assert.equal(f.writes.length,1);
});
test('only the eight unchanged historical rows with the original seven approvals and prior receipt are remembered',async()=>{
 for(const changed of [false,true]){
  const f=fake(),seen=[];
  f.input.book.remember=async rows=>seen.push(...rows);
  f.input.book.list=async()=>Array.from({length:16},(_,i)=>({id:String(i).padStart(11,'0'),source,
   prior:i===0?{state:'review_required',expected:'unknown'}:null,englishApproved:i>=1&&i<=7,historical:i>=8&&!(changed&&i===15)}));
  await runPrivateSeo(f.input);
  assert.equal(seen.length,changed?0:8);assert.equal(f.writes.length,0);
 }
});
test('verify delayed tag additions by GET only, never count unchanged tags or edit twice',async()=>{
 for(const eventual of ['match','absent','extra','unlisted']){
  const f=fake(),save=f.input.youtube.updateVideoSeo;
  let wanted;
  f.input.book.list=async()=>[{id,source,englishApproved:true,prior:f.rows.get(id)}];
  f.input.youtube.updateVideoSeo=async(...args)=>{
   await save(...args);wanted=f.video.snippet.tags;f.video.snippet.tags=[...source.tags];
  };
  f.input.delay=async ms=>{
   if(ms<30000)return;
   if(eventual==='match')f.video.snippet.tags=[...wanted].reverse();
   if(eventual==='extra')f.video.snippet.tags=[...wanted,'unexpected'];
   if(eventual==='unlisted')f.video.status.privacyStatus='unlisted';
  };
  const r=await runPrivateSeo(f.input);
  assert.equal(r.verified,Number(eventual==='match'));
  assert.equal(r.awaitingTags,Number(eventual!=='match'));
  await runPrivateSeo(f.input);assert.equal(f.writes.length,1);
 }
});
test('original tag loss blocks every further edit even in an approved group',async()=>{
 const f=fake(),save=f.input.youtube.updateVideoSeo;
 f.input.book.list=async()=>[id,'otherAAAAAA'].map(id=>({id,source,englishApproved:true}));
 f.input.youtube.updateVideoSeo=async(...a)=>{await save(...a);f.video.snippet.tags=[];};
 const r=await runPrivateSeo(f.input);
 assert.equal(r.state,'review_required');assert.equal(r.attempted,1);assert.equal(r.verified,0);
});
