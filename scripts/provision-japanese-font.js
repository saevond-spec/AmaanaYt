'use strict';
// Optional, pinned build-time font asset. No runtime font downloads or YouTube calls.
// Noto Sans JP Bold, SIL OFL 1.1. Checksum cross-checked against published asset lock.
// https://github.com/notofonts/noto-cjk/tree/Sans2.004/Sans
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const root='https://raw.githubusercontent.com/notofonts/noto-cjk/Sans2.004/Sans/';
const roots=[root,'https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/','https://raw.githubusercontent.com/googlefonts/noto-cjk/Sans2.004/Sans/'];
const expected='1b0edfb500b73a4fa8a4fcaae1bbbd403994e08e73e3e0da37e70d3853f42c5f';
const dir=path.join(__dirname,'..','node_modules','.cache','amaana-lumen');
const fontPath=path.join(dir,'NotoSansJP-Bold.otf'),licensePath=path.join(dir,'OFL.txt');
function validFont(bytes){
 return Buffer.isBuffer(bytes)&&bytes.length>4&&bytes.length<=4800000&&bytes.subarray(0,4).toString('ascii')==='OTTO'&&crypto.createHash('sha256').update(bytes).digest('hex')===expected;
}
function validLicense(bytes){return Buffer.isBuffer(bytes)&&bytes.length<=32000&&/SIL OPEN FONT LICENSE/i.test(bytes.toString('utf8'));}
async function bounded(url,max){
 const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(20000)});
 if(!r.ok||!r.body)throw Error('asset_unavailable');
 let size=0;const chunks=[];
 for await(const chunk of r.body){size+=chunk.length;if(size>max)throw Error('asset_too_large');chunks.push(Buffer.from(chunk));}
 return Buffer.concat(chunks);
}
async function main(){
 if(process.env.RENDER!=='true')return;
 try{
  await fs.mkdir(dir,{recursive:true});
  let existing=false;
  try{existing=validFont(await fs.readFile(fontPath))&&validLicense(await fs.readFile(licensePath));}catch{}
  if(!existing){
   await fs.rm(fontPath,{force:true});
   let font=null,license=null;
   for(let i=0;i<roots.length;i++){
    let stage='font_fetch';
    try{
     const f=await bounded(roots[i]+'SubsetOTF/JP/NotoSansJP-Bold.otf',4800000);
     stage='font_checksum';
     if(!validFont(f))throw Error('asset_validation_failed');
     stage='license_fetch';
     const l=await bounded(roots[i]+'LICENSE',32000);
     stage='license_validation';
     if(!validLicense(l))throw Error('asset_validation_failed');
     font=f;license=l;break;
    }catch(error){
     const reason=String(error.message||'').match(/^(asset_unavailable|asset_too_large|asset_validation_failed|fetch failed|The operation was aborted due to timeout)$/)?.[0]||'asset_read_error';
     console.warn(JSON.stringify({event:'amaana_lumen_font_source',sourceIndex:i,stage,reason}));
    }
   }
   if(!font||!license)throw Error('all_font_sources_unavailable');
   await fs.writeFile(licensePath,license,{mode:0o644});
   const temp=fontPath+'.tmp';
   try{await fs.writeFile(temp,font,{mode:0o644});await fs.rename(temp,fontPath);}finally{await fs.rm(temp,{force:true});}
  }
  console.log(JSON.stringify({event:'amaana_lumen_font_build',state:'verified',version:'Sans2.004'}));
 }catch{
  try{await fs.rm(fontPath,{force:true});}catch{}
  console.warn(JSON.stringify({event:'amaana_lumen_font_build',state:'unavailable',version:'Sans2.004'}));
 }
}
if(require.main===module)void main();
module.exports={fontPath,licensePath,validFont,validLicense,expected};
