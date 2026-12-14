'use strict';
// Constrained search over title permutations; objective is lexical placement,
// not a predicted CTR, watch-time or market-demand score.
const words=s=>String(s||'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[];
const phrase=s=>words(s).join(' ');
const hasPhrase=(s,p)=>(' '+phrase(s)+' ').includes(' '+p+' ');
const stop=new Set('video gameplay gaming live stream full watch part episode clip clips short shorts highlight highlights ranked match game ps5 xbox pc the and with for from this'.split(' '));
const informative=p=>words(p).filter(w=>w.length>=3&&!stop.has(w)&&!/^\d+$/.test(w)).length>=2;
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
 if(best<2||winners.length!==1||winners[0]===0)return null;
 const i=winners[0],candidate=[parts[i],...parts.filter((_,j)=>j!==i)].join(separator);
 if(candidate.length>59||candidate===title||candidate.length!==title.length)return null;
 const baseline=evidence[0].score,candidateScore=evidence[i].score;
 if(candidateScore<=baseline)return null;
 return {title:candidate,objective:numbered?'corroborated_episode_frontloading':'corroborated_topic_frontloading',baselineScore:baseline,candidateScore,evidence:evidence[i],marketVerified:false,footageVerified:false};
}
module.exports={optimizeTitle};
