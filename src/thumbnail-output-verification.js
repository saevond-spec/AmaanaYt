'use strict';
// Validate actual JPEG frame geometry, not the advertised source variant.
// A successful upload response is not proof of public thumbnail appearance.
function jpegGeometry(bytes){
 if(!Buffer.isBuffer(bytes)||bytes.length<20||bytes[0]!==255||bytes[1]!==216||bytes[bytes.length-2]!==255||bytes[bytes.length-1]!==217)throw Error('Invalid or truncated JPEG');
 let pos=2;
 const frames=new Set([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf]);
 while(pos<bytes.length-2){
  if(bytes[pos++]!==255)throw Error('Invalid JPEG marker');
  while(bytes[pos]===255)pos++;
  const marker=bytes[pos++];
  if(marker===0xda||marker===0xd9)break;
  if(marker===0x01||(marker>=0xd0&&marker<=0xd7))continue;
  if(pos+2>bytes.length)throw Error('Incomplete JPEG segment');
  const size=bytes.readUInt16BE(pos);
  if(size<2||pos+size>bytes.length)throw Error('Incomplete JPEG segment');
  if(frames.has(marker)){
   if(size<8)throw Error('Incomplete JPEG frame');
   const height=bytes.readUInt16BE(pos+3),width=bytes.readUInt16BE(pos+5);
   if(!width||!height)throw Error('Invalid JPEG dimensions');
   return {width,height};
  }
  pos+=size;
 }
 throw Error('JPEG frame unavailable');
}
function verifyThumbnailOutput(bytes){
 // Conservative API budget, independent of larger Studio UI limits.
 if(!Buffer.isBuffer(bytes)||bytes.length>2*1024*1024)throw Error('Thumbnail exceeds conservative upload budget');
 const {width,height}=jpegGeometry(bytes);
 if(width<640||width>3840||height<360||height>2160||Math.abs(height-width*9/16)>1)throw Error('Thumbnail output dimensions are outside landscape quality bounds');
 return {width,height,bytes:bytes.length,geometryVerified:true,visualQuality:'unverified',publicationVerified:false};
}
// Low-cost decoded-image screen, not a gameplay or aesthetic classifier.
// Reject flat/near-blank inputs before adding text or reserving upload quota.
function thumbnailSourceSignal(gray,width=64,height=36){
 if(!Buffer.isBuffer(gray)||!Number.isInteger(width)||!Number.isInteger(height)||
    width<2||height<2||gray.length!==width*height)throw Error('Invalid thumbnail signal sample');
 const histogram=new Uint32Array(256);
 let edges=0,pairs=0;
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const i=y*width+x,v=gray[i];histogram[v]++;
  if(x){pairs++;if(Math.abs(v-gray[i-1])>=18)edges++;}
  if(y){pairs++;if(Math.abs(v-gray[i-width])>=18)edges++;}
 }
 const quantile=q=>{let sum=0;const threshold=Math.ceil(gray.length*q);
  for(let i=0;i<256;i++){sum+=histogram[i];if(sum>=threshold)return i;}return 255;};
 const luminanceSpread=quantile(.95)-quantile(.05);
 const edgeFraction=edges/pairs;
 return {luminanceSpread,edgeFraction,nonBlankSignal:luminanceSpread>=32&&edgeFraction>=.015,
  semanticGameplayVerified:false,visualQualityVerified:false};
}
// Compare two safe panel regions using decoded luminance and local gradients.
 // Edge density is a proxy for visual detail, not a subject detector.
function thumbnailCompositionSignal(gray,width=64,height=36){
 if(!Buffer.isBuffer(gray)||!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||
    width<32||height<18||gray.length!==width*height)throw Error('Invalid thumbnail composition sample');
 const measure=(top,bottom)=>{
  let sum=0,squared=0,n=0,edges=0,pairs=0;
  const xEnd=Math.floor(width*.78);
  for(let y=top;y<bottom;y++)for(let x=0;x<xEnd;x++){
   const i=y*width+x,v=gray[i];sum+=v;squared+=v*v;n++;
   if(x){pairs++;if(Math.abs(v-gray[i-1])>=18)edges++;}
   if(y>top){pairs++;if(Math.abs(v-gray[i-width])>=18)edges++;}
  }
  const deviation=Math.sqrt(Math.max(0,squared/n-(sum/n)**2));
  const edgeFraction=edges/Math.max(1,pairs);
  return {edgeFraction:Number(edgeFraction.toFixed(4)),luminanceDeviation:Number(deviation.toFixed(2)),
   clutter:Number((.75*edgeFraction+.25*Math.min(1,deviation/64)).toFixed(4))};
 };
 const upper=measure(Math.floor(height*.045),Math.ceil(height*.345));
 const lower=measure(Math.floor(height*.655),Math.ceil(height*.955));
 // Require a meaningful gain to change the established bottom-left layout.
 const placement=upper.clutter+.10<lower.clutter?'top_left':'bottom_left';
 return {placement,upper,lower,method:'local_luminance_gradient_v1',subjectRecognitionVerified:false};
}

const READBACK_SAMPLE_BYTES=64*36*3;
function thumbnailDistance(a,b){
 if(!Buffer.isBuffer(a)||!Buffer.isBuffer(b)||a.length!==READBACK_SAMPLE_BYTES||b.length!==READBACK_SAMPLE_BYTES)throw Error('Invalid RGB sample');
 let sum=0;for(let i=0;i<a.length;i++)sum+=Math.abs(a[i]-b[i]);
 return sum/a.length;
}
// Conservative decoded-image similarity; identical source and candidate are
// inconclusive. Never equate a CDN match with quality or audience performance.
function compareThumbnailReadback(source,candidate,observed){
 const candidateDelta=thumbnailDistance(candidate,observed);
 const sourceDelta=thumbnailDistance(source,observed);
 const editDelta=thumbnailDistance(source,candidate);
 const matched=editDelta>=4&&candidateDelta<=3&&sourceDelta>=candidateDelta+3;
 return {state:matched?'public_cdn_match':editDelta<4?'indistinguishable_edit':'public_cdn_unconfirmed',
  publicationVerified:matched,method:'rgb64x36_v1',candidateDelta:Number(candidateDelta.toFixed(3)),
  sourceDelta:Number(sourceDelta.toFixed(3)),editDelta:Number(editDelta.toFixed(3)),
  audiencePerformanceVerified:false};
}
async function fetchPublicThumbnailReadback(videoId,{fetchImpl=fetch}={}){
 if(!/^[A-Za-z0-9_-]{11}$/.test(videoId))throw Error('Invalid video ID');
 const url='https://i.ytimg.com/vi/'+videoId+'/maxresdefault.jpg';
 const response=await fetchImpl(url,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000)});
 if(!response.ok||!response.body||!/^image\/jpeg(?:;|$)/i.test(response.headers.get('content-type')||''))throw Error('Public JPEG unavailable');
 if(Number(response.headers.get('content-length'))>2*1024*1024)throw Error('Public JPEG exceeds bound');
 const chunks=[];let size=0;
 for await(const chunk of response.body){size+=chunk.length;if(size>2*1024*1024)throw Error('Public JPEG exceeds bound');chunks.push(Buffer.from(chunk));}
 const bytes=Buffer.concat(chunks);
 const geometry=jpegGeometry(bytes);
 if(geometry.width<1280||geometry.height<720||Math.abs(geometry.width/geometry.height-16/9)>.03)throw Error('Public HD JPEG unavailable');
 return bytes;
}

module.exports={jpegGeometry,verifyThumbnailOutput,thumbnailSourceSignal,thumbnailCompositionSignal,compareThumbnailReadback,fetchPublicThumbnailReadback};
