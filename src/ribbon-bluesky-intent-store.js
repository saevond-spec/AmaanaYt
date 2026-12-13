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
 verified_cid TEXT, verified_at TIMESTAMPTZ, write_attempted_at TIMESTAMPTZ,
 PRIMARY KEY(channel_id,account_did,video_id), UNIQUE(account_did,rkey)
 );
 ALTER TABLE amaana_ribbon_bluesky_intents ADD COLUMN IF NOT EXISTS verified_cid TEXT;
 ALTER TABLE amaana_ribbon_bluesky_intents ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
 ALTER TABLE amaana_ribbon_bluesky_intents ADD COLUMN IF NOT EXISTS write_attempted_at TIMESTAMPTZ;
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
   // Space new intents, including ambiguous or unsuccessful attempts, at least 12 hours apart per account (maximum two per rolling 24 hours).
   const budget=await client.query("SELECT 1 FROM amaana_ribbon_bluesky_intents WHERE channel_id=$1 AND account_did=$2 AND created_at > NOW()-INTERVAL '12 hours' LIMIT 1",[CHANNEL,accountDid]);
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
// Accept only a successful public readback for the exact reserved record.
// This function is internal: its caller must supply the publisher's actual result.
async function saveVerifiedReceipt({pool,intent,receipt,enabled=false,ownerApproved=false}={}){
 if(enabled!==true||ownerApproved!==true||!validDid(intent?.accountDid)||!validVideo(intent?.videoId)||
    !/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/.test(intent?.rkey||''))return false;
 const uri='at://'+intent.accountDid+'/app.bsky.feed.post/'+intent.rkey;
 const permalink='https://bsky.app/profile/'+intent.accountDid+'/post/'+intent.rkey;
 if(receipt?.state!=='public_verified'||receipt?.publicationVerified!==true||receipt?.uri!==uri||
    receipt?.permalink!==permalink||typeof receipt.cid!=='string'||!receipt.cid||receipt.cid.length>200)return false;
 if(!pool||typeof pool.query!=='function')throw Error('AmaanaYT pool required');
 const r=await pool.query(`UPDATE amaana_ribbon_bluesky_intents
    SET verified_cid=$5, verified_at=COALESCE(verified_at,NOW())
    WHERE channel_id=$1 AND account_did=$2 AND video_id=$3 AND rkey=$4
    AND (verified_cid IS NULL OR verified_cid=$5)`,
    [CHANNEL,intent.accountDid,intent.videoId,intent.rkey,receipt.cid]);
 return r.rowCount===1;
}
// One write grant per intent, with a durable 12-hour spacing on actual write grants.
// A lost response consumes the grant; later attempts must reconcile read-only.
async function claimWrite({pool,intent,enabled=false,ownerApproved=false}={}){
 if(enabled!==true||ownerApproved!==true||!validDid(intent?.accountDid)||!validVideo(intent?.videoId)||
    !/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/.test(intent?.rkey||''))return false;
 const c=await pool.connect();
 try{
  await c.query('BEGIN');
  await c.query("SET LOCAL lock_timeout = '5s'");
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",['amaana-ribbon-bluesky:'+intent.accountDid]);
  const r=await c.query(`UPDATE amaana_ribbon_bluesky_intents i SET write_attempted_at=NOW()
   WHERE i.channel_id=$1 AND i.account_did=$2 AND i.video_id=$3 AND i.rkey=$4
   AND i.write_attempted_at IS NULL AND i.verified_at IS NULL
   AND NOT EXISTS(SELECT 1 FROM amaana_ribbon_bluesky_intents a
    WHERE a.channel_id=$1 AND a.account_did=$2 AND a.write_attempted_at>NOW()-INTERVAL '12 hours')`,
   [CHANNEL,intent.accountDid,intent.videoId,intent.rkey]);
  await c.query('COMMIT');return r.rowCount===1;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
module.exports={SCHEMA,tid,reserveIntent,saveVerifiedReceipt,claimWrite};
