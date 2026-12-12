'use strict';
// Exact approved artifact only; existing isolated Neon runtime connection.
const fs=require('node:fs/promises'),crypto=require('node:crypto');
const {connectionOptions}=require('./native-clips-shadow');
const SLOT='dec12-approved-fight',HASH='47053ed9ec05cf59368e54c2e947090ab1cbfe66177c08aa8a24023bb090b80b',SIZE=1241497;
function validBytes(bytes){return Buffer.isBuffer(bytes)&&bytes.length===SIZE&&crypto.createHash('sha256').update(bytes).digest('hex')===HASH;}
function validEvidence(e){return e?.sha256===HASH&&Math.abs(e.duration-13.01)<=.02&&e.plan?.eventType==='fight'&&typeof e.plan.draftId==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(e.plan.clipId||'')&&/^\d+$/.test(String(e.owner||''))&&Number.isFinite(e.plan.start)&&Number.isFinite(e.plan.end)&&Math.abs(e.plan.end-e.plan.start-13)<.01;}
async function withDatabase(env,Pool,action){
 const pool=new Pool(connectionOptions(env));pool.on?.('error',()=>{});
 try{
  const r=await pool.query("SELECT current_database() AS db,current_user AS role,has_table_privilege(current_user,'public.amaana_approved_short_artifact','SELECT') AS readable,has_table_privilege(current_user,'public.amaana_approved_short_artifact','INSERT') AS insertable,has_table_privilege(current_user,'public.amaana_approved_short_artifact','UPDATE') AS updateable,has_table_privilege(current_user,'public.amaana_approved_short_artifact','DELETE') AS deletable");
  const v=r.rows?.[0];if(r.rows?.length!==1||v.db!=='amaana_native_clips'||v.role!=='amaana_clips_runtime'||v.readable!==true||v.insertable!==true||v.updateable!==false||v.deletable!==false)throw Error('artifact database identity or permissions mismatch');
  return await action(pool);
 }finally{await pool.end();}
}
function createArtifactStore({env=process.env,Pool=require('pg').Pool}={}){
 return {
  async save(file,e){
   if(!validEvidence(e))return false;
   const st=await fs.stat(file);if(st.size!==SIZE)return false;
   const bytes=await fs.readFile(file);if(!validBytes(bytes))return false;
   const evidence={plan:e.plan,owner:e.owner,sha256:e.sha256,duration:e.duration};
   if(Buffer.byteLength(JSON.stringify(evidence))>4096)return false;
   return withDatabase(env,Pool,async pool=>{
    await pool.query('INSERT INTO public.amaana_approved_short_artifact(slot,sha256,media,evidence) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(slot) DO NOTHING',[SLOT,HASH,bytes,JSON.stringify(evidence)]);
    const r=await pool.query('SELECT sha256,media,evidence FROM public.amaana_approved_short_artifact WHERE slot=$1',[SLOT]);
    return r.rows.length===1&&r.rows[0].sha256===HASH&&validBytes(r.rows[0].media)&&validEvidence(r.rows[0].evidence)&&require('node:util').isDeepStrictEqual(r.rows[0].evidence.plan,evidence.plan)&&r.rows[0].evidence.owner===evidence.owner;
   });
  },
  async load(){
   return withDatabase(env,Pool,async pool=>{
    const r=await pool.query('SELECT sha256,media,evidence FROM public.amaana_approved_short_artifact WHERE slot=$1',[SLOT]);
    if(!r.rows.length)return null;
    const v=r.rows[0];if(r.rows.length!==1||v.sha256!==HASH||!validBytes(v.media)||!validEvidence(v.evidence))throw Error('artifact integrity mismatch');
    return {bytes:v.media,evidence:v.evidence};
   });
  }
 };
}
module.exports={createArtifactStore,validBytes,validEvidence};
