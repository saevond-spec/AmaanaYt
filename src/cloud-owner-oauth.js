'use strict';
const {randomBytes,createHash,timingSafeEqual}=require('node:crypto');
const REDIRECT='https://amaana-yt.onrender.com/cloud-originals/callback';
const SCOPES=['files.metadata.read','files.content.read'];
const validKey=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{8,80}$/.test(x);
function begin(key,now=Date.now()){
 if(!validKey(key))throw Error('Invalid Dropbox app key');
 const verifier=randomBytes(48).toString('base64url'),state=randomBytes(32).toString('base64url');
 const u=new URL('https://www.dropbox.com/oauth2/authorize');
 u.search=new URLSearchParams({client_id:key,response_type:'code',redirect_uri:REDIRECT,token_access_type:'offline',scope:SCOPES.join(' '),code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url'),state}).toString();
 return {url:u.href,pending:{key,verifier,state,createdAt:now}};
}
function newFormToken(){return randomBytes(32).toString('base64url');}
function validateForm({origin,folder,token,expected,createdAt,now=Date.now()}){
 if(folder!=='yes')return 'Confirm that this is your dedicated App Folder application.';
 if(origin&&origin!=='null'&&origin!=='https://amaana-yt.onrender.com')return 'Open the official AmaanaYT connection page directly.';
 if(!Number.isFinite(createdAt)||now<createdAt||now-createdAt>600000||!sameState(token,expected))return 'Connection form expired. Open a fresh connection page and try again.';
 return null;
}
function sameState(a,b){
 return typeof a==='string'&&typeof b==='string'&&/^[A-Za-z0-9_-]{43}$/.test(a)&&/^[A-Za-z0-9_-]{43}$/.test(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
}
async function exchange({pending,state,code,now=Date.now(),fetcher=fetch}){
 if(!pending||!validKey(pending.key)||!sameState(state,pending.state)||!Number.isFinite(pending.createdAt)||now-pending.createdAt<0||now-pending.createdAt>600000||typeof code!=='string'||!code||code.length>2048||typeof pending.verifier!=='string')throw Error('Authorization expired or invalid');
 const r=await fetcher('https://api.dropboxapi.com/oauth2/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:pending.key,grant_type:'authorization_code',code,code_verifier:pending.verifier,redirect_uri:REDIRECT})});
 if(!r.ok)throw Error('Dropbox authorization failed');
 const data=await r.json(),scopes=typeof data.scope==='string'?data.scope.split(/\s+/).filter(Boolean):[];
 if(scopes.length!==SCOPES.length||!SCOPES.every(x=>scopes.includes(x))||typeof data.refresh_token!=='string'||!data.refresh_token||data.refresh_token.length>4096)throw Error('Required read-only renewable grant unavailable');
 return {key:pending.key,refresh:data.refresh_token,appFolderConfirmed:true,connectedAt:new Date(now).toISOString()};
}
module.exports={begin,exchange,REDIRECT,SCOPES,validKey,newFormToken,validateForm};
