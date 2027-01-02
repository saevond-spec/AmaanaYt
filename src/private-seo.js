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

function tagSetDigest(snippet) {
  return digest({...snippet,tags:[...(snippet.tags||[])].sort()});
}

function compareReceipt(video,id,expected,fields) {
  if (!privateVideo(video,id)) return ['identity_or_privacy'];
  if (digest(video.snippet)===expected) return [];
  if (!fields) return ['prior_snippet'];
  const differences=['title','description','tags','categoryId','defaultLanguage','defaultAudioLanguage']
    .filter(k=>!same(video.snippet[k]??(k==='tags'?[]:null),fields[k]??(k==='tags'?[]:null)));
  return differences.length?differences:['prior_snippet'];
}
function reconstruct(source,live,expected) {
  if (!live || !source) return null;
  // A catalog refresh may already contain the new tags, in provider order.
  // Only use a reconstructed proposal if the stored pre-write digest matches.
  const additions=plan({...source,tags:[]})?.tags||[];
  const proposals=[source.tags,source.tags.filter(t=>!additions.includes(t))];
  for (const tag of additions) proposals.push(source.tags.filter(t=>t!==tag));
  for (const tags of proposals) {
    const edit=plan({...source,tags,defaultLanguage:live.defaultLanguage});
    if (!edit) continue;
    for (const lang of ['en-US',source.defaultAudioLanguage,live.defaultAudioLanguage]) {
      const candidate={...live,...edit,defaultAudioLanguage:lang};
      if (digest(candidate)===expected) return candidate;
    }
  }
  return null;
}

// One persistent journal per video. A pending request can only be read back, never replayed.
// All SQL is confined to the existing private catalog and a separate state key prefix.
// Optional one-time owner decision. Only historical pre-write skips in a
// closed, bounded window may receive US English. No channel-wide default.
function approvalWindow(input, now=Date.now()) {
  if (!input || typeof input!=='string') return null;
  const values=input.split(',').map(x=>Date.parse(x));
  if (values.length!==2 || !values.every(Number.isFinite)) return null;
  const [from,to]=values;
  if (from>=to || to>=now || to-from>10*60*1000) return null;
  return [new Date(from).toISOString(),new Date(to).toISOString()];
}
function journal(pool,window=approvalWindow(process.env.AMAANA_PRIVATE_SEO_EN_US_WINDOW)) {
  return {
    async list() {
      const result=await pool.query(`WITH approvals AS (
          SELECT key, value->>'fingerprint' AS fp, COUNT(*) OVER () AS cohort_size
          FROM amaana_state
          WHERE left(key,length($2::text))=$2 AND value->>'state'='skipped'
            AND value->>'reason'='audio_language_unset'
            AND updated_at BETWEEN $3::timestamptz AND $4::timestamptz
        )
        SELECT p.video_id AS "id", p.source, r.fingerprint,
          extract(epoch FROM (now()-j.updated_at))::int AS "claimAgeSeconds",
          (a.key IS NOT NULL OR (j.key IS NULL AND r.reviewed_at < $3::timestamptz AND EXISTS (
             SELECT 1 FROM amaana_state m WHERE m.key=$2::text || 'approved-rest'
             AND m.value->>'windowStart'=$5::text AND m.value->'items'->>p.video_id=r.fingerprint
          ))) AS "englishApproved",
          (j.key IS NULL AND r.reviewed_at < $3::timestamptz) AS "historical",
          CASE WHEN j.value->>'state' IN ('pending','review_required') THEN j.value END AS prior
        FROM amaana_seo_packages p
        JOIN amaana_private_review r ON r.video_id=p.video_id AND r.channel_id=$1
        LEFT JOIN amaana_state j ON j.key=$2::text || p.video_id
        LEFT JOIN approvals a ON a.key=j.key AND a.fp=r.fingerprint AND a.cohort_size<=16
          AND r.reviewed_at < $3::timestamptz
        WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='private'
          AND (a.key IS NOT NULL OR j.key IS NULL OR j.value->>'state'='source_changed_or_ineligible'
               OR (j.value->>'state'='skipped' AND j.value->>'fingerprint' IS DISTINCT FROM r.fingerprint)
               OR j.value->>'state' IN ('pending','review_required'))
          AND (j.key IS NOT NULL OR r.receipt->>'metadataState' IN ('draft_ready','no_change')
               OR r.receipt->>'reason'='insufficient_title_context')
        ORDER BY CASE WHEN j.value->>'state' IN ('pending','review_required') THEN 0 WHEN a.key IS NOT NULL THEN 1 ELSE 2 END, r.reviewed_at DESC, p.video_id`,[TARGET,PREFIX,window?.[0]||null,window?.[1]||null,window?.[0]||null]);
      return result.rows;
    },
    async remember(rows) {
      if (!window || rows.length!==8 || !rows.every(r=>r.historical && validId(r.id) && r.fingerprint)) {
        throw Error('Historical cohort unavailable');
      }
      const items=Object.fromEntries(rows.map(r=>[r.id,r.fingerprint]));
      await pool.query(`INSERT INTO amaana_state(key,value) VALUES ($1,$2::jsonb)
        ON CONFLICT(key) DO NOTHING`,[PREFIX+'approved-rest',JSON.stringify({windowStart:window[0],items})]);
    },
    async skip(id,reason,fingerprint) {
      // Only pre-write skips can be reconsidered on a fresh catalog review.
      await pool.query(`INSERT INTO amaana_state(key,value) VALUES ($1,$2::jsonb)
        ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()
        WHERE amaana_state.value->>'state' IN ('source_changed_or_ineligible','skipped')`,
        [PREFIX+id,JSON.stringify({state:'skipped',reason,fingerprint})]);
    },
    async claim(id,expected,ordered) {
      const result=await pool.query(`INSERT INTO amaana_state(key,value)
        VALUES ($1,$2::jsonb) ON CONFLICT(key) DO UPDATE
        SET value=EXCLUDED.value,updated_at=NOW()
        WHERE amaana_state.value->>'state' IN ('source_changed_or_ineligible','skipped')
        RETURNING key`,
        [PREFIX+id,JSON.stringify({state:'pending',expected,ordered})]);
      return result.rowCount===1;
    },
    async finish(id,expected,state) {
      const result=await pool.query(`UPDATE amaana_state SET value=amaana_state.value || $2::jsonb,updated_at=NOW()
        WHERE key=$1 AND value->>'state' IN ('pending','review_required') AND value->>'expected'=$3`,
        [PREFIX+id,JSON.stringify({state,expected}),expected]);
      if (result.rowCount!==1) throw Error('Private SEO receipt conflict');
    }
  };
}

async function runPrivateSeo({store,youtube,enabled,admit,book,delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))}) {
  const result={state:'disabled',attempted:0,verified:0,publication:false,requests:0};
  const done=state=>({...result,state});
  if (!enabled) return result;
  const call=fn=>{result.requests++;return fn();};
  try {
    book=book||journal(store.pool);
    const list=(await book.list()).filter(row=>validId(row.id) && row.source?.channelId===TARGET &&
      row.source.privacyStatus==='private' && (['pending','review_required'].includes(row.prior?.state)||(!row.prior && plan(row.source))));
    result.candidates=list.length;
    if (!list.length) return done('no_supported_changes');
    if (!admit()) return done('deferred');
    if (!await youtube.canApprove()) return done('reconnect_required');
    if ((await call(()=>youtube.ownedChannel()))?.id!==TARGET) return done('channel_mismatch');
    result.skipped={};
    // Bound the lookahead. A stale candidate must not consume an entire cycle.
    // Normal runs stop at one write. For the historical owner cohort only,
    // allow the bounded historical batch while unchanged tags propagate.
    // A private readback must match every other field before proceeding.
    const approvedBatch=list.find(r=>!r.prior)?.englishApproved===true;
    result.reconciled=0;
    result.englishDefaultsVerified=0;
    result.tagUpdatesVerified=0;
    result.descriptionsFilled=0;
    // Recognize the second half of the original review only while its first
    // half is still identifiable. No new or re-reviewed candidate can join.
    const historical=list.filter(row=>row.historical===true && !row.prior && !row.englishApproved);
    const initialBatch=list.length===16 && historical.length===8 &&
      list.filter(row=>row.englishApproved).length===7 &&
      list.filter(row=>row.prior?.state==='review_required').length===1;
    if (initialBatch) {
      // Freeze exact fingerprints once. Future passes can only use that list.
      await book.remember(historical);
      result.historicalRecorded=historical.length;
    }
    const delayed=[];
    const limit=approvedBatch && list.length<=16 && list.every(row=>row.prior || row.englishApproved)?16:8;
    for (const row of list.slice(0,limit)) {
      if (approvedBatch && !row.englishApproved && !row.prior) break;
      if (row.prior?.state==='pending' && row.claimAgeSeconds<300) return done('await_readback');
      if (!admit()) return done('deferred');
      const {id,source,prior}=row;
      const before=await call(()=>youtube.getVideo(id));
      const verify=async (after,expected,defaulted=false,fields=null)=>{
        let differences=compareReceipt(after,id,expected,fields);
        if (prior?.ordered && privateVideo(after,id) && tagSetDigest(after.snippet)===prior.ordered) {
          if (differences.length) result.reordered=(result.reordered||0)+1;
          differences=[];
        }
        let secondRead=false;
        if (differences.length && !prior && privateVideo(after,id) && admit()) {
          // Propagation can lag a successful conditional write. Retry GET only.
          await delay(2500);
          secondRead=same(differences,['tags']) && same(after.snippet.tags||[],source.tags);
          after=await call(()=>youtube.getVideo(id));
          differences=compareReceipt(after,id,expected,fields);
        }
        // Order alone has no impact on the set of keywords. Preserve multiplicity,
        // spelling and case. Hold any real difference for separate inspection.
        if (same(differences,['tags']) && fields && digest(fields)===expected) {
          const actual=after.snippet.tags||[], wanted=fields.tags||[];
          const remaining=actual.slice();
          let missing=0;
          for (const tag of wanted) {
            const i=remaining.indexOf(tag);
            if (i<0) missing++;
            else remaining.splice(i,1);
          }
          if (!missing && !remaining.length) {
            differences=[];
            result.reordered=(result.reordered||0)+1;
          } else {
            result.tagDifference={missing,extra:remaining.length,
              originalIntact:source.tags.every(tag=>actual.includes(tag)),
              requestedPresent:wanted.filter(tag=>!source.tags.includes(tag)).every(tag=>actual.includes(tag))};
          }
        }
        // Only new tags have yet to appear. A successful conditional response
        // and two private reads with all original tags and other fields intact
        // permit independent approved edits. Never count this as a verification.
        const priorAddition=prior?.state==='review_required' && fields && fields.defaultAudioLanguage==='en-US' &&
          row.claimAgeSeconds>=60 && list.length<=16 && list.every(r=>r.prior||r.englishApproved);
        if ((priorAddition || (secondRead && !prior && row.englishApproved===true)) &&
            approvedBatch && same(differences,['tags']) &&
            same(after.snippet.tags||[],source.tags) && fields.tags.length>source.tags.length &&
            same(fields.tags.slice(0,source.tags.length),source.tags)) {
          delete result.tagDifference;
          await book.finish(id,expected,'review_required');
          delayed.push({id,expected,fields,defaulted,descriptionChanged:fields.description!==source.description});
          result.awaitingTags=delayed.length;
          if (prior) result.rechecksPending=(result.rechecksPending||0)+1;
          return done('awaiting_tags');
        }
        const ok=differences.length===0;
        if (!ok) {
          result.differences=differences;
          if (privateVideo(after,id)) {
            result.languageObserved=after.snippet.defaultAudioLanguage==='en-US'?'en-US':
              after.snippet.defaultAudioLanguage?'other':'unset';
            if (fields) {
              result.tagsMatch=same(after.snippet.tags||[],fields.tags||[]);
              result.copyMatches=after.snippet.title===fields.title && after.snippet.description===fields.description;
            }
          }
          result.privateConfirmed=after?.id===id && after?.snippet?.channelId===TARGET &&
            after?.status?.privacyStatus==='private';
        }
        await book.finish(id,expected,ok?'verified':'review_required');
        result.verified+=Number(ok);
        if (ok && defaulted) result.englishDefaultsVerified++;
        return done(ok?'verified':'review_required');
      };
      if (prior) {
        const fields=reconstruct(source,before?.snippet,prior.expected);
        const outcome=await verify(before,prior.expected,false,fields);
        if (outcome.state==='awaiting_tags') continue;
        if (outcome.state!=='verified') {
          if (privateVideo(before,id)) {
            const live=before.snippet;
            const additions=plan({...source,tags:[]})?.tags||[];
            outcome.catalogMatches=live.title===source.title && live.description===source.description &&
              same(live.tags||[],source.tags);
            outcome.gameTagsPresent=additions.length>0 && additions.every(t=>live.tags?.includes(t));
            outcome.liveTagCount=(live.tags||[]).length;
            outcome.catalogTagCount=source.tags.length;
          }
          return outcome;
        }
        result.reconciled++;
        continue;
      }
      const s=before?.snippet;
      let reason;
      if (!privateVideo(before,id)) reason='identity_visibility_or_availability';
      else if (!before.etag || !s.categoryId) reason='missing_version_or_category';
      else if (!s.defaultAudioLanguage && row.englishApproved!==true) reason='audio_language_unset';
      else if (s.title!==source.title || s.description!==source.description) reason='copy_changed';
      else if (!same(s.tags||[],source.tags)) reason='tags_changed';
      const edit=reason?null:plan({...source,defaultLanguage:s.defaultLanguage});
      if (!edit) {
        reason=reason||'no_live_change';
        await book.skip(id,reason,row.fingerprint);
        result.skipped[reason]=(result.skipped[reason]||0)+1;
        continue;
      }
      const state=await store.getSeoSyncState();
      if (state.channelId!==TARGET || state.enabled===false || !admit()) return done('deferred');
      const defaulted=!s.defaultAudioLanguage && row.englishApproved===true;
      const writeSource=defaulted?{...before,snippet:{...s,defaultAudioLanguage:'en-US'}}:before;
      const expected=digest({...writeSource.snippet,...edit});
      if (!await book.claim(id,expected,tagSetDigest({...writeSource.snippet,...edit}))) return done('already_claimed');
      result.attempted++;
      // Existing quota-instrumented client sends snippet only with If-Match.
      // Never send status, localizations, publication or scheduling fields.
      await call(()=>youtube.updateVideoSeo(id,writeSource,edit));
      const outcome=await verify(await call(()=>youtube.getVideo(id)),expected,defaulted,{...writeSource.snippet,...edit});
      if (outcome.state==='awaiting_tags') continue;
      if (outcome.state!=='verified') return outcome;
      if (!same(s.tags||[],edit.tags)) result.tagUpdatesVerified++;
      if (s.description!==edit.description) result.descriptionsFilled++;
      if (!approvedBatch) return done('verified');
    }
    // GET only. The durable receipt survives a restart, quota pause or timeout.
    for (const wait of [30000,60000]) {
      if (!delayed.length || !admit()) break;
      await delay(wait);
      for (let i=delayed.length-1;i>=0;i--) {
        if (!admit()) return done('deferred');
        const {id,expected,fields,defaulted,descriptionChanged}=delayed[i];
        const video=await call(()=>youtube.getVideo(id));
        if (!privateVideo(video,id)) return done('review_required');
        if (tagSetDigest(video.snippet)!==tagSetDigest(fields)) continue;
        await book.finish(id,expected,'verified');
        if (digest(video.snippet)!==expected) result.reordered=(result.reordered||0)+1;
        result.verified++;
        result.englishDefaultsVerified+=Number(defaulted);
        result.tagUpdatesVerified++;
        result.descriptionsFilled+=Number(descriptionChanged);
        delayed.splice(i,1);
        result.awaitingTags=delayed.length;
      }
    }
    if (delayed.length) return done('awaiting_tags');
    return done(result.verified?'verified':'held_for_review');
  } catch(error) {
    if (isYouTubeAuthorizationError(error)) return done('reconnect_required');
    if (error?.status===429 || error?.youtubeDataApiQuotaBlock) return done('quota_deferred');
    return done(result.attempted?'await_readback':'check_failed');
  }
}
module.exports={plan,runPrivateSeo,journal,approvalWindow};
