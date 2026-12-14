'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {optimizeTitle}=require('../src/constrained-title-optimizer');
const {recentSeoDraft}=require('../src/recent-seo-draft');
const source={privacyStatus:'public',title:'Ranked Gameplay | Fortnite Battle Royale',description:'Fortnite Battle Royale ranked gameplay from the original recording.',tags:['Fortnite Battle Royale']};
test('exact tag and description corroboration frontloads the unique strongest whole title segment',()=>{
 const r=optimizeTitle(source);assert.equal(r.title,'Fortnite Battle Royale | Ranked Gameplay');assert.ok(r.candidateScore>r.baselineScore);assert.equal(r.footageVerified,false);assert.equal(r.marketVerified,false);
 const integrated=recentSeoDraft(source,{});assert.equal(integrated.substantive,true);assert.equal(integrated.proposal.title,r.title);assert.equal(integrated.automaticPublication,false);
});
test('ambiguous, sequential, private, speculative or weakly evidenced titles do not change',()=>{
 for(const s of [
 {...source,privacyStatus:'private'},{...source,tags:[]},{...source,description:''},
 {...source,title:'Episode 2 | Fortnite Battle Royale | Replay'},
 {...source,title:'Did I win? | Fortnite Battle Royale'},
 {...source,title:'Fortnite Battle Royale | Ranked Gameplay'},
 {...source,title:'Arc Raiders | Fortnite Battle Royale',tags:['Arc Raiders','Fortnite Battle Royale'],description:'Arc Raiders and Fortnite Battle Royale'}
 ])assert.equal(optimizeTitle(s),null);
});
test('1,498 synthetic candidates distinguish legitimate title gains from unsafe or unsupported changes',()=>{
 let changed=0,unchanged=0;
 for(let i=0;i<1498;i++){
 const s=i<500?source:{...source,tags:[]};
 const r=optimizeTitle(s);
 if(r){changed++;assert.ok(r.candidateScore>r.baselineScore);assert.equal(r.title.split(' | ').sort().join('|'),s.title.split(' | ').sort().join('|'));}
 else unchanged++;
 }
 assert.equal(changed,500);assert.equal(unchanged,998);
});

test('standalone numbered episode label moves behind corroborated topic with numbering intact',()=>{
 const s={...source,title:'Part 20/25 | Fortnite Battle Royale'};
 const r=optimizeTitle(s);
 assert.equal(r.title,'Fortnite Battle Royale | Part 20/25');
 assert.equal(r.objective,'corroborated_episode_frontloading');
 assert.equal(optimizeTitle({...s,tags:[]}),null);
 assert.equal(optimizeTitle({...s,title:'Before Part 20 | Fortnite Battle Royale'}),null);
 assert.equal(optimizeTitle({...s,title:'Fortnite Battle Royale | Part 20/25'}),null);
 assert.equal(optimizeTitle({...s,title:'Part 20 | Fortnite Battle Royale Episode 3'}),null);
});
