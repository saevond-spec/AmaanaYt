'use strict';
// Inspect ZIP central directory only. No extraction, filesystem writes, or media upload.
const MAX_ARCHIVE=2*1024*1024*1024,MAX_DIRECTORY=4*1024*1024,MAX_ENTRIES=10000;
function selectArchives(entries){
 return entries.filter(x=>x?.['.tag']==='file'&&typeof x.name==='string'&&/^takeout-[A-Za-z0-9_-]{1,100}\.zip$/i.test(x.name)&&x.path_lower==='/originals/'+x.name.toLowerCase()&&/^id:[A-Za-z0-9_-]+$/.test(x.id||'')&&typeof x.rev==='string'&&x.rev&&/^[a-f0-9]{64}$/.test(x.content_hash||'')&&Number.isSafeInteger(x.size)&&x.size>=22&&x.size<=MAX_ARCHIVE).sort((a,b)=>a.name.localeCompare(b.name));
}
// Deterministic hourly rotation across the sorted dedicated archive inventory.
// Keeps one archive per cycle, including across process restarts.
function chooseArchive(archives,now){
 if(!Array.isArray(archives)||!archives.length)return null;
 if(!Number.isFinite(now)||now<0)throw Error('Invalid archive clock');
 const index=Math.floor(now/3600000)%archives.length;
 return {archive:archives[index],index};
}
function directoryLocation(tail,size){
 for(let p=tail.length-22;p>=0;p--){
  if(tail.readUInt32LE(p)!==0x06054b50||p+22+tail.readUInt16LE(p+20)!==tail.length)continue;
  const count=tail.readUInt16LE(p+10),length=tail.readUInt32LE(p+12),offset=tail.readUInt32LE(p+16);
  if(tail.readUInt16LE(p+4)||tail.readUInt16LE(p+6)||tail.readUInt16LE(p+8)!==count||count>MAX_ENTRIES||length>MAX_DIRECTORY||offset+length>size-tail.length+p||count===65535||offset===0xffffffff)throw Error('Unsupported ZIP directory');
  return {count,length,offset};
 }
 throw Error('ZIP directory unavailable');
}
function summarizeDirectory(buf,count){
 let p=0,media=0,metadata=0,eligibleMedia=0,unsafe=0,other=0;
 for(let i=0;i<count;i++){
  if(p+46>buf.length||buf.readUInt32LE(p)!==0x02014b50)throw Error('Invalid ZIP entry');
  const flags=buf.readUInt16LE(p+8),method=buf.readUInt16LE(p+10),bytes=buf.readUInt32LE(p+24),n=buf.readUInt16LE(p+28),extra=buf.readUInt16LE(p+30),comment=buf.readUInt16LE(p+32),end=p+46+n+extra+comment;
  if(!n||end>buf.length)throw Error('Invalid ZIP entry bounds');
  const name=buf.subarray(p+46,p+46+n).toString('utf8');p=end;
  if(name.startsWith('/')||name.includes('\\')||name.split('/').includes('..')||/[\x00-\x1f]/.test(name)||flags&1){unsafe++;continue;}
  const youtube=/^(?:Takeout\/)?YouTube and YouTube Music\//i.test(name);
  if(youtube&&/\.(mp4|mov|mkv|webm|avi|m4v|mpeg|mpg)$/i.test(name)){media++;if(bytes>0&&bytes<=128*1024*1024&&[0,8].includes(method))eligibleMedia++;}
  else if(youtube&&/\.(csv|json)$/i.test(name))metadata++;
  else other++;
 }
 if(p!==buf.length)throw Error('Unexpected ZIP directory suffix');
 return {media,metadata,eligibleMedia,unsafe,other};
}
async function readRange({archive,bearer,fetcher,start,end}){
 const expected=end-start+1;
 if(!Number.isSafeInteger(start)||start<0||end>=archive.size||expected<=0||expected>MAX_DIRECTORY)throw Error('Invalid ZIP range');
 const res=await fetcher('https://content.dropboxapi.com/2/files/download',{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),headers:{Authorization:'Bearer '+bearer,'Dropbox-API-Arg':JSON.stringify({path:archive.id,rev:archive.rev}),Range:'bytes='+start+'-'+end}});
 try{
  if(res.status!==206||res.headers.get('Content-Range')!=='bytes '+start+'-'+end+'/'+archive.size||!res.body)throw Error('Range unsupported');
  const m=JSON.parse(res.headers.get('Dropbox-API-Result')||'null');
  if(m?.id!==archive.id||m.rev!==archive.rev||m.size!==archive.size||m.content_hash!==archive.content_hash||m.path_lower!==archive.path_lower)throw Error('Archive identity changed');
  const out=Buffer.alloc(expected);let received=0;
  for await(const chunk of res.body){if(received+chunk.byteLength>expected)throw Error('Range exceeded');out.set(chunk,received);received+=chunk.byteLength;}
  if(received!==expected)throw Error('Incomplete range');return out;
 }finally{if(res.body&&!res.body.locked)await res.body.cancel().catch(()=>{});}
}
async function inspectArchive({archive,bearer,fetcher=fetch}){
 if(!selectArchives([archive]).length)throw Error('Unapproved archive path');
 const start=Math.max(0,archive.size-65557),tail=await readRange({archive,bearer,fetcher,start,end:archive.size-1});
 const loc=directoryLocation(tail,archive.size);
 const buf=loc.length===0?Buffer.alloc(0):loc.offset>=start?tail.subarray(loc.offset-start,loc.offset-start+loc.length):await readRange({archive,bearer,fetcher,start:loc.offset,end:loc.offset+loc.length-1});
 return {...summarizeDirectory(buf,loc.count),archiveBytes:archive.size,archiveDirectoryVerified:true,sourceBytesVerified:false,publication:false};
}
// Read a single exact member from the pinned archive, never writing its path to disk.
async function readMember({archive,bearer,fetcher=fetch,name,onChunk,maxBytes=8*1024*1024}){
 if(!selectArchives([archive]).length||typeof name!=='string'||!/^Takeout\/YouTube and YouTube Music\/(?:videos|video metadata)\/[^/\\\x00-\x1f]+\.(?:csv|json|mp4|mov|webm|mkv)$/i.test(name)||typeof onChunk!=='function'||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>128*1024*1024)throw Error('Unapproved member');
 const range=(start,end)=>readRange({archive,bearer,fetcher,start,end});
 const start=Math.max(0,archive.size-65557),tail=await range(start,archive.size-1),loc=directoryLocation(tail,archive.size);
 const buf=loc.length===0?Buffer.alloc(0):loc.offset>=start?tail.subarray(loc.offset-start,loc.offset-start+loc.length):await range(loc.offset,loc.offset+loc.length-1);
 summarizeDirectory(buf,loc.count);
 let p=0,member=null;
 for(let i=0;i<loc.count;i++){
  const n=buf.readUInt16LE(p+28),extra=buf.readUInt16LE(p+30),comment=buf.readUInt16LE(p+32);
  const raw=buf.subarray(p+46,p+46+n),entryName=raw.toString('utf8');
  if(entryName===name){
   if(member)throw Error('Ambiguous member');
   const flags=buf.readUInt16LE(p+8),method=buf.readUInt16LE(p+10),crc=buf.readUInt32LE(p+16),compressed=buf.readUInt32LE(p+20),bytes=buf.readUInt32LE(p+24),offset=buf.readUInt32LE(p+42),mode=buf.readUInt32LE(p+38)>>>16;
   if(flags&0x2041||![0,8].includes(method)||!bytes||bytes>maxBytes||!compressed||compressed>maxBytes+65536||offset+30>loc.offset||(mode&0xf000)===0xa000)throw Error('Unsupported member');
   member={flags,method,crc,compressed,bytes,offset,raw};
  }
  p+=46+n+extra+comment;
 }
 if(!member)throw Error('Member not found');
 const m=member,h=await range(m.offset,m.offset+29);
 if(h.readUInt32LE(0)!==0x04034b50||h.readUInt16LE(6)!==m.flags||h.readUInt16LE(8)!==m.method||h.readUInt16LE(26)!==m.raw.length)throw Error('Local member mismatch');
 const dataStart=m.offset+30+m.raw.length+h.readUInt16LE(28);
 if(dataStart+m.compressed>loc.offset||!(await range(m.offset+30,m.offset+29+m.raw.length)).equals(m.raw))throw Error('Member bounds mismatch');
 if(m.method===0&&m.compressed!==m.bytes)throw Error('Stored member size mismatch');
 const {Readable}=require('node:stream'),{createInflateRaw}=require('node:zlib');
 const input=Readable.from((async function*(){
  for(let p=dataStart;p<dataStart+m.compressed;p+=MAX_DIRECTORY)yield await range(p,Math.min(dataStart+m.compressed,p+MAX_DIRECTORY)-1);
 })());
 const output=m.method===8?input.pipe(createInflateRaw()):input;
 if(output!==input)input.on('error',e=>output.destroy(e));
 let bytes=0,crc=0xffffffff;
 const hash=require('node:crypto').createHash('sha256');
 const table=Array.from({length:256},(_,i)=>{for(let j=0;j<8;j++)i=(i&1)?(0xedb88320^(i>>>1)):(i>>>1);return i>>>0;});
 try{
  for await(const chunk of output){
   bytes+=chunk.length;if(bytes>m.bytes||bytes>maxBytes)throw Error('Expanded member exceeded bounds');
   for(const b of chunk)crc=(table[(crc^b)&255]^(crc>>>8))>>>0;
   hash.update(chunk);await onChunk(chunk);
  }
  if(bytes!==m.bytes||((crc^0xffffffff)>>>0)!==m.crc)throw Error('Member integrity mismatch');
  return {bytes,sha256:hash.digest('hex'),memberCrcVerified:true,sourceIdentityVerified:false,publication:false};
 }finally{input.destroy();output.destroy();}
}
module.exports={selectArchives,chooseArchive,directoryLocation,summarizeDirectory,inspectArchive,readMember};
