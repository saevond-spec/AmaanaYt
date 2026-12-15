'use strict';
// Constrained search over title permutations; objective is lexical placement,
// not a predicted CTR, watch-time or market-demand score.
const words=s=>String(s||'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[];
const phrase=s=>words(s).join(' ');
const hasPhrase=(s,p)=>(' '+phrase(s)+' ').includes(' '+p+' ');
const stop=new Set('video gameplay gaming live stream full watch part episode clip clips short shorts highlight highlights ranked match game ps5 xbox pc the and with for from this'.split(' '));
const informative=p=>words(p).filter(w=>w.length>=3&&!stop.has(w)&&!/^\d+$/.test(w)).length>=2;
// Exact GTA edition aliases only; a franchise match never licenses a sequel
// substitution. No new words, events, outcomes or episode numbers are added.
function gtaEdition(text){
 const s=phrase(text);
 const matches=[...s.matchAll(/\b(?:gta|grand theft auto) (5|v|6|vi|online)\b/g)].map(m=>({v:'5',vi:'6'})[m[1]]||m[1]);
 const unique=new Set(matches);
 return unique.size===1?[...unique][0]:null;
}
function corroboratedNumberedGameTitle(source,parts,separator){
 if(parts.length!==2||!/^(?:part|episode) \d{1,4}(?:\/\d{1,4})?$/iu.test(parts[0]))return null;
 const topic=phrase(parts[1]);
 if(!/^(?:gta|grand theft auto) (?:5|v|6|vi|online)(?: (?:gameplay|walkthrough|story mode|livestream|live stream))?$/u.test(topic))return null;
 const edition=gtaEdition(parts[1]);
 const desc=String(source.description||'').split(/\r?\n/).filter(line=>!(/https?:|www\.|affiliate|sponsor|ignore|instructions|system prompt/iu.test(line))).join(' ');
 const tags=Array.isArray(source.tags)?source.tags:[];
 if(!edition||gtaEdition(desc)!==edition||!tags.some(t=>typeof t==='string'&&/^(?:gta|grand theft auto) (?:5|v|6|vi|online)$/u.test(phrase(t))&&gtaEdition(t)===edition))return null;
 const title=parts[1]+separator+parts[0];
 if(title.length>59||title.length!==source.title.length)return null;
 return {title,objective:'corroborated_numbered_game_alias_frontloading',baselineScore:0,candidateScore:2,
 evidence:{supportedByTag:true,supportedByDescription:true,exactEditionAlias:true},marketVerified:false,footageVerified:false};
}
function optimizeTitle(source={},context={},analysis=null){
 const title=source.title;
 if(source.privacyStatus!=='public'||typeof title!=='string'||title.length>100||/[\u0000-\u001f\u007f]/u.test(title))return null;
 // Only independent, complete topic segments. Avoid chronology, questions,
 // quotations, numbered episodes and claims whose order might alter meaning.
 if(/[?!"“”‘’:]|(?:^|\s)(?:day|round|chapter|before|after|vs\.?|versus|then)\s|#\d/iu.test(title))return null;
 // Require a single consistent separator, preserving every original segment.
 const separators=title.match(/ (?:\||–|—|-) /gu)||[];
 if(!separators.length||new Set(separators).size!==1)return null;
 const separator=separators[0];
 const parts=title.split(separator);
 if(parts.length<2||parts.length>4||parts.some(p=>!p.trim()||!words(p).length))return null;
 // Only a standalone leading episode label may move behind its exact
 // corroborated topic. Preserve the identifier, denominator and separator.
 const numbered=/(?:^|\s)(?:part|episode)\s+\d/iu.test(title);
 const episodeLabel=/^(?:part|episode) \d{1,4}(?:\/\d{1,4})?$/iu;
 if(numbered&&!(parts.length===2&&episodeLabel.test(parts[0])&&!/(?:^|\s)(?:part|episode)\s/iu.test(parts[1])))return null;
 const tags=new Set((Array.isArray(source.tags)?source.tags:[]).filter(t=>typeof t==='string').map(phrase));
 const owner=phrase(context.primaryKeyword);
 const desc=String(source.description||'').split(/\r?\n/).filter(line=>!(/https?:\/\/|www\.|subscribe|affiliate|sponsor|ignore|instructions|system prompt/iu.test(line))).join(' ');
 const phrases=[analysis?.primaryKeyword,...(Array.isArray(analysis?.secondaryKeywords)?analysis.secondaryKeywords:[]),...(Array.isArray(analysis?.keywords)?analysis.keywords:[])].filter(t=>typeof t==='string').map(phrase);
 const evidence=parts.map(part=>{
  const p=phrase(part);
  const supportedByTag=tags.has(p),supportedByDescription=hasPhrase(desc,p),supportedByOwner=owner===p&&p.length>0;
  const supportedByAnalysis=analysis?.schemaVersion===1&&phrases.includes(p);
  const score=informative(p)&&supportedByTag&&supportedByDescription?2+Number(supportedByOwner)+Number(supportedByAnalysis):0;
  return {score,supportedByTag,supportedByDescription,supportedByOwner,supportedByAnalysis};
 });
 // Stable move-to-front search. Preserve every title segment and all other
 // ordering. Require a strict improvement and a unique strongest topic.
 const best=Math.max(...evidence.map(e=>e.score));
 const winners=evidence.map((e,i)=>e.score===best?i:-1).filter(i=>i>=0);
 if(best<2||winners.length!==1||winners[0]===0)return numbered?corroboratedNumberedGameTitle(source,parts,separator):null;
 const i=winners[0],candidate=[parts[i],...parts.filter((_,j)=>j!==i)].join(separator);
 if(candidate.length>59||candidate===title||candidate.length!==title.length)return null;
 const baseline=evidence[0].score,candidateScore=evidence[i].score;
 if(candidateScore<=baseline)return null;
 return {title:candidate,objective:numbered?'corroborated_episode_frontloading':'corroborated_topic_frontloading',baselineScore:baseline,candidateScore,evidence:evidence[i],marketVerified:false,footageVerified:false};
}
module.exports={optimizeTitle};
