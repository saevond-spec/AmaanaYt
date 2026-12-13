'use strict';
// Explicitly injected AmaanaYT PostgreSQL client pool. Never connects or migrates on import.
const crypto=require('node:crypto');
const ALPHABET='234567abcdefghijklmnopqrstuvwxyz';
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
const validDid=x=>typeof x==='string'&&/^did:plc:[a-z2-7]{24}$/.test(x);
const validVideo=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{11}$/.test(x);
function tid(now=Date.now(),clock=crypto.randomInt(1024)){
 if(!Number.isSafeInteger(now)||now<0||!Number.isInteger(clock)||clock<0||clock>1023)throw Error('Invalid TID input');
 let n=(BigInt(now)*1000n<<10n)|BigInt(clock);
 if(n>=(1n<<63n))throw Error('TID overflow');
 let out='';for(let i=0;i<13;i++){out=ALPHABET[Number(n&31n)]+out;n>>=5n;}return out;
}
const SCHEMA=`
 CREATE TABLE IF NOT EXISTS amaana_ribbon_bluesky_intents (
 channel_id TEXT NOT NULL CHECK(channel_id='UC8C-RJ78JgAYHcNzptz2r7w'),
 account_did TEXT NOT NULL, video_id TEXT NOT NULL, rkey TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(channel_id,account_did,video_id), UNIQUE(account_did,rkey)
 );
`;
async function reserveIntent({pool,accountDid,videoId,enabled=false,ownerApproved=false}={}){
 if(enabled!==true||ownerApproved!==true||!validDid(accountDid)||!validVideo(videoId))return {state:'not_authorized'};
 if(!pool||typeof pool.connect!=='function')throw Error('AmaanaYT pool required');
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  await client.query("SET LOCAL lock_timeout = '5s'");
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",['amaana-ribbon-bluesky:'+accountDid]);
  const existing=await client.query('SELECT video_id,account_did,rkey,created_at FROM amaana_ribbon_bluesky_intents WHERE channel_id=$1 AND account_did=$2 AND video_id=$3',[CHANNEL,accountDid,videoId]);
  let row=existing.rows[0];
  if(!row){
   // Cap new intents, including ambiguous or unsuccessful attempts, to one per rolling day per account.
   const budget=await client.query("SELECT 1 FROM amaana_ribbon_bluesky_intents WHERE channel_id=$1 AND account_did=$2 AND created_at > NOW()-INTERVAL '24 hours' LIMIT 1",[CHANNEL,accountDid]);
   if(budget.rows.length){await client.query('COMMIT');return {state:'daily_limit'};}
   const clock=await client.query('SELECT NOW() AS at');
   const at=new Date(clock.rows[0].at);
   const inserted=await client.query('INSERT INTO amaana_ribbon_bluesky_intents(channel_id,account_did,video_id,rkey,created_at) VALUES($1,$2,$3,$4,$5) RETURNING video_id,account_did,rkey,created_at',[CHANNEL,accountDid,videoId,tid(at.getTime()),at]);
   row=inserted.rows[0];
  }
  await client.query('COMMIT');
  return {state:'reserved',intent:{videoId:row.video_id,accountDid:row.account_did,rkey:row.rkey,createdAt:new Date(row.created_at).toISOString()}};
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}
module.exports={SCHEMA,tid,reserveIntent};
