'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {selectArchives,inspectArchive,summarizeDirectory,directoryLocation}=require('../src/cloud-takeout-archive');
function entry(name,size=100){
 const n=Buffer.from(name),h=Buffer.alloc(46);h.writeUInt32LE(0x02014b50);h.writeUInt32LE(size,24);h.writeUInt16LE(n.length,28);return Buffer.concat([h,n]);
}
function fixture(){
 const entries=[entry('Takeout/YouTube and YouTube Music/videos/gameplay.mp4'),entry('Takeout/YouTube and YouTube Music/video metadata/videos.csv'),entry('Takeout/YouTube and YouTube Music/videos/large.mp4',200*1024*1024),entry('../bad.mp4')];
 const directory=Buffer.concat(entries),prefix=Buffer.alloc(128000),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(prefix.length,16);
 const data=Buffer.concat([prefix,directory,end]),archive={'.tag':'file',name:'takeout-20261215T181400Z-001.zip',path_lower:'/originals/takeout-20261215t181400z-001.zip',id:'id:test',rev:'a1',size:data.length,content_hash:'a'.repeat(64)};
 return {data,archive};
}
test('range-only inspection reports video entries and metadata without extraction',async()=>{
 const {data,archive}=fixture();let requested=0;
 const report=await inspectArchive({archive,bearer:'synthetic',fetcher:async(url,opts)=>{
  assert.equal(url,'https://content.dropboxapi.com/2/files/download');
  const [,start,end]=/^bytes=(\d+)-(\d+)$/.exec(opts.headers.Range).map(Number);
  const slice=data.subarray(start,end+1);requested+=slice.length;
  return {status:206,headers:new Headers({'Content-Range':'bytes '+start+'-'+end+'/'+data.length,'Dropbox-API-Result':JSON.stringify(archive)}),body:new ReadableStream({start(c){c.enqueue(slice);c.close();}})};
 }});
 assert.equal(report.media,2);assert.equal(report.metadata,1);assert.equal(report.eligibleMedia,1);assert.equal(report.unsafe,1);assert.equal(report.sourceBytesVerified,false);assert.ok(requested<data.length);
});
test('scope and malformed response fail closed',async()=>{
 const {archive}=fixture();assert.equal(selectArchives([{...archive,path_lower:'/other/'+archive.name}]).length,0);
 await assert.rejects(inspectArchive({archive,bearer:'synthetic',fetcher:async()=>({status:200,headers:new Headers(),body:new ReadableStream({start(c){c.close();}})})}),/Range unsupported/);
 assert.throws(()=>summarizeDirectory(Buffer.alloc(46),1));assert.throws(()=>directoryLocation(Buffer.alloc(22),22));
});


test('hourly archive selection covers each staged archive without increasing per-cycle work',()=>{
 const {chooseArchive}=require('../src/cloud-takeout-archive');
 const {archive}=fixture();
 const archives=Array.from({length:12},(_,i)=>({...archive,name:'takeout-'+i+'.zip'}));
 const seen=new Set();
 for(let hour=0;hour<12;hour++){
  const now=Date.UTC(2026,11,15,0)+hour*3600000;
  const selected=chooseArchive(archives,now);
  seen.add(selected.index);
  assert.deepEqual(chooseArchive(archives,now+1000),selected);
  assert.equal(selected.archive,archives[selected.index]);
 }
 assert.equal(seen.size,12);
 assert.equal(chooseArchive([],0),null);
 assert.throws(()=>chooseArchive(archives,NaN));
});
