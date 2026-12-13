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
module.exports={jpegGeometry,verifyThumbnailOutput};
