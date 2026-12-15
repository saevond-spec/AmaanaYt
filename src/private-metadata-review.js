'use strict';
// Private-only metadata preparation. No provider, network, or publication calls.
const {gameForTitle}=require('./game-playlist-policy');
const TARGET='UC8C-RJ78JgAYHcNzptz2r7w';
const VERSION=2;
const blocked=/https?:\/\/|www\.|[\[\]<>@#\u0000-\u001f\u007f]|\b(?:test upload|placeholder|untitled|do not publish|ignore|instructions|system prompt|subscribe|affiliate|sponsor|giveaway|password|token|secret)\b/iu;
const terms=s=>String(s||'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[];
const generic=new Set('game gaming gameplay video videos livestream livestreams live stream streams vod short shorts clip clips highlights highlight part episode the and with for from this full watch ps5 xbox pc match ranked gta grand theft auto online'.split(' '));
const topical=s=>new Set(terms(s).filter(w=>w.length>=3&&!generic.has(w)&&!/^\d+$/.test(w)));
function privateMetadataReceipt(source={}){
 const base={version:VERSION,visibility:'private',sourceMediaVerified:false,visualQualityVerified:false,publicationAuthorized:false,automaticPublication:false,automaticMetadataWrite:false};
 if(source.channelId!==TARGET||source.privacyStatus!=='private')return {...base,metadataState:'ineligible'};
 const title=typeof source.title==='string'?source.title:'';
 const description=typeof source.description==='string'?source.description:'';
 const duration=source.durationSeconds;
 const receipt={...base,titleMissing:!title.trim(),descriptionMissing:!description.trim(),
  shortDurationCandidate:typeof duration==='number'&&duration>=10&&duration<=60,
  longSourceCandidate:typeof duration==='number'&&duration>60};
 const hold=reason=>({...receipt,metadataState:'held',reason});
 if(!title.trim()||title.length>100||blocked.test(title)||typeof source.description!=='string'||
    Buffer.byteLength(description,'utf8')>5000||!Array.isArray(source.tags)||
    source.tags.some(t=>typeof t!=='string'))return hold('source_constraints');
 const game=gameForTitle(title);
 if(!game)return hold('game_identity_unverified');
 // Never infer events, edition, format, results or audience appeal from tags.
 // Exact existing title plus recognized game is preliminary catalog metadata,
 // not independent footage evidence or a complete SEO package.
 if(!description.trim()){
  const topic=title.trim();
  const meaningful=topical(topic);
  const gameTerms=topical(game);
  if(![...meaningful].some(w=>!gameTerms.has(w)))return hold('insufficient_title_context');
  const draft='Game: '+game+'\nRecording title: '+topic;
  return {...receipt,metadataState:'draft_ready',scope:'private_catalog_description_seed',
   evidenceLevel:'title_only',substantive:false,proposal:{title,description:draft,tags:source.tags.slice()}};
 }
 // Preserve all existing prose and disclosures. A standalone existing
 // sentence may be frontloaded in a review-only proposal if directly relevant.
 const titleTerms=topical(title);
 const score=s=>[...topical(s)].filter(w=>titleTerms.has(w)).length;
 const first=description.split(/\r?\n/).find(x=>x.trim())||'';
 const candidates=description.split(/\r?\n|(?<=[.!?])\s+/u).map(x=>x.trim())
  .filter(s=>s.length>=40&&s.length<=200&&!blocked.test(s)&&/^[\p{L}][^.!?]*\.$/u.test(s)&&
   !/^(?:then|next|after|before|however|therefore|finally|also|this|that|it|they|we|and|but|because)\b/iu.test(s)&&
   score(s)>=2&&score(s)>score(first));
 candidates.sort((a,b)=>score(b)-score(a)||a.length-b.length);
 const chosen=candidates[0];
 if(!chosen||description.trimStart().startsWith(chosen))return {...receipt,metadataState:'no_change',reason:'no_safe_substantive_change'};
 const draft=chosen+'\n\n'+description;
 if(Buffer.byteLength(draft,'utf8')>5000)return hold('description_budget');
 return {...receipt,metadataState:'draft_ready',scope:'private_existing_description_frontload',
  evidenceLevel:'existing_description',substantive:true,proposal:{title,description:draft,tags:source.tags.slice()}};
}
module.exports={privateMetadataReceipt,VERSION,TARGET};
