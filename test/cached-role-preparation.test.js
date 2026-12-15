'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {prepare,runCachedPreparation,CHANNEL}=require('../src/cached-role-preparation');
const row=(id,title,extra={})=>({videoId:id,channelId:CHANNEL,privacyStatus:'public',title,defaultLanguage:'en',descriptionEmpty:true,jaLocalization:'not_returned',playlistAssigned:false,...extra});
const caption=(extra={})=>({videoId:'abcdefghijk',channelId:CHANNEL,privacyStatus:'public',targetLanguage:'ja',srt:'1\n00:00:01,000 --> 00:00:03,000\nこんにちは',cueCount:1,timingVerified:true,...extra});
test('local plans are source constrained and do not claim publication',()=>{
 const plan=prepare([row('abcdefghijk','GTA 6'),row('abcdefghij2','ARC Raiders funny moments',{descriptionEmpty:false}),row('abcdefghij3','Fortnite and Minecraft'),row('abcdefghij4','Fortnite',{jaLocalization:'present',playlistAssigned:true})],[caption()],{japaneseEnabled:true,playlistEnabled:true,now:Date.parse('2026-12-15T12:00:00Z')});
 assert.equal(plan.grove.length,2);assert.equal(plan.sakura.length,2);assert.equal(plan.sakura.filter(x=>x.draft).length,1);
 assert.equal(plan.sakura.find(x=>x.game==='GTA 6').draft.title,'グランド・セフト・オートVI');
 assert.equal(plan.hana[0].state,'cached_structure_verified');assert.equal(plan.hana[0].semanticQuality,'unverified');assert.equal(plan.additionalYouTubeApiCalls,0);assert.equal(plan.automaticPublication,false);
});
test('invalid captions and missing language evidence do not produce verified drafts',()=>{
 const p=prepare([row('abcdefghijk','Fortnite',{jaLocalization:'unknown'})],[caption({srt:'invalid'})],{japaneseEnabled:true,playlistEnabled:false});
 assert.equal(p.grove.length,0);assert.equal(p.sakura.length,0);assert.equal(p.hana[0].state,'structural_review_required');
});
test('foreign, private and duplicate catalog evidence is rejected',()=>{
 for(const rows of [[row('abcdefghijk','GTA 6',{channelId:'wrong'})],[row('abcdefghijk','GTA 6',{privacyStatus:'private'})],[row('abcdefghijk','GTA 6'),row('abcdefghijk','Fortnite')]])assert.throws(()=>prepare(rows,[],{}));
 assert.throws(()=>prepare([],[caption({channelId:'wrong'})],{}));
});
test('1000 cached records rotate through five bounded passes with no network client',async()=>{
 let prior=null,clock=Date.parse('2026-12-15T12:00:00Z'),saved=0;
 const rows=Array.from({length:1000},(_,i)=>row('v'+String(i).padStart(10,'0'),'Fortnite'));
 const store={getCachedRolePreparation:async()=>prior,getJapaneseLocalizationAutopilotState:async()=>({enabled:true}),listCachedRolePreparation:async(channel,cursor)=>{assert.equal(channel,CHANNEL);return {rows:rows.filter(r=>r.videoId>cursor).slice(0,200),captions:[]};},saveCachedRolePreparation:async r=>{prior=r;saved++;}};
 const visited=new Set();
 for(let i=0;i<5;i++){
  const r=await runCachedPreparation({store,env:{},now:clock});assert.equal(r.catalogInspected,200);assert.equal(r.titleDrafts,200);assert.equal(r.additionalYouTubeApiCalls,0);
  for(const x of prior.grove){assert.equal(visited.has(x.videoId),false);visited.add(x.videoId);}
  assert.equal((await runCachedPreparation({store,env:{},now:clock})).state,'not_due');clock+=30*60000;
 }
 assert.equal(visited.size,1000);assert.equal(saved,5);
});
