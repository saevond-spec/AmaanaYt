'use strict';
// A deliberately limited fallback. Reorder complete existing prose lines only.
// Never add text, remove keywords, change titles, or move across protected lines.
const stop=new Set('game gameplay gaming video stream live highlights highlight clip clips shorts the and with for from this full match part episode watch'.split(' '));
const terms=s=>new Set((String(s||'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]).filter(w=>w.length>=3&&!stop.has(w)&&!/^\d+$/.test(w)));
const protectedLine=s=>/https?:\/\/|www\.|(?:^|\s)@|#|^\s*\d{1,2}:\d{2}|\b(?:affiliate|disclosure|sponsor|ad|advertisement|paid|donat\w*|copyright|rights reserved|subscribe|follow|chapters?|timestamps?|resources?|links?|discord|warning|disclaimer|credit\w*|promotion|ignore|instructions|system prompt|as an ai)\b|\[/iu.test(s);
function localDescriptionEdit(source={},onReject=()=>{}){
 const reject=reason=>{onReject(reason);return null;};
 if(source.privacyStatus!=='public'||typeof source.title!=='string'||!source.title.trim()||source.title.length>100||
  /[\u0000-\u001f\u007f]/u.test(source.title)||typeof source.description!=='string'||
  Buffer.byteLength(source.description,'utf8')>5000||!Array.isArray(source.tags)||
  source.tags.some(t=>typeof t!=='string')||/\r|\u0000/u.test(source.description))return reject('source_constraints');
 const lines=source.description.split('\n');
 const titleTerms=terms(source.title);
 if(titleTerms.size<2)return reject('insufficient_title_terms');
 const prose=s=>s.trim().length>=65&&s.trim().length<=240&&!protectedLine(s);
 // Short, independently understandable sentences may be moved only when a
 // specific original tag is present verbatim in both title and chosen sentence.
 const phrase=s=>' '+(String(s).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]).join(' ')+' ';
 const independent=s=>s.trim()===s&&s.length>=30&&s.length<=240&&
  /^[\p{L}][^.!?\r\n]*\.$/u.test(s)&&!protectedLine(s)&&!/[<>\[\]@#]/u.test(s)&&
  !/^(?:then|next|after|before|however|therefore|finally|also|this|that|these|those|it|they|he|she|we|and|but|so|because|as a result)\b/iu.test(s);
 const corroborated=s=>source.tags.some(tag=>terms(tag).size>=2&&phrase(source.title).includes(phrase(tag))&&phrase(s).includes(phrase(tag)));
 const shortPair=(a,b)=>independent(a)&&independent(b)&&(a.length<65||b.length<65)&&corroborated(b);
 // Alternative: move a complete, verbatim sentence within the opening line.
 // Exactly two sentences, ordinary single-space separator, no protected text.
 const first=lines[0];
 const sentences=first.split(/(?<=[.!?]) (?=[\p{L}])/u);
 if(sentences.length===2&&sentences.join(' ')===first&&(sentences.every(prose)||shortPair(...sentences))&&
  sentences.every(s=>/^[\p{L}][^.!?]*[.!?]$/u.test(s))){
  const overlap=s=>[...terms(s)].filter(w=>titleTerms.has(w)).length;
  if(overlap(sentences[1])>=2&&overlap(sentences[1])>overlap(sentences[0])){
   lines[0]=sentences[1]+' '+sentences[0];
   return {title:source.title,description:lines.join('\n'),tags:source.tags.slice()};
  }
 }
 // Bounded stable move-to-front for a longer opening paragraph. Preserve
 // every complete sentence, all later lines and the relative order of the rest.
 if(sentences.length>=3&&sentences.length<=8&&sentences.join(' ')===first&&
   new Set(sentences).size===sentences.length&&sentences.every(independent)&&!protectedLine(first)){
  const overlap=s=>[...terms(s)].filter(w=>titleTerms.has(w)).length;
  const scores=sentences.map(overlap),best=Math.max(...scores),i=scores.indexOf(best);
  if(i>0&&best>=2&&best>scores[0]&&scores.filter(x=>x===best).length===1&&corroborated(sentences[i])){
   lines[0]=[sentences[i],...sentences.filter((_,j)=>j!==i)].join(' ');
   return {title:source.title,description:lines.join('\n'),tags:source.tags.slice()};
  }
 }
 if(!prose(lines[0]))return reject(!lines[0].trim()?'blank_opening':protectedLine(lines[0])?'protected_opening':lines[0].trim().length<65?'short_opening':'long_opening');
 const score=s=>[...terms(s)].filter(w=>titleTerms.has(w)).length;
 const baseline=score(lines[0]);
 let best=0,bestScore=baseline,barrier=false,eligibleLines=0;
 for(let i=1;i<Math.min(lines.length,12);i++){
  if(!lines[i].trim())continue;
  if(!prose(lines[i])){barrier=true;break;}
  eligibleLines++;
  const value=score(lines[i]);
  if(value>=2&&value>bestScore){best=i;bestScore=value;}
 }
 if(!best)return reject(barrier?'protected_or_nonprose_barrier':eligibleLines?'no_strict_topic_improvement':'no_additional_prose');
 // Swap only prose lines, leaving all separators and every other line intact.
 [lines[0],lines[best]]=[lines[best],lines[0]];
 return {title:source.title,description:lines.join('\n'),tags:source.tags.slice()};
}
function localDescriptionPackage(source,onReject){
 const edit=localDescriptionEdit(source,onReject);
 if(!edit)return null;
 return {localDescriptionOnly:true,metadataCatalogComplete:true,missingEvidence:[],
  titles:{search:[edit.title],hybrid:[edit.title],curiosity:[edit.title]},
  description:edit.description,tags:edit.tags,thumbnails:[],primaryKeyword:'',
  evidence:{scope:'existing_description_reorder_only',footageVerified:false,marketVerified:false}};
}
// Rejections are deterministic for identical source metadata. Cache only
// the generator/independent-verifier rejection, never a transient store
// failure or a peer-catalog conflict. Process-local and bounded.
function createDescriptionRejectionCache({maxEntries=5000}={}){
 const {createHash}=require('node:crypto'),entries=new Map();
 if(!Number.isSafeInteger(maxEntries)||maxEntries<1||maxEntries>5000)throw Error('Invalid rejection cache bound');
 function key(item,channelId){
  const s=item?.source;
  if(!s||s.channelId!==channelId||s.privacyStatus!=='public'||typeof item.videoId!=='string')return null;
  return createHash('sha256').update(JSON.stringify([channelId,item.videoId,s.privacyStatus,s.title,s.description,s.tags])).digest('hex');
 }
 return {
  has(item,channelId){const k=key(item,channelId);return k!==null&&entries.has(k);},
  remember(item,channelId){const k=key(item,channelId);if(k===null)return;entries.delete(k);entries.set(k,true);if(entries.size>maxEntries)entries.delete(entries.keys().next().value);},
  size(){return entries.size;}
 };
}
module.exports={localDescriptionEdit,localDescriptionPackage,createDescriptionRejectionCache};
