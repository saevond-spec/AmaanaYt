'use strict';
const {ensureCreatorTag}=require('./channel-tags');
const sorted=tags=>JSON.stringify([...tags].sort());
const equal=(a,b)=>sorted(a)===sorted(b);
function classifyTagDrift(expected,actual){
 if(!Array.isArray(expected)||!Array.isArray(actual)||[...expected,...actual].some(t=>typeof t!=='string'))return 'missing_tag_evidence';
 if(equal(expected,actual))return 'exact';
 const norm=tags=>tags.map(t=>t.trim().toLowerCase());
 if(equal(norm(expected),norm(actual)))return 'case_or_whitespace';
 if(equal(ensureCreatorTag(expected,{trimOverflow:true}),actual))return 'creator_normalization';
 const wanted=new Set(expected),observed=new Set(actual);
 const added=actual.filter(t=>!wanted.has(t)),removed=expected.filter(t=>!observed.has(t));
 return added.length&&removed.length?'mixed':added.length?'added_only':removed.length?'removed_only':'multiplicity_changed';
}
function acceptedSnippetReceipt(response,videoId,channelId){
 const s=response?.snippet;
 if(response?.id!==videoId||s?.channelId!==channelId||typeof s.title!=='string'||typeof s.description!=='string'||!Array.isArray(s.tags)||s.tags.some(t=>typeof t!=='string'))return null;
 return {title:s.title,description:s.description,tags:s.tags.slice()};
}
module.exports={classifyTagDrift,acceptedSnippetReceipt};
