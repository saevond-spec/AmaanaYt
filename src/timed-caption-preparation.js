'use strict';
const MAX_BYTES=256*1024;
function parseSrt(input){
 if(typeof input!=='string'||Buffer.byteLength(input,'utf8')>MAX_BYTES||!input.trim())throw Error('Caption source missing or exceeds bounded size');
 const clean=input.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').trim();
 const blocks=clean.split(/\n[ \t]*\n/);
 if(blocks.length>5000)throw Error('Caption cue count exceeds safe bound');
 const stamp=s=>{const m=s.match(/^(\d{2,}):(\d{2}):(\d{2}),(\d{3})$/);if(!m||+m[2]>59||+m[3]>59)throw Error('Invalid caption timestamp');return ((+m[1]*60 + +m[2])*60 + +m[3])*1000 + +m[4];};
 let previousStart=-1;
 return blocks.map((block,i)=>{
  const lines=block.split('\n');
  if(lines[0].trim()!==String(i+1)||lines.length<3)throw Error('Invalid caption cue sequence');
  const parts=lines[1].trim().split(/\s+-->\s+/);
  if(parts.length!==2)throw Error('Invalid caption timing');
  const start=stamp(parts[0]),end=stamp(parts[1]),text=lines.slice(2).join('\n').trim();
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<previousStart||end<=start||!text||text.includes('\u0000')||text.includes('\uFFFD'))throw Error('Invalid caption cue content');
  previousStart=start;
  return {start,end,text};
 });
}
function validateTranslatedSrt(source,translated){
 const original=parseSrt(source),target=parseSrt(translated);
 if(original.length!==target.length||original.some((cue,i)=>cue.start!==target[i].start||cue.end!==target[i].end))throw Error('Translated captions changed source timing');
 if(original.every((cue,i)=>cue.text===target[i].text))throw Error('No translated caption content observed');
 return {cueCount:target.length,timingVerified:true,semanticQuality:'unverified'};
}
function eligibleCaptionSource(track,{allowAutomaticPrimary=false}={}){
 const s=track?.snippet;
 if(!track?.id||s?.status!=='serving'||s.isDraft!==false||!['en','ja'].includes(String(s.language||'').toLowerCase().split('-')[0]))return false;
 // Alternate commentary/descriptive tracks are not the main transcript.
 if(s.trackKind==='standard')return s.audioTrackType==null||['primary','unknown'].includes(s.audioTrackType);
 // ASR is a draft source only when explicitly associated with primary audio.
 return allowAutomaticPrimary===true&&s.trackKind==='ASR'&&s.audioTrackType==='primary';
}
function selectCaptionTranslation(videoId,tracks,priorityLanguages,options={}){
 const serving=tracks.filter(t=>t.snippet?.videoId===videoId&&t.snippet.status==='serving'&&t.snippet.isDraft===false);
 // Do not create competing tracks while a language is present as draft or failed.
 const present=new Set(tracks.map(t=>String(t.snippet?.language||'').toLowerCase().split('-')[0]));
 const target=priorityLanguages.find(l=>!present.has(l));
 const source=serving.filter(t=>eligibleCaptionSource(t,options)).sort((a,b)=>
  Number(b.snippet.trackKind==='standard')-Number(a.snippet.trackKind==='standard')||
  Number(b.snippet.audioTrackType==='primary')-Number(a.snippet.audioTrackType==='primary')||
  Number(b.snippet.language.toLowerCase().split('-')[0]==='en')-Number(a.snippet.language.toLowerCase().split('-')[0]==='en')||
  String(a.id).localeCompare(String(b.id)))[0];
 if(!target||!source)return null;
 return {sourceId:source.id,sourceLanguage:source.snippet.language,targetLanguage:target};
}
module.exports={parseSrt,validateTranslatedSrt,selectCaptionTranslation,eligibleCaptionSource};
