'use strict';
const {localMetadataDraft}=require('./seo-local-draft');
const {recoverLocalDraft}=require('./offline-evidence-recovery');
const {localMetadataPreflight}=require('./seo-local-preflight');
const {youtubeTagCharacters}=require('./channel-tags');
const {optimizeTitle}=require('./constrained-title-optimizer');
const norm=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
const tokens=s=>norm(s).match(/[\p{L}\p{N}]+/gu)||[];
const safe=s=>typeof s==='string'&&!/https?:\/\/|www\.|(?:^|\s)@|#[\p{L}]|\[(?:add|insert|replace|tbd|todo|your)[^\]]*\]|ignore (?:all\s+|previous\s+|prior\s+|earlier\s+)*instructions|system prompt|as an ai|make up|invent(?:ed)?\s+(?:facts|claims|events)|subscribe|affiliate|sponsor|donat|copyright/iu.test(s);
const generic=new Set('video gameplay gaming stream live clip short shorts highlight highlights match ranked game watch part episode the and with for from this full'.split(' '));

// Exact versioned aliases are one topic, never several independent terms.
// The alternate review path also requires a matching source tag and a
// separate nongeneric title term; no franchise or sequel conflation.
const gameAliasPatterns=[
 ['gta5',/\b(?:gta|grand theft auto)\s+(?:5|v)\b/giu],
 ['gta6',/\b(?:gta|grand theft auto)\s+(?:6|vi)\b/giu],
 ['gtaonline',/\b(?:gta|grand theft auto)\s+online\b/giu],
 ['mw4',/\b(?:call of duty\s*:?\s*|cod\s*:?\s*)?modern warfare\s+(?:4|iv)\b/giu],
 ['warzone',/\b(?:call of duty\s*:?\s*|cod\s*:?\s*)warzone\b/giu],
 ['naraka',/\bnaraka\s*:?\s*bladepoint\b/giu]
];
function aliasTopics(text){
 let rest=norm(text),games=new Set();
 for(const [key,re] of gameAliasPatterns){
  rest=rest.replace(re,()=>{games.add(key);return ' ';});
 }
 return {games,terms:new Set(tokens(rest).filter(w=>w.length>=3&&!generic.has(w)&&!/^\d+$/.test(w)))};
}
function corroboratedAliasOverlap(source,line){
 const title=aliasTopics(source.title),sentence=aliasTopics(line);
 if(title.games.size!==1||sentence.games.size!==1)return false;
 const key=[...title.games][0];
 if(!sentence.games.has(key)||!Array.isArray(source.tags)||
   !source.tags.some(tag=>typeof tag==='string'&&aliasTopics(tag).games.size===1&&aliasTopics(tag).games.has(key)))return false;
 return [...title.terms].some(w=>sentence.terms.has(w));
}

// Cached model observations are useful draft material, not independent proof.
// Keep them outside proposal and publication hints until independently reviewed.
function cachedAnalysisAdvisory(source,analysis,onDiagnostic=()=>{}){
 const reject=reason=>{onDiagnostic(reason);return null;};
 if(source?.privacyStatus!=='public'||analysis?.schemaVersion!==1||typeof analysis.summary!=='string'||typeof source.title!=='string'||typeof source.description!=='string')return reject('invalid_source_or_summary');
 const titleTerms=new Set(tokens(source.title).filter(w=>w.length>=3&&!generic.has(w)&&!/^\d+$/.test(w)));
 if(titleTerms.size<2)return reject('insufficient_title_terms');
 const originalTerms=new Set(tokens(source.description));
 const failures=new Set();
 const miss=reason=>{failures.add(reason);return false;};
 const candidates=analysis.summary.split(/\r?\n|(?<=[.!?])\s+/u).map(s=>s.trim()).filter(line=>{
  if(line.length<45||line.length>240)return miss('sentence_length');
  if(!safe(line)||!/^[\p{L}][^.!?]*[.]$/u.test(line)||
    /[@#<>\[\]\u0000-\u001f\u007f]|\b(?:maybe|possibly|appears?|likely|unclear|unknown|suggests?|alleged|guaranteed|giveaway|win|winner|victory|defeat|kill|killed|record|world first|best|free|paid|advertisement|disclosure|disclaimer|credits?|links?)\b/iu.test(line))return miss('unsafe_or_uncertain_sentence');
  const w=tokens(line),overlap=new Set(w.filter(x=>titleTerms.has(x))).size;
  const newTerms=new Set(w.filter(x=>x.length>=4&&!generic.has(x)&&!titleTerms.has(x)&&!originalTerms.has(x)));
  // Alias expansions must not be counted as new descriptive information.
  if(overlap<2){
   const old=aliasTopics(source.title+' '+source.description).terms;
   newTerms.clear();
   for(const term of aliasTopics(line).terms)if(term.length>=4&&!old.has(term))newTerms.add(term);
  }
  if(w.length<8)return miss('insufficient_sentence_words');
  if(overlap<2&&!corroboratedAliasOverlap(source,line))return miss('insufficient_title_overlap');
  if(newTerms.size<2)return miss('insufficient_new_terms');
  if(norm(source.description).includes(norm(line)))return miss('already_in_description');
  return true;
 });
 const line=candidates[0];
 if(!line){for(const reason of failures)onDiagnostic(reason);return null;}
 const description=line+(source.description?'\n\n'+source.description:'');
 if(Buffer.byteLength(description,'utf8')>5000)return reject('description_budget');
 onDiagnostic('eligible_review_only');
 return {scope:'cached_model_review_only',description,sourceDescriptionPreserved:true,
  footageVerified:false,independentVerificationRequired:true,automaticPublication:false};
}


// Source chapter titles are already published metadata, not model claims.
// Summarize only specific, exact labels from a structurally valid chapter list.
function chapterOpening(source){
 if(source?.privacyStatus!=='public'||typeof source.description!=='string'||!Number.isFinite(source.durationSeconds)||source.durationSeconds<30)return null;
 const marks=require('./seo-package').descriptionChapters(source.description,source.durationSeconds);
 if(marks.length<3||marks.length>100)return null;
 const labels=[],seen=new Set();
 for(const m of marks){
  const label=m.title,key=norm(label);
  if(typeof label!=='string'||label.length<12||label.length>65||!safe(label)||
    /[@#<>\[\]\u0000-\u001f\u007f]|\b(?:intro|outro|welcome|thanks|chapter|timestamp|break|intermission|advertisement|disclaimer|disclosure|credits?|links?|giveaway|subscribe|follow|stream starting)\b/iu.test(label)||
    !/^[\p{L}\p{N}][\p{L}\p{N} '&(),\-–—]+$/u.test(label))continue;
  const words=new Set(tokens(label).filter(w=>w.length>=3&&!generic.has(w)&&!/^\d+$/.test(w)));
  // Reject labels normalized/truncated by the parser: require verbatim line.
  if(words.size<2||seen.has(key)||!source.description.split(/\r?\n/).some(line=>line.trim().match(/^\d{1,2}:\d{2}(?::\d{2})?\s*(?:[-–—|:]\s*|\s+)(.{2,100})$/u)?.[1]===label))continue;
  seen.add(key);labels.push(label);
  if(labels.length===3)break;
 }
 if(labels.length<2)return null;
 const opening='Chapters include: '+labels.join('; ')+'.';
 if(norm(source.description).includes(norm(opening))||Buffer.byteLength(opening+'\n\n'+source.description,'utf8')>5000)return null;
 return opening;
}

function recentSeoDraft(source={},context={},analysis=null){
 let base=localMetadataDraft(source,context);
 if(base.state==='needs_evidence')base=recoverLocalDraft(source,analysis);
 const fail=reason=>({...base,version:7,titleRefinementVersion:1,substantive:false,substantiveReason:reason,automaticPublication:false});
 if(source.privacyStatus!=='public'||!['draft_ready','no_change','held'].includes(base.state))return fail('ineligible_source');
 if(typeof source.title!=='string'||typeof source.description!=='string'||!Array.isArray(source.tags)||
 !source.title.trim()||source.title.length>100||/[\u0000-\u001f\u007f]/u.test(source.title)||
 /\b(?:test upload|placeholder|untitled|do not publish)\b/i.test(source.title))return fail('source_constraints');
 const title=source.title.trim(),desc=source.description;
 const tags=base.proposal?.tags||source.tags;
 if(Buffer.byteLength(desc,'utf8')>5000||tags.length>30||tags.some(t=>typeof t!=='string'||!t.trim()||/[\u0000-\u001f\u007f]/u.test(t))||youtubeTagCharacters(tags)>500)return fail('source_constraints');
 const topicTerms=new Set(tokens(title).filter(w=>w.length>=3&&!generic.has(w)&&!/^\d+$/.test(w)));
 // A fully corroborated numbered edition is sufficient for an exact
 // segment permutation, but does not authorize description generation.
 if(topicTerms.size<2){
  const editionTitle=optimizeTitle(source,context,analysis);
  if(editionTitle?.objective!=='corroborated_numbered_game_alias_frontloading')return fail('insufficient_topic_evidence');
  return {version:7,titleRefinementVersion:1,state:'draft_ready',scope:'source_grounded_title_description_draft',substantive:true,
   proposal:{title:editionTitle.title,description:desc,tags},
   evidence:{descriptionOrigin:null,ownerKeywordReordered:false,titleOptimization:editionTitle,sourceDescriptionPreserved:true,footageVerified:false,marketVerified:false},
   automaticPublication:false};
 }
 // Only verbatim owner-authored sentences may introduce new descriptive claims.
 // Existing description facts can be moved forward, never invented or removed.
 const preflight=localMetadataPreflight(source,context);
 const hasTrustedNotes=preflight.skipFootage===true;
 const candidates=[];
 const collect=(text,origin)=>{
  for(const raw of String(text||'').split(/\r?\n|(?<=[.!?])\s+/u)){
   const line=raw.trim();
   if(line.length<30||line.length>240||!safe(line)||/^\d{1,2}:\d{2}|\u0000/u.test(line))continue;
   // Short openings require a complete sentence corroborated by a source tag
   // that also appears in the original title. Never invent footage events.
   if(line.length<65){
    if(origin!=='existing_description'||!/^[\p{L}][^.!?]*[.]$/u.test(line)||
       tokens(line).length<5||/[@#<>\[\]]|\b(?:ad|paid|promotion|disclosure|disclaimer|credits?|links?|resources?|follow|warning|giveaway|win|winner|free|guaranteed|buy|join|click)\b/iu.test(line))continue;
    const corroborated=(Array.isArray(source.tags)?source.tags:[]).some(t=>{
     const phrase=tokens(t);
     return phrase.length>=2&&new Set(phrase.filter(w=>topicTerms.has(w))).size>=2&&
      (' '+tokens(line).join(' ')+' ').includes(' '+phrase.join(' ')+' ')&&
      (' '+tokens(title).join(' ')+' ').includes(' '+phrase.join(' ')+' ');
    });
    if(!corroborated)continue;
   }
   const overlap=new Set(tokens(line).filter(w=>topicTerms.has(w))).size;
   if(overlap<2)continue;
   candidates.push({line,origin,overlap});
  }
 };
 collect(desc,'existing_description');
 if(hasTrustedNotes)collect(context.takeaways,'owner_takeaways');
 candidates.sort((a,b)=>b.overlap-a.overlap||Number(b.origin==='owner_takeaways')-Number(a.origin==='owner_takeaways')||a.line.length-b.line.length);
 const chosen=candidates.find(x=>!norm(desc).startsWith(norm(x.line)))||(()=>{const line=chapterOpening(source);return line?{line,origin:'existing_chapter_labels'}:null;})();
 // Rearrange only a whole existing title segment matching an explicit owner keyword.
 // Never insert an outcome, event or topic not already present in the source title.
 let proposedTitle=title;
 const kw=String(context.primaryKeyword||'').trim();
 const parts=title.split(/\s+(?:\||–|—|-)\s+/u);
 if(hasTrustedNotes&&kw&&safe(kw)&&parts.length>1&&parts.length<=4){
  const i=parts.findIndex(x=>norm(x)===norm(kw));
  if(i>0){const candidate=[parts[i],...parts.filter((_,j)=>j!==i)].join(' | ');if(candidate.length<=59)proposedTitle=candidate;}
 }
 const optimizedTitle=proposedTitle===title?optimizeTitle(source,context,analysis):null;
 if(optimizedTitle)proposedTitle=optimizedTitle.title;
 let proposedDescription=desc;
 if(chosen){
  // Preserve the source verbatim, including disclosures and chapters. Copy a
  // specific existing fact to the opening, or prepend an exact owner statement.
  const next=chosen.line+'\n\n'+desc;
  if(Buffer.byteLength(next,'utf8')<=5000)proposedDescription=next;
 }
 const titleChanged=proposedTitle!==title,descriptionChanged=proposedDescription!==desc;
 if(!titleChanged&&!descriptionChanged){
  const draft=fail('no_substantive_evidence_supported_change');
  const advisory=cachedAnalysisAdvisory(source,analysis);
  return {...draft,...(analysis?.schemaVersion===1?{analysisAdvisoryVersion:2}:{}),...(advisory?{analysisAdvisory:advisory}:{})};
 }
 return {version:7,titleRefinementVersion:1,state:'draft_ready',scope:'source_grounded_title_description_draft',substantive:true,
 proposal:{title:proposedTitle,description:proposedDescription,tags},
 evidence:{descriptionOrigin:descriptionChanged?chosen.origin:null,ownerKeywordReordered:titleChanged&&!optimizedTitle,titleOptimization:optimizedTitle,sourceDescriptionPreserved:true,footageVerified:false,marketVerified:false},
 automaticPublication:false};
}
module.exports={recentSeoDraft,cachedAnalysisAdvisory,chapterOpening};
