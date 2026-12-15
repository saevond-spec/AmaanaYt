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
module.exports={selectArchives,chooseArchive,directoryLocation,summarizeDirectory,inspectArchive};
