const crypto = require('crypto');
const { hasProtectedPublication, isPlaceholderTestTitle } = require('./gameplay-intake-guard');
const { Pool } = require('pg');
const { prioritizeSeoAutoCandidates } = require('./seo-priority');
const { trendPrioritySql,activeRows,snapshot }=require('./vidiq-trend-priority');
const SEO_AUTOPILOT_VERSION = require('./seo-autopilot-version');

function databaseConnectionString(value, production = false) {
  if (!production || !value) return value;
  const url = new URL(value);
  // Keep older deployed URLs from using pg's deprecated sslmode=require alias.
  // The DATABASE_URL should be updated to sslmode=verify-full as well.
  if (!url.searchParams.has('sslmode') ||
      url.searchParams.get('sslmode') === 'require' && url.searchParams.get('uselibpqcompat') !== 'true') {
    url.searchParams.set('sslmode', 'verify-full');
  }
  return url.toString();
}

const pool = new Pool({
  connectionString: databaseConnectionString(process.env.DATABASE_URL, process.env.NODE_ENV === 'production'),
  max: 3,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

let initialized;

// Rollouts can overlap the old instance's queue transactions. Serialize schema
// initialization and retry only transient PostgreSQL lock conflicts.
async function initializeSchema() {
  for(let attempt=0;attempt<5;attempt++){
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '8s'");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('amaana-schema-v1',0))");
      await client.query(`
      CREATE TABLE IF NOT EXISTS amaana_state (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS amaana_accessibility_audits (
        channel_id TEXT NOT NULL, video_id TEXT NOT NULL,
        claim_token UUID NOT NULL, state TEXT NOT NULL,
        checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
        PRIMARY KEY(channel_id,video_id)
      );
      CREATE TABLE IF NOT EXISTS amaana_drafts (
        id UUID PRIMARY KEY,
        payload JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS amaana_seo_packages (
        video_id TEXT PRIMARY KEY,
        source JSONB NOT NULL,
        context JSONB NOT NULL DEFAULT '{}'::jsonb,
        package JSONB,
        status TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0,
        claim_token UUID,
        claimed_at TIMESTAMPTZ,
        last_attempt_at TIMESTAMPTZ,
        generated_at TIMESTAMPTZ,
        applied JSONB,
        auto_result JSONB,
        playlist_result JSONB,
        next_attempt_at TIMESTAMPTZ,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS amaana_seo_packages_status_idx
        ON amaana_seo_packages (status, next_attempt_at, created_at);
      ALTER TABLE amaana_seo_packages ADD COLUMN IF NOT EXISTS applied JSONB;
      ALTER TABLE amaana_seo_packages ADD COLUMN IF NOT EXISTS auto_result JSONB;
      ALTER TABLE amaana_seo_packages ADD COLUMN IF NOT EXISTS playlist_result JSONB;
      CREATE TABLE IF NOT EXISTS amaana_seo_local_preflight (
        video_id TEXT PRIMARY KEY REFERENCES amaana_seo_packages(video_id) ON DELETE CASCADE,
        fingerprint TEXT NOT NULL,
        version INTEGER NOT NULL,
        result JSONB NOT NULL,
        checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS amaana_offline_youtube_receipts (
        video_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('draft_ready','no_change','held')),
        prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE amaana_offline_youtube_receipts ADD COLUMN IF NOT EXISTS preparation JSONB;
      CREATE INDEX IF NOT EXISTS amaana_offline_receipts_channel_idx ON amaana_offline_youtube_receipts(channel_id,outcome,prepared_at);
      CREATE INDEX IF NOT EXISTS amaana_seo_channel_privacy_status_idx
        ON amaana_seo_packages ((source->>'channelId'),(source->>'privacyStatus'),status);
      CREATE TABLE IF NOT EXISTS amaana_recent_public_review (
        video_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        result JSONB NOT NULL, reviewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS amaana_recent_public_review_channel_idx ON amaana_recent_public_review(channel_id);
      CREATE TABLE IF NOT EXISTS amaana_offline_recovery (
        video_id TEXT NOT NULL, channel_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        version INTEGER NOT NULL, outcome TEXT NOT NULL CHECK (outcome IN ('held','draft_ready')),
        result JSONB NOT NULL, recovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY(video_id,fingerprint,version)
      );
      CREATE TABLE IF NOT EXISTS amaana_offline_gemma_jobs (
        video_id TEXT NOT NULL, channel_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        state TEXT NOT NULL, model_attempt BOOLEAN NOT NULL DEFAULT FALSE,
        draft JSONB, claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_at TIMESTAMPTZ,
        PRIMARY KEY(video_id,fingerprint)
      );
      CREATE INDEX IF NOT EXISTS amaana_gemma_jobs_budget_idx ON amaana_offline_gemma_jobs(channel_id,claimed_at);
      CREATE TABLE IF NOT EXISTS amaana_video_analysis (
        video_id TEXT PRIMARY KEY REFERENCES amaana_seo_packages(video_id) ON DELETE CASCADE,
        analysis JSONB NOT NULL,
        model TEXT NOT NULL,
        analyzed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS amaana_video_analysis_failures (
        video_id TEXT PRIMARY KEY REFERENCES amaana_seo_packages(video_id) ON DELETE CASCADE,
        status INTEGER NOT NULL,
        provider_code TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        retry_after TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS amaana_video_analysis_failures_retry_idx
        ON amaana_video_analysis_failures (retry_after);
      CREATE TABLE IF NOT EXISTS amaana_google_search_snapshots (
        video_id TEXT NOT NULL REFERENCES amaana_seo_packages(video_id) ON DELETE CASCADE,
        period_start DATE NOT NULL,
        period_end DATE NOT NULL,
        clicks BIGINT NOT NULL DEFAULT 0 CHECK (clicks >= 0),
        impressions BIGINT NOT NULL DEFAULT 0 CHECK (impressions >= 0),
        ctr NUMERIC NOT NULL DEFAULT 0 CHECK (ctr >= 0),
        average_position NUMERIC,
        imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (video_id, period_start, period_end),
        CHECK (period_end >= period_start)
      );
      CREATE INDEX IF NOT EXISTS amaana_google_search_snapshots_recent_idx
        ON amaana_google_search_snapshots (video_id, period_end DESC);
      CREATE TABLE IF NOT EXISTS amaana_youtube_search_snapshots (
        video_id TEXT NOT NULL REFERENCES amaana_seo_packages(video_id) ON DELETE CASCADE,
        period_start DATE NOT NULL,
        period_end DATE NOT NULL,
        google_referral_views BIGINT CHECK (google_referral_views >= 0),
        google_referral_complete BOOLEAN NOT NULL DEFAULT FALSE,
        google_detail_rows INTEGER NOT NULL DEFAULT 0 CHECK (google_detail_rows BETWEEN 0 AND 25),
        youtube_search_views BIGINT NOT NULL DEFAULT 0 CHECK (youtube_search_views >= 0),
        imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (video_id, period_start, period_end),
        CHECK (period_end >= period_start)
      );
      CREATE INDEX IF NOT EXISTS amaana_youtube_search_snapshots_recent_idx
        ON amaana_youtube_search_snapshots (video_id, period_end DESC);
    `);
      await client.query('COMMIT');
      return;
    }catch(error){
      await client.query('ROLLBACK').catch(()=>{});
      if(!['40P01','55P03','40001'].includes(error.code)||attempt===4)throw error;
    }finally{client.release();}
    await new Promise(resolve=>setTimeout(resolve,500*2**attempt));
  }
}
function init() {
  if(!initialized)initialized=initializeSchema().catch(error=>{initialized=undefined;throw error;});
  return initialized;
}

function key() {
  const value = process.env.TOKEN_ENCRYPTION_KEY || '';
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error('TOKEN_ENCRYPTION_KEY must be exactly 64 hexadecimal characters');
  return Buffer.from(value, 'hex');
}

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: ciphertext.toString('base64')
  };
}

function decrypt(payload) {
  if (!payload) return null;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(payload.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  return JSON.parse(Buffer.concat([
    decipher.update(Buffer.from(payload.data, 'base64')),
    decipher.final()
  ]).toString('utf8'));
}

async function lockVodGroup(client, vodId) {
  if (!String(vodId || '').trim()) return;
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('amaana-vod-group:' || $1, 0))",
    [String(vodId)]
  );
}

async function saveEncryptedState(stateKey, value) {
  await init();
  if (!/^[a-z0-9_:-]{1,80}$/i.test(stateKey)) throw new Error('Invalid state key');
  await pool.query(
    `INSERT INTO amaana_state (key, value, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [stateKey, JSON.stringify(encrypt(value))]
  );
}

async function getEncryptedState(stateKey) {
  await init();
  if (!/^[a-z0-9_:-]{1,80}$/i.test(stateKey)) throw new Error('Invalid state key');
  const result = await pool.query('SELECT value FROM amaana_state WHERE key = $1', [stateKey]);
  return decrypt(result.rows[0]?.value || null);
}

const saveMonetizationInventory = (state) => saveEncryptedState('channel_monetization_inventory_v1', state);
const getMonetizationInventory = () => getEncryptedState('channel_monetization_inventory_v1');

const saveTokens = (tokens) => saveEncryptedState('youtube_tokens', tokens);
const getTokens = () => getEncryptedState('youtube_tokens');
const saveTwitchTokens = (tokens) => saveEncryptedState('twitch_tokens', tokens);
const getTwitchTokens = () => getEncryptedState('twitch_tokens');
const saveTikTokTokens = (tokens) => saveEncryptedState('tiktok_tokens', tokens);
const getTikTokTokens = () => getEncryptedState('tiktok_tokens');
const saveTwitchHighlightDiscoveryState = (state) =>
  saveEncryptedState('twitch_highlight_discovery', state);
const getTwitchHighlightDiscoveryState = () =>
  getEncryptedState('twitch_highlight_discovery');
const getTwitchVodDiscoveryState = () => getEncryptedState('twitch_vod_discovery_v1');
const saveTwitchVodDiscoveryState = (state) => saveEncryptedState('twitch_vod_discovery_v1',state);
const getTwitchStreamMetadataState=()=>getEncryptedState('twitch_stream_metadata_v1');
const saveTwitchStreamMetadataState=state=>saveEncryptedState('twitch_stream_metadata_v1',state);

// One bounded, channel-specific role ledger; per-video work stays in the
// original queues. Transaction lock prevents overlapping rollout snapshots
// from replacing newer evidence or creating duplicate role responsibilities.
async function saveCollectiveRoleBacklog(report){
  const {reconcileRoleBacklog,CHANNEL}=require('./collective-role-backlog');
  const key='collective_role_backlog_v1:'+CHANNEL;
  await init();
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[key]);
    const current=await client.query('SELECT value FROM amaana_state WHERE key=$1 FOR UPDATE',[key]);
    const previous=current.rows[0]?.value||null;
    const next=reconcileRoleBacklog(previous,report);
    if(next!==previous)await client.query(`INSERT INTO amaana_state(key,value,updated_at) VALUES($1,$2::jsonb,NOW())
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,[key,JSON.stringify(next)]);
    await client.query('COMMIT');
    return next;
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
  finally{client.release();}
}

async function claimAccessibilityAudit(channelId,quotaDate,limit=4){
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||!/^\d{4}-\d{2}-\d{2}$/.test(quotaDate)||!Number.isInteger(limit)||limit<1||limit>4)throw Error('Invalid accessibility audit scope');
  await init();
  const key='accessibility_audit_budget:'+channelId;
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[key]);
    const prior=(await client.query('SELECT value FROM amaana_state WHERE key=$1 FOR UPDATE',[key])).rows[0]?.value||{};
    const used=prior.date===quotaDate?Number(prior.used)||0:0;
    if(used>=limit||Date.parse(prior.nextAt)>Date.now()){
      await client.query('COMMIT');return null;
    }
    const candidate=(await client.query(`SELECT p.video_id FROM amaana_seo_packages p
      LEFT JOIN amaana_accessibility_audits a ON a.channel_id=$1 AND a.video_id=p.video_id
      WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
      AND p.video_id ~ '^[A-Za-z0-9_-]{11}
  return await getEncryptedState('japanese_localization_autopilot') || {
    enabled: true, status: 'queued', videoPageToken: null, quotaDate: null,
    updatesToday: 0, totalUpdated: 0
  };
}
const saveJapaneseLocalizationAutopilotState = (state) =>
  saveEncryptedState('japanese_localization_autopilot', state);

async function listDrafts() {
  await init();
  const result = await pool.query('SELECT payload FROM amaana_drafts ORDER BY created_at DESC');
  return result.rows.map((row) => row.payload);
}

async function getDraft(id) {
  await init();
  const result = await pool.query('SELECT payload FROM amaana_drafts WHERE id = $1', [id]);
  return result.rows[0]?.payload || null;
}

async function addDraft(draft) {
  await init();
  const hasVodGroup = ['twitch_vod', 'twitch_highlight_batch'].includes(draft.sourceType) &&
    String(draft.vodId || '').trim();
  if (!draft.parentId && !hasVodGroup) {
    await pool.query(
      'INSERT INTO amaana_drafts (id, payload) VALUES ($1, $2::jsonb)',
      [draft.id, JSON.stringify(draft)]
    );
    return draft;
  }

  // Child creation and owner exclusion share the same parent-row lock. This means
  // an insert that wins first is visible to the exclusion's subsequent child scan;
  // an exclusion that wins first makes the parent ineligible for new children.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (hasVodGroup) await lockVodGroup(client, draft.vodId);
    if (draft.parentId) {
      const parentSnapshot = await client.query(
        'SELECT payload FROM amaana_drafts WHERE id = $1', [draft.parentId]
      );
      const parent = parentSnapshot.rows[0]?.payload;
      if (!parent) {
        throw Object.assign(new Error('Parent highlight no longer exists; refresh and retry.'), { status: 409 });
      }
      if (parent.sourceType === 'twitch_highlight_batch' && parent.vodId) {
        await lockVodGroup(client, parent.vodId);
      }
      let lockedParent = null;
      if (parent.sourceType === 'twitch_highlight_batch' && parent.vodId) {
        const parents = await client.query(`SELECT id, payload FROM amaana_drafts
          WHERE payload->>'sourceType' = 'twitch_highlight_batch'
            AND payload->>'vodId' = $1
          ORDER BY id FOR UPDATE`, [String(parent.vodId)]);
        lockedParent = parents.rows.find((row) => String(row.id) === String(draft.parentId))?.payload || null;
      } else {
        const locked = await client.query(
          'SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [draft.parentId]
        );
        lockedParent = locked.rows[0]?.payload || null;
      }
      if (!lockedParent || lockedParent.status === 'excluded_by_owner' ||
          hasProtectedPublication([lockedParent])) {
        throw Object.assign(new Error('Parent highlight was excluded or publication has started; no child draft was created.'), { status: 409 });
      }
    }
    if (hasVodGroup) {
      const excluded = await client.query(`SELECT 1 FROM amaana_drafts
        WHERE payload->>'vodId' = $1
          AND payload->>'sourceType' IN ('twitch_vod', 'twitch_highlight_batch')
          AND payload->>'status' = 'excluded_by_owner'
        LIMIT 1`, [String(draft.vodId)]);
      if (excluded.rowCount) {
        throw Object.assign(new Error('This VOD group was excluded by the owner; no new drafts were created.'), { status: 409 });
      }
    }
    await client.query(
      'INSERT INTO amaana_drafts (id, payload) VALUES ($1, $2::jsonb)',
      [draft.id, JSON.stringify(draft)]
    );
    await client.query('COMMIT');
    return draft;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function updateDraft(id, patch) {
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [id]);
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }
    const current = result.rows[0].payload;
    // An owner exclusion is a one-way safety decision. A worker that started earlier
    // must not overwrite it while finishing private uploads or entering publication.
    if (current.status === 'excluded_by_owner') {
      await client.query('ROLLBACK');
      return current;
    }
    // The manual approval path owns this publication claim. A worker that started
    // earlier must not overwrite it or publish the same output concurrently.
    if (current.publicationStatus === 'publishing' && current.publicationClaimId &&
        patch.publicationClaimId !== current.publicationClaimId) {
      await client.query('ROLLBACK');
      return current;
    }
    // Automatic bundle publication fences the parent row. A concurrent manual
    // Short approval claims the parent before the child; detect that claim while
    // holding the parent lock so the two paths cannot publish the same Short.
    if (patch.publicationStatus === 'publishing' &&
        current.sourceType === 'twitch_highlight_batch' && !current.publicationClaimId) {
      const activeChildren = await client.query(`SELECT payload FROM amaana_drafts
        WHERE payload->>'sourceType' = 'twitch_highlight_short'
          AND payload->>'parentId' = $1
          AND payload->>'publicationStatus' IN ('publishing', 'ambiguous')
        ORDER BY id FOR UPDATE`, [String(id)]);
      if (activeChildren.rows.length) {
        await client.query('ROLLBACK');
        return current;
      }
    }
    const updated = { ...current, ...patch, updatedAt: new Date().toISOString() };
    await client.query(
      'UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [id, JSON.stringify(updated)]
    );
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function claimYoutubeUpload(id, intentId, createdAt = new Date().toISOString(), metadata = null) {
  if (!String(id || '').trim() || !String(intentId || '').trim() || !Number.isFinite(Date.parse(createdAt))) {
    throw Object.assign(new Error('A draft ID, upload intent ID, and valid timestamp are required'), { status: 400 });
  }
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [id]);
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      return { claimed: false, draft: null };
    }
    const current = result.rows[0].payload;
    if (current.status === 'excluded_by_owner' || current.youtubeVideoId || current.youtubeUploadIntentId ||
        ['published', 'scheduled', 'publishing', 'ambiguous', 'excluded'].includes(current.publicationStatus)) {
      await client.query('ROLLBACK');
      return { claimed: false, draft: current };
    }
    const updated = {
      ...current,
      status: 'uploading_private_to_youtube',
      productionState: 'uploading_private_to_youtube',
      youtubeUploadIntentId: String(intentId),
      youtubeUploadIntentCreatedAt: new Date(createdAt).toISOString(),
      ...(metadata ? { youtubeUploadMetadata: { title: metadata.title, description: metadata.description,
        duration: metadata.duration } } : {}),
      youtubeUploadError: null,
      nextClipAttemptAt: null,
      updatedAt: new Date().toISOString()
    };
    await client.query('UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [id, JSON.stringify(updated)]);
    await client.query('COMMIT');
    return { claimed: true, draft: updated };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function excludeDrafts(ids, reason = 'owner_excluded_non_gameplay_test') {
  if (!Array.isArray(ids) || ids.some((id) =>
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(id)))) {
    throw Object.assign(new Error('Valid draft IDs are required for exclusion'), { status: 400 });
  }
  const uniqueIds = [...new Set(ids.map(String))];
  if (!uniqueIds.length) return [];
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      'SELECT id, payload FROM amaana_drafts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [uniqueIds]
    );
    if (result.rows.length !== uniqueIds.length) {
      throw Object.assign(new Error('One or more related drafts no longer exist; refresh and retry.'), { status: 409 });
    }
    const lockedDrafts = result.rows.map((row) => row.payload);
    if (hasProtectedPublication(lockedDrafts)) {
      throw Object.assign(new Error('A related video is published, scheduled, or entering publication; exclusion left the group unchanged.'), { status: 409 });
    }
    const excludedAt = new Date().toISOString();
    const updated = [];
    for (const row of result.rows) {
      const payload = {
        ...row.payload,
        status: 'excluded_by_owner',
        productionState: 'excluded',
        publicationStatus: 'excluded',
        autoPublishEligible: false,
        nextClipAttemptAt: null,
        excludedAt,
        exclusionReason: String(reason || 'owner_excluded_non_gameplay_test').slice(0, 80),
        updatedAt: excludedAt
      };
      await client.query(
        'UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
        [row.id, JSON.stringify(payload)]
      );
      updated.push(payload);
    }
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function excludeTestVodGroup(id, reason = 'non_gameplay_test_stream') {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(id || ''))) {
    throw Object.assign(new Error('A valid draft ID is required for exclusion'), { status: 400 });
  }
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const selectedResult = await client.query(
      'SELECT payload FROM amaana_drafts WHERE id = $1', [id]
    );
    const selected = selectedResult.rows[0]?.payload;
    if (!selected) throw Object.assign(new Error('Draft not found'), { status: 404 });
    const rootId = selected.sourceType === 'twitch_highlight_short' ? selected.parentId : selected.id;
    const rootSnapshot = selected.sourceType === 'twitch_highlight_short'
      ? await client.query('SELECT payload FROM amaana_drafts WHERE id = $1', [rootId])
      : selectedResult;
    const root = rootSnapshot.rows[0]?.payload;
    if (!root || !['twitch_highlight_batch', 'twitch_vod'].includes(root.sourceType) ||
        !String(root.vodId || '').trim() || !isPlaceholderTestTitle(root.streamTitle)) {
      throw Object.assign(new Error('Only a test-titled Twitch highlight VOD can be excluded this way.'), { status: 409 });
    }

    await lockVodGroup(client, root.vodId);

    // Lock in one canonical order: batch parents, source VOD rows, then Shorts.
    // Child inserts lock their parent first; manual publication claims do the same.
    // The child query is a separate READ COMMITTED statement after parent locks,
    // so it sees a Short insert that committed while this transaction waited.
    const batchResult = await client.query(`SELECT id, payload FROM amaana_drafts
      WHERE payload->>'sourceType' = 'twitch_highlight_batch'
        AND payload->>'vodId' = $1
      ORDER BY id FOR UPDATE`, [String(root.vodId)]);
    const vodResult = await client.query(`SELECT id, payload FROM amaana_drafts
      WHERE payload->>'sourceType' = 'twitch_vod'
        AND payload->>'vodId' = $1
      ORDER BY id FOR UPDATE`, [String(root.vodId)]);
    const batchIds = batchResult.rows.map((row) => String(row.id));
    const shortResult = batchIds.length
      ? await client.query(`SELECT id, payload FROM amaana_drafts
          WHERE payload->>'sourceType' = 'twitch_highlight_short'
            AND payload->>'parentId' = ANY($1::text[])
          ORDER BY id FOR UPDATE`, [batchIds])
      : { rows: [] };
    const rows = [...batchResult.rows, ...vodResult.rows, ...shortResult.rows];
    const group = rows.map((row) => row.payload);
    const currentSelected = group.find((draft) => String(draft.id) === String(id));
    if (!currentSelected) {
      throw Object.assign(new Error('Draft changed while exclusion was being prepared; refresh and retry.'), { status: 409 });
    }
    const currentRoot = currentSelected.sourceType === 'twitch_highlight_short'
      ? group.find((draft) => String(draft.id) === String(currentSelected.parentId))
      : currentSelected;
    if (!currentRoot || !['twitch_highlight_batch', 'twitch_vod'].includes(currentRoot.sourceType) ||
        String(currentRoot.vodId || '') !== String(root.vodId) ||
        !isPlaceholderTestTitle(currentRoot.streamTitle)) {
      throw Object.assign(new Error('The selected draft is no longer part of an eligible test VOD group.'), { status: 409 });
    }
    if (hasProtectedPublication(group)) {
      throw Object.assign(new Error('A related video is published, scheduled, or entering publication; exclusion left the group unchanged.'), { status: 409 });
    }
    const excludedAt = new Date().toISOString();
    const updated = [];
    for (const row of rows) {
      const payload = {
        ...row.payload,
        status: 'excluded_by_owner', productionState: 'excluded',
        publicationStatus: 'excluded', autoPublishEligible: false,
        nextClipAttemptAt: null, excludedAt,
        exclusionReason: String(reason || 'non_gameplay_test_stream').slice(0, 80),
        updatedAt: excludedAt
      };
      await client.query(
        'UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
        [row.id, JSON.stringify(payload)]
      );
      updated.push(payload);
    }
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function claimDraftForPublication(id) {
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const snapshotResult = await client.query(
      'SELECT payload FROM amaana_drafts WHERE id = $1', [id]
    );
    const snapshot = snapshotResult.rows[0]?.payload;
    if (!snapshot) {
      await client.query('ROLLBACK');
      return null;
    }
    const parentSnapshot = snapshot.sourceType === 'twitch_highlight_short'
      ? await client.query('SELECT payload FROM amaana_drafts WHERE id = $1', [snapshot.parentId])
      : null;
    const parentBeforeLock = parentSnapshot?.rows[0]?.payload || null;
    const vodId = String(parentBeforeLock?.vodId || snapshot.vodId || '');
    await lockVodGroup(client, vodId);
    let lockedParents = [];
    if (vodId) {
      const parentRows = await client.query(`SELECT id, payload FROM amaana_drafts
        WHERE payload->>'sourceType' = 'twitch_highlight_batch'
          AND payload->>'vodId' = $1
        ORDER BY id FOR UPDATE`, [vodId]);
      lockedParents = parentRows.rows;
    } else if (parentBeforeLock) {
      const lockedParent = await client.query(
        'SELECT id, payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [snapshot.parentId]
      );
      lockedParents = lockedParent.rows;
    }
    const currentResult = await client.query(
      'SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [id]
    );
    const current = currentResult.rows[0]?.payload;
    if (!current || current.status !== 'awaiting_owner_approval' ||
        current.publicationStatus === 'publishing' || current.publicationStatus === 'ambiguous' ||
        current.publicationStatus === 'excluded' ||
        current.publicationStatus === 'published' || current.publicationStatus === 'scheduled' ||
        current.status === 'excluded_by_owner') {
      await client.query('ROLLBACK');
      return null;
    }
    if (current.sourceType === 'twitch_highlight_short') {
      const parent = lockedParents.find((row) => String(row.id) === String(current.parentId))?.payload;
      if (!parent || parent.status === 'excluded_by_owner' || parent.publicationStatus === 'excluded' ||
          parent.publicationStatus === 'publishing' || parent.publicationStatus === 'ambiguous') {
        await client.query('ROLLBACK');
        return null;
      }
    }
    const claimId = crypto.randomUUID();
    const now = new Date().toISOString();
    const claimed = {
      ...current, status: 'publication_in_progress', publicationStatus: 'publishing',
      publicationClaimId: claimId, publicationClaimedAt: now, updatedAt: now
    };
    await client.query('UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [id, JSON.stringify(claimed)]);
    await client.query('COMMIT');
    return claimed;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function finishDraftPublicationClaim(id, claimId, patch) {
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [id]);
    const current = result.rows[0]?.payload;
    if (!current || current.status === 'excluded_by_owner' || current.publicationClaimId !== claimId) {
      await client.query('ROLLBACK');
      return null;
    }
    const keepClaim = patch.publicationStatus === 'ambiguous';
    const updated = {
      ...current, ...patch,
      ...(keepClaim ? {} : { publicationClaimId: null, publicationClaimedAt: null }),
      updatedAt: new Date().toISOString()
    };
    await client.query('UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [id, JSON.stringify(updated)]);
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function claimTikTokDelivery(id, automatic) {
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [id]);
    const draft = result.rows[0]?.payload;
    if (!draft || draft.sourceType !== 'twitch_highlight_short' || !draft.youtubeVideoId ||
        !draft.tiktokEligible || draft.youtubePrivacyStatus !== 'public' ||
        !Number.isSafeInteger(draft.youtubeViews) || draft.youtubeViews <= 2000 ||
        draft.tiktokPublishId && draft.tiktokStatus !== 'failed' ||
        draft.tiktokStatus === 'preparing' && Date.now() - Date.parse(draft.tiktokQueuedAt || 0) < 15 * 60 * 1000 ||
        automatic && (!draft.tiktokAutoSendConsent || draft.tiktokAttemptedAt)) {
      await client.query('ROLLBACK');
      return null;
    }
    const now = new Date().toISOString();
    const updated = { ...draft, tiktokStatus: 'preparing', tiktokError: null,
      tiktokPublishId: null, tiktokQueuedAt: now, tiktokAttemptedAt: now, updatedAt: now };
    await client.query(
      'UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [id, JSON.stringify(updated)]
    );
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function ping() {
  await init();
  await pool.query('SELECT 1');
}

async function saveSeoSyncState(value) {
  await init();
  await pool.query(`INSERT INTO amaana_state (key, value, updated_at) VALUES ('seo_sync', $1::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = (EXCLUDED.value - 'creatorTagSync') ||
      CASE WHEN amaana_state.value ? 'creatorTagSync'
        THEN jsonb_build_object('creatorTagSync', amaana_state.value->'creatorTagSync')
        ELSE '{}'::jsonb END, updated_at = NOW()`, [JSON.stringify(value)]);
}

// Creator-tag progress is owned by its worker; never replace an SEO catalog snapshot.
async function saveCreatorTagSyncState(progress) {
  await init();
  await pool.query(`INSERT INTO amaana_state (key, value, updated_at)
    VALUES ('seo_sync', jsonb_build_object('cursor', NULL, 'completed', false, 'enabled', true,
      'creatorTagSync', $1::jsonb), NOW())
    ON CONFLICT (key) DO UPDATE SET value = jsonb_set(amaana_state.value,
      '{creatorTagSync}', $1::jsonb, true), updated_at = NOW()`, [JSON.stringify(progress)]);
}

async function getYoutubeDataApiQuotaBlock() {
  await init();
  const result = await pool.query("SELECT value FROM amaana_state WHERE key = 'youtube_data_api_quota'");
  return result.rows[0]?.value || null;
}

async function saveYoutubeDataApiQuotaBlock(block) {
  const blockedUntil = Date.parse(block?.blockedUntil || '');
  if (!Number.isFinite(blockedUntil)) throw new Error('A valid YouTube Data API cooldown deadline is required');
  await init();
  const value = {
    blockedUntil: new Date(blockedUntil).toISOString(),
    reason: String(block.reason || 'YouTube Data API quota or rate limit reached').slice(0, 180)
  };
  const result = await pool.query(`
    INSERT INTO amaana_state (key, value, updated_at)
    VALUES ('youtube_data_api_quota', $1::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET
      value = CASE
        WHEN COALESCE(NULLIF(amaana_state.value->>'blockedUntil', '')::timestamptz,
          '-infinity'::timestamptz) > (EXCLUDED.value->>'blockedUntil')::timestamptz
        THEN amaana_state.value
        ELSE EXCLUDED.value
      END,
      updated_at = NOW()
    RETURNING value`, [JSON.stringify(value)]);
  return result.rows[0]?.value || value;
}

async function getSeoSyncState() {
  await init();
  const result = await pool.query("SELECT value FROM amaana_state WHERE key = 'seo_sync'");
  return result.rows[0]?.value || { cursor: null, completed: false, enabled: true };
}

async function getSeoMarketSnapshot(game) {
  await init();
  const result = await pool.query('SELECT value FROM amaana_state WHERE key = $1',
    [`seo_market_${game.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`]);
  return result.rows[0]?.value || null;
}

async function saveSeoMarketSnapshot(game, snapshot) {
  await init();
  await pool.query(`INSERT INTO amaana_state (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
  [`seo_market_${game.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`, JSON.stringify(snapshot)]);
}

async function getSeoMarketBudget() {
  await init();
  const result = await pool.query("SELECT value FROM amaana_state WHERE key = 'seo_market_budget'");
  return result.rows[0]?.value || null;
}

async function playlistAutoBudget(privacyStatus,date){
  if(!['public','private','unlisted'].includes(privacyStatus)||!/^\d{4}-\d{2}-\d{2}$/.test(String(date||'')))throw Error('Invalid playlist budget scope');
  await init();
  const key=privacyStatus==='public'?'playlist_auto_public_budget':'playlist_auto_private_budget';
  const r=await pool.query('SELECT value FROM amaana_state WHERE key=$1',[key]);
  const current=r.rows[0]?.value||{};
  return {used:current.date===date&&Number.isSafeInteger(current.used)&&current.used>=0?current.used:0};
}

async function reservePlaylistAutoSlot(privacyStatus, limit, date) {
  await init();
  if (!['public', 'private', 'unlisted'].includes(privacyStatus) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 30 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
    throw new Error('Invalid automatic playlist quota reservation');
  }
  const key = privacyStatus === 'public' ? 'playlist_auto_public_budget' : 'playlist_auto_private_budget';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO amaana_state (key, value, updated_at)
      VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO NOTHING`,
    [key, JSON.stringify({ date, used: 0 })]);
    const selected = await client.query('SELECT value FROM amaana_state WHERE key = $1 FOR UPDATE', [key]);
    const current = selected.rows[0]?.value || {};
    const used = current.date === date && Number.isSafeInteger(current.used) ? current.used : 0;
    if (used >= limit) {
      await client.query('COMMIT');
      return { allowed: false, used, limit };
    }
    const next = { date, used: used + 1 };
    await client.query('UPDATE amaana_state SET value = $2::jsonb, updated_at = NOW() WHERE key = $1',
      [key, JSON.stringify(next)]);
    await client.query('COMMIT');
    return { allowed: true, used: next.used, limit };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function saveSeoMarketBudget(budget) {
  await init();
  await pool.query(`INSERT INTO amaana_state (key, value, updated_at)
    VALUES ('seo_market_budget', $1::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
  [JSON.stringify(budget)]);
}

function validVidIQSnapshotKey(key) {
  return /^vidiq_market_[a-f0-9]{24}$/.test(String(key || ''));
}

async function getVidIQMarketSnapshot(key) {
  if (!validVidIQSnapshotKey(key)) throw new Error('Invalid VidIQ market snapshot key');
  await init();
  const result = await pool.query('SELECT value FROM amaana_state WHERE key = $1', [key]);
  return result.rows[0]?.value || null;
}

async function saveVidIQMarketSnapshot(key, snapshot) {
  if (!validVidIQSnapshotKey(key) || !snapshot || typeof snapshot !== 'object') {
    throw new Error('Invalid VidIQ market snapshot');
  }
  await init();
  await pool.query(`INSERT INTO amaana_state (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
  [key, JSON.stringify(snapshot)]);
}

async function getVidIQResearchBudget() {
  await init();
  const result = await pool.query("SELECT value FROM amaana_state WHERE key = 'vidiq_research_budget'");
  return result.rows[0]?.value || null;
}

async function reserveVidIQResearchSlot(period, creditCost, weeklyLimit, reservedAtMs = Date.now()) {
  if (!/^\d{4}-W\d{2}$/.test(String(period || '')) || !Number.isSafeInteger(creditCost) || creditCost < 1 ||
      !Number.isSafeInteger(weeklyLimit) || weeklyLimit < creditCost || weeklyLimit > 5 ||
      !Number.isFinite(reservedAtMs) || reservedAtMs < 0) {
    throw new Error('Invalid VidIQ weekly credit reservation');
  }
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO amaana_state (key, value, updated_at)
      VALUES ('vidiq_research_budget', '{"period":null,"creditsUsed":0}'::jsonb, NOW())
      ON CONFLICT (key) DO NOTHING`);
    const selected = await client.query("SELECT value FROM amaana_state WHERE key = 'vidiq_research_budget' FOR UPDATE");
    const previous = selected.rows[0]?.value || {};
    const previousReservationMs = Date.parse(previous.lastReservedAt || '');
    if (Number.isFinite(previousReservationMs) && reservedAtMs - previousReservationMs < 7 * 24 * 60 * 60 * 1000) {
      await client.query('COMMIT');
      return { allowed: false, reason: 'rolling_window', period, lastReservedAt: previous.lastReservedAt };
    }
    const used = previous.period === period && Number.isSafeInteger(previous.creditsUsed)
      ? previous.creditsUsed : 0;
    if (used + creditCost > weeklyLimit) {
      await client.query('COMMIT');
      return { allowed: false, period, usedCredits: used, limitCredits: weeklyLimit };
    }
    const value = { period, creditsUsed: used + creditCost, lastReservedAt: new Date(reservedAtMs).toISOString(),
      policy: 'rolling_seven_day_and_iso_week_cap_reserve_before_request_no_automatic_retry' };
    await client.query("UPDATE amaana_state SET value = $1::jsonb, updated_at = NOW() WHERE key = 'vidiq_research_budget'",
      [JSON.stringify(value)]);
    await client.query('COMMIT');
    return { allowed: true, period, usedCredits: value.creditsUsed, limitCredits: weeklyLimit };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function upsertSeoVideo(videoId, source) {
  await init();
  // Catalog rescans refresh metadata. External title/description/tag/visibility changes
  // invalidate stale packages; metadata matching our last applied edit stays idempotent.
  const metadataChanged = `(
    (amaana_seo_packages.source->>'title') IS DISTINCT FROM (EXCLUDED.source->>'title')
    OR (amaana_seo_packages.source->>'description') IS DISTINCT FROM (EXCLUDED.source->>'description')
    OR (amaana_seo_packages.source->'tags') IS DISTINCT FROM (EXCLUDED.source->'tags')
    OR (amaana_seo_packages.source->>'privacyStatus') IS DISTINCT FROM (EXCLUDED.source->>'privacyStatus')
    OR (amaana_seo_packages.source->>'channelId') IS DISTINCT FROM (EXCLUDED.source->>'channelId')
    OR (amaana_seo_packages.source->>'durationSeconds') IS DISTINCT FROM (EXCLUDED.source->>'durationSeconds')
  )`;
  const matchesApplied = `COALESCE((
    amaana_seo_packages.applied IS NOT NULL
    AND (amaana_seo_packages.applied->>'title') IS NOT DISTINCT FROM (EXCLUDED.source->>'title')
    AND (amaana_seo_packages.applied->>'description') IS NOT DISTINCT FROM (EXCLUDED.source->>'description')
    AND (amaana_seo_packages.applied->'tags') IS NOT DISTINCT FROM (EXCLUDED.source->'tags')
    AND (amaana_seo_packages.applied->>'privacyStatus') IS NOT DISTINCT FROM (EXCLUDED.source->>'privacyStatus')
  ), false)`;
  const requiresRegeneration = `(${metadataChanged} AND NOT ${matchesApplied})`;
  await pool.query(`INSERT INTO amaana_seo_packages (video_id, source) VALUES ($1, $2::jsonb)
    ON CONFLICT (video_id) DO UPDATE SET
      source = EXCLUDED.source,
      package = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.package END,
      status = CASE WHEN ${requiresRegeneration} THEN 'queued' ELSE amaana_seo_packages.status END,
      attempts = CASE WHEN ${requiresRegeneration} THEN 0 ELSE amaana_seo_packages.attempts END,
      error = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.error END,
      next_attempt_at = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.next_attempt_at END,
      generated_at = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.generated_at END,
      auto_result = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.auto_result END,
      claim_token = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.claim_token END,
      claimed_at = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.claimed_at END,
      updated_at = NOW()`,
  [videoId, JSON.stringify(source)]);
}

async function getSeoVideo(videoId) {
  await init();
  const result = await pool.query(`SELECT p.video_id AS "videoId", p.source, p.context, p.package, p.status, p.attempts,
    p.error, p.applied, p.auto_result AS "autoResult", p.playlist_result AS "playlistResult",
    p.generated_at AS "generatedAt", p.updated_at AS "updatedAt",
    a.analysis, a.model AS "analysisModel", a.analyzed_at AS "analyzedAt"
    FROM amaana_seo_packages p LEFT JOIN amaana_video_analysis a ON a.video_id = p.video_id
    WHERE p.video_id = $1`, [videoId]);
  return result.rows[0] || null;
}

async function listSeoVideos(limit = 50, offset = 0) {
  await init();
  const result = await pool.query(`SELECT p.video_id AS "videoId", p.source, p.context, p.package, p.status, p.attempts,
    p.error, p.applied, p.auto_result AS "autoResult", p.playlist_result AS "playlistResult",
    p.generated_at AS "generatedAt", p.updated_at AS "updatedAt",
    a.analysis, a.model AS "analysisModel", a.analyzed_at AS "analyzedAt",
    (SELECT jsonb_agg(jsonb_build_object(
        'periodStart', snapshot.period_start,
        'periodEnd', snapshot.period_end,
        'clicks', snapshot.clicks,
        'impressions', snapshot.impressions,
        'ctr', snapshot.ctr,
        'averagePosition', snapshot.average_position,
        'importedAt', snapshot.imported_at
      ) ORDER BY snapshot.period_end DESC, snapshot.period_start DESC)
      FROM (
        SELECT period_start, period_end, clicks, impressions, ctr, average_position, imported_at
        FROM amaana_google_search_snapshots
        WHERE video_id = p.video_id
        ORDER BY period_end DESC, period_start DESC
        LIMIT 2
      ) snapshot) AS "googleSearchSnapshots",
    (SELECT jsonb_agg(jsonb_build_object(
        'periodStart', snapshot.period_start,
        'periodEnd', snapshot.period_end,
        'googleSearchReferralViews', snapshot.google_referral_views,
        'googleSearchReferralComplete', snapshot.google_referral_complete,
        'googleSearchDetailRows', snapshot.google_detail_rows,
        'youtubeSearchViews', snapshot.youtube_search_views,
        'importedAt', snapshot.imported_at
      ) ORDER BY snapshot.period_end DESC, snapshot.period_start DESC)
      FROM (
        SELECT period_start, period_end, google_referral_views, google_referral_complete,
          google_detail_rows, youtube_search_views, imported_at
        FROM amaana_youtube_search_snapshots
        WHERE video_id = p.video_id
        ORDER BY period_end DESC, period_start DESC
        LIMIT 2
      ) snapshot) AS "youtubeSearchSnapshots"
    FROM amaana_seo_packages p LEFT JOIN amaana_video_analysis a ON a.video_id = p.video_id
    ORDER BY CASE WHEN (p.source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
        AND (p.source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day' THEN 0 ELSE 1 END,
      CASE WHEN (p.source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
        AND (p.source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day'
        THEN (p.source->>'publishedAt')::timestamptz END DESC NULLS LAST,
      CASE WHEN p.source->>'privacyStatus' = 'public' THEN 0 ELSE 1 END,
      CASE WHEN p.source->>'privacyStatus' = 'public'
        AND p.source->>'viewCount' ~ '^[0-9]+$' THEN 0 ELSE 1 END,
      CASE WHEN p.source->>'privacyStatus' = 'public'
        AND p.source->>'viewCount' ~ '^[0-9]+$'
        THEN (p.source->>'viewCount')::numeric END ASC NULLS LAST,
      CASE WHEN p.source->>'privacyStatus' = 'public' THEN p.source->>'publishedAt' END ASC NULLS LAST,
      CASE WHEN p.source->>'privacyStatus' IS DISTINCT FROM 'public'
        THEN p.source->>'publishedAt' END DESC NULLS LAST,
      p.created_at DESC
    LIMIT $1 OFFSET $2`, [Math.min(100, Math.max(1, limit)), Math.max(0, offset)]);
  return result.rows;
}

async function countPublicSeoVideos(channelId) {
  await init();
  const safeChannelId = String(channelId || '').trim();
  const result = safeChannelId
    ? await pool.query(
      "SELECT COUNT(*)::integer AS count FROM amaana_seo_packages " +
      "WHERE source->>'privacyStatus' = 'public' AND source->>'channelId' = $1", [safeChannelId])
    : await pool.query(
      "SELECT COUNT(*)::integer AS count FROM amaana_seo_packages " +
      "WHERE source->>'privacyStatus' = 'public'");
  return result.rows[0]?.count || 0;
}

async function listPublicSeoMetadata(channelId, limit = 5000) {
  await init();
  const safeChannelId = String(channelId || '').trim();
  if (!safeChannelId) throw new Error('A YouTube channel ID is required for duplicate metadata checks');
  const safeLimit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(5000, limit)) : 5000;
  const result = await pool.query('SELECT video_id AS "videoId", source->>\'title\' AS title, ' +
    'source->>\'description\' AS description FROM amaana_seo_packages ' +
    'WHERE source->>\'privacyStatus\' = \'public\' AND source->>\'channelId\' = $1 ' +
    'ORDER BY updated_at DESC, video_id ASC LIMIT $2', [safeChannelId, safeLimit]);
  return result.rows;
}

async function listYoutubeSearchCandidates(limit = 20, offset = 0) {
  await init();
  const safeLimit = Math.max(1, Math.min(50, Number.isSafeInteger(limit) ? limit : 20));
  const safeOffset = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
  const result = await pool.query(
    "SELECT video_id FROM amaana_seo_packages " +
    "WHERE source->>'privacyStatus' = 'public' " +
    "ORDER BY CASE WHEN source->>'viewCount' ~ '^[0-9]+$' THEN 0 ELSE 1 END, " +
    "CASE WHEN source->>'viewCount' ~ '^[0-9]+$' " +
    "THEN (source->>'viewCount')::numeric END ASC NULLS LAST, " +
    "CASE WHEN source->>'publishedAt' IS NOT NULL THEN source->>'publishedAt' END ASC NULLS LAST, " +
    "video_id ASC LIMIT $1 OFFSET $2", [safeLimit, safeOffset]);
  return result.rows.map((row) => ({ videoId: row.video_id }));
}

async function saveYoutubeSearchSnapshots(snapshots) {
  await init();
  if (!Array.isArray(snapshots) || !snapshots.length || snapshots.length > 100) {
    throw new Error('Save between 1 and 100 YouTube Analytics video snapshots');
  }
  for (const snapshot of snapshots) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(String(snapshot.videoId || '')) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(String(snapshot.startDate || '')) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(String(snapshot.endDate || '')) ||
        snapshot.startDate > snapshot.endDate ||
        snapshot.googleSearchReferralViews !== null &&
          (!Number.isSafeInteger(snapshot.googleSearchReferralViews) || snapshot.googleSearchReferralViews < 0) ||
        typeof snapshot.googleSearchReferralComplete !== 'boolean' ||
        !Number.isSafeInteger(snapshot.googleSearchDetailRows) || snapshot.googleSearchDetailRows < 0 ||
          snapshot.googleSearchDetailRows > 25 ||
        !Number.isSafeInteger(snapshot.youtubeSearchViews) || snapshot.youtubeSearchViews < 0) {
      throw new Error('YouTube Analytics snapshot contains invalid video metrics');
    }
  }
  const result = await pool.query(
    "INSERT INTO amaana_youtube_search_snapshots " +
    "(video_id, period_start, period_end, google_referral_views, google_referral_complete, " +
    "google_detail_rows, youtube_search_views, imported_at) " +
    "SELECT input.video_id, input.period_start, input.period_end, input.google_referral_views, " +
    "input.google_referral_complete, input.google_detail_rows, input.youtube_search_views, NOW() " +
    "FROM jsonb_to_recordset($1::jsonb) AS input(" +
    "video_id TEXT, period_start DATE, period_end DATE, google_referral_views BIGINT, " +
    "google_referral_complete BOOLEAN, google_detail_rows INTEGER, youtube_search_views BIGINT) " +
    "JOIN amaana_seo_packages p ON p.video_id = input.video_id " +
    "WHERE p.source->>'privacyStatus' = 'public' " +
    "ON CONFLICT (video_id, period_start, period_end) DO UPDATE SET " +
    "google_referral_views = EXCLUDED.google_referral_views, " +
    "google_referral_complete = EXCLUDED.google_referral_complete, " +
    "google_detail_rows = EXCLUDED.google_detail_rows, " +
    "youtube_search_views = EXCLUDED.youtube_search_views, imported_at = NOW() " +
    "RETURNING video_id",
    [JSON.stringify(snapshots.map((snapshot) => ({
      video_id: snapshot.videoId,
      period_start: snapshot.startDate,
      period_end: snapshot.endDate,
      google_referral_views: snapshot.googleSearchReferralViews,
      google_referral_complete: snapshot.googleSearchReferralComplete,
      google_detail_rows: snapshot.googleSearchDetailRows,
      youtube_search_views: snapshot.youtubeSearchViews
    })))]);
  return { savedCount: result.rowCount, skippedCount: snapshots.length - result.rowCount };
}

async function saveGoogleSearchSnapshots(snapshots, periodStart, periodEnd) {
  await init();
  if (!Array.isArray(snapshots) || !snapshots.length || snapshots.length > 2000) {
    throw new Error('Import between 1 and 2,000 Google Search Console video rows');
  }
  for (const snapshot of snapshots) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(String(snapshot.videoId || '')) ||
        !Number.isSafeInteger(snapshot.clicks) || snapshot.clicks < 0 ||
        !Number.isSafeInteger(snapshot.impressions) || snapshot.impressions < 0 ||
        snapshot.averagePosition !== null &&
          (!Number.isFinite(snapshot.averagePosition) || snapshot.averagePosition < 0)) {
      throw new Error('Google Search Console snapshot contains invalid video metrics');
    }
  }

  const result = await pool.query(`INSERT INTO amaana_google_search_snapshots
      (video_id, period_start, period_end, clicks, impressions, ctr, average_position, imported_at)
    SELECT input.video_id, $2::date, $3::date, input.clicks, input.impressions,
      CASE WHEN input.impressions > 0
        THEN input.clicks::numeric / input.impressions::numeric ELSE 0 END,
      input.average_position, NOW()
    FROM jsonb_to_recordset($1::jsonb) AS input(
      video_id TEXT, clicks BIGINT, impressions BIGINT, average_position NUMERIC
    )
    JOIN amaana_seo_packages p ON p.video_id = input.video_id
    WHERE p.source->>'privacyStatus' = 'public'
    ON CONFLICT (video_id, period_start, period_end) DO UPDATE SET
      clicks = EXCLUDED.clicks,
      impressions = EXCLUDED.impressions,
      ctr = EXCLUDED.ctr,
      average_position = EXCLUDED.average_position,
      imported_at = NOW()
    RETURNING video_id AS "videoId", period_start AS "periodStart", period_end AS "periodEnd",
      clicks, impressions, ctr, average_position AS "averagePosition", imported_at AS "importedAt"`,
  [JSON.stringify(snapshots.map((snapshot) => ({
    video_id: snapshot.videoId, clicks: snapshot.clicks, impressions: snapshot.impressions,
    average_position: snapshot.averagePosition
  }))), periodStart, periodEnd]);
  return { savedCount: result.rowCount, skippedCount: snapshots.length - result.rowCount };
}

async function listSeoChannelCandidates(limit = 100) {
  await init();
  const result = await pool.query(`SELECT p.video_id AS "videoId", p.source, p.context, p.package,
    a.analysis FROM amaana_seo_packages p
    LEFT JOIN amaana_video_analysis a ON a.video_id = p.video_id
    WHERE p.source->>'privacyStatus' = 'public' AND p.package IS NOT NULL
    ORDER BY p.generated_at DESC NULLS LAST LIMIT $1`, [Math.min(100, Math.max(1, limit))]);
  return result.rows;
}

// Separate GTA 6 coverage from generic playlist_result, including previously matched videos.
async function listPublicGta6Candidates(channelId) {
  await init();
  const pattern = '(^|[^[:alnum:]_])(gta|grand[[:space:]_.-]+theft[[:space:]_.-]+auto)[[:space:]_.-]*(6|vi)([^[:alnum:]_]|$)';
  const result = await pool.query(`SELECT video_id FROM amaana_seo_packages
    WHERE source->>'channelId' = $1 AND source->>'privacyStatus' = 'public'
      AND COALESCE(source->>'title','') ~* $2
    ORDER BY source->>'publishedAt' DESC NULLS LAST, video_id LIMIT 5001`, [channelId, pattern]);
  return result.rows.map(row => row.video_id);
}

async function listSeoNeedsPlaylist(limit = 20, privacyGroup = 'all') {
  await init();
  const requestedLimit = Number(limit);
  const safeLimit = Number.isSafeInteger(requestedLimit) ? Math.max(1, Math.min(50, requestedLimit)) : 20;
  const privacyStatuses = privacyGroup === 'public' ? ['public']
    : privacyGroup === 'nonpublic' ? ['private', 'unlisted']
      : privacyGroup === 'all' ? ['public', 'private', 'unlisted'] : null;
  if (!privacyStatuses) throw new Error('Invalid playlist privacy queue');
  const result = await pool.query(`SELECT video_id AS "videoId", source, context, package
    FROM amaana_seo_packages
    WHERE source->>'privacyStatus' = ANY($2::text[])
      AND (playlist_result IS NULL OR
        (playlist_result->>'state' = 'retry' AND
         (playlist_result->>'at')::timestamptz < NOW() - INTERVAL '1 hour'))
    ORDER BY (source->>'publishedAt') ASC NULLS LAST, created_at ASC
    LIMIT $1`, [safeLimit, privacyStatuses]);
  return result.rows;
}

// Prioritize explicit recognized games across the full eligible catalog,
 // not just the first few old generic records. No provider calls in selection.
async function listRecognizedGamePlaylistCandidates(limit,privacyGroup,channelId){
 if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||!['public','nonpublic'].includes(privacyGroup))throw Error('Invalid game playlist queue scope');
 await init();
 const bound=Math.max(1,Math.min(50,Number.isSafeInteger(limit)?limit:4));
 const statuses=privacyGroup==='public'?['public']:['private','unlisted'];
 const r=await pool.query(`SELECT video_id AS "videoId",source->>'title' AS title,source->>'privacyStatus' AS "privacyStatus"
 FROM amaana_seo_packages WHERE source->>'channelId'=$1 AND source->>'privacyStatus'=ANY($2::text[])
 AND (playlist_result IS NULL OR (playlist_result->>'state'='retry'
 AND (playlist_result->>'at')::timestamptz < NOW()-INTERVAL '1 hour'))
 ORDER BY source->>'publishedAt' ASC NULLS LAST,video_id LIMIT 5001`,[channelId,statuses]);
 if(r.rows.length>5000)throw Error('Game playlist queue exceeds safe catalog bound');
 const {gameForTitle}=require('./game-playlist-policy');
 return r.rows.filter(row=>gameForTitle(row.title)).slice(0,bound).map(row=>({videoId:row.videoId,source:{title:row.title,privacyStatus:row.privacyStatus,channelId}}));
}

async function markSeoPlaylistResult(videoId, result) {
  await init();
  await pool.query(`UPDATE amaana_seo_packages SET playlist_result = $2::jsonb, updated_at = NOW()
    WHERE video_id = $1`, [videoId, JSON.stringify(result)]);
}

async function resetSeoPlaylistResults() {
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET playlist_result = NULL, updated_at = NOW()
    WHERE source->>'privacyStatus' IN ('public', 'private', 'unlisted')
      AND playlist_result->>'state' IN ('no_match', 'ambiguous')`);
  return result.rowCount;
}

async function requeueSeoPlaylistResults(videoIds = [], channelId = null) {
  await init();
  if (!Array.isArray(videoIds)) throw new Error('Video IDs must be an array');
  const ids = [...new Set(videoIds.filter((videoId) => /^[A-Za-z0-9_-]{11}$/.test(String(videoId || ''))))];
  if (ids.length > 5000) throw new Error('Playlist coverage repair is limited to 5,000 videos per request');
  if (!ids.length) return 0;
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET playlist_result = NULL, updated_at = NOW()
    WHERE video_id = ANY($1::text[])
      AND ($2::text IS NULL OR source->>'channelId'=$2)
      AND source->>'privacyStatus' IN ('public', 'private', 'unlisted')
      AND playlist_result->>'state' IN ('added', 'already_added', 'fallback_added', 'fallback_already_added')`, [ids,channelId]);
  return result.rowCount;
}

// A completed inventory can reconsider older no-match receipts once per
// game policy revision, but only for explicit known games on this channel.
async function requeueRecognizedGamePlaylistResults(videoIds,channelId,version=3){
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||version!==3||!Array.isArray(videoIds)||videoIds.length>5000)throw Error('Invalid game playlist review scope');
  const ids=[...new Set(videoIds.filter(id=>/^[A-Za-z0-9_-]{11}$/.test(id||'')))];
  if(!ids.length)return 0;
  await init();
  const {gameForTitle}=require('./game-playlist-policy');
  const rows=await pool.query(`SELECT video_id,source->>'title' AS title FROM amaana_seo_packages
    WHERE video_id=ANY($1::text[]) AND source->>'channelId'=$2
      AND playlist_result->>'state' IN ('no_match','ambiguous')
      AND playlist_result->>'gamePolicyVersion' IS DISTINCT FROM $3`,[ids,channelId,String(version)]);
  const eligible=rows.rows.filter(row=>gameForTitle(row.title)).map(row=>row.video_id);
  if(!eligible.length)return 0;
  const updated=await pool.query(`UPDATE amaana_seo_packages SET playlist_result=NULL,updated_at=NOW()
    WHERE video_id=ANY($1::text[]) AND source->>'channelId'=$2
      AND playlist_result->>'state' IN ('no_match','ambiguous')
      AND playlist_result->>'gamePolicyVersion' IS DISTINCT FROM $3`,[eligible,channelId,String(version)]);
  return updated.rowCount;
}

async function requeueSeoPlaylistAuthorizationFailures() {
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET playlist_result = NULL, updated_at = NOW()
    WHERE playlist_result->>'state' = 'authorization_required'
      AND source->>'privacyStatus' IN ('public', 'private', 'unlisted')`);
  return result.rowCount;
}

async function getVideoAnalysis(videoId) {
  await init();
  const result = await pool.query(`SELECT analysis, model, analyzed_at AS "analyzedAt"
    FROM amaana_video_analysis WHERE video_id = $1`, [videoId]);
  return result.rows[0] || null;
}

async function saveVideoAnalysis(videoId, analysis, model) {
  await init();
  await pool.query(`INSERT INTO amaana_video_analysis (video_id, analysis, model)
    VALUES ($1, $2::jsonb, $3) ON CONFLICT (video_id) DO NOTHING`,
  [videoId, JSON.stringify(analysis), model]);
  await pool.query('DELETE FROM amaana_video_analysis_failures WHERE video_id = $1', [videoId]);
}

async function getVideoAnalysisFailure(videoId) {
  await init();
  const result = await pool.query('SELECT retry_after AS "retryAfter" FROM amaana_video_analysis_failures WHERE video_id = $1', [videoId]);
  return result.rows[0] || null;
}

// Stage regeneration only after successful new evidence, and only for the same package.
// Preserve the old package while retrying. A real metadata/context edit still invalidates it.
async function stageSeoEvidenceRefresh(candidate) {
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages p
    SET status = 'retry', next_attempt_at = NOW(), updated_at = NOW()
    WHERE p.video_id = $1 AND p.status IN ('ready','needs_review')
      AND p.source = $2::jsonb AND p.context = $3::jsonb
      AND p.generated_at = $4::timestamptz AND p.package IS NOT NULL
      AND p.source->>'privacyStatus' = 'public'
      AND EXISTS (SELECT 1 FROM amaana_video_analysis a WHERE a.video_id = p.video_id AND a.analyzed_at > p.generated_at)
      AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(p.package->'missingEvidence') = 'array' THEN p.package->'missingEvidence' ELSE '[]'::jsonb END
      ) AS warnings(warning) WHERE warning ILIKE '%Script or key takeaways needed%')`,
    [candidate.videoId, JSON.stringify(candidate.source), JSON.stringify(candidate.context || {}), candidate.generatedAt]);
  return result.rowCount === 1;
}

async function markVideoAnalysisFailure(videoId, failure) {
  await init();
  const retryAfter = new Date(failure?.retryAfter);
  if (!Number.isFinite(retryAfter.getTime())) throw new Error('Video-analysis failure requires a valid retry time');
  await pool.query(`INSERT INTO amaana_video_analysis_failures
    (video_id, status, provider_code, message, retry_after)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (video_id) DO UPDATE SET status = EXCLUDED.status,
      provider_code = EXCLUDED.provider_code, message = EXCLUDED.message,
      retry_after = EXCLUDED.retry_after, updated_at = NOW()`,
  [videoId, Number(failure.status) || 0, String(failure.providerCode || '').slice(0, 80),
    String(failure.message || '').slice(0, 240), retryAfter.toISOString()]);
}

// Views and other volatile counters are deliberately not part of this audit fingerprint.
const localPreflightFingerprint = `md5(jsonb_build_array(p.source->'title', p.source->'description',
  p.source->'tags', p.source->'channelId', p.source->'privacyStatus',
  p.source->'durationSeconds', p.context)::text)`;

async function listLocalSeoPreflightCandidates(channelId, version, limit = 100) {
  await init();
  const bounded = Math.max(1, Math.min(100, Number.isSafeInteger(limit) ? limit : 100));
  const result = await pool.query(`SELECT p.video_id AS "videoId", p.source, p.context,
      ${localPreflightFingerprint} AS fingerprint
    FROM amaana_seo_packages p LEFT JOIN amaana_seo_local_preflight a ON a.video_id = p.video_id
    WHERE p.source->>'channelId' = $1 AND p.source->>'privacyStatus' = 'public'
      AND p.status IN ('queued','retry')
      AND (a.fingerprint IS DISTINCT FROM ${localPreflightFingerprint} OR a.version IS DISTINCT FROM $2)
    ORDER BY p.created_at ASC, p.video_id ASC LIMIT $3`, [channelId, version, bounded]);
  return result.rows;
}

async function saveLocalSeoPreflight(candidate, result, channelId) {
  await init();
  const saved = await pool.query(`INSERT INTO amaana_seo_local_preflight
    (video_id, fingerprint, version, result)
    SELECT p.video_id, $2, $3, $4::jsonb FROM amaana_seo_packages p
    WHERE p.video_id = $1 AND p.source->>'channelId' = $5
      AND p.source->>'privacyStatus' = 'public' AND p.status IN ('queued','retry')
      AND ${localPreflightFingerprint} = $2
    ON CONFLICT (video_id) DO UPDATE SET fingerprint = EXCLUDED.fingerprint,
      version = EXCLUDED.version, result = EXCLUDED.result, checked_at = NOW()`,
    [candidate.videoId, candidate.fingerprint, result.version, JSON.stringify(result), channelId]);
  return saved.rowCount === 1;
}

// Campaign progress counts distinct videos rather than repeated attempts.
async function offlineYoutubeProgress(channelId) {
  await init();
  const r=await pool.query("SELECT COUNT(*)::integer AS prepared, COUNT(*) FILTER (WHERE outcome='draft_ready')::integer AS \"draftsReady\", COUNT(*) FILTER (WHERE outcome='no_change')::integer AS \"noChange\", COUNT(*) FILTER (WHERE outcome='held')::integer AS held FROM amaana_offline_youtube_receipts WHERE channel_id=$1",[channelId]);
  return r.rows[0];
}
async function listOfflineYoutubeCandidates(channelId, version, limit=50, channelWide=false) {
  await init();
  const bounded=Math.max(1,Math.min(100,Number.isSafeInteger(limit)?limit:50));
  const r=await pool.query(
    `SELECT p.video_id AS "videoId", p.source,p.context,v.analysis,${localPreflightFingerprint} AS fingerprint
      FROM amaana_seo_packages p
      LEFT JOIN amaana_seo_local_preflight a ON a.video_id=p.video_id
      LEFT JOIN amaana_video_analysis v ON v.video_id=p.video_id
      LEFT JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id
      WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND (r.video_id IS NULL OR ($4::boolean AND r.outcome<>'held' AND r.fingerprint IS DISTINCT FROM ${localPreflightFingerprint}))
        AND ($4::boolean OR a.fingerprint IS DISTINCT FROM ${localPreflightFingerprint} OR a.version IS DISTINCT FROM $2)
      ORDER BY CASE WHEN p.source->>'viewCount' ~ '^[0-9]+$' THEN 0 ELSE 1 END,
        CASE WHEN p.source->>'viewCount' ~ '^[0-9]+$' THEN (p.source->>'viewCount')::numeric END ASC NULLS LAST,
        p.created_at ASC,p.video_id ASC LIMIT $3`,[channelId,version,bounded,channelWide===true]);
  return r.rows;
}
async function saveOfflineYoutubePreparation(candidate,result,channelId,channelWide=false) {
  await init();
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('amaana-offline-youtube-v1:' || $1,0))",[channelId]);
    const count=await client.query('SELECT COUNT(*)::integer AS n FROM amaana_offline_youtube_receipts WHERE channel_id=$1',[channelId]);
    if(channelWide!==true&&count.rows[0].n>=1000){await client.query('COMMIT');return false;}
    const prior=await client.query('SELECT channel_id,fingerprint,outcome FROM amaana_offline_youtube_receipts WHERE video_id=$1',[candidate.videoId]);
    if(prior.rowCount&&(channelWide!==true||prior.rows[0].channel_id!==channelId||prior.rows[0].fingerprint===candidate.fingerprint||prior.rows[0].outcome==='held')){await client.query('COMMIT');return false;}
    const saved=await client.query(
      `INSERT INTO amaana_seo_local_preflight (video_id,fingerprint,version,result)
      SELECT p.video_id,$2,$3,$4::jsonb FROM amaana_seo_packages p
      WHERE p.video_id=$1 AND p.source->>'channelId'=$5 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND ${localPreflightFingerprint}=$2
      ON CONFLICT (video_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,version=EXCLUDED.version,
        result=EXCLUDED.result,checked_at=NOW()
      WHERE amaana_seo_local_preflight.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint
         OR amaana_seo_local_preflight.version IS DISTINCT FROM EXCLUDED.version`,[candidate.videoId,candidate.fingerprint,result.version,JSON.stringify(result),channelId]);
    if(saved.rowCount!==1&&channelWide!==true){await client.query('COMMIT');return false;}
    const outcome=['draft_ready','no_change'].includes(result.localDraft?.state)?result.localDraft.state:'held';
    const receipt=await client.query(`INSERT INTO amaana_offline_youtube_receipts(video_id,channel_id,fingerprint,outcome,preparation)
      SELECT p.video_id,$2,$3,$4,$5::jsonb FROM amaana_seo_packages p
      WHERE p.video_id=$1 AND p.source->>'channelId'=$2 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND ${localPreflightFingerprint}=$3
      ON CONFLICT(video_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,outcome=EXCLUDED.outcome,preparation=EXCLUDED.preparation
        WHERE $6::boolean AND amaana_offline_youtube_receipts.channel_id=EXCLUDED.channel_id
          AND amaana_offline_youtube_receipts.outcome<>'held' AND amaana_offline_youtube_receipts.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint`,
        [candidate.videoId,channelId,candidate.fingerprint,outcome,JSON.stringify(result),channelWide===true]);
    if(receipt.rowCount!==1){await client.query('ROLLBACK');return false;}
    await client.query('COMMIT');return true;
  } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// Channel-wide batches keep the same owned-public, status and fingerprint gates
// as single-record writes. A single locked transaction replaces many round trips.
async function saveOfflinePublicBatch(entries,channelId) {
  await init();
  if(!Array.isArray(entries)||entries.length===0||entries.length>25||typeof channelId!=='string'||!channelId)return [];
  const payload=entries.map(({item,result})=>({video_id:item.videoId,fingerprint:item.fingerprint,version:result.version,
    outcome:['draft_ready','no_change'].includes(result.localDraft?.state)?result.localDraft.state:'held',preparation:result,
    source:item.source,analysis:item.analysis??null}));
  if(new Set(payload.map(x=>x.video_id)).size!==payload.length)return [];
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('amaana-offline-youtube-v1:' || $1,0))",[channelId]);
    const saved=await client.query(`WITH incoming AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(video_id text,fingerprint text,version integer,outcome text,preparation jsonb,source jsonb,analysis jsonb)
    ), eligible AS MATERIALIZED (
      SELECT p.video_id,i.fingerprint,i.version,i.outcome,i.preparation FROM incoming i
      JOIN amaana_seo_packages p ON p.video_id=i.video_id
      LEFT JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id
      LEFT JOIN amaana_video_analysis v ON v.video_id=p.video_id
      WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND p.source=i.source
        AND ${localPreflightFingerprint}=i.fingerprint AND v.analysis IS NOT DISTINCT FROM i.analysis
        AND (r.video_id IS NULL OR (r.channel_id=$1 AND r.outcome<>'held' AND r.fingerprint IS DISTINCT FROM i.fingerprint))
      FOR UPDATE OF p
    ), preflight AS (
      INSERT INTO amaana_seo_local_preflight(video_id,fingerprint,version,result)
      SELECT video_id,fingerprint,version,preparation FROM eligible
      ON CONFLICT(video_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,version=EXCLUDED.version,
        result=EXCLUDED.result,checked_at=NOW()
      WHERE amaana_seo_local_preflight.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint
        OR amaana_seo_local_preflight.version IS DISTINCT FROM EXCLUDED.version
      RETURNING video_id
    )
    INSERT INTO amaana_offline_youtube_receipts(video_id,channel_id,fingerprint,outcome,preparation)
    SELECT video_id,$1,fingerprint,outcome,preparation FROM eligible
    ON CONFLICT(video_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,outcome=EXCLUDED.outcome,preparation=EXCLUDED.preparation
      WHERE amaana_offline_youtube_receipts.channel_id=EXCLUDED.channel_id AND amaana_offline_youtube_receipts.outcome<>'held'
        AND amaana_offline_youtube_receipts.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint
    RETURNING video_id AS "videoId"`,[channelId,JSON.stringify(payload)]);
    await client.query('COMMIT');
    return saved.rows.map(row=>row.videoId);
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// Recovery v2 keys attempts by both metadata and cached evidence. New analysis
// or an owner metadata edit makes a held item eligible again, never a new receipt.
const recoveryEvidenceFingerprint = `md5(jsonb_build_array(${localPreflightFingerprint},a.analysis)::text)`;
async function listOfflineRecoveryCandidates(channelId,version,limit=25) {
  await init();
  const bound=Math.max(1,Math.min(100,Number.isSafeInteger(limit)?limit:25));
  const r=await pool.query(`SELECT p.video_id AS "videoId",p.source,a.analysis,
    ${localPreflightFingerprint} AS fingerprint,r.fingerprint AS "priorFingerprint",${recoveryEvidenceFingerprint} AS "evidenceFingerprint"
    FROM amaana_offline_youtube_receipts r JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    LEFT JOIN amaana_offline_recovery e ON e.video_id=p.video_id AND e.fingerprint=${recoveryEvidenceFingerprint} AND e.version=$2
    WHERE r.channel_id=$1 AND r.outcome='held' AND p.source->>'channelId'=$1
      AND p.source->>'privacyStatus'='public' AND p.status IN ('queued','retry') AND e.video_id IS NULL
    ORDER BY (r.fingerprint IS DISTINCT FROM ${localPreflightFingerprint}) DESC,(a.video_id IS NOT NULL) DESC,r.prepared_at,p.video_id LIMIT $3`,[channelId,version,bound]);
  return r.rows;
}
async function saveOfflineRecovery(item,result,channelId) {
  await init();
  if(result?.version!==2||!['held','draft_ready'].includes(result.state)||
     ![item.fingerprint,item.priorFingerprint,item.evidenceFingerprint].every(v=>typeof v==='string'&&/^[a-f0-9]{32}$/.test(v)))return false;
  const r=await pool.query(`WITH saved AS (
      INSERT INTO amaana_offline_recovery(video_id,channel_id,fingerprint,version,outcome,result)
      SELECT p.video_id,$1,$7,$4,$5,$6::jsonb
      FROM amaana_seo_packages p JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id
      LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
      WHERE p.video_id=$2 AND r.channel_id=$1 AND r.outcome='held' AND r.fingerprint=$8
        AND p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND ${localPreflightFingerprint}=$3 AND ${recoveryEvidenceFingerprint}=$7
      ON CONFLICT DO NOTHING RETURNING video_id,channel_id,outcome
    ) UPDATE amaana_offline_youtube_receipts r SET outcome=s.outcome,fingerprint=$3
      FROM saved s WHERE r.video_id=s.video_id AND r.channel_id=s.channel_id
        AND r.fingerprint=$8 AND r.outcome='held'`,
      [channelId,item.videoId,item.fingerprint,result.version,result.state,
        JSON.stringify({...result,sourceFingerprint:item.fingerprint}),item.evidenceFingerprint,item.priorFingerprint]);
  return r.rowCount===1;
}
// Reconcile up to 25 previously held items per database transaction.
async function saveOfflineRecoveryBatch(entries,channelId) {
  await init();
  if(!Array.isArray(entries)||!entries.length||entries.length>25)return [];
  const payload=entries.map(({item,result})=>({video_id:item.videoId,fingerprint:item.fingerprint,prior:item.priorFingerprint,evidence:item.evidenceFingerprint,
    version:result.version,outcome:result.state,result:{...result,sourceFingerprint:item.fingerprint}}));
  if(new Set(payload.map(x=>x.video_id)).size!==payload.length||payload.some(x=>x.version!==2||!['held','draft_ready'].includes(x.outcome)))return [];
  const r=await pool.query(`WITH incoming AS (
    SELECT * FROM jsonb_to_recordset($2::jsonb) AS i(video_id text,fingerprint text,prior text,evidence text,version integer,outcome text,result jsonb)
  ), eligible AS MATERIALIZED (
    SELECT i.* FROM incoming i JOIN amaana_seo_packages p ON p.video_id=i.video_id
    JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    WHERE r.channel_id=$1 AND r.outcome='held' AND r.fingerprint=i.prior
      AND p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public' AND p.status IN ('queued','retry')
      AND ${localPreflightFingerprint}=i.fingerprint AND ${recoveryEvidenceFingerprint}=i.evidence
    FOR UPDATE OF r
  ), saved AS (
    INSERT INTO amaana_offline_recovery(video_id,channel_id,fingerprint,version,outcome,result)
    SELECT video_id,$1,evidence,version,outcome,result FROM eligible
    ON CONFLICT DO NOTHING RETURNING video_id,outcome,fingerprint
  ) UPDATE amaana_offline_youtube_receipts r SET outcome=s.outcome,fingerprint=i.fingerprint
    FROM saved s JOIN eligible i ON i.video_id=s.video_id AND i.evidence=s.fingerprint
    WHERE r.video_id=s.video_id AND r.channel_id=$1 AND r.outcome='held' AND r.fingerprint=i.prior
    RETURNING r.video_id AS "videoId"`,[channelId,JSON.stringify(payload)]);
  return r.rows.map(row=>row.videoId);
}
// Define the cohort as the newest 200 *discovered public* videos, regardless
// of the existing full SEO package state. No changes to visibility or publishing.
const recentReviewFingerprint = `md5(jsonb_build_array('recent-seo-v3',${recoveryEvidenceFingerprint})::text)`;
const recentPublicCohort = `SELECT p.video_id FROM amaana_seo_packages p
 WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
 AND p.source->>'publishedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
 ORDER BY p.source->>'publishedAt' DESC,p.video_id LIMIT 200`;
// Share versioned review receipts across the newest-200 and all-public lanes.
const allPublicCohort = `SELECT p.video_id FROM amaana_seo_packages p
 WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'`;
async function listRecentPublicReview(channelId,limit=200,allPublic=false) {
  await init();
  const bound=Math.max(1,Math.min(allPublic===true?500:200,Number.isSafeInteger(limit)?limit:200));
  const r=await pool.query(`WITH recent AS (${allPublic===true?allPublicCohort:recentPublicCohort})
    SELECT p.video_id AS "videoId",p.source,p.context,a.analysis,${recentReviewFingerprint} AS "evidenceFingerprint"
    FROM recent JOIN amaana_seo_packages p USING(video_id)
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    LEFT JOIN amaana_recent_public_review r ON r.video_id=p.video_id AND r.channel_id=$1
    WHERE r.fingerprint IS DISTINCT FROM ${recentReviewFingerprint}
    ORDER BY (r.video_id IS NOT NULL),p.source->>'publishedAt' DESC NULLS LAST,p.video_id LIMIT $2`,[channelId,bound]);
  return r.rows;
}
async function saveRecentPublicReview(entries,channelId,allPublic=false) {
  await init();
  if(!Array.isArray(entries)||!entries.length||entries.length>25)return [];
  const payload=entries.map(({item,result})=>({video_id:item.videoId,fingerprint:item.evidenceFingerprint,result}));
  if(new Set(payload.map(x=>x.video_id)).size!==payload.length)return [];
  const r=await pool.query(`WITH recent AS (${allPublic===true?allPublicCohort:recentPublicCohort}), incoming AS (
    SELECT * FROM jsonb_to_recordset($2::jsonb) AS i(video_id text,fingerprint text,result jsonb)
  ) INSERT INTO amaana_recent_public_review(video_id,channel_id,fingerprint,result)
    SELECT p.video_id,$1,i.fingerprint,i.result FROM incoming i JOIN recent USING(video_id)
    JOIN amaana_seo_packages p USING(video_id)
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public' AND ${recentReviewFingerprint}=i.fingerprint
    ON CONFLICT(video_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,result=EXCLUDED.result,reviewed_at=NOW()
      WHERE amaana_recent_public_review.channel_id=EXCLUDED.channel_id AND amaana_recent_public_review.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint
    RETURNING video_id AS "videoId"`,[channelId,JSON.stringify(payload)]);
  return r.rows.map(row=>row.videoId);
}
async function recentPublicReviewProgress(channelId,allPublic=false) {
  await init();
  const r=await pool.query(`WITH recent AS (${allPublic===true?allPublicCohort:recentPublicCohort})
    SELECT COUNT(*)::integer AS discovered,COUNT(*) FILTER(WHERE r.video_id IS NOT NULL)::integer AS reviewed,
      COUNT(*) FILTER(WHERE r.result->>'state'='draft_ready')::integer AS "draftsReady",
      COUNT(*) FILTER(WHERE r.result->>'state'='no_change')::integer AS "noChange",
      COUNT(*) FILTER(WHERE r.result->>'state'='held')::integer AS held,
      COUNT(*) FILTER(WHERE r.result->>'substantive'='true')::integer AS "substantiveDrafts",
      COUNT(*) FILTER(WHERE r.result->>'state'='draft_ready' AND r.result->>'substantive' IS DISTINCT FROM 'true')::integer AS "narrowDrafts",
      COUNT(*) FILTER(WHERE r.result->'proposal'->>'title' IS DISTINCT FROM p.source->>'title' AND r.result->>'substantive'='true')::integer AS "titleDrafts",
      COUNT(*) FILTER(WHERE r.result->'evidence'->'titleOptimization'->>'objective'='corroborated_topic_frontloading')::integer AS "corroboratedTitleDrafts",
      COUNT(*) FILTER(WHERE r.result->'proposal'->>'description' IS DISTINCT FROM p.source->>'description' AND r.result->>'substantive'='true')::integer AS "descriptionDrafts",
      COUNT(*) FILTER(WHERE p.applied IS NOT NULL)::integer AS "historicalApplied",
      COUNT(*) FILTER(WHERE r.video_id IS NULL)::integer AS "unreviewed",
      COUNT(*) FILTER(WHERE r.result->>'substantiveReason'='insufficient_topic_evidence')::integer AS "insufficientTopicEvidence",
      COUNT(*) FILTER(WHERE r.result->>'substantiveReason'='no_substantive_evidence_supported_change')::integer AS "noSubstantiveEvidenceSupportedChange"
    FROM recent JOIN amaana_seo_packages p USING(video_id)
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    LEFT JOIN amaana_recent_public_review r ON r.video_id=p.video_id AND r.channel_id=$1 AND r.fingerprint=${recentReviewFingerprint}`,[channelId]);
  return r.rows[0];
}

async function offlineHeldReasons(channelId,version) {
  await init();
  const r=await pool.query(`SELECT CASE
    WHEN p.video_id IS NULL THEN 'source_unavailable'
    WHEN p.source->>'channelId' IS DISTINCT FROM $1 OR p.source->>'privacyStatus' IS DISTINCT FROM 'public' THEN 'source_no_longer_eligible'
    WHEN p.status NOT IN ('queued','retry') THEN 'queue_state_changed'
    WHEN e.video_id IS NULL THEN 'awaiting_evidence_review'
    ELSE COALESCE(e.result->>'reason','unclassified') END AS reason,COUNT(*)::integer AS count
    FROM amaana_offline_youtube_receipts r LEFT JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    LEFT JOIN amaana_offline_recovery e ON e.video_id=p.video_id AND e.fingerprint=${recoveryEvidenceFingerprint} AND e.version=$2
    WHERE r.channel_id=$1 AND r.outcome='held' GROUP BY 1 ORDER BY 2 DESC,1`,[channelId,version]);
  return r.rows;
}

// One set-based channel inventory. Historical receipts and applied markers
// are not proof that the current YouTube metadata has been published.
async function vidiqTrendCoverage(channelId) {
  await init();
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||!activeRows().length)return {active:false,eligible:0};
  const r=await pool.query(`WITH ranked AS (SELECT status,${trendPrioritySql()} AS priority FROM amaana_seo_packages
    WHERE source->>'channelId'=$1 AND source->>'privacyStatus'='public')
    SELECT COUNT(*) FILTER(WHERE priority>0)::integer AS eligible,
    COUNT(*) FILTER(WHERE priority>0 AND status IN ('queued','retry'))::integer AS queued,
    COUNT(*) FILTER(WHERE priority>0 AND status IN ('ready','needs_review'))::integer AS "alreadyPackaged"
    FROM ranked`,[channelId]);
  return {active:true,source:snapshot.source,observedAt:snapshot.observedAt,expiresAt:snapshot.expiresAt,...r.rows[0],additionalRequests:0};
}

// Local receipts and owned public catalog only; never query YouTube or expose draft contents.
async function auditAmbiguousUploadCandidates(channelId, catalogComplete) {
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w')return null;
  await init();
  const d=await pool.query(`SELECT payload FROM amaana_drafts WHERE
    (payload->>'sourceType'='twitch_highlight_short' OR (payload->>'sourceType'='twitch_vod'
      AND payload->>'discoverySource' IN ('twitch_community_clip','twitch_live_capture','twitch_auto_marker')))
    AND payload->>'status' IS DISTINCT FROM 'excluded_by_owner'
    AND NULLIF(payload->>'youtubeVideoId','') IS NULL
    AND (payload->>'status' IN ('youtube_upload_uncertain','clip_upload_uncertain','uploading_private_to_youtube')
      OR NULLIF(payload->>'youtubeUploadIntentId','') IS NOT NULL)
    ORDER BY id LIMIT 101`);
  const drafts=d.rows.map(r=>r.payload);
  if(drafts.length>100)return {state:'review_limit_exceeded',automaticBinding:false,automaticRetry:false};
  const {uploadEvidence}=require('./upload-intent-evidence');
  const titles=[...new Set(drafts.map(x=>uploadEvidence(x).title).filter(x=>typeof x==='string'&&x.trim()))];
  const v=await pool.query(`SELECT p.video_id AS "videoId",p.source,
    EXISTS(SELECT 1 FROM amaana_drafts d WHERE d.payload->>'youtubeVideoId'=p.video_id) AS linked
    FROM amaana_seo_packages p WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus' IN ('private','public','unlisted')
    AND p.source->>'title'=ANY($2::text[]) LIMIT 1001`,[channelId,titles]);
  if(v.rows.length>1000)return {state:'candidate_limit_exceeded',automaticBinding:false,automaticRetry:false};
  return require('./upload-reconciliation-audit').reviewUploadCandidates(drafts,v.rows,channelId,catalogComplete);
}

async function millionViewCampaignCoverage(channelId) {
  await init();
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w')return null;
  const r=await pool.query(`WITH bounds AS (
    SELECT to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS') AS current_time,
      to_char((NOW() AT TIME ZONE 'UTC')-INTERVAL '28 days','YYYY-MM-DD"T"HH24:MI:SS') AS since28,
      to_char((NOW() AT TIME ZONE 'UTC')-INTERVAL '7 days','YYYY-MM-DD"T"HH24:MI:SS') AS since7
    ), drafts AS (
      SELECT payload FROM amaana_drafts WHERE (payload->>'sourceType'='twitch_highlight_short' OR (payload->>'sourceType'='twitch_vod' AND payload->>'discoverySource' IN ('twitch_community_clip','twitch_live_capture','twitch_auto_marker')))
      AND payload->>'status' IS DISTINCT FROM 'excluded_by_owner'
    ), owned AS (
      SELECT DISTINCT ON (p.video_id) p.video_id,p.source,d.payload FROM drafts d
      JOIN amaana_seo_packages p ON p.video_id=d.payload->>'youtubeVideoId'
      WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
      ORDER BY p.video_id,d.payload->>'youtubeViewsCheckedAt' DESC NULLS LAST,d.payload->>'id'
    ), sampled AS (
      SELECT o.*,CASE WHEN payload->>'youtubePrivacyStatus'='public'
        AND payload->>'youtubeViews' ~ '^[0-9]{1,15}$'
        AND left(payload->>'youtubeViewsCheckedAt',19) BETWEEN b.since7 AND b.current_time
        THEN (payload->>'youtubeViews')::numeric ELSE NULL END AS fresh_views
      FROM owned o CROSS JOIN bounds b
    )
    SELECT COUNT(*)::integer AS "publicShorts",
      COUNT(*) FILTER(WHERE left(source->>'publishedAt',19) BETWEEN b.since28 AND b.current_time)::integer AS "catalogPublicShorts28d",
      COUNT(*) FILTER(WHERE left(source->>'publishedAt',19) BETWEEN b.since7 AND b.current_time)::integer AS "catalogPublicShorts7d",
      COUNT(fresh_views)::integer AS "freshViewSamples",
      COALESCE(SUM(fresh_views),0)::text AS "freshSampleLifetimeViews",
      (SELECT COUNT(*)::integer FROM drafts WHERE payload->>'status'='awaiting_owner_approval'
        AND payload->>'mediaValidation'='passed' AND payload->>'publicationStatus' IS DISTINCT FROM 'published') AS "readyNotPublished",
      (SELECT COUNT(*)::integer FROM drafts WHERE (payload->>'status' IN ('youtube_upload_uncertain','clip_upload_uncertain','uploading_private_to_youtube') AND NULLIF(payload->>'youtubeVideoId','') IS NULL)
        OR (NULLIF(payload->>'youtubeUploadIntentId','') IS NOT NULL AND NULLIF(payload->>'youtubeVideoId','') IS NULL)) AS "ambiguousUploads"
    FROM sampled CROSS JOIN bounds b`,[channelId]);
  const stats=r.rows[0];
  stats.freshSampleLifetimeViews=stats.freshViewSamples>0?Number(stats.freshSampleLifetimeViews):null;
  return require('./million-view-campaign').summarizeCampaign(stats);
}

async function offlineChannelCoverage(channelId,version) {
  await init();
  let databaseProvider='unverified';
  try {
    const hostname=new URL(process.env.DATABASE_URL).hostname.toLowerCase();
    databaseProvider=hostname.endsWith('.neon.tech')?'neon':'postgres_other';
  } catch {}
  const r=await pool.query(`WITH owned AS (
    SELECT p.source->>'privacyStatus' AS privacy,p.status,p.applied,
      p.package IS NOT NULL AS has_package,v.video_id IS NOT NULL AS cached_analysis,
      r.video_id IS NOT NULL AS has_receipt,r.outcome,
      r.fingerprint=${localPreflightFingerprint} AS current_receipt,
      a.fingerprint=${localPreflightFingerprint} AND a.version=$2 AS current_preflight
    FROM amaana_seo_packages p
    LEFT JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id AND r.channel_id=$1
    LEFT JOIN amaana_seo_local_preflight a ON a.video_id=p.video_id
    LEFT JOIN amaana_video_analysis v ON v.video_id=p.video_id
    WHERE p.source->>'channelId'=$1
  ) SELECT COUNT(*)::integer AS "ownedCatalog",
    COUNT(*) FILTER(WHERE privacy='public')::integer AS "publicCatalog",
    COUNT(*) FILTER(WHERE privacy='private')::integer AS "privateCatalog",
    COUNT(*) FILTER(WHERE privacy='unlisted')::integer AS "unlistedCatalog",
    COUNT(*) FILTER(WHERE privacy IS NULL OR privacy NOT IN ('public','private','unlisted'))::integer AS "unknownPrivacy",
    COUNT(*) FILTER(WHERE privacy='public' AND status IN ('queued','retry'))::integer AS "publicQueue",
    COUNT(*) FILTER(WHERE privacy='public' AND status IN ('queued','retry') AND (NOT has_receipt OR (current_receipt IS NOT TRUE AND outcome<>'held')))::integer AS "unpreparedPublicQueue",
    COUNT(*) FILTER(WHERE privacy='public' AND current_receipt IS TRUE)::integer AS "currentReceipts",
    COUNT(*) FILTER(WHERE privacy='public' AND has_receipt AND current_receipt IS NOT TRUE)::integer AS "staleReceipts",
    COUNT(*) FILTER(WHERE privacy='public' AND current_receipt IS TRUE AND outcome='draft_ready')::integer AS "currentDrafts",
    COUNT(*) FILTER(WHERE privacy='public' AND current_receipt IS TRUE AND outcome='held')::integer AS "currentHeld",
    COUNT(*) FILTER(WHERE privacy='public' AND current_receipt IS TRUE AND outcome='no_change')::integer AS "currentNoChange",
    COUNT(*) FILTER(WHERE privacy='public' AND current_preflight IS TRUE)::integer AS "currentPreflights",
    COUNT(*) FILTER(WHERE privacy='public' AND cached_analysis)::integer AS "cachedAnalysis",
    COUNT(*) FILTER(WHERE privacy='public' AND has_package)::integer AS "existingSeoPackages",
    COUNT(*) FILTER(WHERE privacy='public' AND applied IS NOT NULL)::integer AS "historicalApplied"
    FROM owned`,[channelId,version]);
  return {databaseProvider,...r.rows[0]};
}

// Read-only, owned-public current draft cohort and observed search metrics.
async function offlineViralBenchmark(channelId) {
  await init();
  const r=await pool.query(`SELECT p.source,
      COALESCE(e.result,r.preparation->'localDraft',a.result->'localDraft') AS draft,
      y.youtube_search_views AS "youtubeSearchViews",
      g.impressions AS "googleImpressions",g.clicks AS "googleClicks",
      COUNT(*) OVER()::integer AS "cohortTotal"
    FROM amaana_offline_youtube_receipts r JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_seo_local_preflight a ON a.video_id=p.video_id AND a.fingerprint=r.fingerprint
    LEFT JOIN LATERAL (
      SELECT e.result FROM amaana_offline_recovery e
      WHERE e.video_id=r.video_id AND e.channel_id=$1 AND e.outcome='draft_ready'
        AND (e.result->>'sourceFingerprint'=r.fingerprint OR (e.version=1 AND e.fingerprint=r.fingerprint))
      ORDER BY e.recovered_at DESC LIMIT 1
    ) e ON TRUE
    LEFT JOIN LATERAL (
      SELECT youtube_search_views FROM amaana_youtube_search_snapshots
      WHERE video_id=p.video_id AND period_end-period_start=27
        AND period_end BETWEEN CURRENT_DATE-45 AND CURRENT_DATE
      ORDER BY period_end DESC LIMIT 1
    ) y ON TRUE
    LEFT JOIN LATERAL (
      SELECT impressions,clicks FROM amaana_google_search_snapshots
      WHERE video_id=p.video_id AND period_end-period_start=27
        AND period_end BETWEEN CURRENT_DATE-45 AND CURRENT_DATE
      ORDER BY period_end DESC LIMIT 1
    ) g ON TRUE
    WHERE r.channel_id=$1 AND r.outcome='draft_ready' AND p.source->>'channelId'=$1
      AND p.source->>'privacyStatus'='public' AND r.fingerprint=${localPreflightFingerprint}
    ORDER BY p.video_id LIMIT 5000`,[channelId]);
  return require('./offline-viral-benchmark').benchmark(r.rows,r.rows[0]?.cohortTotal||0);
}

// The normal SEO generator can reuse a validated local hint for the same
// claimed public video, never a draft from another channel or a stale source.
async function getOfflineSeoHint(videoId,channelId,claimToken) {
  await init();
  const recent=await pool.query(`SELECT p.source,p.context,a.analysis,r.result FROM amaana_recent_public_review r
    JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    WHERE p.video_id=$1 AND r.channel_id=$2 AND p.source->>'channelId'=$2
      AND p.source->>'privacyStatus'='public' AND p.claim_token=$3 AND p.status='generating'
      AND r.fingerprint=${recentReviewFingerprint} AND r.result->>'substantive'='true'`,[videoId,channelId,claimToken]);
  const recentRow=recent.rows[0];
  if(recentRow){
    const checked=require('./recent-seo-draft').recentSeoDraft(recentRow.source,recentRow.context,recentRow.analysis);
    if(checked.substantive===true&&checked.automaticPublication===false){
      return {scope:'existing_public_metadata_only',tags:checked.proposal.tags,
        titleHint:checked.proposal.title,
        descriptionOpening:checked.evidence.descriptionOrigin?checked.proposal.description.split('\n\n')[0]:null};
    }
  }
  const r=await pool.query(`SELECT p.source,COALESCE(e.result,r.preparation->'localDraft',a.result->'localDraft') AS draft
    FROM amaana_offline_youtube_receipts r JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_seo_local_preflight a ON a.video_id=p.video_id AND a.fingerprint=r.fingerprint
    LEFT JOIN LATERAL (
      SELECT e.result FROM amaana_offline_recovery e
      WHERE e.video_id=r.video_id AND e.channel_id=$2 AND e.outcome='draft_ready'
        AND (e.result->>'sourceFingerprint'=r.fingerprint OR (e.version=1 AND e.fingerprint=r.fingerprint))
      ORDER BY e.recovered_at DESC LIMIT 1
    ) e ON TRUE
    WHERE p.video_id=$1 AND p.source->>'channelId'=$2 AND r.channel_id=$2
      AND p.source->>'privacyStatus'='public' AND p.claim_token=$3 AND p.status='generating'
      AND r.outcome='draft_ready' AND r.fingerprint=${localPreflightFingerprint}`,[videoId,channelId,claimToken]);
  const row=r.rows[0];
  const audit=row&&require('./offline-viral-benchmark').auditDraft(row.source,row.draft);
  return audit?.ok?{tags:audit.proposal.tags,scope:'existing_public_metadata_only'}:null;
}

async function nextGemmaCandidate(channelId) {
  await init();
  const r=await pool.query(`SELECT p.video_id AS "videoId",p.source,${localPreflightFingerprint} AS fingerprint
    FROM amaana_offline_youtube_receipts r JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_offline_gemma_jobs g ON g.video_id=p.video_id AND g.fingerprint=${localPreflightFingerprint}
    WHERE r.channel_id=$1 AND r.outcome='held' AND p.source->>'channelId'=$1
      AND p.source->>'privacyStatus'='public' AND p.status IN ('queued','retry')
      AND r.fingerprint=${localPreflightFingerprint} AND g.video_id IS NULL
    ORDER BY r.prepared_at,p.video_id LIMIT 1`,[channelId]);
  return r.rows[0]||null;
}
async function claimGemmaCandidate(item,channelId,cap,modelAttempt) {
  await init();
  if(!Number.isSafeInteger(cap)||cap<1||cap>2)return false;
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('amaana-gemma-v1:' || $1,0))",[channelId]);
    if(modelAttempt){
      const budget=await client.query(`SELECT COUNT(*) FILTER(WHERE model_attempt AND claimed_at>=NOW()-INTERVAL '24 hours')::integer AS used,
        COUNT(*) FILTER(WHERE state IN ('provider_401','provider_403','provider_404') AND claimed_at>=NOW()-INTERVAL '24 hours'
          OR state IN ('provider_429','provider_503','provider_error') AND claimed_at>=NOW()-INTERVAL '1 hour')::integer AS cooling
        FROM amaana_offline_gemma_jobs WHERE channel_id=$1`,[channelId]);
      if(budget.rows[0].used>=cap||budget.rows[0].cooling>0){await client.query('COMMIT');return false;}
    }
    const r=await client.query(`INSERT INTO amaana_offline_gemma_jobs(video_id,channel_id,fingerprint,state,model_attempt)
      SELECT p.video_id,$1,$3,'claimed',$4 FROM amaana_seo_packages p
      JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id
      WHERE p.video_id=$2 AND r.channel_id=$1 AND r.outcome='held' AND p.source->>'channelId'=$1
      AND p.source->>'privacyStatus'='public' AND p.status IN ('queued','retry')
      AND r.fingerprint=$3 AND ${localPreflightFingerprint}=$3 ON CONFLICT DO NOTHING`,[channelId,item.videoId,item.fingerprint,modelAttempt]);
    await client.query('COMMIT');return r.rowCount===1;
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}
async function finishGemmaCandidate(item,channelId,state,draft) {
  await init();
  if(!['verified_draft','held','provider_401','provider_403','provider_404','provider_429','provider_503','provider_error'].includes(state))return false;
  const r=await pool.query(`UPDATE amaana_offline_gemma_jobs g SET state=$4,draft=$5::jsonb,finished_at=NOW()
    FROM amaana_seo_packages p WHERE g.video_id=$2 AND g.channel_id=$1 AND g.fingerprint=$3 AND g.state='claimed'
    AND p.video_id=g.video_id AND p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
    AND p.status IN ('queued','retry') AND ${localPreflightFingerprint}=$3`,[channelId,item.videoId,item.fingerprint,state,JSON.stringify(draft)]);
  return r.rowCount===1;
}

// Report actual scheduling eligibility separately from raw historical queue status.
async function seoQueueEligibility(channelId) {
  await init();
  const result = await pool.query(`WITH active AS (
    SELECT status, next_attempt_at, claimed_at, last_attempt_at,
      (source->>'channelId' = $1 AND source->>'privacyStatus' IN ('public','private','unlisted')
        AND (source->>'privacyStatus' = 'public' OR
          ((source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
            AND (source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day'))) AS eligible
    FROM amaana_seo_packages WHERE status IN ('queued','retry','generating')
  ) SELECT COUNT(*)::integer AS total,
    COUNT(*) FILTER (WHERE eligible IS NOT TRUE)::integer AS excluded,
    COUNT(*) FILTER (WHERE eligible AND status IN ('queued','retry')
      AND (next_attempt_at IS NULL OR next_attempt_at <= NOW()))::integer AS "runnableNow",
    COUNT(*) FILTER (WHERE eligible AND status IN ('queued','retry')
      AND next_attempt_at > NOW())::integer AS "retryDeferred",
    COUNT(*) FILTER (WHERE eligible AND status = 'generating')::integer AS generating,
    COUNT(*) FILTER (WHERE eligible AND status IN ('queued','retry')
      AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
      AND (last_attempt_at IS NULL OR last_attempt_at < date_trunc('day',NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'))::integer AS "notAttemptedToday"
    FROM active`, [channelId]);
  return result.rows[0] || null;
}

async function seoCounts() {
  await init();
  const results = await Promise.all([
    pool.query('SELECT status, COUNT(*)::integer AS count FROM amaana_seo_packages GROUP BY status'),
    pool.query("SELECT COUNT(*)::integer AS count FROM amaana_seo_packages WHERE last_attempt_at >= (date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')"),
    pool.query('SELECT COUNT(*)::integer AS count FROM amaana_seo_packages WHERE applied IS NOT NULL')
  ]);
  return {
    statuses: Object.fromEntries(results[0].rows.map(({ status, count }) => [status, count])),
    attemptedToday: results[1].rows[0].count,
    appliedTotal: results[2].rows[0].count
  };
}

async function requeueLegacySeoTagFailures() {
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await client.query(`INSERT INTO amaana_state (key, value, updated_at)
      VALUES ('seo_tag_recovery_focused_v1', '{"done":true}'::jsonb, NOW())
      ON CONFLICT (key) DO NOTHING RETURNING key`);
    if (!claimed.rowCount) {
      await client.query('COMMIT');
      return 0;
    }
    const result = await client.query(`UPDATE amaana_seo_packages
      SET status = 'queued', package = NULL, attempts = 0, error = NULL,
        next_attempt_at = NULL, claim_token = NULL, claimed_at = NULL,
        generated_at = NULL, auto_result = NULL, updated_at = NOW()
      WHERE status = 'failed'
        AND source->>'privacyStatus' = 'public' AND (
        error ILIKE 'Expected 10%15%tag%'
        OR error ILIKE 'Tags exceed the recommended combined length%'
        OR error ILIKE 'Tags must include the exact primary keyword%'
      )
      RETURNING video_id`);
    await client.query('COMMIT');
    return result.rowCount;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function updateSeoContext(videoId, context) {
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET context = $2::jsonb, status = 'queued', package = NULL, attempts = 0,
      error = NULL, next_attempt_at = NULL, claim_token = NULL, claimed_at = NULL, updated_at = NOW()
    WHERE video_id = $1 RETURNING video_id`, [videoId, JSON.stringify(context)]);
  return Boolean(result.rowCount);
}

// Reclaim only expired generating leases; do not modify queued rows or their priority.
async function recoverStaleSeoClaims(channelId) {
  if (typeof channelId !== 'string' || !channelId.trim()) throw new Error('Channel identity required for SEO lease recovery');
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET status = 'retry', claim_token = NULL, claimed_at = NULL,
      next_attempt_at = NOW() + INTERVAL '1 hour',
      error = 'Previous processing lease expired; retry scheduled', updated_at = NOW()
    WHERE status = 'generating' AND source->>'channelId' = $1
      AND COALESCE(claimed_at, last_attempt_at, updated_at, created_at) < NOW() - INTERVAL '20 minutes'`, [channelId]);
  return result.rowCount;
}

// Existing source-only review evidence; no model, API or publication side effects.
async function listLocalDescriptionCandidates(channelId, limit=500) {
  await init();
  const bound=Math.max(1,Math.min(500,Number.isSafeInteger(limit)?limit:500));
  const r=await pool.query(`SELECT p.video_id AS "videoId",p.source
    FROM amaana_seo_packages p JOIN amaana_recent_public_review r ON r.video_id=p.video_id AND r.channel_id=$1
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
      AND p.package IS NULL AND p.applied IS NULL AND p.auto_result IS NULL AND p.claim_token IS NULL
      AND p.status IN ('queued','retry') AND r.fingerprint=${recentReviewFingerprint}
      AND r.result->>'substantive'='true' AND r.result->'evidence'->>'descriptionOrigin'='existing_description'
    ORDER BY p.source->>'publishedAt' DESC NULLS LAST,p.video_id LIMIT $2`,[channelId,bound]);
  return r.rows;
}
async function stageLocalDescriptionPackage(item, channelId, pkg) {
  await init();
  const r=await pool.query(`UPDATE amaana_seo_packages SET package=$4::jsonb,status='ready',
    generated_at=NOW(),updated_at=NOW(),error=NULL,next_attempt_at=NULL
    WHERE video_id=$1 AND source->>'channelId'=$2 AND source->>'privacyStatus'='public'
      AND source=$3::jsonb AND package IS NULL AND applied IS NULL AND auto_result IS NULL
      AND claim_token IS NULL AND status IN ('queued','retry')`,
    [item.videoId,channelId,JSON.stringify(item.source),JSON.stringify(pkg)]);
  return r.rowCount===1;
}

async function claimSeoVideo(channelId = null) {
  await init();
  const token = crypto.randomUUID();
  const result = await pool.query(`WITH candidate AS (
      SELECT video_id FROM amaana_seo_packages
      WHERE ($2::text IS NULL OR source->>'channelId' = $2)
        AND source->>'privacyStatus' IN ('public', 'private', 'unlisted')
        AND (source->>'privacyStatus' = 'public' OR
          ((source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
            AND (source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day'))
        AND ((status IN ('queued', 'retry') AND (next_attempt_at IS NULL OR next_attempt_at <= NOW()))
        OR (status = 'generating' AND claimed_at < NOW() - INTERVAL '20 minutes'))
      ORDER BY ${require('./seo-generation-priority').generationPrioritySql({
        marketEnabled:process.env.AMAANA_VIDIQ_TREND_PRIORITY==='true'&&channelId==='UC8C-RJ78JgAYHcNzptz2r7w'
      })},
        CASE WHEN $2::text IS NOT NULL AND video_id IN (
        SELECT p.video_id FROM amaana_seo_packages p WHERE p.source->>'channelId'=$2
        AND p.source->>'privacyStatus'='public' ORDER BY p.source->>'publishedAt' DESC NULLS LAST,p.video_id LIMIT 200
      ) THEN 0 ELSE 1 END,
        CASE WHEN (source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
          AND (source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day' THEN 0 ELSE 1 END,
        CASE WHEN last_attempt_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' THEN 1 ELSE 0 END,
        CASE WHEN (source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
          AND (source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day'
          THEN (source->>'publishedAt')::timestamptz END DESC NULLS LAST,
        CASE WHEN source->>'viewCount' ~ '^[0-9]+$' THEN 0 ELSE 1 END,
        CASE WHEN source->>'viewCount' ~ '^[0-9]+$'
          THEN (source->>'viewCount')::numeric END ASC NULLS LAST,
        source->>'publishedAt' ASC NULLS LAST, created_at ASC
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE amaana_seo_packages p SET status = 'generating', claim_token = $1,
      claimed_at = NOW(), last_attempt_at = NOW(), attempts = attempts + 1, updated_at = NOW()
    FROM candidate WHERE p.video_id = candidate.video_id
    RETURNING p.video_id AS "videoId", p.source, p.context, p.attempts`, [token, channelId]);
  return result.rows[0] ? { ...result.rows[0], claimToken: token } : null;
}

async function finishSeoVideo(videoId, claimToken, generated, error) {
  await init();
  const status = generated ? (generated.missingEvidence.length ? 'needs_review' : 'ready') :
    (error.retry ? 'retry' : 'failed');
  const next = error?.retry ? new Date(Date.now() + Math.min(24, 2 ** error.attempts) * 60 * 60 * 1000) : null;
  const result = await pool.query(`UPDATE amaana_seo_packages SET package = COALESCE($3::jsonb, package), status = $4,
    generated_at = CASE WHEN $3::jsonb IS NOT NULL THEN NOW() ELSE generated_at END,
    next_attempt_at = $5, error = $6, claim_token = NULL, claimed_at = NULL, updated_at = NOW()
    WHERE video_id = $1 AND claim_token = $2`,
  [videoId, claimToken, generated ? JSON.stringify(generated) : null, status, next, error?.message || null]);
  return result.rowCount === 1;
}

async function markSeoApplied(videoId, applied) {
  await init();
  await pool.query(`UPDATE amaana_seo_packages SET applied = $2::jsonb, updated_at = NOW()
    WHERE video_id = $1`, [videoId, JSON.stringify(applied)]);
}

// Separate accepted writes from independently read-back verified metadata.
async function listSeoReadbackCandidates(channelId,limit=10) {
  await init();
  const bound=Math.max(1,Math.min(50,Number.isSafeInteger(limit)?limit:10));
  const r=await pool.query(`SELECT video_id AS "videoId",source,applied FROM amaana_seo_packages
    WHERE source->>'channelId'=$1 AND source->>'privacyStatus'='public'
    AND applied->>'privacyStatus'='public' AND applied->>'at' IS NOT NULL
    AND (applied->'readback' IS NULL OR (applied->'readback'->>'state'='metadata_mismatch'
      AND applied->'readback'->>'diagnosticVersion' IS DISTINCT FROM '4')
      OR (applied->'readback'->>'state'='video_not_returned'
        AND (applied->'readback'->>'retryAfter')::timestamptz <= NOW()))
    ORDER BY CASE WHEN applied->'readback' IS NULL THEN 1 ELSE 0 END, applied->>'at' DESC,video_id LIMIT $2`,[channelId,bound]);
  return r.rows;
}
async function saveSeoReadback(item,channelId,result) {
  await init();
  const r=await pool.query(`UPDATE amaana_seo_packages SET applied=jsonb_set(applied,'{readback}',$4::jsonb,true)
    WHERE video_id=$1 AND source->>'channelId'=$2 AND source->>'privacyStatus'='public'
    AND applied=$3::jsonb AND (applied->'readback' IS NULL OR (applied->'readback'->>'state'='metadata_mismatch'
    AND applied->'readback'->>'diagnosticVersion' IS DISTINCT FROM '4')
      OR (applied->'readback'->>'state'='video_not_returned'
        AND (applied->'readback'->>'retryAfter')::timestamptz <= NOW()))`,[item.videoId,channelId,JSON.stringify(item.applied),JSON.stringify(result)]);
  return r.rowCount===1;
}
async function seoReadbackCoverage(channelId) {
  await init();
  const r=await pool.query(`SELECT COUNT(*)::integer AS "acceptedPublicWrites",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='verified')::integer AS verified,
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch')::integer AS mismatch,
    COUNT(*) FILTER(WHERE applied->'readback' IS NULL)::integer AS unchecked,
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->'mismatchFields' ? 'title')::integer AS "titleMismatches",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->'mismatchFields' ? 'description')::integer AS "descriptionMismatches",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->'mismatchFields' ? 'tags')::integer AS "tagMismatches",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->>'tagDrift'='case_or_whitespace')::integer AS "tagCaseOrWhitespace",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->>'tagDrift'='creator_normalization')::integer AS "tagCreatorNormalization",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->>'losslessCreatorNormalization'='true')::integer AS "losslessCreatorNormalization",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->>'tagDrift' IN ('added_only','removed_only','mixed','multiplicity_changed'))::integer AS "tagContentDrift",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->>'tagDrift'='missing_tag_evidence')::integer AS "tagEvidenceMissing",
    COUNT(*) FILTER(WHERE applied->'readback' IS NOT NULL AND applied->'readback'->>'state' NOT IN ('verified','metadata_mismatch'))::integer AS other
    FROM amaana_seo_packages WHERE source->>'channelId'=$1 AND source->>'privacyStatus'='public'
    AND applied->>'privacyStatus'='public' AND applied->>'at' IS NOT NULL`,[channelId]);
  return r.rows[0];
}

async function markSeoAutoResult(videoId, result) {
  await init();
  await pool.query(`UPDATE amaana_seo_packages SET auto_result = $2::jsonb, updated_at = NOW()
    WHERE video_id = $1`, [videoId, JSON.stringify(result)]);
}

async function requeueSeoAuthorizationFailures() {
  await init();
  const pattern = '(invalid_grant|invalid credentials|autherror|unauthenticated|insufficient.{0,30}(scope|permission)|refresh token.{0,30}(expired|revoked|invalid)|expired.{0,30}refresh token|revoked.{0,30}refresh token)';
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET auto_result = jsonb_set(
      jsonb_set(
        CASE WHEN COALESCE(auto_result->>'reason', '') ~* $1
          THEN jsonb_set(auto_result, '{state}', '"retry"'::jsonb, true)
          ELSE auto_result END,
        '{thumbnailState}',
        CASE WHEN COALESCE(auto_result->>'thumbnailReason', '') ~* $1
          THEN '"retry"'::jsonb
          ELSE COALESCE(auto_result->'thumbnailState', 'null'::jsonb)
        END,
        true
      ),
      '{at}', to_jsonb((NOW() - INTERVAL '1 hour' - INTERVAL '1 second')::text), true
    ),
    updated_at = NOW()
    WHERE source->>'privacyStatus' = 'public'
      AND auto_result IS NOT NULL
      AND (
        (auto_result->>'state' IN ('skipped', 'retry')
          AND COALESCE(auto_result->>'reason', '') ~* $1)
        OR (auto_result->>'thumbnailState' IN ('skipped', 'retry')
          AND COALESCE(auto_result->>'thumbnailReason', '') ~* $1)
      )
    RETURNING video_id`, [pattern]);
  return result.rowCount;
}

async function listSeoAutoCandidates(limit = 20, autopilotVersion = SEO_AUTOPILOT_VERSION, catalogComplete = false) {
  await init();
  const result = await pool.query(`SELECT video_id AS "videoId", status,
      CASE WHEN status = 'ready' THEN 0
        WHEN jsonb_typeof(package->'missingEvidence') = 'array'
          THEN jsonb_array_length(package->'missingEvidence')
        ELSE 2147483647 END AS "missingEvidenceCount",
      generated_at AS "generatedAt",
      source->>'publishedAt' AS "publishedAt",
      CASE WHEN source->>'viewCount' ~ '^[0-9]+$'
        THEN source->>'viewCount' ELSE NULL END AS "viewCount"
    FROM amaana_seo_packages
    WHERE status IN ('ready', 'needs_review')
      AND source->>'privacyStatus' = 'public'
      AND generated_at IS NOT NULL
      AND NOT COALESCE((auto_result->>'packageGeneratedAt')::timestamptz = generated_at
        AND (auto_result->>'liveRetryAfter')::timestamptz > NOW(), false)
      AND (auto_result IS NULL
        OR auto_result->>'autopilotVersion' IS DISTINCT FROM $1
        OR (auto_result->>'packageGeneratedAt')::timestamptz IS DISTINCT FROM generated_at
        OR (auto_result->>'state' = 'retry' AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '1 hour')
        OR ($2::boolean AND auto_result->>'state' = 'skipped'
          AND COALESCE(auto_result->>'reason', '') ~* 'metadata catalog is incomplete')
        OR (auto_result->>'state' = 'skipped'
          AND COALESCE(auto_result->>'reason', '') ~* '(closely matches existing channel metadata|metadata catalog is incomplete)'
          AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '24 hours')
        OR auto_result->>'reason' = 'Video analysis or owner supplied video context is required for automatic publishing'
        OR ((auto_result->>'packageGeneratedAt')::timestamptz = generated_at
          AND auto_result->>'thumbnailState' IS NULL)
        OR (auto_result->>'thumbnailState' = 'retry' AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '1 hour'))
    ORDER BY generated_at ASC NULLS LAST, video_id ASC`, [autopilotVersion, catalogComplete === true]);
  return prioritizeSeoAutoCandidates(result.rows, limit);
}

async function seoUpdatesToday() {
  await init();
  const result = await pool.query(`SELECT COUNT(*)::integer AS count FROM amaana_seo_packages
    WHERE (applied->>'at')::timestamptz >= date_trunc('day', NOW() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles'
      OR (auto_result->>'thumbnailAt')::timestamptz >= date_trunc('day', NOW() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles'`);
  return result.rows[0].count;
}

async function listSeoNeedsAnalysis(limit = 20) {
  await init();
  const requestedLimit = Number(limit);
  const safeLimit = Number.isSafeInteger(requestedLimit)
    ? Math.max(1, Math.min(50, requestedLimit)) : 20;
  const result = await pool.query(`SELECT p.video_id AS "videoId", p.source, p.context, p.generated_at::text AS "generatedAt"
    FROM amaana_seo_packages p
    LEFT JOIN amaana_video_analysis a ON a.video_id = p.video_id
    LEFT JOIN amaana_video_analysis_failures f ON f.video_id = p.video_id
    WHERE p.status IN ('ready', 'needs_review')
      AND p.source->>'privacyStatus' = 'public'
      AND (a.video_id IS NULL OR a.analyzed_at > p.generated_at)
      AND (f.video_id IS NULL OR f.retry_after <= NOW())
      AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(p.package->'missingEvidence') = 'array' THEN p.package->'missingEvidence' ELSE '[]'::jsonb END
      ) AS warnings(warning) WHERE warning ILIKE '%Script or key takeaways needed%')
      AND COALESCE(p.context->>'takeaways', '') = ''
      AND p.generated_at < NOW() - INTERVAL '6 hours'
    ORDER BY CASE WHEN p.source->>'viewCount' ~ '^[0-9]+$' THEN 0 ELSE 1 END,
      CASE WHEN p.source->>'viewCount' ~ '^[0-9]+$'
        THEN (p.source->>'viewCount')::numeric END ASC NULLS LAST,
      p.generated_at ASC LIMIT $1`, [safeLimit]);
  return result.rows;
}

async function nextSeoNeedsAnalysis() {
  const candidates = await listSeoNeedsAnalysis(1);
  return candidates[0] || null;
}

module.exports = {
  pool,
  databaseConnectionString,
  init,
  ping,
  saveTokens,
  getTokens,
  saveMonetizationInventory,
  getMonetizationInventory,
  saveTwitchTokens,
  getTwitchTokens,
  saveTikTokTokens,
  getTikTokTokens,
  saveTwitchHighlightDiscoveryState,
  getTwitchHighlightDiscoveryState,
  getTwitchVodDiscoveryState,
  saveTwitchVodDiscoveryState,
  getTwitchStreamMetadataState,
  saveTwitchStreamMetadataState,
  saveCollectiveRoleBacklog,
  claimAccessibilityAudit,
  finishAccessibilityAudit,
  getJapaneseLocalizationAutopilotState,
  saveJapaneseLocalizationAutopilotState,
  listDrafts,
  getDraft,
  addDraft,
  updateDraft,
  claimYoutubeUpload,
  excludeDrafts,
  excludeTestVodGroup,
  claimDraftForPublication,
  finishDraftPublicationClaim,
  claimTikTokDelivery,
  saveSeoSyncState,
  saveCreatorTagSyncState,
  getSeoSyncState,
  getYoutubeDataApiQuotaBlock,
  saveYoutubeDataApiQuotaBlock,
  getSeoMarketSnapshot,
  saveSeoMarketSnapshot,
  getSeoMarketBudget,
  saveSeoMarketBudget,
  getVidIQMarketSnapshot,
  saveVidIQMarketSnapshot,
  getVidIQResearchBudget,
  reserveVidIQResearchSlot,
  playlistAutoBudget,
  reservePlaylistAutoSlot,
  upsertSeoVideo,
  getSeoVideo,
  listSeoVideos,
  countPublicSeoVideos,
  listPublicSeoMetadata,
  listYoutubeSearchCandidates,
  saveYoutubeSearchSnapshots,
  saveGoogleSearchSnapshots,
  listSeoChannelCandidates,
  listSeoNeedsPlaylist,
  listRecognizedGamePlaylistCandidates,
  listPublicGta6Candidates,
  markSeoPlaylistResult,
  resetSeoPlaylistResults,
  requeueSeoPlaylistResults,
  requeueRecognizedGamePlaylistResults,
  requeueSeoPlaylistAuthorizationFailures,
  getVideoAnalysis,
  saveVideoAnalysis,
  getVideoAnalysisFailure,
  stageSeoEvidenceRefresh,
  markVideoAnalysisFailure,
  seoCounts,
  seoQueueEligibility,
  listLocalSeoPreflightCandidates,
  offlineYoutubeProgress,
  listOfflineRecoveryCandidates,
  saveOfflineRecovery,
  saveOfflineRecoveryBatch,
  listRecentPublicReview,
  saveRecentPublicReview,
  recentPublicReviewProgress,
  offlineHeldReasons,
  offlineChannelCoverage,
  millionViewCampaignCoverage,
  auditAmbiguousUploadCandidates,
  vidiqTrendCoverage,
  offlineViralBenchmark,
  getOfflineSeoHint,
  nextGemmaCandidate,
  claimGemmaCandidate,
  finishGemmaCandidate,
  listOfflineYoutubeCandidates,
  saveOfflineYoutubePreparation,
  saveOfflinePublicBatch,
  saveLocalSeoPreflight,
  requeueLegacySeoTagFailures,
  updateSeoContext,
  listLocalDescriptionCandidates,
  stageLocalDescriptionPackage,
  claimSeoVideo,
  recoverStaleSeoClaims,
  finishSeoVideo,
  markSeoApplied,
  listSeoReadbackCandidates,
  saveSeoReadback,
  seoReadbackCoverage,
  markSeoAutoResult,
  requeueSeoAuthorizationFailures,
  listSeoAutoCandidates,
  seoUpdatesToday,
  listSeoNeedsAnalysis,
  nextSeoNeedsAnalysis
};

      AND (a.video_id IS NULL OR (a.state IN ('retry','claimed') AND a.checked_at<NOW()-INTERVAL '1 day') OR (a.state='blocked' AND a.checked_at<NOW()-INTERVAL '7 days'))
      ORDER BY CASE WHEN a.video_id IS NULL THEN 0 ELSE 1 END,p.source->>'publishedAt' DESC NULLS LAST,p.video_id LIMIT 1`,[channelId])).rows[0];
    if(!candidate){await client.query('COMMIT');return null;}
    const token=crypto.randomUUID();
    await client.query(`INSERT INTO amaana_accessibility_audits(channel_id,video_id,claim_token,state,checked_at)
      VALUES($1,$2,$3,'claimed',NOW()) ON CONFLICT(channel_id,video_id) DO UPDATE
      SET claim_token=EXCLUDED.claim_token,state='claimed',checked_at=NOW()`,[channelId,candidate.video_id,token]);
    await client.query(`INSERT INTO amaana_state(key,value,updated_at) VALUES($1,$2::jsonb,NOW())
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()`,
      [key,JSON.stringify({date:quotaDate,used:used+1,nextAt:new Date(Date.now()+3600000).toISOString()})]);
    await client.query('COMMIT');return {channelId,videoId:candidate.video_id,token};
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
}
async function finishAccessibilityAudit(claim,evidence){
  if(claim?.channelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||!['observed','blocked','retry'].includes(evidence?.state))throw Error('Invalid accessibility receipt');
  await init();
  const result=await pool.query(`UPDATE amaana_accessibility_audits SET state=$4,evidence=$5::jsonb,checked_at=NOW()
    WHERE channel_id=$1 AND video_id=$2 AND claim_token=$3 AND state='claimed'`,[claim.channelId,claim.videoId,claim.token,evidence.state,JSON.stringify(evidence)]);
  if(result.rowCount===1&&evidence.state==='blocked'){
    await pool.query(`UPDATE amaana_state SET value=jsonb_set(value,'{nextAt}',to_jsonb((NOW()+INTERVAL '24 hours')::text)),updated_at=NOW() WHERE key=$1`,['accessibility_audit_budget:'+claim.channelId]);
  }
  return result.rowCount===1;
}

async function getJapaneseLocalizationAutopilotState() {
  return await getEncryptedState('japanese_localization_autopilot') || {
    enabled: true, status: 'queued', videoPageToken: null, quotaDate: null,
    updatesToday: 0, totalUpdated: 0
  };
}
const saveJapaneseLocalizationAutopilotState = (state) =>
  saveEncryptedState('japanese_localization_autopilot', state);

async function listDrafts() {
  await init();
  const result = await pool.query('SELECT payload FROM amaana_drafts ORDER BY created_at DESC');
  return result.rows.map((row) => row.payload);
}

async function getDraft(id) {
  await init();
  const result = await pool.query('SELECT payload FROM amaana_drafts WHERE id = $1', [id]);
  return result.rows[0]?.payload || null;
}

async function addDraft(draft) {
  await init();
  const hasVodGroup = ['twitch_vod', 'twitch_highlight_batch'].includes(draft.sourceType) &&
    String(draft.vodId || '').trim();
  if (!draft.parentId && !hasVodGroup) {
    await pool.query(
      'INSERT INTO amaana_drafts (id, payload) VALUES ($1, $2::jsonb)',
      [draft.id, JSON.stringify(draft)]
    );
    return draft;
  }

  // Child creation and owner exclusion share the same parent-row lock. This means
  // an insert that wins first is visible to the exclusion's subsequent child scan;
  // an exclusion that wins first makes the parent ineligible for new children.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (hasVodGroup) await lockVodGroup(client, draft.vodId);
    if (draft.parentId) {
      const parentSnapshot = await client.query(
        'SELECT payload FROM amaana_drafts WHERE id = $1', [draft.parentId]
      );
      const parent = parentSnapshot.rows[0]?.payload;
      if (!parent) {
        throw Object.assign(new Error('Parent highlight no longer exists; refresh and retry.'), { status: 409 });
      }
      if (parent.sourceType === 'twitch_highlight_batch' && parent.vodId) {
        await lockVodGroup(client, parent.vodId);
      }
      let lockedParent = null;
      if (parent.sourceType === 'twitch_highlight_batch' && parent.vodId) {
        const parents = await client.query(`SELECT id, payload FROM amaana_drafts
          WHERE payload->>'sourceType' = 'twitch_highlight_batch'
            AND payload->>'vodId' = $1
          ORDER BY id FOR UPDATE`, [String(parent.vodId)]);
        lockedParent = parents.rows.find((row) => String(row.id) === String(draft.parentId))?.payload || null;
      } else {
        const locked = await client.query(
          'SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [draft.parentId]
        );
        lockedParent = locked.rows[0]?.payload || null;
      }
      if (!lockedParent || lockedParent.status === 'excluded_by_owner' ||
          hasProtectedPublication([lockedParent])) {
        throw Object.assign(new Error('Parent highlight was excluded or publication has started; no child draft was created.'), { status: 409 });
      }
    }
    if (hasVodGroup) {
      const excluded = await client.query(`SELECT 1 FROM amaana_drafts
        WHERE payload->>'vodId' = $1
          AND payload->>'sourceType' IN ('twitch_vod', 'twitch_highlight_batch')
          AND payload->>'status' = 'excluded_by_owner'
        LIMIT 1`, [String(draft.vodId)]);
      if (excluded.rowCount) {
        throw Object.assign(new Error('This VOD group was excluded by the owner; no new drafts were created.'), { status: 409 });
      }
    }
    await client.query(
      'INSERT INTO amaana_drafts (id, payload) VALUES ($1, $2::jsonb)',
      [draft.id, JSON.stringify(draft)]
    );
    await client.query('COMMIT');
    return draft;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function updateDraft(id, patch) {
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [id]);
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }
    const current = result.rows[0].payload;
    // An owner exclusion is a one-way safety decision. A worker that started earlier
    // must not overwrite it while finishing private uploads or entering publication.
    if (current.status === 'excluded_by_owner') {
      await client.query('ROLLBACK');
      return current;
    }
    // The manual approval path owns this publication claim. A worker that started
    // earlier must not overwrite it or publish the same output concurrently.
    if (current.publicationStatus === 'publishing' && current.publicationClaimId &&
        patch.publicationClaimId !== current.publicationClaimId) {
      await client.query('ROLLBACK');
      return current;
    }
    // Automatic bundle publication fences the parent row. A concurrent manual
    // Short approval claims the parent before the child; detect that claim while
    // holding the parent lock so the two paths cannot publish the same Short.
    if (patch.publicationStatus === 'publishing' &&
        current.sourceType === 'twitch_highlight_batch' && !current.publicationClaimId) {
      const activeChildren = await client.query(`SELECT payload FROM amaana_drafts
        WHERE payload->>'sourceType' = 'twitch_highlight_short'
          AND payload->>'parentId' = $1
          AND payload->>'publicationStatus' IN ('publishing', 'ambiguous')
        ORDER BY id FOR UPDATE`, [String(id)]);
      if (activeChildren.rows.length) {
        await client.query('ROLLBACK');
        return current;
      }
    }
    const updated = { ...current, ...patch, updatedAt: new Date().toISOString() };
    await client.query(
      'UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [id, JSON.stringify(updated)]
    );
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function claimYoutubeUpload(id, intentId, createdAt = new Date().toISOString(), metadata = null) {
  if (!String(id || '').trim() || !String(intentId || '').trim() || !Number.isFinite(Date.parse(createdAt))) {
    throw Object.assign(new Error('A draft ID, upload intent ID, and valid timestamp are required'), { status: 400 });
  }
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [id]);
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      return { claimed: false, draft: null };
    }
    const current = result.rows[0].payload;
    if (current.status === 'excluded_by_owner' || current.youtubeVideoId || current.youtubeUploadIntentId ||
        ['published', 'scheduled', 'publishing', 'ambiguous', 'excluded'].includes(current.publicationStatus)) {
      await client.query('ROLLBACK');
      return { claimed: false, draft: current };
    }
    const updated = {
      ...current,
      status: 'uploading_private_to_youtube',
      productionState: 'uploading_private_to_youtube',
      youtubeUploadIntentId: String(intentId),
      youtubeUploadIntentCreatedAt: new Date(createdAt).toISOString(),
      ...(metadata ? { youtubeUploadMetadata: { title: metadata.title, description: metadata.description,
        duration: metadata.duration } } : {}),
      youtubeUploadError: null,
      nextClipAttemptAt: null,
      updatedAt: new Date().toISOString()
    };
    await client.query('UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [id, JSON.stringify(updated)]);
    await client.query('COMMIT');
    return { claimed: true, draft: updated };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function excludeDrafts(ids, reason = 'owner_excluded_non_gameplay_test') {
  if (!Array.isArray(ids) || ids.some((id) =>
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(id)))) {
    throw Object.assign(new Error('Valid draft IDs are required for exclusion'), { status: 400 });
  }
  const uniqueIds = [...new Set(ids.map(String))];
  if (!uniqueIds.length) return [];
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      'SELECT id, payload FROM amaana_drafts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [uniqueIds]
    );
    if (result.rows.length !== uniqueIds.length) {
      throw Object.assign(new Error('One or more related drafts no longer exist; refresh and retry.'), { status: 409 });
    }
    const lockedDrafts = result.rows.map((row) => row.payload);
    if (hasProtectedPublication(lockedDrafts)) {
      throw Object.assign(new Error('A related video is published, scheduled, or entering publication; exclusion left the group unchanged.'), { status: 409 });
    }
    const excludedAt = new Date().toISOString();
    const updated = [];
    for (const row of result.rows) {
      const payload = {
        ...row.payload,
        status: 'excluded_by_owner',
        productionState: 'excluded',
        publicationStatus: 'excluded',
        autoPublishEligible: false,
        nextClipAttemptAt: null,
        excludedAt,
        exclusionReason: String(reason || 'owner_excluded_non_gameplay_test').slice(0, 80),
        updatedAt: excludedAt
      };
      await client.query(
        'UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
        [row.id, JSON.stringify(payload)]
      );
      updated.push(payload);
    }
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function excludeTestVodGroup(id, reason = 'non_gameplay_test_stream') {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(id || ''))) {
    throw Object.assign(new Error('A valid draft ID is required for exclusion'), { status: 400 });
  }
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const selectedResult = await client.query(
      'SELECT payload FROM amaana_drafts WHERE id = $1', [id]
    );
    const selected = selectedResult.rows[0]?.payload;
    if (!selected) throw Object.assign(new Error('Draft not found'), { status: 404 });
    const rootId = selected.sourceType === 'twitch_highlight_short' ? selected.parentId : selected.id;
    const rootSnapshot = selected.sourceType === 'twitch_highlight_short'
      ? await client.query('SELECT payload FROM amaana_drafts WHERE id = $1', [rootId])
      : selectedResult;
    const root = rootSnapshot.rows[0]?.payload;
    if (!root || !['twitch_highlight_batch', 'twitch_vod'].includes(root.sourceType) ||
        !String(root.vodId || '').trim() || !isPlaceholderTestTitle(root.streamTitle)) {
      throw Object.assign(new Error('Only a test-titled Twitch highlight VOD can be excluded this way.'), { status: 409 });
    }

    await lockVodGroup(client, root.vodId);

    // Lock in one canonical order: batch parents, source VOD rows, then Shorts.
    // Child inserts lock their parent first; manual publication claims do the same.
    // The child query is a separate READ COMMITTED statement after parent locks,
    // so it sees a Short insert that committed while this transaction waited.
    const batchResult = await client.query(`SELECT id, payload FROM amaana_drafts
      WHERE payload->>'sourceType' = 'twitch_highlight_batch'
        AND payload->>'vodId' = $1
      ORDER BY id FOR UPDATE`, [String(root.vodId)]);
    const vodResult = await client.query(`SELECT id, payload FROM amaana_drafts
      WHERE payload->>'sourceType' = 'twitch_vod'
        AND payload->>'vodId' = $1
      ORDER BY id FOR UPDATE`, [String(root.vodId)]);
    const batchIds = batchResult.rows.map((row) => String(row.id));
    const shortResult = batchIds.length
      ? await client.query(`SELECT id, payload FROM amaana_drafts
          WHERE payload->>'sourceType' = 'twitch_highlight_short'
            AND payload->>'parentId' = ANY($1::text[])
          ORDER BY id FOR UPDATE`, [batchIds])
      : { rows: [] };
    const rows = [...batchResult.rows, ...vodResult.rows, ...shortResult.rows];
    const group = rows.map((row) => row.payload);
    const currentSelected = group.find((draft) => String(draft.id) === String(id));
    if (!currentSelected) {
      throw Object.assign(new Error('Draft changed while exclusion was being prepared; refresh and retry.'), { status: 409 });
    }
    const currentRoot = currentSelected.sourceType === 'twitch_highlight_short'
      ? group.find((draft) => String(draft.id) === String(currentSelected.parentId))
      : currentSelected;
    if (!currentRoot || !['twitch_highlight_batch', 'twitch_vod'].includes(currentRoot.sourceType) ||
        String(currentRoot.vodId || '') !== String(root.vodId) ||
        !isPlaceholderTestTitle(currentRoot.streamTitle)) {
      throw Object.assign(new Error('The selected draft is no longer part of an eligible test VOD group.'), { status: 409 });
    }
    if (hasProtectedPublication(group)) {
      throw Object.assign(new Error('A related video is published, scheduled, or entering publication; exclusion left the group unchanged.'), { status: 409 });
    }
    const excludedAt = new Date().toISOString();
    const updated = [];
    for (const row of rows) {
      const payload = {
        ...row.payload,
        status: 'excluded_by_owner', productionState: 'excluded',
        publicationStatus: 'excluded', autoPublishEligible: false,
        nextClipAttemptAt: null, excludedAt,
        exclusionReason: String(reason || 'non_gameplay_test_stream').slice(0, 80),
        updatedAt: excludedAt
      };
      await client.query(
        'UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
        [row.id, JSON.stringify(payload)]
      );
      updated.push(payload);
    }
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function claimDraftForPublication(id) {
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const snapshotResult = await client.query(
      'SELECT payload FROM amaana_drafts WHERE id = $1', [id]
    );
    const snapshot = snapshotResult.rows[0]?.payload;
    if (!snapshot) {
      await client.query('ROLLBACK');
      return null;
    }
    const parentSnapshot = snapshot.sourceType === 'twitch_highlight_short'
      ? await client.query('SELECT payload FROM amaana_drafts WHERE id = $1', [snapshot.parentId])
      : null;
    const parentBeforeLock = parentSnapshot?.rows[0]?.payload || null;
    const vodId = String(parentBeforeLock?.vodId || snapshot.vodId || '');
    await lockVodGroup(client, vodId);
    let lockedParents = [];
    if (vodId) {
      const parentRows = await client.query(`SELECT id, payload FROM amaana_drafts
        WHERE payload->>'sourceType' = 'twitch_highlight_batch'
          AND payload->>'vodId' = $1
        ORDER BY id FOR UPDATE`, [vodId]);
      lockedParents = parentRows.rows;
    } else if (parentBeforeLock) {
      const lockedParent = await client.query(
        'SELECT id, payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [snapshot.parentId]
      );
      lockedParents = lockedParent.rows;
    }
    const currentResult = await client.query(
      'SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [id]
    );
    const current = currentResult.rows[0]?.payload;
    if (!current || current.status !== 'awaiting_owner_approval' ||
        current.publicationStatus === 'publishing' || current.publicationStatus === 'ambiguous' ||
        current.publicationStatus === 'excluded' ||
        current.publicationStatus === 'published' || current.publicationStatus === 'scheduled' ||
        current.status === 'excluded_by_owner') {
      await client.query('ROLLBACK');
      return null;
    }
    if (current.sourceType === 'twitch_highlight_short') {
      const parent = lockedParents.find((row) => String(row.id) === String(current.parentId))?.payload;
      if (!parent || parent.status === 'excluded_by_owner' || parent.publicationStatus === 'excluded' ||
          parent.publicationStatus === 'publishing' || parent.publicationStatus === 'ambiguous') {
        await client.query('ROLLBACK');
        return null;
      }
    }
    const claimId = crypto.randomUUID();
    const now = new Date().toISOString();
    const claimed = {
      ...current, status: 'publication_in_progress', publicationStatus: 'publishing',
      publicationClaimId: claimId, publicationClaimedAt: now, updatedAt: now
    };
    await client.query('UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [id, JSON.stringify(claimed)]);
    await client.query('COMMIT');
    return claimed;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function finishDraftPublicationClaim(id, claimId, patch) {
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [id]);
    const current = result.rows[0]?.payload;
    if (!current || current.status === 'excluded_by_owner' || current.publicationClaimId !== claimId) {
      await client.query('ROLLBACK');
      return null;
    }
    const keepClaim = patch.publicationStatus === 'ambiguous';
    const updated = {
      ...current, ...patch,
      ...(keepClaim ? {} : { publicationClaimId: null, publicationClaimedAt: null }),
      updatedAt: new Date().toISOString()
    };
    await client.query('UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [id, JSON.stringify(updated)]);
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function claimTikTokDelivery(id, automatic) {
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT payload FROM amaana_drafts WHERE id = $1 FOR UPDATE', [id]);
    const draft = result.rows[0]?.payload;
    if (!draft || draft.sourceType !== 'twitch_highlight_short' || !draft.youtubeVideoId ||
        !draft.tiktokEligible || draft.youtubePrivacyStatus !== 'public' ||
        !Number.isSafeInteger(draft.youtubeViews) || draft.youtubeViews <= 2000 ||
        draft.tiktokPublishId && draft.tiktokStatus !== 'failed' ||
        draft.tiktokStatus === 'preparing' && Date.now() - Date.parse(draft.tiktokQueuedAt || 0) < 15 * 60 * 1000 ||
        automatic && (!draft.tiktokAutoSendConsent || draft.tiktokAttemptedAt)) {
      await client.query('ROLLBACK');
      return null;
    }
    const now = new Date().toISOString();
    const updated = { ...draft, tiktokStatus: 'preparing', tiktokError: null,
      tiktokPublishId: null, tiktokQueuedAt: now, tiktokAttemptedAt: now, updatedAt: now };
    await client.query(
      'UPDATE amaana_drafts SET payload = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [id, JSON.stringify(updated)]
    );
    await client.query('COMMIT');
    return updated;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function ping() {
  await init();
  await pool.query('SELECT 1');
}

async function saveSeoSyncState(value) {
  await init();
  await pool.query(`INSERT INTO amaana_state (key, value, updated_at) VALUES ('seo_sync', $1::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = (EXCLUDED.value - 'creatorTagSync') ||
      CASE WHEN amaana_state.value ? 'creatorTagSync'
        THEN jsonb_build_object('creatorTagSync', amaana_state.value->'creatorTagSync')
        ELSE '{}'::jsonb END, updated_at = NOW()`, [JSON.stringify(value)]);
}

// Creator-tag progress is owned by its worker; never replace an SEO catalog snapshot.
async function saveCreatorTagSyncState(progress) {
  await init();
  await pool.query(`INSERT INTO amaana_state (key, value, updated_at)
    VALUES ('seo_sync', jsonb_build_object('cursor', NULL, 'completed', false, 'enabled', true,
      'creatorTagSync', $1::jsonb), NOW())
    ON CONFLICT (key) DO UPDATE SET value = jsonb_set(amaana_state.value,
      '{creatorTagSync}', $1::jsonb, true), updated_at = NOW()`, [JSON.stringify(progress)]);
}

async function getYoutubeDataApiQuotaBlock() {
  await init();
  const result = await pool.query("SELECT value FROM amaana_state WHERE key = 'youtube_data_api_quota'");
  return result.rows[0]?.value || null;
}

async function saveYoutubeDataApiQuotaBlock(block) {
  const blockedUntil = Date.parse(block?.blockedUntil || '');
  if (!Number.isFinite(blockedUntil)) throw new Error('A valid YouTube Data API cooldown deadline is required');
  await init();
  const value = {
    blockedUntil: new Date(blockedUntil).toISOString(),
    reason: String(block.reason || 'YouTube Data API quota or rate limit reached').slice(0, 180)
  };
  const result = await pool.query(`
    INSERT INTO amaana_state (key, value, updated_at)
    VALUES ('youtube_data_api_quota', $1::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET
      value = CASE
        WHEN COALESCE(NULLIF(amaana_state.value->>'blockedUntil', '')::timestamptz,
          '-infinity'::timestamptz) > (EXCLUDED.value->>'blockedUntil')::timestamptz
        THEN amaana_state.value
        ELSE EXCLUDED.value
      END,
      updated_at = NOW()
    RETURNING value`, [JSON.stringify(value)]);
  return result.rows[0]?.value || value;
}

async function getSeoSyncState() {
  await init();
  const result = await pool.query("SELECT value FROM amaana_state WHERE key = 'seo_sync'");
  return result.rows[0]?.value || { cursor: null, completed: false, enabled: true };
}

async function getSeoMarketSnapshot(game) {
  await init();
  const result = await pool.query('SELECT value FROM amaana_state WHERE key = $1',
    [`seo_market_${game.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`]);
  return result.rows[0]?.value || null;
}

async function saveSeoMarketSnapshot(game, snapshot) {
  await init();
  await pool.query(`INSERT INTO amaana_state (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
  [`seo_market_${game.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`, JSON.stringify(snapshot)]);
}

async function getSeoMarketBudget() {
  await init();
  const result = await pool.query("SELECT value FROM amaana_state WHERE key = 'seo_market_budget'");
  return result.rows[0]?.value || null;
}

async function playlistAutoBudget(privacyStatus,date){
  if(!['public','private','unlisted'].includes(privacyStatus)||!/^\d{4}-\d{2}-\d{2}$/.test(String(date||'')))throw Error('Invalid playlist budget scope');
  await init();
  const key=privacyStatus==='public'?'playlist_auto_public_budget':'playlist_auto_private_budget';
  const r=await pool.query('SELECT value FROM amaana_state WHERE key=$1',[key]);
  const current=r.rows[0]?.value||{};
  return {used:current.date===date&&Number.isSafeInteger(current.used)&&current.used>=0?current.used:0};
}

async function reservePlaylistAutoSlot(privacyStatus, limit, date) {
  await init();
  if (!['public', 'private', 'unlisted'].includes(privacyStatus) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 30 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
    throw new Error('Invalid automatic playlist quota reservation');
  }
  const key = privacyStatus === 'public' ? 'playlist_auto_public_budget' : 'playlist_auto_private_budget';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO amaana_state (key, value, updated_at)
      VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO NOTHING`,
    [key, JSON.stringify({ date, used: 0 })]);
    const selected = await client.query('SELECT value FROM amaana_state WHERE key = $1 FOR UPDATE', [key]);
    const current = selected.rows[0]?.value || {};
    const used = current.date === date && Number.isSafeInteger(current.used) ? current.used : 0;
    if (used >= limit) {
      await client.query('COMMIT');
      return { allowed: false, used, limit };
    }
    const next = { date, used: used + 1 };
    await client.query('UPDATE amaana_state SET value = $2::jsonb, updated_at = NOW() WHERE key = $1',
      [key, JSON.stringify(next)]);
    await client.query('COMMIT');
    return { allowed: true, used: next.used, limit };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function saveSeoMarketBudget(budget) {
  await init();
  await pool.query(`INSERT INTO amaana_state (key, value, updated_at)
    VALUES ('seo_market_budget', $1::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
  [JSON.stringify(budget)]);
}

function validVidIQSnapshotKey(key) {
  return /^vidiq_market_[a-f0-9]{24}$/.test(String(key || ''));
}

async function getVidIQMarketSnapshot(key) {
  if (!validVidIQSnapshotKey(key)) throw new Error('Invalid VidIQ market snapshot key');
  await init();
  const result = await pool.query('SELECT value FROM amaana_state WHERE key = $1', [key]);
  return result.rows[0]?.value || null;
}

async function saveVidIQMarketSnapshot(key, snapshot) {
  if (!validVidIQSnapshotKey(key) || !snapshot || typeof snapshot !== 'object') {
    throw new Error('Invalid VidIQ market snapshot');
  }
  await init();
  await pool.query(`INSERT INTO amaana_state (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
  [key, JSON.stringify(snapshot)]);
}

async function getVidIQResearchBudget() {
  await init();
  const result = await pool.query("SELECT value FROM amaana_state WHERE key = 'vidiq_research_budget'");
  return result.rows[0]?.value || null;
}

async function reserveVidIQResearchSlot(period, creditCost, weeklyLimit, reservedAtMs = Date.now()) {
  if (!/^\d{4}-W\d{2}$/.test(String(period || '')) || !Number.isSafeInteger(creditCost) || creditCost < 1 ||
      !Number.isSafeInteger(weeklyLimit) || weeklyLimit < creditCost || weeklyLimit > 5 ||
      !Number.isFinite(reservedAtMs) || reservedAtMs < 0) {
    throw new Error('Invalid VidIQ weekly credit reservation');
  }
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO amaana_state (key, value, updated_at)
      VALUES ('vidiq_research_budget', '{"period":null,"creditsUsed":0}'::jsonb, NOW())
      ON CONFLICT (key) DO NOTHING`);
    const selected = await client.query("SELECT value FROM amaana_state WHERE key = 'vidiq_research_budget' FOR UPDATE");
    const previous = selected.rows[0]?.value || {};
    const previousReservationMs = Date.parse(previous.lastReservedAt || '');
    if (Number.isFinite(previousReservationMs) && reservedAtMs - previousReservationMs < 7 * 24 * 60 * 60 * 1000) {
      await client.query('COMMIT');
      return { allowed: false, reason: 'rolling_window', period, lastReservedAt: previous.lastReservedAt };
    }
    const used = previous.period === period && Number.isSafeInteger(previous.creditsUsed)
      ? previous.creditsUsed : 0;
    if (used + creditCost > weeklyLimit) {
      await client.query('COMMIT');
      return { allowed: false, period, usedCredits: used, limitCredits: weeklyLimit };
    }
    const value = { period, creditsUsed: used + creditCost, lastReservedAt: new Date(reservedAtMs).toISOString(),
      policy: 'rolling_seven_day_and_iso_week_cap_reserve_before_request_no_automatic_retry' };
    await client.query("UPDATE amaana_state SET value = $1::jsonb, updated_at = NOW() WHERE key = 'vidiq_research_budget'",
      [JSON.stringify(value)]);
    await client.query('COMMIT');
    return { allowed: true, period, usedCredits: value.creditsUsed, limitCredits: weeklyLimit };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function upsertSeoVideo(videoId, source) {
  await init();
  // Catalog rescans refresh metadata. External title/description/tag/visibility changes
  // invalidate stale packages; metadata matching our last applied edit stays idempotent.
  const metadataChanged = `(
    (amaana_seo_packages.source->>'title') IS DISTINCT FROM (EXCLUDED.source->>'title')
    OR (amaana_seo_packages.source->>'description') IS DISTINCT FROM (EXCLUDED.source->>'description')
    OR (amaana_seo_packages.source->'tags') IS DISTINCT FROM (EXCLUDED.source->'tags')
    OR (amaana_seo_packages.source->>'privacyStatus') IS DISTINCT FROM (EXCLUDED.source->>'privacyStatus')
    OR (amaana_seo_packages.source->>'channelId') IS DISTINCT FROM (EXCLUDED.source->>'channelId')
    OR (amaana_seo_packages.source->>'durationSeconds') IS DISTINCT FROM (EXCLUDED.source->>'durationSeconds')
  )`;
  const matchesApplied = `COALESCE((
    amaana_seo_packages.applied IS NOT NULL
    AND (amaana_seo_packages.applied->>'title') IS NOT DISTINCT FROM (EXCLUDED.source->>'title')
    AND (amaana_seo_packages.applied->>'description') IS NOT DISTINCT FROM (EXCLUDED.source->>'description')
    AND (amaana_seo_packages.applied->'tags') IS NOT DISTINCT FROM (EXCLUDED.source->'tags')
    AND (amaana_seo_packages.applied->>'privacyStatus') IS NOT DISTINCT FROM (EXCLUDED.source->>'privacyStatus')
  ), false)`;
  const requiresRegeneration = `(${metadataChanged} AND NOT ${matchesApplied})`;
  await pool.query(`INSERT INTO amaana_seo_packages (video_id, source) VALUES ($1, $2::jsonb)
    ON CONFLICT (video_id) DO UPDATE SET
      source = EXCLUDED.source,
      package = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.package END,
      status = CASE WHEN ${requiresRegeneration} THEN 'queued' ELSE amaana_seo_packages.status END,
      attempts = CASE WHEN ${requiresRegeneration} THEN 0 ELSE amaana_seo_packages.attempts END,
      error = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.error END,
      next_attempt_at = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.next_attempt_at END,
      generated_at = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.generated_at END,
      auto_result = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.auto_result END,
      claim_token = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.claim_token END,
      claimed_at = CASE WHEN ${requiresRegeneration} THEN NULL ELSE amaana_seo_packages.claimed_at END,
      updated_at = NOW()`,
  [videoId, JSON.stringify(source)]);
}

async function getSeoVideo(videoId) {
  await init();
  const result = await pool.query(`SELECT p.video_id AS "videoId", p.source, p.context, p.package, p.status, p.attempts,
    p.error, p.applied, p.auto_result AS "autoResult", p.playlist_result AS "playlistResult",
    p.generated_at AS "generatedAt", p.updated_at AS "updatedAt",
    a.analysis, a.model AS "analysisModel", a.analyzed_at AS "analyzedAt"
    FROM amaana_seo_packages p LEFT JOIN amaana_video_analysis a ON a.video_id = p.video_id
    WHERE p.video_id = $1`, [videoId]);
  return result.rows[0] || null;
}

async function listSeoVideos(limit = 50, offset = 0) {
  await init();
  const result = await pool.query(`SELECT p.video_id AS "videoId", p.source, p.context, p.package, p.status, p.attempts,
    p.error, p.applied, p.auto_result AS "autoResult", p.playlist_result AS "playlistResult",
    p.generated_at AS "generatedAt", p.updated_at AS "updatedAt",
    a.analysis, a.model AS "analysisModel", a.analyzed_at AS "analyzedAt",
    (SELECT jsonb_agg(jsonb_build_object(
        'periodStart', snapshot.period_start,
        'periodEnd', snapshot.period_end,
        'clicks', snapshot.clicks,
        'impressions', snapshot.impressions,
        'ctr', snapshot.ctr,
        'averagePosition', snapshot.average_position,
        'importedAt', snapshot.imported_at
      ) ORDER BY snapshot.period_end DESC, snapshot.period_start DESC)
      FROM (
        SELECT period_start, period_end, clicks, impressions, ctr, average_position, imported_at
        FROM amaana_google_search_snapshots
        WHERE video_id = p.video_id
        ORDER BY period_end DESC, period_start DESC
        LIMIT 2
      ) snapshot) AS "googleSearchSnapshots",
    (SELECT jsonb_agg(jsonb_build_object(
        'periodStart', snapshot.period_start,
        'periodEnd', snapshot.period_end,
        'googleSearchReferralViews', snapshot.google_referral_views,
        'googleSearchReferralComplete', snapshot.google_referral_complete,
        'googleSearchDetailRows', snapshot.google_detail_rows,
        'youtubeSearchViews', snapshot.youtube_search_views,
        'importedAt', snapshot.imported_at
      ) ORDER BY snapshot.period_end DESC, snapshot.period_start DESC)
      FROM (
        SELECT period_start, period_end, google_referral_views, google_referral_complete,
          google_detail_rows, youtube_search_views, imported_at
        FROM amaana_youtube_search_snapshots
        WHERE video_id = p.video_id
        ORDER BY period_end DESC, period_start DESC
        LIMIT 2
      ) snapshot) AS "youtubeSearchSnapshots"
    FROM amaana_seo_packages p LEFT JOIN amaana_video_analysis a ON a.video_id = p.video_id
    ORDER BY CASE WHEN (p.source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
        AND (p.source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day' THEN 0 ELSE 1 END,
      CASE WHEN (p.source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
        AND (p.source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day'
        THEN (p.source->>'publishedAt')::timestamptz END DESC NULLS LAST,
      CASE WHEN p.source->>'privacyStatus' = 'public' THEN 0 ELSE 1 END,
      CASE WHEN p.source->>'privacyStatus' = 'public'
        AND p.source->>'viewCount' ~ '^[0-9]+$' THEN 0 ELSE 1 END,
      CASE WHEN p.source->>'privacyStatus' = 'public'
        AND p.source->>'viewCount' ~ '^[0-9]+$'
        THEN (p.source->>'viewCount')::numeric END ASC NULLS LAST,
      CASE WHEN p.source->>'privacyStatus' = 'public' THEN p.source->>'publishedAt' END ASC NULLS LAST,
      CASE WHEN p.source->>'privacyStatus' IS DISTINCT FROM 'public'
        THEN p.source->>'publishedAt' END DESC NULLS LAST,
      p.created_at DESC
    LIMIT $1 OFFSET $2`, [Math.min(100, Math.max(1, limit)), Math.max(0, offset)]);
  return result.rows;
}

async function countPublicSeoVideos(channelId) {
  await init();
  const safeChannelId = String(channelId || '').trim();
  const result = safeChannelId
    ? await pool.query(
      "SELECT COUNT(*)::integer AS count FROM amaana_seo_packages " +
      "WHERE source->>'privacyStatus' = 'public' AND source->>'channelId' = $1", [safeChannelId])
    : await pool.query(
      "SELECT COUNT(*)::integer AS count FROM amaana_seo_packages " +
      "WHERE source->>'privacyStatus' = 'public'");
  return result.rows[0]?.count || 0;
}

async function listPublicSeoMetadata(channelId, limit = 5000) {
  await init();
  const safeChannelId = String(channelId || '').trim();
  if (!safeChannelId) throw new Error('A YouTube channel ID is required for duplicate metadata checks');
  const safeLimit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(5000, limit)) : 5000;
  const result = await pool.query('SELECT video_id AS "videoId", source->>\'title\' AS title, ' +
    'source->>\'description\' AS description FROM amaana_seo_packages ' +
    'WHERE source->>\'privacyStatus\' = \'public\' AND source->>\'channelId\' = $1 ' +
    'ORDER BY updated_at DESC, video_id ASC LIMIT $2', [safeChannelId, safeLimit]);
  return result.rows;
}

async function listYoutubeSearchCandidates(limit = 20, offset = 0) {
  await init();
  const safeLimit = Math.max(1, Math.min(50, Number.isSafeInteger(limit) ? limit : 20));
  const safeOffset = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
  const result = await pool.query(
    "SELECT video_id FROM amaana_seo_packages " +
    "WHERE source->>'privacyStatus' = 'public' " +
    "ORDER BY CASE WHEN source->>'viewCount' ~ '^[0-9]+$' THEN 0 ELSE 1 END, " +
    "CASE WHEN source->>'viewCount' ~ '^[0-9]+$' " +
    "THEN (source->>'viewCount')::numeric END ASC NULLS LAST, " +
    "CASE WHEN source->>'publishedAt' IS NOT NULL THEN source->>'publishedAt' END ASC NULLS LAST, " +
    "video_id ASC LIMIT $1 OFFSET $2", [safeLimit, safeOffset]);
  return result.rows.map((row) => ({ videoId: row.video_id }));
}

async function saveYoutubeSearchSnapshots(snapshots) {
  await init();
  if (!Array.isArray(snapshots) || !snapshots.length || snapshots.length > 100) {
    throw new Error('Save between 1 and 100 YouTube Analytics video snapshots');
  }
  for (const snapshot of snapshots) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(String(snapshot.videoId || '')) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(String(snapshot.startDate || '')) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(String(snapshot.endDate || '')) ||
        snapshot.startDate > snapshot.endDate ||
        snapshot.googleSearchReferralViews !== null &&
          (!Number.isSafeInteger(snapshot.googleSearchReferralViews) || snapshot.googleSearchReferralViews < 0) ||
        typeof snapshot.googleSearchReferralComplete !== 'boolean' ||
        !Number.isSafeInteger(snapshot.googleSearchDetailRows) || snapshot.googleSearchDetailRows < 0 ||
          snapshot.googleSearchDetailRows > 25 ||
        !Number.isSafeInteger(snapshot.youtubeSearchViews) || snapshot.youtubeSearchViews < 0) {
      throw new Error('YouTube Analytics snapshot contains invalid video metrics');
    }
  }
  const result = await pool.query(
    "INSERT INTO amaana_youtube_search_snapshots " +
    "(video_id, period_start, period_end, google_referral_views, google_referral_complete, " +
    "google_detail_rows, youtube_search_views, imported_at) " +
    "SELECT input.video_id, input.period_start, input.period_end, input.google_referral_views, " +
    "input.google_referral_complete, input.google_detail_rows, input.youtube_search_views, NOW() " +
    "FROM jsonb_to_recordset($1::jsonb) AS input(" +
    "video_id TEXT, period_start DATE, period_end DATE, google_referral_views BIGINT, " +
    "google_referral_complete BOOLEAN, google_detail_rows INTEGER, youtube_search_views BIGINT) " +
    "JOIN amaana_seo_packages p ON p.video_id = input.video_id " +
    "WHERE p.source->>'privacyStatus' = 'public' " +
    "ON CONFLICT (video_id, period_start, period_end) DO UPDATE SET " +
    "google_referral_views = EXCLUDED.google_referral_views, " +
    "google_referral_complete = EXCLUDED.google_referral_complete, " +
    "google_detail_rows = EXCLUDED.google_detail_rows, " +
    "youtube_search_views = EXCLUDED.youtube_search_views, imported_at = NOW() " +
    "RETURNING video_id",
    [JSON.stringify(snapshots.map((snapshot) => ({
      video_id: snapshot.videoId,
      period_start: snapshot.startDate,
      period_end: snapshot.endDate,
      google_referral_views: snapshot.googleSearchReferralViews,
      google_referral_complete: snapshot.googleSearchReferralComplete,
      google_detail_rows: snapshot.googleSearchDetailRows,
      youtube_search_views: snapshot.youtubeSearchViews
    })))]);
  return { savedCount: result.rowCount, skippedCount: snapshots.length - result.rowCount };
}

async function saveGoogleSearchSnapshots(snapshots, periodStart, periodEnd) {
  await init();
  if (!Array.isArray(snapshots) || !snapshots.length || snapshots.length > 2000) {
    throw new Error('Import between 1 and 2,000 Google Search Console video rows');
  }
  for (const snapshot of snapshots) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(String(snapshot.videoId || '')) ||
        !Number.isSafeInteger(snapshot.clicks) || snapshot.clicks < 0 ||
        !Number.isSafeInteger(snapshot.impressions) || snapshot.impressions < 0 ||
        snapshot.averagePosition !== null &&
          (!Number.isFinite(snapshot.averagePosition) || snapshot.averagePosition < 0)) {
      throw new Error('Google Search Console snapshot contains invalid video metrics');
    }
  }

  const result = await pool.query(`INSERT INTO amaana_google_search_snapshots
      (video_id, period_start, period_end, clicks, impressions, ctr, average_position, imported_at)
    SELECT input.video_id, $2::date, $3::date, input.clicks, input.impressions,
      CASE WHEN input.impressions > 0
        THEN input.clicks::numeric / input.impressions::numeric ELSE 0 END,
      input.average_position, NOW()
    FROM jsonb_to_recordset($1::jsonb) AS input(
      video_id TEXT, clicks BIGINT, impressions BIGINT, average_position NUMERIC
    )
    JOIN amaana_seo_packages p ON p.video_id = input.video_id
    WHERE p.source->>'privacyStatus' = 'public'
    ON CONFLICT (video_id, period_start, period_end) DO UPDATE SET
      clicks = EXCLUDED.clicks,
      impressions = EXCLUDED.impressions,
      ctr = EXCLUDED.ctr,
      average_position = EXCLUDED.average_position,
      imported_at = NOW()
    RETURNING video_id AS "videoId", period_start AS "periodStart", period_end AS "periodEnd",
      clicks, impressions, ctr, average_position AS "averagePosition", imported_at AS "importedAt"`,
  [JSON.stringify(snapshots.map((snapshot) => ({
    video_id: snapshot.videoId, clicks: snapshot.clicks, impressions: snapshot.impressions,
    average_position: snapshot.averagePosition
  }))), periodStart, periodEnd]);
  return { savedCount: result.rowCount, skippedCount: snapshots.length - result.rowCount };
}

async function listSeoChannelCandidates(limit = 100) {
  await init();
  const result = await pool.query(`SELECT p.video_id AS "videoId", p.source, p.context, p.package,
    a.analysis FROM amaana_seo_packages p
    LEFT JOIN amaana_video_analysis a ON a.video_id = p.video_id
    WHERE p.source->>'privacyStatus' = 'public' AND p.package IS NOT NULL
    ORDER BY p.generated_at DESC NULLS LAST LIMIT $1`, [Math.min(100, Math.max(1, limit))]);
  return result.rows;
}

// Separate GTA 6 coverage from generic playlist_result, including previously matched videos.
async function listPublicGta6Candidates(channelId) {
  await init();
  const pattern = '(^|[^[:alnum:]_])(gta|grand[[:space:]_.-]+theft[[:space:]_.-]+auto)[[:space:]_.-]*(6|vi)([^[:alnum:]_]|$)';
  const result = await pool.query(`SELECT video_id FROM amaana_seo_packages
    WHERE source->>'channelId' = $1 AND source->>'privacyStatus' = 'public'
      AND COALESCE(source->>'title','') ~* $2
    ORDER BY source->>'publishedAt' DESC NULLS LAST, video_id LIMIT 5001`, [channelId, pattern]);
  return result.rows.map(row => row.video_id);
}

async function listSeoNeedsPlaylist(limit = 20, privacyGroup = 'all') {
  await init();
  const requestedLimit = Number(limit);
  const safeLimit = Number.isSafeInteger(requestedLimit) ? Math.max(1, Math.min(50, requestedLimit)) : 20;
  const privacyStatuses = privacyGroup === 'public' ? ['public']
    : privacyGroup === 'nonpublic' ? ['private', 'unlisted']
      : privacyGroup === 'all' ? ['public', 'private', 'unlisted'] : null;
  if (!privacyStatuses) throw new Error('Invalid playlist privacy queue');
  const result = await pool.query(`SELECT video_id AS "videoId", source, context, package
    FROM amaana_seo_packages
    WHERE source->>'privacyStatus' = ANY($2::text[])
      AND (playlist_result IS NULL OR
        (playlist_result->>'state' = 'retry' AND
         (playlist_result->>'at')::timestamptz < NOW() - INTERVAL '1 hour'))
    ORDER BY (source->>'publishedAt') ASC NULLS LAST, created_at ASC
    LIMIT $1`, [safeLimit, privacyStatuses]);
  return result.rows;
}

// Prioritize explicit recognized games across the full eligible catalog,
 // not just the first few old generic records. No provider calls in selection.
async function listRecognizedGamePlaylistCandidates(limit,privacyGroup,channelId){
 if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||!['public','nonpublic'].includes(privacyGroup))throw Error('Invalid game playlist queue scope');
 await init();
 const bound=Math.max(1,Math.min(50,Number.isSafeInteger(limit)?limit:4));
 const statuses=privacyGroup==='public'?['public']:['private','unlisted'];
 const r=await pool.query(`SELECT video_id AS "videoId",source->>'title' AS title,source->>'privacyStatus' AS "privacyStatus"
 FROM amaana_seo_packages WHERE source->>'channelId'=$1 AND source->>'privacyStatus'=ANY($2::text[])
 AND (playlist_result IS NULL OR (playlist_result->>'state'='retry'
 AND (playlist_result->>'at')::timestamptz < NOW()-INTERVAL '1 hour'))
 ORDER BY source->>'publishedAt' ASC NULLS LAST,video_id LIMIT 5001`,[channelId,statuses]);
 if(r.rows.length>5000)throw Error('Game playlist queue exceeds safe catalog bound');
 const {gameForTitle}=require('./game-playlist-policy');
 return r.rows.filter(row=>gameForTitle(row.title)).slice(0,bound).map(row=>({videoId:row.videoId,source:{title:row.title,privacyStatus:row.privacyStatus,channelId}}));
}

async function markSeoPlaylistResult(videoId, result) {
  await init();
  await pool.query(`UPDATE amaana_seo_packages SET playlist_result = $2::jsonb, updated_at = NOW()
    WHERE video_id = $1`, [videoId, JSON.stringify(result)]);
}

async function resetSeoPlaylistResults() {
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET playlist_result = NULL, updated_at = NOW()
    WHERE source->>'privacyStatus' IN ('public', 'private', 'unlisted')
      AND playlist_result->>'state' IN ('no_match', 'ambiguous')`);
  return result.rowCount;
}

async function requeueSeoPlaylistResults(videoIds = [], channelId = null) {
  await init();
  if (!Array.isArray(videoIds)) throw new Error('Video IDs must be an array');
  const ids = [...new Set(videoIds.filter((videoId) => /^[A-Za-z0-9_-]{11}$/.test(String(videoId || ''))))];
  if (ids.length > 5000) throw new Error('Playlist coverage repair is limited to 5,000 videos per request');
  if (!ids.length) return 0;
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET playlist_result = NULL, updated_at = NOW()
    WHERE video_id = ANY($1::text[])
      AND ($2::text IS NULL OR source->>'channelId'=$2)
      AND source->>'privacyStatus' IN ('public', 'private', 'unlisted')
      AND playlist_result->>'state' IN ('added', 'already_added', 'fallback_added', 'fallback_already_added')`, [ids,channelId]);
  return result.rowCount;
}

// A completed inventory can reconsider older no-match receipts once per
// game policy revision, but only for explicit known games on this channel.
async function requeueRecognizedGamePlaylistResults(videoIds,channelId,version=3){
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||version!==3||!Array.isArray(videoIds)||videoIds.length>5000)throw Error('Invalid game playlist review scope');
  const ids=[...new Set(videoIds.filter(id=>/^[A-Za-z0-9_-]{11}$/.test(id||'')))];
  if(!ids.length)return 0;
  await init();
  const {gameForTitle}=require('./game-playlist-policy');
  const rows=await pool.query(`SELECT video_id,source->>'title' AS title FROM amaana_seo_packages
    WHERE video_id=ANY($1::text[]) AND source->>'channelId'=$2
      AND playlist_result->>'state' IN ('no_match','ambiguous')
      AND playlist_result->>'gamePolicyVersion' IS DISTINCT FROM $3`,[ids,channelId,String(version)]);
  const eligible=rows.rows.filter(row=>gameForTitle(row.title)).map(row=>row.video_id);
  if(!eligible.length)return 0;
  const updated=await pool.query(`UPDATE amaana_seo_packages SET playlist_result=NULL,updated_at=NOW()
    WHERE video_id=ANY($1::text[]) AND source->>'channelId'=$2
      AND playlist_result->>'state' IN ('no_match','ambiguous')
      AND playlist_result->>'gamePolicyVersion' IS DISTINCT FROM $3`,[eligible,channelId,String(version)]);
  return updated.rowCount;
}

async function requeueSeoPlaylistAuthorizationFailures() {
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET playlist_result = NULL, updated_at = NOW()
    WHERE playlist_result->>'state' = 'authorization_required'
      AND source->>'privacyStatus' IN ('public', 'private', 'unlisted')`);
  return result.rowCount;
}

async function getVideoAnalysis(videoId) {
  await init();
  const result = await pool.query(`SELECT analysis, model, analyzed_at AS "analyzedAt"
    FROM amaana_video_analysis WHERE video_id = $1`, [videoId]);
  return result.rows[0] || null;
}

async function saveVideoAnalysis(videoId, analysis, model) {
  await init();
  await pool.query(`INSERT INTO amaana_video_analysis (video_id, analysis, model)
    VALUES ($1, $2::jsonb, $3) ON CONFLICT (video_id) DO NOTHING`,
  [videoId, JSON.stringify(analysis), model]);
  await pool.query('DELETE FROM amaana_video_analysis_failures WHERE video_id = $1', [videoId]);
}

async function getVideoAnalysisFailure(videoId) {
  await init();
  const result = await pool.query('SELECT retry_after AS "retryAfter" FROM amaana_video_analysis_failures WHERE video_id = $1', [videoId]);
  return result.rows[0] || null;
}

// Stage regeneration only after successful new evidence, and only for the same package.
// Preserve the old package while retrying. A real metadata/context edit still invalidates it.
async function stageSeoEvidenceRefresh(candidate) {
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages p
    SET status = 'retry', next_attempt_at = NOW(), updated_at = NOW()
    WHERE p.video_id = $1 AND p.status IN ('ready','needs_review')
      AND p.source = $2::jsonb AND p.context = $3::jsonb
      AND p.generated_at = $4::timestamptz AND p.package IS NOT NULL
      AND p.source->>'privacyStatus' = 'public'
      AND EXISTS (SELECT 1 FROM amaana_video_analysis a WHERE a.video_id = p.video_id AND a.analyzed_at > p.generated_at)
      AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(p.package->'missingEvidence') = 'array' THEN p.package->'missingEvidence' ELSE '[]'::jsonb END
      ) AS warnings(warning) WHERE warning ILIKE '%Script or key takeaways needed%')`,
    [candidate.videoId, JSON.stringify(candidate.source), JSON.stringify(candidate.context || {}), candidate.generatedAt]);
  return result.rowCount === 1;
}

async function markVideoAnalysisFailure(videoId, failure) {
  await init();
  const retryAfter = new Date(failure?.retryAfter);
  if (!Number.isFinite(retryAfter.getTime())) throw new Error('Video-analysis failure requires a valid retry time');
  await pool.query(`INSERT INTO amaana_video_analysis_failures
    (video_id, status, provider_code, message, retry_after)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (video_id) DO UPDATE SET status = EXCLUDED.status,
      provider_code = EXCLUDED.provider_code, message = EXCLUDED.message,
      retry_after = EXCLUDED.retry_after, updated_at = NOW()`,
  [videoId, Number(failure.status) || 0, String(failure.providerCode || '').slice(0, 80),
    String(failure.message || '').slice(0, 240), retryAfter.toISOString()]);
}

// Views and other volatile counters are deliberately not part of this audit fingerprint.
const localPreflightFingerprint = `md5(jsonb_build_array(p.source->'title', p.source->'description',
  p.source->'tags', p.source->'channelId', p.source->'privacyStatus',
  p.source->'durationSeconds', p.context)::text)`;

async function listLocalSeoPreflightCandidates(channelId, version, limit = 100) {
  await init();
  const bounded = Math.max(1, Math.min(100, Number.isSafeInteger(limit) ? limit : 100));
  const result = await pool.query(`SELECT p.video_id AS "videoId", p.source, p.context,
      ${localPreflightFingerprint} AS fingerprint
    FROM amaana_seo_packages p LEFT JOIN amaana_seo_local_preflight a ON a.video_id = p.video_id
    WHERE p.source->>'channelId' = $1 AND p.source->>'privacyStatus' = 'public'
      AND p.status IN ('queued','retry')
      AND (a.fingerprint IS DISTINCT FROM ${localPreflightFingerprint} OR a.version IS DISTINCT FROM $2)
    ORDER BY p.created_at ASC, p.video_id ASC LIMIT $3`, [channelId, version, bounded]);
  return result.rows;
}

async function saveLocalSeoPreflight(candidate, result, channelId) {
  await init();
  const saved = await pool.query(`INSERT INTO amaana_seo_local_preflight
    (video_id, fingerprint, version, result)
    SELECT p.video_id, $2, $3, $4::jsonb FROM amaana_seo_packages p
    WHERE p.video_id = $1 AND p.source->>'channelId' = $5
      AND p.source->>'privacyStatus' = 'public' AND p.status IN ('queued','retry')
      AND ${localPreflightFingerprint} = $2
    ON CONFLICT (video_id) DO UPDATE SET fingerprint = EXCLUDED.fingerprint,
      version = EXCLUDED.version, result = EXCLUDED.result, checked_at = NOW()`,
    [candidate.videoId, candidate.fingerprint, result.version, JSON.stringify(result), channelId]);
  return saved.rowCount === 1;
}

// Campaign progress counts distinct videos rather than repeated attempts.
async function offlineYoutubeProgress(channelId) {
  await init();
  const r=await pool.query("SELECT COUNT(*)::integer AS prepared, COUNT(*) FILTER (WHERE outcome='draft_ready')::integer AS \"draftsReady\", COUNT(*) FILTER (WHERE outcome='no_change')::integer AS \"noChange\", COUNT(*) FILTER (WHERE outcome='held')::integer AS held FROM amaana_offline_youtube_receipts WHERE channel_id=$1",[channelId]);
  return r.rows[0];
}
async function listOfflineYoutubeCandidates(channelId, version, limit=50, channelWide=false) {
  await init();
  const bounded=Math.max(1,Math.min(100,Number.isSafeInteger(limit)?limit:50));
  const r=await pool.query(
    `SELECT p.video_id AS "videoId", p.source,p.context,v.analysis,${localPreflightFingerprint} AS fingerprint
      FROM amaana_seo_packages p
      LEFT JOIN amaana_seo_local_preflight a ON a.video_id=p.video_id
      LEFT JOIN amaana_video_analysis v ON v.video_id=p.video_id
      LEFT JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id
      WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND (r.video_id IS NULL OR ($4::boolean AND r.outcome<>'held' AND r.fingerprint IS DISTINCT FROM ${localPreflightFingerprint}))
        AND ($4::boolean OR a.fingerprint IS DISTINCT FROM ${localPreflightFingerprint} OR a.version IS DISTINCT FROM $2)
      ORDER BY CASE WHEN p.source->>'viewCount' ~ '^[0-9]+$' THEN 0 ELSE 1 END,
        CASE WHEN p.source->>'viewCount' ~ '^[0-9]+$' THEN (p.source->>'viewCount')::numeric END ASC NULLS LAST,
        p.created_at ASC,p.video_id ASC LIMIT $3`,[channelId,version,bounded,channelWide===true]);
  return r.rows;
}
async function saveOfflineYoutubePreparation(candidate,result,channelId,channelWide=false) {
  await init();
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('amaana-offline-youtube-v1:' || $1,0))",[channelId]);
    const count=await client.query('SELECT COUNT(*)::integer AS n FROM amaana_offline_youtube_receipts WHERE channel_id=$1',[channelId]);
    if(channelWide!==true&&count.rows[0].n>=1000){await client.query('COMMIT');return false;}
    const prior=await client.query('SELECT channel_id,fingerprint,outcome FROM amaana_offline_youtube_receipts WHERE video_id=$1',[candidate.videoId]);
    if(prior.rowCount&&(channelWide!==true||prior.rows[0].channel_id!==channelId||prior.rows[0].fingerprint===candidate.fingerprint||prior.rows[0].outcome==='held')){await client.query('COMMIT');return false;}
    const saved=await client.query(
      `INSERT INTO amaana_seo_local_preflight (video_id,fingerprint,version,result)
      SELECT p.video_id,$2,$3,$4::jsonb FROM amaana_seo_packages p
      WHERE p.video_id=$1 AND p.source->>'channelId'=$5 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND ${localPreflightFingerprint}=$2
      ON CONFLICT (video_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,version=EXCLUDED.version,
        result=EXCLUDED.result,checked_at=NOW()
      WHERE amaana_seo_local_preflight.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint
         OR amaana_seo_local_preflight.version IS DISTINCT FROM EXCLUDED.version`,[candidate.videoId,candidate.fingerprint,result.version,JSON.stringify(result),channelId]);
    if(saved.rowCount!==1&&channelWide!==true){await client.query('COMMIT');return false;}
    const outcome=['draft_ready','no_change'].includes(result.localDraft?.state)?result.localDraft.state:'held';
    const receipt=await client.query(`INSERT INTO amaana_offline_youtube_receipts(video_id,channel_id,fingerprint,outcome,preparation)
      SELECT p.video_id,$2,$3,$4,$5::jsonb FROM amaana_seo_packages p
      WHERE p.video_id=$1 AND p.source->>'channelId'=$2 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND ${localPreflightFingerprint}=$3
      ON CONFLICT(video_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,outcome=EXCLUDED.outcome,preparation=EXCLUDED.preparation
        WHERE $6::boolean AND amaana_offline_youtube_receipts.channel_id=EXCLUDED.channel_id
          AND amaana_offline_youtube_receipts.outcome<>'held' AND amaana_offline_youtube_receipts.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint`,
        [candidate.videoId,channelId,candidate.fingerprint,outcome,JSON.stringify(result),channelWide===true]);
    if(receipt.rowCount!==1){await client.query('ROLLBACK');return false;}
    await client.query('COMMIT');return true;
  } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// Channel-wide batches keep the same owned-public, status and fingerprint gates
// as single-record writes. A single locked transaction replaces many round trips.
async function saveOfflinePublicBatch(entries,channelId) {
  await init();
  if(!Array.isArray(entries)||entries.length===0||entries.length>25||typeof channelId!=='string'||!channelId)return [];
  const payload=entries.map(({item,result})=>({video_id:item.videoId,fingerprint:item.fingerprint,version:result.version,
    outcome:['draft_ready','no_change'].includes(result.localDraft?.state)?result.localDraft.state:'held',preparation:result,
    source:item.source,analysis:item.analysis??null}));
  if(new Set(payload.map(x=>x.video_id)).size!==payload.length)return [];
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('amaana-offline-youtube-v1:' || $1,0))",[channelId]);
    const saved=await client.query(`WITH incoming AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(video_id text,fingerprint text,version integer,outcome text,preparation jsonb,source jsonb,analysis jsonb)
    ), eligible AS MATERIALIZED (
      SELECT p.video_id,i.fingerprint,i.version,i.outcome,i.preparation FROM incoming i
      JOIN amaana_seo_packages p ON p.video_id=i.video_id
      LEFT JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id
      LEFT JOIN amaana_video_analysis v ON v.video_id=p.video_id
      WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND p.source=i.source
        AND ${localPreflightFingerprint}=i.fingerprint AND v.analysis IS NOT DISTINCT FROM i.analysis
        AND (r.video_id IS NULL OR (r.channel_id=$1 AND r.outcome<>'held' AND r.fingerprint IS DISTINCT FROM i.fingerprint))
      FOR UPDATE OF p
    ), preflight AS (
      INSERT INTO amaana_seo_local_preflight(video_id,fingerprint,version,result)
      SELECT video_id,fingerprint,version,preparation FROM eligible
      ON CONFLICT(video_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,version=EXCLUDED.version,
        result=EXCLUDED.result,checked_at=NOW()
      WHERE amaana_seo_local_preflight.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint
        OR amaana_seo_local_preflight.version IS DISTINCT FROM EXCLUDED.version
      RETURNING video_id
    )
    INSERT INTO amaana_offline_youtube_receipts(video_id,channel_id,fingerprint,outcome,preparation)
    SELECT video_id,$1,fingerprint,outcome,preparation FROM eligible
    ON CONFLICT(video_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,outcome=EXCLUDED.outcome,preparation=EXCLUDED.preparation
      WHERE amaana_offline_youtube_receipts.channel_id=EXCLUDED.channel_id AND amaana_offline_youtube_receipts.outcome<>'held'
        AND amaana_offline_youtube_receipts.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint
    RETURNING video_id AS "videoId"`,[channelId,JSON.stringify(payload)]);
    await client.query('COMMIT');
    return saved.rows.map(row=>row.videoId);
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// Recovery v2 keys attempts by both metadata and cached evidence. New analysis
// or an owner metadata edit makes a held item eligible again, never a new receipt.
const recoveryEvidenceFingerprint = `md5(jsonb_build_array(${localPreflightFingerprint},a.analysis)::text)`;
async function listOfflineRecoveryCandidates(channelId,version,limit=25) {
  await init();
  const bound=Math.max(1,Math.min(100,Number.isSafeInteger(limit)?limit:25));
  const r=await pool.query(`SELECT p.video_id AS "videoId",p.source,a.analysis,
    ${localPreflightFingerprint} AS fingerprint,r.fingerprint AS "priorFingerprint",${recoveryEvidenceFingerprint} AS "evidenceFingerprint"
    FROM amaana_offline_youtube_receipts r JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    LEFT JOIN amaana_offline_recovery e ON e.video_id=p.video_id AND e.fingerprint=${recoveryEvidenceFingerprint} AND e.version=$2
    WHERE r.channel_id=$1 AND r.outcome='held' AND p.source->>'channelId'=$1
      AND p.source->>'privacyStatus'='public' AND p.status IN ('queued','retry') AND e.video_id IS NULL
    ORDER BY (r.fingerprint IS DISTINCT FROM ${localPreflightFingerprint}) DESC,(a.video_id IS NOT NULL) DESC,r.prepared_at,p.video_id LIMIT $3`,[channelId,version,bound]);
  return r.rows;
}
async function saveOfflineRecovery(item,result,channelId) {
  await init();
  if(result?.version!==2||!['held','draft_ready'].includes(result.state)||
     ![item.fingerprint,item.priorFingerprint,item.evidenceFingerprint].every(v=>typeof v==='string'&&/^[a-f0-9]{32}$/.test(v)))return false;
  const r=await pool.query(`WITH saved AS (
      INSERT INTO amaana_offline_recovery(video_id,channel_id,fingerprint,version,outcome,result)
      SELECT p.video_id,$1,$7,$4,$5,$6::jsonb
      FROM amaana_seo_packages p JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id
      LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
      WHERE p.video_id=$2 AND r.channel_id=$1 AND r.outcome='held' AND r.fingerprint=$8
        AND p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND ${localPreflightFingerprint}=$3 AND ${recoveryEvidenceFingerprint}=$7
      ON CONFLICT DO NOTHING RETURNING video_id,channel_id,outcome
    ) UPDATE amaana_offline_youtube_receipts r SET outcome=s.outcome,fingerprint=$3
      FROM saved s WHERE r.video_id=s.video_id AND r.channel_id=s.channel_id
        AND r.fingerprint=$8 AND r.outcome='held'`,
      [channelId,item.videoId,item.fingerprint,result.version,result.state,
        JSON.stringify({...result,sourceFingerprint:item.fingerprint}),item.evidenceFingerprint,item.priorFingerprint]);
  return r.rowCount===1;
}
// Reconcile up to 25 previously held items per database transaction.
async function saveOfflineRecoveryBatch(entries,channelId) {
  await init();
  if(!Array.isArray(entries)||!entries.length||entries.length>25)return [];
  const payload=entries.map(({item,result})=>({video_id:item.videoId,fingerprint:item.fingerprint,prior:item.priorFingerprint,evidence:item.evidenceFingerprint,
    version:result.version,outcome:result.state,result:{...result,sourceFingerprint:item.fingerprint}}));
  if(new Set(payload.map(x=>x.video_id)).size!==payload.length||payload.some(x=>x.version!==2||!['held','draft_ready'].includes(x.outcome)))return [];
  const r=await pool.query(`WITH incoming AS (
    SELECT * FROM jsonb_to_recordset($2::jsonb) AS i(video_id text,fingerprint text,prior text,evidence text,version integer,outcome text,result jsonb)
  ), eligible AS MATERIALIZED (
    SELECT i.* FROM incoming i JOIN amaana_seo_packages p ON p.video_id=i.video_id
    JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    WHERE r.channel_id=$1 AND r.outcome='held' AND r.fingerprint=i.prior
      AND p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public' AND p.status IN ('queued','retry')
      AND ${localPreflightFingerprint}=i.fingerprint AND ${recoveryEvidenceFingerprint}=i.evidence
    FOR UPDATE OF r
  ), saved AS (
    INSERT INTO amaana_offline_recovery(video_id,channel_id,fingerprint,version,outcome,result)
    SELECT video_id,$1,evidence,version,outcome,result FROM eligible
    ON CONFLICT DO NOTHING RETURNING video_id,outcome,fingerprint
  ) UPDATE amaana_offline_youtube_receipts r SET outcome=s.outcome,fingerprint=i.fingerprint
    FROM saved s JOIN eligible i ON i.video_id=s.video_id AND i.evidence=s.fingerprint
    WHERE r.video_id=s.video_id AND r.channel_id=$1 AND r.outcome='held' AND r.fingerprint=i.prior
    RETURNING r.video_id AS "videoId"`,[channelId,JSON.stringify(payload)]);
  return r.rows.map(row=>row.videoId);
}
// Define the cohort as the newest 200 *discovered public* videos, regardless
// of the existing full SEO package state. No changes to visibility or publishing.
const recentReviewFingerprint = `md5(jsonb_build_array('recent-seo-v3',${recoveryEvidenceFingerprint})::text)`;
const recentPublicCohort = `SELECT p.video_id FROM amaana_seo_packages p
 WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
 AND p.source->>'publishedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
 ORDER BY p.source->>'publishedAt' DESC,p.video_id LIMIT 200`;
// Share versioned review receipts across the newest-200 and all-public lanes.
const allPublicCohort = `SELECT p.video_id FROM amaana_seo_packages p
 WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'`;
async function listRecentPublicReview(channelId,limit=200,allPublic=false) {
  await init();
  const bound=Math.max(1,Math.min(allPublic===true?500:200,Number.isSafeInteger(limit)?limit:200));
  const r=await pool.query(`WITH recent AS (${allPublic===true?allPublicCohort:recentPublicCohort})
    SELECT p.video_id AS "videoId",p.source,p.context,a.analysis,${recentReviewFingerprint} AS "evidenceFingerprint"
    FROM recent JOIN amaana_seo_packages p USING(video_id)
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    LEFT JOIN amaana_recent_public_review r ON r.video_id=p.video_id AND r.channel_id=$1
    WHERE r.fingerprint IS DISTINCT FROM ${recentReviewFingerprint}
    ORDER BY (r.video_id IS NOT NULL),p.source->>'publishedAt' DESC NULLS LAST,p.video_id LIMIT $2`,[channelId,bound]);
  return r.rows;
}
async function saveRecentPublicReview(entries,channelId,allPublic=false) {
  await init();
  if(!Array.isArray(entries)||!entries.length||entries.length>25)return [];
  const payload=entries.map(({item,result})=>({video_id:item.videoId,fingerprint:item.evidenceFingerprint,result}));
  if(new Set(payload.map(x=>x.video_id)).size!==payload.length)return [];
  const r=await pool.query(`WITH recent AS (${allPublic===true?allPublicCohort:recentPublicCohort}), incoming AS (
    SELECT * FROM jsonb_to_recordset($2::jsonb) AS i(video_id text,fingerprint text,result jsonb)
  ) INSERT INTO amaana_recent_public_review(video_id,channel_id,fingerprint,result)
    SELECT p.video_id,$1,i.fingerprint,i.result FROM incoming i JOIN recent USING(video_id)
    JOIN amaana_seo_packages p USING(video_id)
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public' AND ${recentReviewFingerprint}=i.fingerprint
    ON CONFLICT(video_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,result=EXCLUDED.result,reviewed_at=NOW()
      WHERE amaana_recent_public_review.channel_id=EXCLUDED.channel_id AND amaana_recent_public_review.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint
    RETURNING video_id AS "videoId"`,[channelId,JSON.stringify(payload)]);
  return r.rows.map(row=>row.videoId);
}
async function recentPublicReviewProgress(channelId,allPublic=false) {
  await init();
  const r=await pool.query(`WITH recent AS (${allPublic===true?allPublicCohort:recentPublicCohort})
    SELECT COUNT(*)::integer AS discovered,COUNT(*) FILTER(WHERE r.video_id IS NOT NULL)::integer AS reviewed,
      COUNT(*) FILTER(WHERE r.result->>'state'='draft_ready')::integer AS "draftsReady",
      COUNT(*) FILTER(WHERE r.result->>'state'='no_change')::integer AS "noChange",
      COUNT(*) FILTER(WHERE r.result->>'state'='held')::integer AS held,
      COUNT(*) FILTER(WHERE r.result->>'substantive'='true')::integer AS "substantiveDrafts",
      COUNT(*) FILTER(WHERE r.result->>'state'='draft_ready' AND r.result->>'substantive' IS DISTINCT FROM 'true')::integer AS "narrowDrafts",
      COUNT(*) FILTER(WHERE r.result->'proposal'->>'title' IS DISTINCT FROM p.source->>'title' AND r.result->>'substantive'='true')::integer AS "titleDrafts",
      COUNT(*) FILTER(WHERE r.result->'evidence'->'titleOptimization'->>'objective'='corroborated_topic_frontloading')::integer AS "corroboratedTitleDrafts",
      COUNT(*) FILTER(WHERE r.result->'proposal'->>'description' IS DISTINCT FROM p.source->>'description' AND r.result->>'substantive'='true')::integer AS "descriptionDrafts",
      COUNT(*) FILTER(WHERE p.applied IS NOT NULL)::integer AS "historicalApplied",
      COUNT(*) FILTER(WHERE r.video_id IS NULL)::integer AS "unreviewed",
      COUNT(*) FILTER(WHERE r.result->>'substantiveReason'='insufficient_topic_evidence')::integer AS "insufficientTopicEvidence",
      COUNT(*) FILTER(WHERE r.result->>'substantiveReason'='no_substantive_evidence_supported_change')::integer AS "noSubstantiveEvidenceSupportedChange"
    FROM recent JOIN amaana_seo_packages p USING(video_id)
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    LEFT JOIN amaana_recent_public_review r ON r.video_id=p.video_id AND r.channel_id=$1 AND r.fingerprint=${recentReviewFingerprint}`,[channelId]);
  return r.rows[0];
}

async function offlineHeldReasons(channelId,version) {
  await init();
  const r=await pool.query(`SELECT CASE
    WHEN p.video_id IS NULL THEN 'source_unavailable'
    WHEN p.source->>'channelId' IS DISTINCT FROM $1 OR p.source->>'privacyStatus' IS DISTINCT FROM 'public' THEN 'source_no_longer_eligible'
    WHEN p.status NOT IN ('queued','retry') THEN 'queue_state_changed'
    WHEN e.video_id IS NULL THEN 'awaiting_evidence_review'
    ELSE COALESCE(e.result->>'reason','unclassified') END AS reason,COUNT(*)::integer AS count
    FROM amaana_offline_youtube_receipts r LEFT JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    LEFT JOIN amaana_offline_recovery e ON e.video_id=p.video_id AND e.fingerprint=${recoveryEvidenceFingerprint} AND e.version=$2
    WHERE r.channel_id=$1 AND r.outcome='held' GROUP BY 1 ORDER BY 2 DESC,1`,[channelId,version]);
  return r.rows;
}

// One set-based channel inventory. Historical receipts and applied markers
// are not proof that the current YouTube metadata has been published.
async function vidiqTrendCoverage(channelId) {
  await init();
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||!activeRows().length)return {active:false,eligible:0};
  const r=await pool.query(`WITH ranked AS (SELECT status,${trendPrioritySql()} AS priority FROM amaana_seo_packages
    WHERE source->>'channelId'=$1 AND source->>'privacyStatus'='public')
    SELECT COUNT(*) FILTER(WHERE priority>0)::integer AS eligible,
    COUNT(*) FILTER(WHERE priority>0 AND status IN ('queued','retry'))::integer AS queued,
    COUNT(*) FILTER(WHERE priority>0 AND status IN ('ready','needs_review'))::integer AS "alreadyPackaged"
    FROM ranked`,[channelId]);
  return {active:true,source:snapshot.source,observedAt:snapshot.observedAt,expiresAt:snapshot.expiresAt,...r.rows[0],additionalRequests:0};
}

// Local receipts and owned public catalog only; never query YouTube or expose draft contents.
async function auditAmbiguousUploadCandidates(channelId, catalogComplete) {
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w')return null;
  await init();
  const d=await pool.query(`SELECT payload FROM amaana_drafts WHERE
    (payload->>'sourceType'='twitch_highlight_short' OR (payload->>'sourceType'='twitch_vod'
      AND payload->>'discoverySource' IN ('twitch_community_clip','twitch_live_capture','twitch_auto_marker')))
    AND payload->>'status' IS DISTINCT FROM 'excluded_by_owner'
    AND NULLIF(payload->>'youtubeVideoId','') IS NULL
    AND (payload->>'status' IN ('youtube_upload_uncertain','clip_upload_uncertain','uploading_private_to_youtube')
      OR NULLIF(payload->>'youtubeUploadIntentId','') IS NOT NULL)
    ORDER BY id LIMIT 101`);
  const drafts=d.rows.map(r=>r.payload);
  if(drafts.length>100)return {state:'review_limit_exceeded',automaticBinding:false,automaticRetry:false};
  const {uploadEvidence}=require('./upload-intent-evidence');
  const titles=[...new Set(drafts.map(x=>uploadEvidence(x).title).filter(x=>typeof x==='string'&&x.trim()))];
  const v=await pool.query(`SELECT p.video_id AS "videoId",p.source,
    EXISTS(SELECT 1 FROM amaana_drafts d WHERE d.payload->>'youtubeVideoId'=p.video_id) AS linked
    FROM amaana_seo_packages p WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus' IN ('private','public','unlisted')
    AND p.source->>'title'=ANY($2::text[]) LIMIT 1001`,[channelId,titles]);
  if(v.rows.length>1000)return {state:'candidate_limit_exceeded',automaticBinding:false,automaticRetry:false};
  return require('./upload-reconciliation-audit').reviewUploadCandidates(drafts,v.rows,channelId,catalogComplete);
}

async function millionViewCampaignCoverage(channelId) {
  await init();
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w')return null;
  const r=await pool.query(`WITH bounds AS (
    SELECT to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS') AS current_time,
      to_char((NOW() AT TIME ZONE 'UTC')-INTERVAL '28 days','YYYY-MM-DD"T"HH24:MI:SS') AS since28,
      to_char((NOW() AT TIME ZONE 'UTC')-INTERVAL '7 days','YYYY-MM-DD"T"HH24:MI:SS') AS since7
    ), drafts AS (
      SELECT payload FROM amaana_drafts WHERE (payload->>'sourceType'='twitch_highlight_short' OR (payload->>'sourceType'='twitch_vod' AND payload->>'discoverySource' IN ('twitch_community_clip','twitch_live_capture','twitch_auto_marker')))
      AND payload->>'status' IS DISTINCT FROM 'excluded_by_owner'
    ), owned AS (
      SELECT DISTINCT ON (p.video_id) p.video_id,p.source,d.payload FROM drafts d
      JOIN amaana_seo_packages p ON p.video_id=d.payload->>'youtubeVideoId'
      WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
      ORDER BY p.video_id,d.payload->>'youtubeViewsCheckedAt' DESC NULLS LAST,d.payload->>'id'
    ), sampled AS (
      SELECT o.*,CASE WHEN payload->>'youtubePrivacyStatus'='public'
        AND payload->>'youtubeViews' ~ '^[0-9]{1,15}$'
        AND left(payload->>'youtubeViewsCheckedAt',19) BETWEEN b.since7 AND b.current_time
        THEN (payload->>'youtubeViews')::numeric ELSE NULL END AS fresh_views
      FROM owned o CROSS JOIN bounds b
    )
    SELECT COUNT(*)::integer AS "publicShorts",
      COUNT(*) FILTER(WHERE left(source->>'publishedAt',19) BETWEEN b.since28 AND b.current_time)::integer AS "catalogPublicShorts28d",
      COUNT(*) FILTER(WHERE left(source->>'publishedAt',19) BETWEEN b.since7 AND b.current_time)::integer AS "catalogPublicShorts7d",
      COUNT(fresh_views)::integer AS "freshViewSamples",
      COALESCE(SUM(fresh_views),0)::text AS "freshSampleLifetimeViews",
      (SELECT COUNT(*)::integer FROM drafts WHERE payload->>'status'='awaiting_owner_approval'
        AND payload->>'mediaValidation'='passed' AND payload->>'publicationStatus' IS DISTINCT FROM 'published') AS "readyNotPublished",
      (SELECT COUNT(*)::integer FROM drafts WHERE (payload->>'status' IN ('youtube_upload_uncertain','clip_upload_uncertain','uploading_private_to_youtube') AND NULLIF(payload->>'youtubeVideoId','') IS NULL)
        OR (NULLIF(payload->>'youtubeUploadIntentId','') IS NOT NULL AND NULLIF(payload->>'youtubeVideoId','') IS NULL)) AS "ambiguousUploads"
    FROM sampled CROSS JOIN bounds b`,[channelId]);
  const stats=r.rows[0];
  stats.freshSampleLifetimeViews=stats.freshViewSamples>0?Number(stats.freshSampleLifetimeViews):null;
  return require('./million-view-campaign').summarizeCampaign(stats);
}

async function offlineChannelCoverage(channelId,version) {
  await init();
  let databaseProvider='unverified';
  try {
    const hostname=new URL(process.env.DATABASE_URL).hostname.toLowerCase();
    databaseProvider=hostname.endsWith('.neon.tech')?'neon':'postgres_other';
  } catch {}
  const r=await pool.query(`WITH owned AS (
    SELECT p.source->>'privacyStatus' AS privacy,p.status,p.applied,
      p.package IS NOT NULL AS has_package,v.video_id IS NOT NULL AS cached_analysis,
      r.video_id IS NOT NULL AS has_receipt,r.outcome,
      r.fingerprint=${localPreflightFingerprint} AS current_receipt,
      a.fingerprint=${localPreflightFingerprint} AND a.version=$2 AS current_preflight
    FROM amaana_seo_packages p
    LEFT JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id AND r.channel_id=$1
    LEFT JOIN amaana_seo_local_preflight a ON a.video_id=p.video_id
    LEFT JOIN amaana_video_analysis v ON v.video_id=p.video_id
    WHERE p.source->>'channelId'=$1
  ) SELECT COUNT(*)::integer AS "ownedCatalog",
    COUNT(*) FILTER(WHERE privacy='public')::integer AS "publicCatalog",
    COUNT(*) FILTER(WHERE privacy='private')::integer AS "privateCatalog",
    COUNT(*) FILTER(WHERE privacy='unlisted')::integer AS "unlistedCatalog",
    COUNT(*) FILTER(WHERE privacy IS NULL OR privacy NOT IN ('public','private','unlisted'))::integer AS "unknownPrivacy",
    COUNT(*) FILTER(WHERE privacy='public' AND status IN ('queued','retry'))::integer AS "publicQueue",
    COUNT(*) FILTER(WHERE privacy='public' AND status IN ('queued','retry') AND (NOT has_receipt OR (current_receipt IS NOT TRUE AND outcome<>'held')))::integer AS "unpreparedPublicQueue",
    COUNT(*) FILTER(WHERE privacy='public' AND current_receipt IS TRUE)::integer AS "currentReceipts",
    COUNT(*) FILTER(WHERE privacy='public' AND has_receipt AND current_receipt IS NOT TRUE)::integer AS "staleReceipts",
    COUNT(*) FILTER(WHERE privacy='public' AND current_receipt IS TRUE AND outcome='draft_ready')::integer AS "currentDrafts",
    COUNT(*) FILTER(WHERE privacy='public' AND current_receipt IS TRUE AND outcome='held')::integer AS "currentHeld",
    COUNT(*) FILTER(WHERE privacy='public' AND current_receipt IS TRUE AND outcome='no_change')::integer AS "currentNoChange",
    COUNT(*) FILTER(WHERE privacy='public' AND current_preflight IS TRUE)::integer AS "currentPreflights",
    COUNT(*) FILTER(WHERE privacy='public' AND cached_analysis)::integer AS "cachedAnalysis",
    COUNT(*) FILTER(WHERE privacy='public' AND has_package)::integer AS "existingSeoPackages",
    COUNT(*) FILTER(WHERE privacy='public' AND applied IS NOT NULL)::integer AS "historicalApplied"
    FROM owned`,[channelId,version]);
  return {databaseProvider,...r.rows[0]};
}

// Read-only, owned-public current draft cohort and observed search metrics.
async function offlineViralBenchmark(channelId) {
  await init();
  const r=await pool.query(`SELECT p.source,
      COALESCE(e.result,r.preparation->'localDraft',a.result->'localDraft') AS draft,
      y.youtube_search_views AS "youtubeSearchViews",
      g.impressions AS "googleImpressions",g.clicks AS "googleClicks",
      COUNT(*) OVER()::integer AS "cohortTotal"
    FROM amaana_offline_youtube_receipts r JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_seo_local_preflight a ON a.video_id=p.video_id AND a.fingerprint=r.fingerprint
    LEFT JOIN LATERAL (
      SELECT e.result FROM amaana_offline_recovery e
      WHERE e.video_id=r.video_id AND e.channel_id=$1 AND e.outcome='draft_ready'
        AND (e.result->>'sourceFingerprint'=r.fingerprint OR (e.version=1 AND e.fingerprint=r.fingerprint))
      ORDER BY e.recovered_at DESC LIMIT 1
    ) e ON TRUE
    LEFT JOIN LATERAL (
      SELECT youtube_search_views FROM amaana_youtube_search_snapshots
      WHERE video_id=p.video_id AND period_end-period_start=27
        AND period_end BETWEEN CURRENT_DATE-45 AND CURRENT_DATE
      ORDER BY period_end DESC LIMIT 1
    ) y ON TRUE
    LEFT JOIN LATERAL (
      SELECT impressions,clicks FROM amaana_google_search_snapshots
      WHERE video_id=p.video_id AND period_end-period_start=27
        AND period_end BETWEEN CURRENT_DATE-45 AND CURRENT_DATE
      ORDER BY period_end DESC LIMIT 1
    ) g ON TRUE
    WHERE r.channel_id=$1 AND r.outcome='draft_ready' AND p.source->>'channelId'=$1
      AND p.source->>'privacyStatus'='public' AND r.fingerprint=${localPreflightFingerprint}
    ORDER BY p.video_id LIMIT 5000`,[channelId]);
  return require('./offline-viral-benchmark').benchmark(r.rows,r.rows[0]?.cohortTotal||0);
}

// The normal SEO generator can reuse a validated local hint for the same
// claimed public video, never a draft from another channel or a stale source.
async function getOfflineSeoHint(videoId,channelId,claimToken) {
  await init();
  const recent=await pool.query(`SELECT p.source,p.context,a.analysis,r.result FROM amaana_recent_public_review r
    JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    WHERE p.video_id=$1 AND r.channel_id=$2 AND p.source->>'channelId'=$2
      AND p.source->>'privacyStatus'='public' AND p.claim_token=$3 AND p.status='generating'
      AND r.fingerprint=${recentReviewFingerprint} AND r.result->>'substantive'='true'`,[videoId,channelId,claimToken]);
  const recentRow=recent.rows[0];
  if(recentRow){
    const checked=require('./recent-seo-draft').recentSeoDraft(recentRow.source,recentRow.context,recentRow.analysis);
    if(checked.substantive===true&&checked.automaticPublication===false){
      return {scope:'existing_public_metadata_only',tags:checked.proposal.tags,
        titleHint:checked.proposal.title,
        descriptionOpening:checked.evidence.descriptionOrigin?checked.proposal.description.split('\n\n')[0]:null};
    }
  }
  const r=await pool.query(`SELECT p.source,COALESCE(e.result,r.preparation->'localDraft',a.result->'localDraft') AS draft
    FROM amaana_offline_youtube_receipts r JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_seo_local_preflight a ON a.video_id=p.video_id AND a.fingerprint=r.fingerprint
    LEFT JOIN LATERAL (
      SELECT e.result FROM amaana_offline_recovery e
      WHERE e.video_id=r.video_id AND e.channel_id=$2 AND e.outcome='draft_ready'
        AND (e.result->>'sourceFingerprint'=r.fingerprint OR (e.version=1 AND e.fingerprint=r.fingerprint))
      ORDER BY e.recovered_at DESC LIMIT 1
    ) e ON TRUE
    WHERE p.video_id=$1 AND p.source->>'channelId'=$2 AND r.channel_id=$2
      AND p.source->>'privacyStatus'='public' AND p.claim_token=$3 AND p.status='generating'
      AND r.outcome='draft_ready' AND r.fingerprint=${localPreflightFingerprint}`,[videoId,channelId,claimToken]);
  const row=r.rows[0];
  const audit=row&&require('./offline-viral-benchmark').auditDraft(row.source,row.draft);
  return audit?.ok?{tags:audit.proposal.tags,scope:'existing_public_metadata_only'}:null;
}

async function nextGemmaCandidate(channelId) {
  await init();
  const r=await pool.query(`SELECT p.video_id AS "videoId",p.source,${localPreflightFingerprint} AS fingerprint
    FROM amaana_offline_youtube_receipts r JOIN amaana_seo_packages p ON p.video_id=r.video_id
    LEFT JOIN amaana_offline_gemma_jobs g ON g.video_id=p.video_id AND g.fingerprint=${localPreflightFingerprint}
    WHERE r.channel_id=$1 AND r.outcome='held' AND p.source->>'channelId'=$1
      AND p.source->>'privacyStatus'='public' AND p.status IN ('queued','retry')
      AND r.fingerprint=${localPreflightFingerprint} AND g.video_id IS NULL
    ORDER BY r.prepared_at,p.video_id LIMIT 1`,[channelId]);
  return r.rows[0]||null;
}
async function claimGemmaCandidate(item,channelId,cap,modelAttempt) {
  await init();
  if(!Number.isSafeInteger(cap)||cap<1||cap>2)return false;
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('amaana-gemma-v1:' || $1,0))",[channelId]);
    if(modelAttempt){
      const budget=await client.query(`SELECT COUNT(*) FILTER(WHERE model_attempt AND claimed_at>=NOW()-INTERVAL '24 hours')::integer AS used,
        COUNT(*) FILTER(WHERE state IN ('provider_401','provider_403','provider_404') AND claimed_at>=NOW()-INTERVAL '24 hours'
          OR state IN ('provider_429','provider_503','provider_error') AND claimed_at>=NOW()-INTERVAL '1 hour')::integer AS cooling
        FROM amaana_offline_gemma_jobs WHERE channel_id=$1`,[channelId]);
      if(budget.rows[0].used>=cap||budget.rows[0].cooling>0){await client.query('COMMIT');return false;}
    }
    const r=await client.query(`INSERT INTO amaana_offline_gemma_jobs(video_id,channel_id,fingerprint,state,model_attempt)
      SELECT p.video_id,$1,$3,'claimed',$4 FROM amaana_seo_packages p
      JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id
      WHERE p.video_id=$2 AND r.channel_id=$1 AND r.outcome='held' AND p.source->>'channelId'=$1
      AND p.source->>'privacyStatus'='public' AND p.status IN ('queued','retry')
      AND r.fingerprint=$3 AND ${localPreflightFingerprint}=$3 ON CONFLICT DO NOTHING`,[channelId,item.videoId,item.fingerprint,modelAttempt]);
    await client.query('COMMIT');return r.rowCount===1;
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}
async function finishGemmaCandidate(item,channelId,state,draft) {
  await init();
  if(!['verified_draft','held','provider_401','provider_403','provider_404','provider_429','provider_503','provider_error'].includes(state))return false;
  const r=await pool.query(`UPDATE amaana_offline_gemma_jobs g SET state=$4,draft=$5::jsonb,finished_at=NOW()
    FROM amaana_seo_packages p WHERE g.video_id=$2 AND g.channel_id=$1 AND g.fingerprint=$3 AND g.state='claimed'
    AND p.video_id=g.video_id AND p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
    AND p.status IN ('queued','retry') AND ${localPreflightFingerprint}=$3`,[channelId,item.videoId,item.fingerprint,state,JSON.stringify(draft)]);
  return r.rowCount===1;
}

// Report actual scheduling eligibility separately from raw historical queue status.
async function seoQueueEligibility(channelId) {
  await init();
  const result = await pool.query(`WITH active AS (
    SELECT status, next_attempt_at, claimed_at, last_attempt_at,
      (source->>'channelId' = $1 AND source->>'privacyStatus' IN ('public','private','unlisted')
        AND (source->>'privacyStatus' = 'public' OR
          ((source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
            AND (source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day'))) AS eligible
    FROM amaana_seo_packages WHERE status IN ('queued','retry','generating')
  ) SELECT COUNT(*)::integer AS total,
    COUNT(*) FILTER (WHERE eligible IS NOT TRUE)::integer AS excluded,
    COUNT(*) FILTER (WHERE eligible AND status IN ('queued','retry')
      AND (next_attempt_at IS NULL OR next_attempt_at <= NOW()))::integer AS "runnableNow",
    COUNT(*) FILTER (WHERE eligible AND status IN ('queued','retry')
      AND next_attempt_at > NOW())::integer AS "retryDeferred",
    COUNT(*) FILTER (WHERE eligible AND status = 'generating')::integer AS generating,
    COUNT(*) FILTER (WHERE eligible AND status IN ('queued','retry')
      AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
      AND (last_attempt_at IS NULL OR last_attempt_at < date_trunc('day',NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'))::integer AS "notAttemptedToday"
    FROM active`, [channelId]);
  return result.rows[0] || null;
}

async function seoCounts() {
  await init();
  const results = await Promise.all([
    pool.query('SELECT status, COUNT(*)::integer AS count FROM amaana_seo_packages GROUP BY status'),
    pool.query("SELECT COUNT(*)::integer AS count FROM amaana_seo_packages WHERE last_attempt_at >= (date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')"),
    pool.query('SELECT COUNT(*)::integer AS count FROM amaana_seo_packages WHERE applied IS NOT NULL')
  ]);
  return {
    statuses: Object.fromEntries(results[0].rows.map(({ status, count }) => [status, count])),
    attemptedToday: results[1].rows[0].count,
    appliedTotal: results[2].rows[0].count
  };
}

async function requeueLegacySeoTagFailures() {
  await init();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await client.query(`INSERT INTO amaana_state (key, value, updated_at)
      VALUES ('seo_tag_recovery_focused_v1', '{"done":true}'::jsonb, NOW())
      ON CONFLICT (key) DO NOTHING RETURNING key`);
    if (!claimed.rowCount) {
      await client.query('COMMIT');
      return 0;
    }
    const result = await client.query(`UPDATE amaana_seo_packages
      SET status = 'queued', package = NULL, attempts = 0, error = NULL,
        next_attempt_at = NULL, claim_token = NULL, claimed_at = NULL,
        generated_at = NULL, auto_result = NULL, updated_at = NOW()
      WHERE status = 'failed'
        AND source->>'privacyStatus' = 'public' AND (
        error ILIKE 'Expected 10%15%tag%'
        OR error ILIKE 'Tags exceed the recommended combined length%'
        OR error ILIKE 'Tags must include the exact primary keyword%'
      )
      RETURNING video_id`);
    await client.query('COMMIT');
    return result.rowCount;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function updateSeoContext(videoId, context) {
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET context = $2::jsonb, status = 'queued', package = NULL, attempts = 0,
      error = NULL, next_attempt_at = NULL, claim_token = NULL, claimed_at = NULL, updated_at = NOW()
    WHERE video_id = $1 RETURNING video_id`, [videoId, JSON.stringify(context)]);
  return Boolean(result.rowCount);
}

// Reclaim only expired generating leases; do not modify queued rows or their priority.
async function recoverStaleSeoClaims(channelId) {
  if (typeof channelId !== 'string' || !channelId.trim()) throw new Error('Channel identity required for SEO lease recovery');
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET status = 'retry', claim_token = NULL, claimed_at = NULL,
      next_attempt_at = NOW() + INTERVAL '1 hour',
      error = 'Previous processing lease expired; retry scheduled', updated_at = NOW()
    WHERE status = 'generating' AND source->>'channelId' = $1
      AND COALESCE(claimed_at, last_attempt_at, updated_at, created_at) < NOW() - INTERVAL '20 minutes'`, [channelId]);
  return result.rowCount;
}

// Existing source-only review evidence; no model, API or publication side effects.
async function listLocalDescriptionCandidates(channelId, limit=500) {
  await init();
  const bound=Math.max(1,Math.min(500,Number.isSafeInteger(limit)?limit:500));
  const r=await pool.query(`SELECT p.video_id AS "videoId",p.source
    FROM amaana_seo_packages p JOIN amaana_recent_public_review r ON r.video_id=p.video_id AND r.channel_id=$1
    LEFT JOIN amaana_video_analysis a ON a.video_id=p.video_id
    WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
      AND p.package IS NULL AND p.applied IS NULL AND p.auto_result IS NULL AND p.claim_token IS NULL
      AND p.status IN ('queued','retry') AND r.fingerprint=${recentReviewFingerprint}
      AND r.result->>'substantive'='true' AND r.result->'evidence'->>'descriptionOrigin'='existing_description'
    ORDER BY p.source->>'publishedAt' DESC NULLS LAST,p.video_id LIMIT $2`,[channelId,bound]);
  return r.rows;
}
async function stageLocalDescriptionPackage(item, channelId, pkg) {
  await init();
  const r=await pool.query(`UPDATE amaana_seo_packages SET package=$4::jsonb,status='ready',
    generated_at=NOW(),updated_at=NOW(),error=NULL,next_attempt_at=NULL
    WHERE video_id=$1 AND source->>'channelId'=$2 AND source->>'privacyStatus'='public'
      AND source=$3::jsonb AND package IS NULL AND applied IS NULL AND auto_result IS NULL
      AND claim_token IS NULL AND status IN ('queued','retry')`,
    [item.videoId,channelId,JSON.stringify(item.source),JSON.stringify(pkg)]);
  return r.rowCount===1;
}

async function claimSeoVideo(channelId = null) {
  await init();
  const token = crypto.randomUUID();
  const result = await pool.query(`WITH candidate AS (
      SELECT video_id FROM amaana_seo_packages
      WHERE ($2::text IS NULL OR source->>'channelId' = $2)
        AND source->>'privacyStatus' IN ('public', 'private', 'unlisted')
        AND (source->>'privacyStatus' = 'public' OR
          ((source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
            AND (source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day'))
        AND ((status IN ('queued', 'retry') AND (next_attempt_at IS NULL OR next_attempt_at <= NOW()))
        OR (status = 'generating' AND claimed_at < NOW() - INTERVAL '20 minutes'))
      ORDER BY ${require('./seo-generation-priority').generationPrioritySql({
        marketEnabled:process.env.AMAANA_VIDIQ_TREND_PRIORITY==='true'&&channelId==='UC8C-RJ78JgAYHcNzptz2r7w'
      })},
        CASE WHEN $2::text IS NOT NULL AND video_id IN (
        SELECT p.video_id FROM amaana_seo_packages p WHERE p.source->>'channelId'=$2
        AND p.source->>'privacyStatus'='public' ORDER BY p.source->>'publishedAt' DESC NULLS LAST,p.video_id LIMIT 200
      ) THEN 0 ELSE 1 END,
        CASE WHEN (source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
          AND (source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day' THEN 0 ELSE 1 END,
        CASE WHEN last_attempt_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' THEN 1 ELSE 0 END,
        CASE WHEN (source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
          AND (source->>'publishedAt')::timestamptz <= NOW() + INTERVAL '1 day'
          THEN (source->>'publishedAt')::timestamptz END DESC NULLS LAST,
        CASE WHEN source->>'viewCount' ~ '^[0-9]+$' THEN 0 ELSE 1 END,
        CASE WHEN source->>'viewCount' ~ '^[0-9]+$'
          THEN (source->>'viewCount')::numeric END ASC NULLS LAST,
        source->>'publishedAt' ASC NULLS LAST, created_at ASC
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE amaana_seo_packages p SET status = 'generating', claim_token = $1,
      claimed_at = NOW(), last_attempt_at = NOW(), attempts = attempts + 1, updated_at = NOW()
    FROM candidate WHERE p.video_id = candidate.video_id
    RETURNING p.video_id AS "videoId", p.source, p.context, p.attempts`, [token, channelId]);
  return result.rows[0] ? { ...result.rows[0], claimToken: token } : null;
}

async function finishSeoVideo(videoId, claimToken, generated, error) {
  await init();
  const status = generated ? (generated.missingEvidence.length ? 'needs_review' : 'ready') :
    (error.retry ? 'retry' : 'failed');
  const next = error?.retry ? new Date(Date.now() + Math.min(24, 2 ** error.attempts) * 60 * 60 * 1000) : null;
  const result = await pool.query(`UPDATE amaana_seo_packages SET package = COALESCE($3::jsonb, package), status = $4,
    generated_at = CASE WHEN $3::jsonb IS NOT NULL THEN NOW() ELSE generated_at END,
    next_attempt_at = $5, error = $6, claim_token = NULL, claimed_at = NULL, updated_at = NOW()
    WHERE video_id = $1 AND claim_token = $2`,
  [videoId, claimToken, generated ? JSON.stringify(generated) : null, status, next, error?.message || null]);
  return result.rowCount === 1;
}

async function markSeoApplied(videoId, applied) {
  await init();
  await pool.query(`UPDATE amaana_seo_packages SET applied = $2::jsonb, updated_at = NOW()
    WHERE video_id = $1`, [videoId, JSON.stringify(applied)]);
}

// Separate accepted writes from independently read-back verified metadata.
async function listSeoReadbackCandidates(channelId,limit=10) {
  await init();
  const bound=Math.max(1,Math.min(50,Number.isSafeInteger(limit)?limit:10));
  const r=await pool.query(`SELECT video_id AS "videoId",source,applied FROM amaana_seo_packages
    WHERE source->>'channelId'=$1 AND source->>'privacyStatus'='public'
    AND applied->>'privacyStatus'='public' AND applied->>'at' IS NOT NULL
    AND (applied->'readback' IS NULL OR (applied->'readback'->>'state'='metadata_mismatch'
      AND applied->'readback'->>'diagnosticVersion' IS DISTINCT FROM '4')
      OR (applied->'readback'->>'state'='video_not_returned'
        AND (applied->'readback'->>'retryAfter')::timestamptz <= NOW()))
    ORDER BY CASE WHEN applied->'readback' IS NULL THEN 1 ELSE 0 END, applied->>'at' DESC,video_id LIMIT $2`,[channelId,bound]);
  return r.rows;
}
async function saveSeoReadback(item,channelId,result) {
  await init();
  const r=await pool.query(`UPDATE amaana_seo_packages SET applied=jsonb_set(applied,'{readback}',$4::jsonb,true)
    WHERE video_id=$1 AND source->>'channelId'=$2 AND source->>'privacyStatus'='public'
    AND applied=$3::jsonb AND (applied->'readback' IS NULL OR (applied->'readback'->>'state'='metadata_mismatch'
    AND applied->'readback'->>'diagnosticVersion' IS DISTINCT FROM '4')
      OR (applied->'readback'->>'state'='video_not_returned'
        AND (applied->'readback'->>'retryAfter')::timestamptz <= NOW()))`,[item.videoId,channelId,JSON.stringify(item.applied),JSON.stringify(result)]);
  return r.rowCount===1;
}
async function seoReadbackCoverage(channelId) {
  await init();
  const r=await pool.query(`SELECT COUNT(*)::integer AS "acceptedPublicWrites",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='verified')::integer AS verified,
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch')::integer AS mismatch,
    COUNT(*) FILTER(WHERE applied->'readback' IS NULL)::integer AS unchecked,
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->'mismatchFields' ? 'title')::integer AS "titleMismatches",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->'mismatchFields' ? 'description')::integer AS "descriptionMismatches",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->'mismatchFields' ? 'tags')::integer AS "tagMismatches",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->>'tagDrift'='case_or_whitespace')::integer AS "tagCaseOrWhitespace",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->>'tagDrift'='creator_normalization')::integer AS "tagCreatorNormalization",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->>'losslessCreatorNormalization'='true')::integer AS "losslessCreatorNormalization",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->>'tagDrift' IN ('added_only','removed_only','mixed','multiplicity_changed'))::integer AS "tagContentDrift",
    COUNT(*) FILTER(WHERE applied->'readback'->>'state'='metadata_mismatch' AND applied->'readback'->>'tagDrift'='missing_tag_evidence')::integer AS "tagEvidenceMissing",
    COUNT(*) FILTER(WHERE applied->'readback' IS NOT NULL AND applied->'readback'->>'state' NOT IN ('verified','metadata_mismatch'))::integer AS other
    FROM amaana_seo_packages WHERE source->>'channelId'=$1 AND source->>'privacyStatus'='public'
    AND applied->>'privacyStatus'='public' AND applied->>'at' IS NOT NULL`,[channelId]);
  return r.rows[0];
}

async function markSeoAutoResult(videoId, result) {
  await init();
  await pool.query(`UPDATE amaana_seo_packages SET auto_result = $2::jsonb, updated_at = NOW()
    WHERE video_id = $1`, [videoId, JSON.stringify(result)]);
}

async function requeueSeoAuthorizationFailures() {
  await init();
  const pattern = '(invalid_grant|invalid credentials|autherror|unauthenticated|insufficient.{0,30}(scope|permission)|refresh token.{0,30}(expired|revoked|invalid)|expired.{0,30}refresh token|revoked.{0,30}refresh token)';
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET auto_result = jsonb_set(
      jsonb_set(
        CASE WHEN COALESCE(auto_result->>'reason', '') ~* $1
          THEN jsonb_set(auto_result, '{state}', '"retry"'::jsonb, true)
          ELSE auto_result END,
        '{thumbnailState}',
        CASE WHEN COALESCE(auto_result->>'thumbnailReason', '') ~* $1
          THEN '"retry"'::jsonb
          ELSE COALESCE(auto_result->'thumbnailState', 'null'::jsonb)
        END,
        true
      ),
      '{at}', to_jsonb((NOW() - INTERVAL '1 hour' - INTERVAL '1 second')::text), true
    ),
    updated_at = NOW()
    WHERE source->>'privacyStatus' = 'public'
      AND auto_result IS NOT NULL
      AND (
        (auto_result->>'state' IN ('skipped', 'retry')
          AND COALESCE(auto_result->>'reason', '') ~* $1)
        OR (auto_result->>'thumbnailState' IN ('skipped', 'retry')
          AND COALESCE(auto_result->>'thumbnailReason', '') ~* $1)
      )
    RETURNING video_id`, [pattern]);
  return result.rowCount;
}

async function listSeoAutoCandidates(limit = 20, autopilotVersion = SEO_AUTOPILOT_VERSION, catalogComplete = false) {
  await init();
  const result = await pool.query(`SELECT video_id AS "videoId", status,
      CASE WHEN status = 'ready' THEN 0
        WHEN jsonb_typeof(package->'missingEvidence') = 'array'
          THEN jsonb_array_length(package->'missingEvidence')
        ELSE 2147483647 END AS "missingEvidenceCount",
      generated_at AS "generatedAt",
      source->>'publishedAt' AS "publishedAt",
      CASE WHEN source->>'viewCount' ~ '^[0-9]+$'
        THEN source->>'viewCount' ELSE NULL END AS "viewCount"
    FROM amaana_seo_packages
    WHERE status IN ('ready', 'needs_review')
      AND source->>'privacyStatus' = 'public'
      AND generated_at IS NOT NULL
      AND NOT COALESCE((auto_result->>'packageGeneratedAt')::timestamptz = generated_at
        AND (auto_result->>'liveRetryAfter')::timestamptz > NOW(), false)
      AND (auto_result IS NULL
        OR auto_result->>'autopilotVersion' IS DISTINCT FROM $1
        OR (auto_result->>'packageGeneratedAt')::timestamptz IS DISTINCT FROM generated_at
        OR (auto_result->>'state' = 'retry' AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '1 hour')
        OR ($2::boolean AND auto_result->>'state' = 'skipped'
          AND COALESCE(auto_result->>'reason', '') ~* 'metadata catalog is incomplete')
        OR (auto_result->>'state' = 'skipped'
          AND COALESCE(auto_result->>'reason', '') ~* '(closely matches existing channel metadata|metadata catalog is incomplete)'
          AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '24 hours')
        OR auto_result->>'reason' = 'Video analysis or owner supplied video context is required for automatic publishing'
        OR ((auto_result->>'packageGeneratedAt')::timestamptz = generated_at
          AND auto_result->>'thumbnailState' IS NULL)
        OR (auto_result->>'thumbnailState' = 'retry' AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '1 hour'))
    ORDER BY generated_at ASC NULLS LAST, video_id ASC`, [autopilotVersion, catalogComplete === true]);
  return prioritizeSeoAutoCandidates(result.rows, limit);
}

async function seoUpdatesToday() {
  await init();
  const result = await pool.query(`SELECT COUNT(*)::integer AS count FROM amaana_seo_packages
    WHERE (applied->>'at')::timestamptz >= date_trunc('day', NOW() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles'
      OR (auto_result->>'thumbnailAt')::timestamptz >= date_trunc('day', NOW() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles'`);
  return result.rows[0].count;
}

async function listSeoNeedsAnalysis(limit = 20) {
  await init();
  const requestedLimit = Number(limit);
  const safeLimit = Number.isSafeInteger(requestedLimit)
    ? Math.max(1, Math.min(50, requestedLimit)) : 20;
  const result = await pool.query(`SELECT p.video_id AS "videoId", p.source, p.context, p.generated_at::text AS "generatedAt"
    FROM amaana_seo_packages p
    LEFT JOIN amaana_video_analysis a ON a.video_id = p.video_id
    LEFT JOIN amaana_video_analysis_failures f ON f.video_id = p.video_id
    WHERE p.status IN ('ready', 'needs_review')
      AND p.source->>'privacyStatus' = 'public'
      AND (a.video_id IS NULL OR a.analyzed_at > p.generated_at)
      AND (f.video_id IS NULL OR f.retry_after <= NOW())
      AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(p.package->'missingEvidence') = 'array' THEN p.package->'missingEvidence' ELSE '[]'::jsonb END
      ) AS warnings(warning) WHERE warning ILIKE '%Script or key takeaways needed%')
      AND COALESCE(p.context->>'takeaways', '') = ''
      AND p.generated_at < NOW() - INTERVAL '6 hours'
    ORDER BY CASE WHEN p.source->>'viewCount' ~ '^[0-9]+$' THEN 0 ELSE 1 END,
      CASE WHEN p.source->>'viewCount' ~ '^[0-9]+$'
        THEN (p.source->>'viewCount')::numeric END ASC NULLS LAST,
      p.generated_at ASC LIMIT $1`, [safeLimit]);
  return result.rows;
}

async function nextSeoNeedsAnalysis() {
  const candidates = await listSeoNeedsAnalysis(1);
  return candidates[0] || null;
}

module.exports = {
  pool,
  databaseConnectionString,
  init,
  ping,
  saveTokens,
  getTokens,
  saveMonetizationInventory,
  getMonetizationInventory,
  saveTwitchTokens,
  getTwitchTokens,
  saveTikTokTokens,
  getTikTokTokens,
  saveTwitchHighlightDiscoveryState,
  getTwitchHighlightDiscoveryState,
  getTwitchVodDiscoveryState,
  saveTwitchVodDiscoveryState,
  getTwitchStreamMetadataState,
  saveTwitchStreamMetadataState,
  saveCollectiveRoleBacklog,
  getJapaneseLocalizationAutopilotState,
  saveJapaneseLocalizationAutopilotState,
  listDrafts,
  getDraft,
  addDraft,
  updateDraft,
  claimYoutubeUpload,
  excludeDrafts,
  excludeTestVodGroup,
  claimDraftForPublication,
  finishDraftPublicationClaim,
  claimTikTokDelivery,
  saveSeoSyncState,
  saveCreatorTagSyncState,
  getSeoSyncState,
  getYoutubeDataApiQuotaBlock,
  saveYoutubeDataApiQuotaBlock,
  getSeoMarketSnapshot,
  saveSeoMarketSnapshot,
  getSeoMarketBudget,
  saveSeoMarketBudget,
  getVidIQMarketSnapshot,
  saveVidIQMarketSnapshot,
  getVidIQResearchBudget,
  reserveVidIQResearchSlot,
  playlistAutoBudget,
  reservePlaylistAutoSlot,
  upsertSeoVideo,
  getSeoVideo,
  listSeoVideos,
  countPublicSeoVideos,
  listPublicSeoMetadata,
  listYoutubeSearchCandidates,
  saveYoutubeSearchSnapshots,
  saveGoogleSearchSnapshots,
  listSeoChannelCandidates,
  listSeoNeedsPlaylist,
  listRecognizedGamePlaylistCandidates,
  listPublicGta6Candidates,
  markSeoPlaylistResult,
  resetSeoPlaylistResults,
  requeueSeoPlaylistResults,
  requeueRecognizedGamePlaylistResults,
  requeueSeoPlaylistAuthorizationFailures,
  getVideoAnalysis,
  saveVideoAnalysis,
  getVideoAnalysisFailure,
  stageSeoEvidenceRefresh,
  markVideoAnalysisFailure,
  seoCounts,
  seoQueueEligibility,
  listLocalSeoPreflightCandidates,
  offlineYoutubeProgress,
  listOfflineRecoveryCandidates,
  saveOfflineRecovery,
  saveOfflineRecoveryBatch,
  listRecentPublicReview,
  saveRecentPublicReview,
  recentPublicReviewProgress,
  offlineHeldReasons,
  offlineChannelCoverage,
  millionViewCampaignCoverage,
  auditAmbiguousUploadCandidates,
  vidiqTrendCoverage,
  offlineViralBenchmark,
  getOfflineSeoHint,
  nextGemmaCandidate,
  claimGemmaCandidate,
  finishGemmaCandidate,
  listOfflineYoutubeCandidates,
  saveOfflineYoutubePreparation,
  saveOfflinePublicBatch,
  saveLocalSeoPreflight,
  requeueLegacySeoTagFailures,
  updateSeoContext,
  listLocalDescriptionCandidates,
  stageLocalDescriptionPackage,
  claimSeoVideo,
  recoverStaleSeoClaims,
  finishSeoVideo,
  markSeoApplied,
  listSeoReadbackCandidates,
  saveSeoReadback,
  seoReadbackCoverage,
  markSeoAutoResult,
  requeueSeoAuthorizationFailures,
  listSeoAutoCandidates,
  seoUpdatesToday,
  listSeoNeedsAnalysis,
  nextSeoNeedsAnalysis
};
