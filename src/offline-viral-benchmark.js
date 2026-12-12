'use strict';
const {youtubeTagCharacters}=require('./channel-tags');
const normal=s=>String(s||'').normalize('NFKC').trim().toLowerCase().replace(/\s+/gu,' ');
const validInt=v=>v!==null&&v!==undefined&&/^\d+$/.test(String(v))&&Number.isSafeInteger(Number(v))?Number(v):null;
function auditDraft(source,draft){
 const fail=reason=>({ok:false,reason});
 if(source?.privacyStatus!=='public'||!draft||draft.state!=='draft_ready'||draft.automaticPublication!==false)return fail('missing_or_ineligible_draft');
 const p=draft.proposal;
 if(!p||typeof p.title!=='string'||typeof source.title!=='string'||p.title!==source.title.trim().replace(/[ \t]+/g,' ')&&p.title!==source.title||
 p.title.length>100||p.description!==source.description||typeof p.description!=='string'||Buffer.byteLength(p.description,'utf8')>5000||
 !Array.isArray(p.tags)||p.tags.length>30||p.tags.some(t=>typeof t!=='string'||!t.trim()||/[\u0000-\u001f\u007f]/u.test(t))||youtubeTagCharacters(p.tags)>500)return fail('invalid_or_changed_source');
 const original=Array.isArray(source.tags)?source.tags:[];
 const existing=new Set(original.map(normal).filter(Boolean));
 const next=new Set(p.tags.map(normal));
 for(const t of existing)if(t!=='saevond'&&!next.has(t))return fail('existing_tag_removed');
 if(!next.has('@saevond'))return fail('missing_creator_tag');
 const titleWords=' '+(normal(source.title).match(/[\p{L}\p{N}]+/gu)||[]).join(' ')+' ';
 for(const t of next){
  if(t==='@saevond'||existing.has(t))continue;
  const phrase=(t.match(/[\p{L}\p{N}]+/gu)||[]).join(' ');
  if(!phrase||!titleWords.includes(' '+phrase+' '))return fail('unsupported_new_tag');
 }
 const changedTitle=p.title!==source.title,changedTags=JSON.stringify(p.tags)!==JSON.stringify(original);
 if(!changedTitle&&!changedTags)return fail('no_change');
 return {ok:true,scope:'narrow_metadata_only',changedTitle,changedTags,proposal:p};
}
function benchmark(rows,total=rows.length){
 const report={version:1,scope:'current_public_draft_receipts',totalDraftReceipts:total,reviewed:rows.length,validated:0,rejected:0,tagOnly:0,titleWhitespaceOnly:0,titleAndTags:0,reasons:{},lifetimeViewCountKnown:0,observedLifetimeViews:0,searchBaselineVideos:0,youtubeSearchViews28d:0,googleBaselineVideos:0,googleImpressions28d:0,googleClicks28d:0,fullSeoVerified:0,newlyPublished:0,additionalAiCalls:0,additionalYoutubeApiCalls:0};
 for(const row of rows){
  const a=auditDraft(row.source,row.draft);
  if(!a.ok){report.rejected++;report.reasons[a.reason]=(report.reasons[a.reason]||0)+1;continue;}
  report.validated++;
  if(a.changedTitle&&a.changedTags)report.titleAndTags++;else if(a.changedTitle)report.titleWhitespaceOnly++;else report.tagOnly++;
  const views=validInt(row.source.viewCount);
  if(views!==null){report.lifetimeViewCountKnown++;report.observedLifetimeViews+=views;}
  const search=validInt(row.youtubeSearchViews);
  if(search!==null){report.searchBaselineVideos++;report.youtubeSearchViews28d+=search;}
  const imp=validInt(row.googleImpressions),clicks=validInt(row.googleClicks);
  if(imp!==null&&clicks!==null&&clicks<=imp){report.googleBaselineVideos++;report.googleImpressions28d+=imp;report.googleClicks28d+=clicks;}
 }
 report.scenarios=report.searchBaselineVideos>0?[0,5,10,20].map(pct=>({assumedRelativeChangePct:pct,additionalYoutubeSearchViews28d:Math.round(report.youtubeSearchViews28d*pct/100)})):null;
 report.scenarioMeaning='sensitivity_only_not_prediction_or_measured_lift; latest available complete 28-day per-video windows within 45 days; windows may differ';
 report.viralProbability=null;
 return report;
}
module.exports={auditDraft,benchmark};
