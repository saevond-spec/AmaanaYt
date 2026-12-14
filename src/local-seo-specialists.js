'use strict';
// Local deterministic specialist roles. No external agents, project access,
// credentials, model calls, network requests or independent write authority.
const {activeRows}=require('./vidiq-trend-priority');
const normalize=s=>' '+String(s||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim()+' ';
function marketRank(source,now=Date.now()){
 if(source?.privacyStatus!=='public')return 0;
 const title=normalize(source.title);
 return Math.max(0,...activeRows(now).filter(r=>title.includes(' '+r.game+' ')&&
  new RegExp(' ('+r.type+') ').test(title)).map(r=>r.priority));
}
// Independent structural check, deliberately not a call to the generator.
function verifyDescriptionSwap(source,pkg,channelId){
 if(!channelId||source?.channelId!==channelId||source.privacyStatus!=='public'||
  pkg?.localDescriptionOnly!==true||pkg.titles?.search?.[0]!==source.title||
  !Array.isArray(source.tags)||JSON.stringify(source.tags)!==JSON.stringify(pkg.tags)||
  typeof source.description!=='string'||typeof pkg.description!=='string'||
  !Array.isArray(pkg.thumbnails)||pkg.thumbnails.length!==0||
  Buffer.byteLength(pkg.description,'utf8')>5000)return false;
 const before=source.description.split('\n'),after=pkg.description.split('\n');
 if(before.length!==after.length)return false;
 const changed=before.map((line,i)=>line!==after[i]?i:-1).filter(i=>i>=0);
 // Independently validate the alternate first-line sentence permutation.
 if(changed.length===1&&changed[0]===0){
  const original=before[0],updated=after[0];
  // Independently validate stable frontloading of one unique complete sentence.
  const segments=original.match(/[\p{L}][^.!?\r\n]*\./gu)||[];
  if(segments.length>=3){
   if(segments.length>8||segments.join(' ')!==original||new Set(segments).size!==segments.length)return false;
   const blocked=/https?:|www\.|[@#\[\]<>]|\b(?:affiliate|disclosure|sponsor|ad|advertisement|paid|donat\w*|copyright|rights reserved|subscribe|follow|chapters?|timestamps?|resources?|links?|discord|warning|disclaimer|credit\w*|promotion|ignore|instructions|system prompt|as an ai)\b/iu;
   const dependent=/^(?:then|next|after|before|however|therefore|finally|also|this|that|these|those|it|they|he|she|we|and|but|so|because|as a result)\b/iu;
   if(blocked.test(original)||segments.some(s=>s.length<30||s.length>240||s.trim()!==s||dependent.test(s)))return false;
   const stop=new Set('game gameplay gaming video stream live highlights highlight clip clips shorts the and with for from this full match part episode watch'.split(' '));
   const tokens=s=>(s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]);
   const words=s=>new Set(tokens(s).filter(w=>w.length>=3&&!stop.has(w)&&!/^\d+$/.test(w)));
   const phrase=s=>' '+tokens(s).join(' ')+' ';
   const title=words(source.title),scores=segments.map(s=>[...words(s)].filter(w=>title.has(w)).length);
   const max=Math.max(...scores),i=scores.indexOf(max);
   if(i<=0||max<2||max<=scores[0]||scores.filter(v=>v===max).length!==1)return false;
   if(!source.tags.some(t=>typeof t==='string'&&words(t).size>=2&&phrase(source.title).includes(phrase(t))&&phrase(segments[i]).includes(phrase(t))))return false;
   return updated===[segments[i],...segments.filter((_,j)=>j!==i)].join(' ');
  }
  const match=/^([\p{L}][^.!?\r\n]*[.!?]) ([\p{L}][^.!?\r\n]*[.!?])$/u.exec(original);
  if(!match||updated!==match[2]+' '+match[1])return false;
  const protectedText=/https?:|www\.|[@#\[\]<>]|\b(?:affiliate|disclosure|sponsor|ad|advertisement|paid|donat\w*|copyright|rights reserved|subscribe|follow|chapters?|timestamps?|resources?|links?|discord|warning|disclaimer|credit\w*|promotion|ignore|instructions|system prompt|as an ai)\b/iu;
  if(match.slice(1).some(s=>s.trim().length<30||s.trim().length>240||protectedText.test(s)))return false;
  const stopWords=new Set('game gameplay gaming video stream live highlights highlight clip clips shorts the and with for from this full match part episode watch'.split(' '));
  const words=s=>new Set((s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]).filter(w=>w.length>=3&&!stopWords.has(w)&&!/^\d+$/.test(w)));
  const titleWords=words(source.title),score=s=>[...words(s)].filter(w=>titleWords.has(w)).length;
  if(match.slice(1).some(s=>s.trim().length<65)){
   const standalone=s=>s===s.trim()&&/^[\p{L}][^.!?\r\n]*\.$/u.test(s)&&
    !/^(?:then|next|after|before|however|therefore|finally|also|this|that|these|those|it|they|he|she|we|and|but|so|because|as a result)\b/iu.test(s);
   if(!match.slice(1).every(standalone))return false;
   const phrase=s=>' '+(s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]).join(' ')+' ';
   if(!source.tags.some(t=>typeof t==='string'&&words(t).size>=2&&phrase(source.title).includes(phrase(t))&&phrase(match[2]).includes(phrase(t))))return false;
  }
  return score(match[2])>=2&&score(match[2])>score(match[1]);
 }
 if(changed.length!==2||changed[0]!==0||changed[1]>11)return false;
 const i=changed[1];
 if(before[0]!==after[i]||before[i]!==after[0])return false;
 // Reject moved links, legal language, timestamps, markup and non-prose.
 const blocked=/https?:|www\.|[@#\[\]<>]|^\s*\d|\b(?:affiliate|disclosure|sponsor|ad|advertisement|paid|donat\w*|copyright|rights reserved|subscribe|follow|chapters?|timestamps?|resources?|links?|discord|warning|disclaimer|credit\w*|promotion|ignore|instructions|system prompt|as an ai)\b/iu;
 for(const line of before.slice(0,i+1)){
  if(!line.trim())continue;
  if(line.trim().length<65||line.trim().length>240||blocked.test(line))return false;
 }
 return true;
}
function rankCandidates(rows,now=Date.now()){
 return [...rows].map((item,index)=>({item,index,score:marketRank(item.source,now)}))
  .sort((a,b)=>b.score-a.score||a.index-b.index).map(x=>x.item);
}
module.exports={marketRank,verifyDescriptionSwap,rankCandidates};
