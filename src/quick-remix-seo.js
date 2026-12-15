'use strict';
const {ensureCreatorTag}=require('./channel-tags');
const {normalizeSource}=require('./seo-package');
const {localDescriptionEdit}=require('./local-description-fallback');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
const escapeHtml=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function safeText(v,n){return typeof v==='string'&&v.trim()&&v.length<=n&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)?v.trim():'';}
function buildPackage(live,record,mode='full'){
 if(live?.snippet?.channelId!==CHANNEL||live.status?.privacyStatus!=='public'||live.snippet?.liveBroadcastContent!=='none')throw Error('Owned public video required');
 const source=normalizeSource(live),title=safeText(source.title,100);
 if(!title)throw Error('Source title unavailable');
 const cached=record?.package;
 const matching=mode==='full'&&record?.videoId===live.id&&record.source?.channelId===CHANNEL&&record.source?.privacyStatus==='public'&&record.source.title===source.title&&record.source.description===source.description&&JSON.stringify(record.source.tags)===JSON.stringify(source.tags);
 const proposalTitle=safeText(cached?.titles?.hybrid?.[0]||cached?.titles?.search?.[0],100);
 const proposalDescription=safeText(cached?.description,5000);
 const useCached=matching&&record.status==='ready'&&Array.isArray(cached?.missingEvidence)&&cached.missingEvidence.length===0&&proposalTitle&&proposalDescription&&!/\[(?:add|insert|confirm|provide)[^\]]*\]/i.test(proposalDescription)&&Buffer.byteLength(proposalDescription)<=5000&&!cached.localDescriptionOnly;
 const local=mode==='full'?localDescriptionEdit(source):null;
 const chosenTitle=useCached?proposalTitle:mode==='full'?title:'Gameplay highlight | Saevond';
 const hashtags=['#Shorts','#Gaming','#Saevond'];
 const tagInput=useCached?cached.tags:mode==='full'?source.tags:[];
 const tags=ensureCreatorTag([...(Array.isArray(tagInput)?tagInput.filter(x=>typeof x==='string'&&x.trim()&&x.length<=60&&!/[\r\n\u0000-\u001f]/.test(x)):[]),'gaming','shorts'],{maxCharacters:450,maxTags:20,trimOverflow:true});
 let description=useCached?proposalDescription:mode==='full'?(local?.description||source.description||title):'Gameplay excerpt from Saevond. Original video: https://www.youtube.com/watch?v='+live.id;
 const missing=hashtags.filter(h=>!description.toLowerCase().includes(h.toLowerCase()));
 if(missing.length&&Buffer.byteLength(description+'\n\n'+missing.join(' '))<=5000)description+='\n\n'+missing.join(' ');
 if(Buffer.byteLength(description)>5000)description=mode==='full'?title+'\n\n'+hashtags.join(' '):'Gameplay excerpt from Saevond.\n\n'+hashtags.join(' ');
 return {title:chosenTitle,description,tags,hashtags,keywords:tags.filter(x=>x.toLowerCase()!=='@saevond'),pinnedComment:'What was your favorite part? Let me know below!',thumbnail:'Choose a clear frame showing the actual gameplay moment. Avoid misleading overlays.',basis:useCached?'Existing ready SEO package; metadata matches current video.':mode==='full'?'Source metadata and local cleanup; no fresh market or visual evidence.':'Generic highlight metadata; exact event not visually verified.',automaticPublication:false};
}
function resultPage(pkg,{token,reason}={}){
 const fields=[['Title',pkg.title],['Description',pkg.description],['Tags',pkg.tags.join(', ')],['Hashtags',pkg.hashtags.join(' ')],['Search keywords',pkg.keywords.join(', ')],['Pinned comment',pkg.pinnedComment],['Thumbnail recommendation',pkg.thumbnail]];
 const media=typeof token==='string'&&/^[a-f0-9]{48}$/.test(token)?'<p><a href="/quick-remix/media/'+token+'">Save prepared MP4</a></p><p>Open YouTube, select the saved video, add music and publish. Video link expires after 10 minutes.</p>':'<p>Video not prepared: '+escapeHtml(reason||'Original unavailable')+'</p><p>SEO is available independently. You can save your own video from YouTube Studio if the original is unavailable.</p>';
 return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Quick Remix SEO</title><link rel="stylesheet" href="/edit-review.css"></head><body><main><h1>Your Quick Remix package</h1>'+media+'<p>'+escapeHtml(pkg.basis)+'</p>'+fields.map(([name,value])=>'<p><label>'+escapeHtml(name)+'<textarea readonly rows="'+(name==='Description'?7:3)+'" style="display:block;width:100%;font-size:16px">'+escapeHtml(value)+'</textarea></label></p>').join('')+'<p>Tap and hold to copy a field. No changes have been published.</p><p><a href="/quick-remix">Prepare another Short</a></p></main></body></html>';
}
module.exports={buildPackage,resultPage};
