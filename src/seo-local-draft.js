'use strict';
const { ensureCreatorTag, youtubeTagCharacters } = require('./channel-tags');
const { localMetadataPreflight } = require('./seo-local-preflight');
const LOCAL_DRAFT_VERSION = 1;
function localMetadataDraft(source = {}, context = {}) {
  if (source.privacyStatus !== 'public') return { version: LOCAL_DRAFT_VERSION, state:'ineligible', reason:'nonpublic' };
  const originalTitle = String(source.title || '');
  const title = originalTitle.trim().replace(/[ \t]+/g,' ');
  const description = String(source.description || '');
  const preflight = localMetadataPreflight(source, context);
  const originalTags = Array.isArray(source.tags) ? source.tags : [];
  if (!title || /[\r\n\u0000-\u001f\u007f]/.test(title) || title.length > 100 ||
      Buffer.byteLength(description,'utf8') > 5000 ||
      originalTags.some(tag=>typeof tag !== 'string' || /[\u0000-\u001f\u007f]/.test(tag))) {
    return {version:LOCAL_DRAFT_VERSION,state:'needs_evidence',reason:'source_constraints'};
  }
  if (preflight.lane !== 'substantial_text') return {version:LOCAL_DRAFT_VERSION,state:'needs_evidence',reason:'insufficient_text'};
  const seen = new Set();
  const tags = originalTags.map(t=>t.trim()).filter(t=>{
    const k=t.toLocaleLowerCase();
    if(!k || seen.has(k))return false;
    seen.add(k);return true;
  });
  const keyword = String(context.primaryKeyword || '').trim();
  if(keyword && keyword.length <= 59 && !/[\r\n\u0000-\u001f\u007f]/.test(keyword) &&
    (' '+title.normalize('NFKC').toLowerCase()+' ').includes(' '+keyword.normalize('NFKC').toLowerCase()+' ') &&
    !seen.has(keyword.toLowerCase())) tags.unshift(keyword);
  let proposedTags;
  try {
    // Never remove a unique existing tag solely to force a creator tag into the draft.
    proposedTags = ensureCreatorTag(tags,{maxCharacters:500,maxTags:30,trimOverflow:false});
  } catch {
    return {version:LOCAL_DRAFT_VERSION,state:'needs_evidence',reason:'tag_budget'};
  }
  if(youtubeTagCharacters(proposedTags)>500)return {version:LOCAL_DRAFT_VERSION,state:'needs_evidence',reason:'tag_budget'};
  const changed = title!==originalTitle || JSON.stringify(originalTags)!==JSON.stringify(proposedTags);
  return {version:LOCAL_DRAFT_VERSION,state:changed?'draft_ready':'no_change',
    proposal:{title,description,tags:proposedTags},
    evidence:{source:'existing_public_metadata',footageVerified:false,marketVerified:false,
      sourceDescriptionPreserved:true,sourceTitleOnly:true},
    scope:'metadata_cleanup_only',automaticPublication:false};
}
module.exports={LOCAL_DRAFT_VERSION,localMetadataDraft};
