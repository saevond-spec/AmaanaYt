'use strict';
// A deliberately limited fallback. Reorder complete existing prose lines only.
// Never add text, remove keywords, change titles, or move across protected lines.
const stop=new Set('game gameplay gaming video stream live highlights highlight clip clips shorts the and with for from this full match part episode watch'.split(' '));
const terms=s=>new Set((String(s||'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]).filter(w=>w.length>=3&&!stop.has(w)&&!/^\d+$/.test(w)));
const protectedLine=s=>/https?:\/\/|www\.|(?:^|\s)@|#|^\s*\d{1,2}:\d{2}|\b(?:affiliate|disclosure|sponsor|ad|advertisement|paid|donat\w*|copyright|rights reserved|subscribe|follow|chapters?|timestamps?|resources?|links?|discord|warning|disclaimer|credit\w*|promotion|ignore|instructions|system prompt|as an ai)\b|\[/iu.test(s);
function localDescriptionEdit(source={}){
 if(source.privacyStatus!=='public'||typeof source.title!=='string'||!source.title.trim()||source.title.length>100||
  /[\u0000-\u001f\u007f]/u.test(source.title)||typeof source.description!=='string'||
  Buffer.byteLength(source.description,'utf8')>5000||!Array.isArray(source.tags)||
  source.tags.some(t=>typeof t!=='string')||/\r|\u0000/u.test(source.description))return null;
 const lines=source.description.split('\n');
 const titleTerms=terms(source.title);
 if(titleTerms.size<2||lines.length<2)return null;
 const prose=s=>s.trim().length>=65&&s.trim().length<=240&&!protectedLine(s);
 if(!prose(lines[0]))return null;
 const score=s=>[...terms(s)].filter(w=>titleTerms.has(w)).length;
 const baseline=score(lines[0]);
 let best=0,bestScore=baseline;
 for(let i=1;i<Math.min(lines.length,12);i++){
  if(!lines[i].trim())continue;
  if(!prose(lines[i]))break;
  const value=score(lines[i]);
  if(value>=2&&value>bestScore){best=i;bestScore=value;}
 }
 if(!best)return null;
 // Swap only prose lines, leaving all separators and every other line intact.
 [lines[0],lines[best]]=[lines[best],lines[0]];
 return {title:source.title,description:lines.join('\n'),tags:source.tags.slice()};
}
function localDescriptionPackage(source){
 const edit=localDescriptionEdit(source);
 if(!edit)return null;
 return {localDescriptionOnly:true,metadataCatalogComplete:true,missingEvidence:[],
  titles:{search:[edit.title],hybrid:[edit.title],curiosity:[edit.title]},
  description:edit.description,tags:edit.tags,thumbnails:[],primaryKeyword:'',
  evidence:{scope:'existing_description_reorder_only',footageVerified:false,marketVerified:false}};
}
module.exports={localDescriptionEdit,localDescriptionPackage};
