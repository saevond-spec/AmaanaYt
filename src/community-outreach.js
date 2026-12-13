'use strict';
// Read-only promotion planner. No posting, account joining, DMs or engagement exchange.
// A draft is never evidence of authorization or a delivered message.
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
const {detectGame}=require('./seo-market');
function outreachCandidates(rows,now=Date.now()){
 if(!Array.isArray(rows)||rows.length>100)throw Error('Invalid outreach candidate batch');
 const seen=new Set(),out=[];
 for(const row of rows){
  const s=row.source||{};
  if(s.channelId!==CHANNEL||s.privacyStatus!=='public'||!/^[A-Za-z0-9_-]{11}$/.test(row.videoId||'')||seen.has(row.videoId))continue;
  const game=detectGame(s),title=String(s.title||'').replace(/[\r\n\t]+/g,' ').trim().slice(0,100);
  const published=Date.parse(s.publishedAt||'');
  if(!game||!title||!Number.isFinite(published)||published>now||now-published>30*86400000)continue;
  seen.add(row.videoId);
  out.push({videoId:row.videoId,game,title,url:'https://www.youtube.com/watch?v='+row.videoId,publishedAt:new Date(published).toISOString()});
 }
 return out.sort((a,b)=>b.publishedAt.localeCompare(a.publishedAt)||a.videoId.localeCompare(b.videoId)).slice(0,10);
}
function outreachDraft(candidate,destination,now=Date.now()){
 if(!candidate||!/^[A-Za-z0-9_-]{11}$/.test(candidate.videoId||'')||candidate.url!=='https://www.youtube.com/watch?v='+candidate.videoId||!candidate.title||!candidate.game)return null;
 // Explicit rules review and creator-post permission for this exact destination.
 if(!destination||destination.creatorLinksAllowed!==true||destination.ownerApproved!==true||destination.game!==candidate.game||typeof destination.rulesUrl!=='string'||!destination.rulesUrl.startsWith('https://'))return null;
 const reviewed=Date.parse(destination.rulesCheckedAt||'');
 if(!Number.isFinite(reviewed)||reviewed>now||now-reviewed>7*86400000)return null;
 if(!['owned_channel','designated_showcase','moderator_approved'].includes(destination.kind))return null;
 return {state:'draft_only',videoId:candidate.videoId,game:candidate.game,body:'I recorded this '+candidate.game+' gameplay: '+candidate.title+'\n'+candidate.url,publicationVerified:false};
}
module.exports={CHANNEL,outreachCandidates,outreachDraft};
