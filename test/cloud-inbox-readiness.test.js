'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createCloudInbox}=require('../src/cloud-original-inbox');
function fixture({tokenStatus=200,folderStatus=200,folderBody={entries:[],has_more:false}}={}){
 const store={getCloudOwnerGrant:async()=>({key:'testAppKey',refresh:'synthetic-refresh',appFolderConfirmed:true}),saveCloudInboxReport:async()=>{}};
 const calls=[];
 const worker=createCloudInbox({store,env:{},clock:()=>1000000,logger:{},fetcher:async(url)=>{
  calls.push(url);
  const token=url.endsWith('/token'),status=token?tokenStatus:folderStatus;
  return {ok:status===200,status,json:async()=>token?{access_token:'synthetic-access',expires_in:3600}:folderBody};
 }});
 return {worker,calls};
}
test('renewable grant refresh and empty inbox are distinguished',async()=>{
 const f=fixture(),r=await f.worker.run();
 assert.equal(r.state,'inbox_observed');assert.equal(r.refreshVerified,true);assert.equal(r.entries,0);assert.equal(r.publication,false);
});
test('missing dedicated Originals folder is identified without exposing provider payload',async()=>{
 const f=fixture({folderStatus:409,folderBody:{error:{'.tag':'path',path:{'.tag':'not_found'}},secret:'never-report'}});
 const r=await f.worker.run();assert.equal(r.state,'originals_folder_missing');assert.equal(r.refreshVerified,true);assert.equal(r.stage,'folder_listing');assert.equal(JSON.stringify(r).includes('never-report'),false);
});
test('rejected grant is distinguished from empty media inbox',async()=>{
 const f=fixture({tokenStatus:401}),r=await f.worker.run();assert.equal(r.state,'authorization_rejected');assert.equal(r.refreshVerified,false);assert.equal(r.stage,'token_refresh');assert.equal(f.calls.length,1);
});
