'use strict';
const {createHash} = require('node:crypto');
const {TARGET, privateMetadataReceipt} = require('./private-metadata-review');
const {gameForTitle} = require('./game-playlist-policy');
const {youtubeTagCharacters, isYouTubeAuthorizationError} = require('./channel-tags');

const PREFIX = 'private-seo-v1:' + TARGET + ':';
const validId = id => typeof id === 'string' && /^[\w-]{11}$/.test(id);
const key = s => s.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const topics = new Map([
  ['rooftop rescue','A rooftop rescue'], ['street racing','Street racing'],
  ['boss fight','A boss fight'], ['squad battle','A squad battle'],
  ['ranked match','A ranked match'], ['police chase','A police chase'],
  ['heist finale','The heist finale'], ['character creation','Character creation'],
  ['loadout guide','A loadout guide'], ['solo win','A solo win']
]);

// Recompute with trusted inputs. Never send a title-only seed or arbitrary stored proposal.
function plan(source) {
  const review = privateMetadataReceipt(source);
  if (!['draft_ready','no_change'].includes(review.metadataState) &&
      review.reason !== 'insufficient_title_context') return null;
  const {title,description,tags} = source;
  const game = gameForTitle(title);
  if (!game || /\b(?:test|testing|draft|placeholder|private|unreleased|do not edit)\b/i.test(title)) return null;
  const additions = [game];
  if (game === 'GTA 6') additions.push('Grand Theft Auto VI');
  if (game === 'GTA 5') additions.push('Grand Theft Auto V');
  // Only use an exact, affirmative English game + topic. Do not infer events from keywords.
  const normalized = key(title);
  let copy = description;
  for (const [phrase,lead] of topics) {
    if (![key(game)+' '+phrase, key(game)+' - '+phrase, phrase+' | '+key(game)].includes(normalized)) continue;
    additions.push(phrase);
    if (!description.trim() && (!source.defaultLanguage || /^en(-|$)/i.test(source.defaultLanguage))) {
      copy = lead+' in '+game+'.';
    }
  }
  const next = [...tags];
  for (const tag of additions) {
    if (!next.some(t=>key(t)===key(tag)) && youtubeTagCharacters([...next,tag])<=500) next.push(tag);
  }
  if (youtubeTagCharacters(next)>500 || (copy===description && same(next,tags))) return null;
  return {title,description:copy,tags:next};
}

function privateVideo(video,id) {
  return validId(id) && video?.id===id && video.snippet?.channelId===TARGET &&
    video.status?.privacyStatus==='private' && video.status.uploadStatus==='processed' &&
    !video.status.publishAt && video.snippet.liveBroadcastContent==='none';
}
function digest(s) {
  return createHash('sha256').update(JSON.stringify([s.title,s.description,s.tags||[],
    s.categoryId,s.defaultLanguage||null,s.defaultAudioLanguage||null])).digest('hex');
}

// One persistent journal per video. A pending request can only be read back, never replayed.
// All SQL is confined to the existing private catalog and a separate state key prefix.
function journal(pool) {
  return {
    async list() {
      const result=await pool.query(`SELECT p.video_id AS "id", p.source, j.value AS prior
        FROM amaana_seo_packages p
        JOIN amaana_private_review r ON r.video_id=p.video_id AND r.channel_id=$1
        LEFT JOIN amaana_state j ON j.key=$2::text || p.video_id
        WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='private'
          AND (j.key IS NULL OR (j.value->>'state'='pending' AND j.updated_at<NOW()-INTERVAL '5 minutes'))
          AND (j.key IS NOT NULL OR r.receipt->>'metadataState' IN ('draft_ready','no_change')
               OR r.receipt->>'reason'='insufficient_title_context')
        ORDER BY (j.key IS NOT NULL) DESC, r.reviewed_at DESC, p.video_id`,[TARGET,PREFIX]);
      return result.rows;
    },
    async claim(id,expected) {
      const result=await pool.query(`INSERT INTO amaana_state(key,value)
        VALUES ($1,$2::jsonb) ON CONFLICT(key) DO NOTHING RETURNING key`,
        [PREFIX+id,JSON.stringify({state:'pending',expected})]);
      return result.rowCount===1;
    },
    async finish(id,expected,state) {
      const result=await pool.query(`UPDATE amaana_state SET value=$2::jsonb,updated_at=NOW()
        WHERE key=$1 AND value->>'state'='pending' AND value->>'expected'=$3`,
        [PREFIX+id,JSON.stringify({state,expected}),expected]);
      if (result.rowCount!==1) throw Error('Private SEO receipt conflict');
    }
  };
}

async function runPrivateSeo({store,youtube,enabled,admit,book}) {
  const result={state:'disabled',attempted:0,verified:0,publication:false,requests:0};
  const done=state=>({...result,state});
  if (!enabled) return result;
  const call=fn=>{result.requests++;return fn();};
  try {
    book=book||journal(store.pool);
    const list=(await book.list()).filter(row=>validId(row.id) && row.source?.channelId===TARGET &&
      row.source.privacyStatus==='private' && (row.prior?.state==='pending'||(!row.prior && plan(row.source))));
    result.candidates=list.length;
    const row=list[0];
    if (!row) return done('no_supported_changes');
    if (!admit()) return done('deferred');
    if (!await youtube.canApprove()) return done('reconnect_required');
    if ((await call(()=>youtube.ownedChannel()))?.id!==TARGET) return done('channel_mismatch');
    const {id,source,prior}=row;
    const before=await call(()=>youtube.getVideo(id));
    const verify=async (after,expected)=>{
      const ok=privateVideo(after,id) && digest(after.snippet)===expected;
      await book.finish(id,expected,ok?'verified':'review_required');
      result.verified=Number(ok);
      return done(ok?'verified':'review_required');
    };
    if (prior) return await verify(before,prior.expected);
    const s=before?.snippet;
    const hold=async reason=>{
      if (await book.claim(id,reason)) await book.finish(id,reason,reason);
      return done(reason);
    };
    if (!privateVideo(before,id) || !before.etag || !s.categoryId || !s.defaultAudioLanguage ||
        s.title!==source.title || s.description!==source.description || !same(s.tags||[],source.tags)) {
      return await hold('source_changed_or_ineligible');
    }
    const edit=plan({...source,defaultLanguage:s.defaultLanguage});
    if (!edit) return await hold('no_live_change');
    const state=await store.getSeoSyncState();
    if (state.channelId!==TARGET || state.enabled===false || !admit()) return done('deferred');
    const expected=digest({...s,...edit});
    if (!await book.claim(id,expected)) return done('already_claimed');
    result.attempted=1;
    // Existing quota-instrumented client sends snippet only with If-Match.
    // Never send status, localizations, publication or scheduling fields.
    await call(()=>youtube.updateVideoSeo(id,before,edit));
    return await verify(await call(()=>youtube.getVideo(id)),expected);
  } catch(error) {
    if (isYouTubeAuthorizationError(error)) return done('reconnect_required');
    if (error?.status===429 || error?.youtubeDataApiQuotaBlock) return done('quota_deferred');
    return done(result.attempted?'await_readback':'check_failed');
  }
}
module.exports={plan,runPrivateSeo,journal};
