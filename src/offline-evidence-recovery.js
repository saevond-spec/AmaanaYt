'use strict';
const {ensureCreatorTag,youtubeTagCharacters}=require('./channel-tags');
const RECOVERY_VERSION=1;
const clean=s=>String(s||'').normalize('NFKC').trim().replace(/\s+/gu,' ');
const lower=s=>clean(s).toLocaleLowerCase();
const words=s=>lower(s).match(/[\p{L}\p{N}]+/gu)||[];
const generic=new Set(['gameplay','gaming','game','live','stream','video','shorts','short','clip','highlights','highlight','watch','episode','part','the','and','with','for','from','this','full','match','ranked','test']);
function recoverLocalDraft(source={},analysis=null){
 const held=reason=>({version:RECOVERY_VERSION,state:'held',reason,automaticPublication:false});
 if(source.privacyStatus!=='public'||typeof source.title!=='string'||!source.title.trim()||
   source.title.length>100||/[\u0000-\u001f\u007f]/u.test(source.title)||
   typeof source.description!=='string'||Buffer.byteLength(source.description,'utf8')>5000||
   !Array.isArray(source.tags)||source.tags.some(t=>typeof t!=='string'||/[\u0000-\u001f\u007f]/u.test(t)))
   return held('source_constraints');
 if(/\b(?:test upload|placeholder|untitled|do not publish)\b/i.test(source.title))return held('placeholder_title');
 const title=source.title.trim().replace(/[ \t]+/g,' ');
 const original=source.tags;
 const seen=new Set(),tags=[];
 for(const raw of original){const t=raw.trim();const k=lower(t);if(t&&!seen.has(k)){seen.add(k);tags.push(t);}}
 const meaningful=new Set(words(title).filter(w=>w.length>=3&&!generic.has(w)&&!/^\d+$/.test(w)));
 // Stored model analysis is not independent proof. Reuse only phrases appearing
 // verbatim in the existing public title and supported by at least two meaningful terms.
 const titleTokens=' '+words(title).join(' ')+' ';
 const a=analysis?.schemaVersion===1?analysis:null;
 const cached=a?[a.primaryKeyword,...(Array.isArray(a.keywords)?a.keywords:[]),...(Array.isArray(a.tags)?a.tags:[])]:[];
 const supported=[];
 for(const raw of cached.slice(0,32)){
  if(typeof raw!=='string'||raw.length>59||/[\u0000-\u001f\u007f]/u.test(raw))continue;
  const tokens=words(raw),k=tokens.join(' ');
  if(tokens.length<2||new Set(tokens.filter(w=>meaningful.has(w))).size<2||!titleTokens.includes(' '+k+' ')||seen.has(lower(raw)))continue;
  supported.push(raw.trim());seen.add(lower(raw));
  if(supported.length===3)break;
 }
 // Existing owner branding is permitted, but not the creation of topical claims.
 // For weak titles with no contextual tags, retain a hold instead of calling branding full SEO.
 if(meaningful.size<2&&!tags.some(t=>words(t).some(w=>meaningful.has(w))))return held('insufficient_topic_evidence');
 let proposed;try{proposed=ensureCreatorTag(tags,{maxCharacters:500,maxTags:30,trimOverflow:false});}catch{return held('tag_budget');}
 let reused=0;
 for(const t of supported){if(proposed.length<30&&youtubeTagCharacters([...proposed,t])<=500){proposed.push(t);reused++;}}
 const changed=title!==source.title||JSON.stringify(proposed)!==JSON.stringify(original);
 if(!changed)return held('no_safe_incremental_change');
 return {version:RECOVERY_VERSION,state:'draft_ready',proposal:{title,description:source.description,tags:proposed},
 scope:'metadata_cleanup_only',evidence:{source:'existing_public_metadata',cachedAnalysisTermsReused:reused,footageVerified:false,marketVerified:false},automaticPublication:false};
}
module.exports={recoverLocalDraft,RECOVERY_VERSION};
