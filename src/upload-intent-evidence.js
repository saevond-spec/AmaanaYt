'use strict';
function singleClipDescription(draft) {
 const hasVodTimestamp=/^\d+$/.test(String(draft.vodId||''))&&Number.isFinite(Number(draft.startSeconds));
 const sourceUrl=hasVodTimestamp?'https://www.twitch.tv/videos/'+draft.vodId+'?t='+Math.floor(draft.startSeconds)+'s':
  draft.twitchUrl||'https://clips.twitch.tv/'+draft.twitchClipId;
 return [draft.reason||(draft.discoverySource==='twitch_community_clip'?
  'Gameplay-verified community clip from a Saevond livestream.':'AI-detected highlight from a Saevond livestream.'),
  '',`Full Twitch VOD: ${sourceUrl}`,'','#Saevond #Gaming #Shorts'].join('\n');
}
function legacyClipDescription(draft) {
 if(draft.sourceType!=='twitch_vod'||!['twitch_community_clip','twitch_live_capture','twitch_auto_marker'].includes(draft.discoverySource))return null;
 const vod=/^\d+$/.test(String(draft.vodId||''))&&draft.startSeconds!=null&&Number.isFinite(Number(draft.startSeconds));
 const clip=typeof draft.twitchClipId==='string'&&/^[\w-]+$/.test(draft.twitchClipId);
 const url=typeof draft.twitchUrl==='string'&&/^https:\/\/(?:www\.)?(?:twitch\.tv|clips\.twitch\.tv)\//i.test(draft.twitchUrl);
 return vod||clip||url?singleClipDescription(draft):null;
}
function uploadEvidence(draft) {
 const saved=draft.youtubeUploadMetadata;
 const title=saved?.title??draft.title;
 const reconstructed=typeof draft.description!=='string'||!draft.description.trim()?legacyClipDescription(draft):null;
 const description=saved?.description??(reconstructed||draft.description);
 const duration=saved?.duration??draft.duration;
 const intentAt=draft.youtubeUploadIntentCreatedAt;
 const missing=[];
 if(typeof title!=='string'||!title.trim())missing.push('title');
 if(typeof description!=='string'||!description.trim())missing.push('description');
 if(!Number.isFinite(Number(duration))||Number(duration)<=0)missing.push('duration');
 if(!Number.isFinite(Date.parse(intentAt||'')))missing.push('intent_time');
 return {title,description,duration,intentAt,missing,descriptionProvenance:saved?'recorded_intent':reconstructed?'reconstructed_review_only':'legacy_draft'};
}
module.exports={singleClipDescription,legacyClipDescription,uploadEvidence};
