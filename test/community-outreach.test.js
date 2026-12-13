'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {CHANNEL,outreachCandidates,outreachDraft}=require('../src/community-outreach');
const now=Date.parse('2026-12-13T20:40:00Z');
const row=(overrides={})=>({videoId:'abcdefghijk',source:{channelId:CHANNEL,privacyStatus:'public',title:'GTA VI gameplay',publishedAt:new Date(now-86400000).toISOString(),...overrides}});
test('outreach candidates are recent public owned identifiable gaming videos',()=>{
 const candidate=outreachCandidates([row(),row(),row({privacyStatus:'private'}),row({channelId:'other'})],now);
 assert.equal(candidate.length,1);assert.equal(candidate[0].url,'https://www.youtube.com/watch?v=abcdefghijk');
 assert.equal(outreachCandidates([row({publishedAt:new Date(now-31*86400000).toISOString()})],now).length,0);
 assert.equal(outreachCandidates([row({title:'GTA V vs GTA VI'})],now).length,0);
});
test('only explicit fresh destination permission enables an honest draft, never posting',()=>{
 const candidate=outreachCandidates([row()],now)[0];
 for(const allowed of [true,false])for(const approved of [true,false])for(const kind of ['owned_channel','designated_showcase','moderator_approved','unsolicited_dm'])for(const age of [0,8]){
 const draft=outreachDraft(candidate,{creatorLinksAllowed:allowed,ownerApproved:approved,kind,game:candidate.game,rulesUrl:'https://example.com/rules',rulesCheckedAt:new Date(now-age*86400000).toISOString()},now);
 assert.equal(Boolean(draft),allowed&&approved&&kind!=='unsolicited_dm'&&age===0);
 if(draft){assert.equal(draft.state,'draft_only');assert.equal(draft.publicationVerified,false);}
 }
});
