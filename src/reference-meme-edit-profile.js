'use strict';
// Style reference, not a license to reuse its footage or audio.
// A combat marker alone is never evidence of a comedic reaction.
const PROFILE=Object.freeze({
 reference:'https://www.youtube.com/shorts/Sdc5wnw1ojo',
 observedAt:'2026-12-12',
 style:'cinematic_reaction_meme',
 sourceSequence:['gameplay_setup','awkward_interaction','reaction_cutaway','gameplay_return','reaction_payoff'],
 audio:'natural_gameplay_with_event_synced_suspense_stings',
 caption:'top_white_bold_black_outline',
 framing:'subject_aware_9_16',
 targetResolution:{width:1080,height:1920},
 approvedAssetCandidates:[
  {kind:'suspense_sting',title:'Suspense Sting Cellos',author:'Qvantor',license:'CC0-1.0',source:'https://freesound.org/people/Qvantor/sounds/879275/',retrievalVerified:false},
  {kind:'dramatic_hit',title:'Dramatic Hit',author:'qubodup',license:'CC0-1.0',source:'https://freesound.org/people/qubodup/sounds/222517/',retrievalVerified:false}
 ],
 referenceMediaReuse:false
});
const finite=n=>typeof n==='number'&&Number.isFinite(n);
const safeText=s=>typeof s==='string'&&s.trim().length>=12&&s.trim().length<=180;
function candidateScene(proof,duration){
 if(!proof||!finite(duration)||duration<7||duration>60||proof.verified!==true||!finite(proof.confidence)||proof.confidence<.9||proof.confidence>1)return false;
 if(!['awkward_interaction','unexpected_reaction','comic_reversal'].includes(proof.kind))return false;
 if(!safeText(proof.setupEvidence)||!safeText(proof.interactionEvidence)||!safeText(proof.payoffEvidence))return false;
 const {start,interaction,returnEnd}=proof;
 return [start,interaction,returnEnd].every(finite)&&start>=0&&interaction-start>=3&&interaction-start<=8&&returnEnd-interaction>=1&&returnEnd-interaction<=4&&returnEnd<=duration;
}
// No external media is authorized merely by a URL, chart or CC label.
// Only local immutable assets whose identity, license and content have been
// separately checked may be admitted to a review plan.
function verifiedAsset(a,kind){
 return a?.kind===kind&&a.rightsVerified===true&&a.contentVerified===true&&a.retrievalVerified===true&&/^[a-f0-9]{64}$/.test(a.sha256||'')&&typeof a.license==='string'&&['CC0-1.0','CC-BY-4.0','CC-BY-3.0','owned'].includes(a.license)&&typeof a.source==='string'&&/^https:\/\//.test(a.source)&&typeof a.attribution==='string'&&a.attribution.trim().length>0&&finite(a.duration)&&a.duration>0;
}
function planMemeEdit({duration,scene,reaction,sting,hook}={}){
 if(!candidateScene(scene,duration))return {state:'held',reason:'no_verified_comedic_interaction'};
 if(!verifiedAsset(reaction,'reaction_video')||reaction.duration<3||!verifiedAsset(sting,'suspense_sting')||sting.duration<.5)return {state:'held',reason:'reaction_or_sting_not_verified'};
 if(typeof hook!=='string'||hook.trim().length<5||hook.trim().length>90||hook.includes('\n'))return {state:'held',reason:'hook_requires_review'};
 const {start,interaction,returnEnd}=scene;
 const first=1.5,final=2.5;
 const timeline=[
  {kind:'gameplay',in:start,out:interaction,audio:'original'},
  {kind:'reaction',asset:reaction.sha256,in:0,out:first,audio:'suspense_sting',transition:'hard_cut'},
  {kind:'gameplay',in:interaction,out:returnEnd,audio:'original',transition:'hard_cut'},
  {kind:'reaction',asset:reaction.sha256,in:0,out:final,audio:'suspense_sting',transition:'hard_cut'}
 ];
 let cursor=0;
 const segments=timeline.map(s=>{const outputStart=cursor;cursor+=s.out-s.in;return {...s,outputStart,outputEnd:cursor};});
 return {state:'review_plan',reference:PROFILE.reference,segments,duration:cursor,stingCueSeconds:[segments[1].outputStart,segments[3].outputStart],hook:hook.trim(),caption:PROFILE.caption,framing:PROFILE.framing,rights:[reaction,sting].map(a=>({source:a.source,license:a.license,attribution:a.attribution,sha256:a.sha256})),publication:false,reviewRequired:true,rendered:false};
}
module.exports={PROFILE,candidateScene,verifiedAsset,planMemeEdit};
