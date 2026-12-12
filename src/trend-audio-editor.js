'use strict';
// Dated research is not a license. Chart tracks remain native-Shorts-only unless
// separately licensed. These two actual source files are independently CC0.
const fs=require('node:fs/promises'),path=require('node:path');
const {createHash}=require('node:crypto');
const {execFile}=require('node:child_process');
const exec=require('node:util').promisify(execFile);
const snapshot={observedAt:'2026-12-12',expiresAt:'2026-12-19T00:00:00Z',
 chart:'https://clipmusic.ai/charts/youtube-shorts',formatSource:'https://tryvolume.app/working/gaming',
 sounds:[{rank:2,title:'Heartburn (Chaos Controlled + Reverb)'},{rank:3,title:'numeros caindo'},{rank:4,title:'Raya (Slowed)'},{rank:8,title:'MONTAGEM POLYCHROME (Super Slowed)'},{rank:9,title:'Disposal Unit (Imperium Mix)'},{rank:12,title:'COMFORT FUNK VIBES (Super Slowed)'}]};
const assets=[
 {name:'music.ogg',title:'Phonk sample',author:'Zanahary',license:'CC0-1.0',bpm:140,bytes:579150,sha1:'3c01990444594e4631f16586a3d82128a399234e',source:'https://commons.wikimedia.org/wiki/File:Phonk_sample.ogg',url:'https://upload.wikimedia.org/wikipedia/commons/2/2c/Phonk_sample.ogg'},
 {name:'impact.wav',title:'Phonk Perc Metal (2) Sample audio',author:'UnKnownrNone',license:'CC0-1.0',bytes:264644,sha1:'fe44d7172121b331ca823a4c18168eceeee24b77',source:'https://commons.wikimedia.org/wiki/File:Phonk_Perc_Metal_(2)_Sample_audio.wav',url:'https://upload.wikimedia.org/wikipedia/commons/7/75/Phonk_Perc_Metal_%282%29_Sample_audio.wav'}];
function active(now=Date.now()){return Number.isFinite(now)&&now>=Date.parse(snapshot.observedAt)&&now<Date.parse(snapshot.expiresAt);}
function verifyAsset(asset,data){return Buffer.isBuffer(data)&&data.length===asset.bytes&&createHash('sha1').update(data).digest('hex')===asset.sha1;}
async function loadAsset(asset,dir,fetcher=fetch){
 const target=path.join(dir,asset.name);
 let data;try{data=await fs.readFile(target);}catch{}
 if(!verifyAsset(asset,data)){
  const response=await fetcher(asset.url,{redirect:'error',signal:AbortSignal.timeout(20000),headers:{'User-Agent':'AmaanaYT/1.1 (licensed media retrieval)'}});
  if(!response.ok||!response.body)throw Error('audio_source_unavailable');
  const chunks=[];let bytes=0;
  for await(const chunk of response.body){bytes+=chunk.length;if(bytes>asset.bytes)throw Error('audio_size_mismatch');chunks.push(Buffer.from(chunk));}
  data=Buffer.concat(chunks);
  if(!verifyAsset(asset,data))throw Error('audio_checksum_mismatch');
  await fs.writeFile(target,data,{mode:0o600});
 }
 return target;
}
// Original audio stays audible. No pitch shifting or unlicensed trend track.
function filterGraph(duration,hasAudio){
 if(!Number.isFinite(duration)||duration<5||duration>60)throw Error('invalid_duration');
 const beat=60/140,accent=Math.round(1/beat)*beat;
 const ms=Math.round(accent*1000);
 const fade=Math.max(0,duration-.35).toFixed(3);
 const music='[1:a]aresample=48000,aformat=channel_layouts=stereo,volume=0.13,atrim=duration='+duration+',afade=t=out:st='+fade+':d=0.35[m]';
 const impact='[2:a]aresample=48000,aformat=channel_layouts=stereo,volume=0.18,adelay='+ms+':all=1,apad,atrim=duration='+duration+'[s]';
 const game=hasAudio?'[0:a:0]aresample=48000,aformat=channel_layouts=stereo,volume=0.85[g];':'';
 const mix=(hasAudio?'[g][m][s]amix=inputs=3':'[m][s]amix=inputs=2')+':duration=longest:normalize=0,alimiter=limit=0.89:level=0,atrim=duration='+duration+'[a]';
 return game+music+';'+impact+';'+mix;
}
async function edit({binary,input,output,duration,work,now=Date.now(),fetcher=fetch}){
 if(!active(now))throw Error('trend_snapshot_expired');
 if(!binary||!Number.isFinite(duration)||duration<5||duration>60)throw Error('invalid_media');
 const audio=await Promise.all(assets.map(a=>loadAsset(a,work,fetcher)));
 const probe=await exec(binary,['-nostdin','-hide_banner','-i',input,'-t','0.1','-f','null','-'],{timeout:15000,maxBuffer:65536});
 const hasAudio=/Stream #0:\d+(?:\([^)]*\))?: Audio:/.test(probe.stderr);
 await exec(binary,['-nostdin','-v','error','-i',input,'-stream_loop','-1','-i',audio[0],'-i',audio[1],'-filter_complex_threads','1','-filter_complex',filterGraph(duration,hasAudio),'-map','0:v:0','-map','[a]','-c:v','copy','-c:a','aac','-b:a','160k','-t',String(duration),'-movflags','+faststart',output],{timeout:90000,maxBuffer:65536});
 await exec(binary,['-nostdin','-v','error','-xerror','-i',output,'-map','0:a:0','-f','null','-'],{timeout:30000,maxBuffer:65536});
 return {style:'phonk_beat_and_percussion',sourceAudioPreserved:hasAudio,assets:assets.map(a=>({title:a.title,author:a.author,license:a.license,source:a.source,sha1:a.sha1})),chartTrackUsed:false,additionalPaidCalls:0};
}
// Bounded real-media proof: one encode, no full-source motion scan.
// The tempo-grid accent is an editing effect, not a claim about gameplay events.
function fastGraph(duration,hasAudio){
 const beat=60/140,accent=(Math.round(1/beat)*beat).toFixed(3);
 const end=(Number(accent)+.24).toFixed(3);
 const visual="[0:v:0]fps=24,scale=360:640:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear,pad=360:640:(ow-iw)/2:(oh-ih)/2:black,setsar=1,eq=contrast='1+0.06*between(t,"+accent+","+end+")':eval=frame[v]";
 return visual+';'+filterGraph(duration,hasAudio);
}
async function editOwnedPreview({binary,input,output,work,now=Date.now(),fetcher=fetch,onStage=()=>{}}){
 if(!active(now)||!binary)throw Error('trend_preview_unavailable');
 const duration=10;
 onStage('audio_asset_retrieval');
 const audio=await Promise.all(assets.map(a=>loadAsset(a,work,fetcher)));
 onStage('audio_asset_verified');
 const probe=await exec(binary,['-nostdin','-hide_banner','-threads','1','-i',input,'-t','0.1','-f','null','-'],{timeout:20000,maxBuffer:65536});
 const hasAudio=/Stream #0:\d+(?:\([^)]*\))?: Audio:/.test(probe.stderr);
 onStage('single_pass_edit');
 await exec(binary,['-nostdin','-v','error','-threads','1','-i',input,'-stream_loop','-1','-i',audio[0],'-i',audio[1],'-filter_complex_threads','1','-filter_complex',fastGraph(duration,hasAudio),'-map','[v]','-map','[a]','-c:v','libx264','-threads','1','-preset','ultrafast','-crf','24','-pix_fmt','yuv420p','-c:a','aac','-b:a','128k','-t',String(duration),'-movflags','+faststart',output],{timeout:120000,maxBuffer:65536});
 onStage('full_preview_decode');
 await exec(binary,['-nostdin','-v','error','-xerror','-threads','1','-i',output,'-map','0:v:0','-map','0:a:0','-f','null','-'],{timeout:45000,maxBuffer:65536});
 return {style:'phonk_tempo_grid_accent',sourceAudioPreserved:hasAudio,assets:assets.map(a=>({title:a.title,author:a.author,license:a.license,source:a.source,sha1:a.sha1})),chartTrackUsed:false,previewOnly:true,gameplaySemanticsVerified:false,additionalPaidCalls:0};
}
module.exports={snapshot,assets,active,verifyAsset,loadAsset,filterGraph,edit,fastGraph,editOwnedPreview};
