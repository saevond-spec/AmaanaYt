const crypto = require('crypto');
const { hasProtectedPublication, isPlaceholderTestTitle } = require('./gameplay-intake-guard');
const { Pool } = require('pg');
const { prioritizeSeoAutoCandidates } = require('./seo-priority');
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

function init() {
  if (!initialized) {
    initialized = pool.query(`
      CREATE TABLE IF NOT EXISTS amaana_state (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
  }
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

async function claimYoutubeUpload(id, intentId, createdAt = new Date().toISOString()) {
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
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [JSON.stringify(value)]);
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

async function requeueSeoPlaylistResults(videoIds = []) {
  await init();
  if (!Array.isArray(videoIds)) throw new Error('Video IDs must be an array');
  const ids = [...new Set(videoIds.filter((videoId) => /^[A-Za-z0-9_-]{11}$/.test(String(videoId || ''))))];
  if (ids.length > 5000) throw new Error('Playlist coverage repair is limited to 5,000 videos per request');
  if (!ids.length) return 0;
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET playlist_result = NULL, updated_at = NOW()
    WHERE video_id = ANY($1::text[])
      AND source->>'privacyStatus' IN ('public', 'private', 'unlisted')
      AND playlist_result->>'state' IN ('added', 'already_added', 'fallback_added', 'fallback_already_added')`, [ids]);
  return result.rowCount;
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
async function listOfflineYoutubeCandidates(channelId, version, limit=50) {
  await init();
  const bounded=Math.max(1,Math.min(100,Number.isSafeInteger(limit)?limit:50));
  const r=await pool.query(
    `SELECT p.video_id AS "videoId", p.source,p.context,${localPreflightFingerprint} AS fingerprint
      FROM amaana_seo_packages p
      LEFT JOIN amaana_seo_local_preflight a ON a.video_id=p.video_id
      LEFT JOIN amaana_offline_youtube_receipts r ON r.video_id=p.video_id
      WHERE p.source->>'channelId'=$1 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND r.video_id IS NULL
        AND (a.fingerprint IS DISTINCT FROM ${localPreflightFingerprint} OR a.version IS DISTINCT FROM $2)
      ORDER BY CASE WHEN p.source->>'viewCount' ~ '^[0-9]+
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
async function recoverStaleSeoClaims() {
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET status = 'retry', claim_token = NULL, claimed_at = NULL,
      next_attempt_at = NOW() + INTERVAL '1 hour',
      error = 'Previous processing lease expired; retry scheduled', updated_at = NOW()
    WHERE status = 'generating'
      AND COALESCE(claimed_at, last_attempt_at, updated_at, created_at) < NOW() - INTERVAL '20 minutes'`);
  return result.rowCount;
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
      ORDER BY CASE WHEN (source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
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

async function listSeoAutoCandidates(limit = 20, autopilotVersion = SEO_AUTOPILOT_VERSION) {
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
        OR (auto_result->>'state' = 'skipped'
          AND COALESCE(auto_result->>'reason', '') ~* '(closely matches existing channel metadata|metadata catalog is incomplete)'
          AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '24 hours')
        OR auto_result->>'reason' = 'Video analysis or owner supplied video context is required for automatic publishing'
        OR ((auto_result->>'packageGeneratedAt')::timestamptz = generated_at
          AND auto_result->>'thumbnailState' IS NULL)
        OR (auto_result->>'thumbnailState' = 'retry' AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '1 hour'))
    ORDER BY generated_at ASC NULLS LAST, video_id ASC`, [autopilotVersion]);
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
  listPublicGta6Candidates,
  markSeoPlaylistResult,
  resetSeoPlaylistResults,
  requeueSeoPlaylistResults,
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
  listOfflineYoutubeCandidates,
  saveOfflineYoutubePreparation,
  saveLocalSeoPreflight,
  requeueLegacySeoTagFailures,
  updateSeoContext,
  claimSeoVideo,
  recoverStaleSeoClaims,
  finishSeoVideo,
  markSeoApplied,
  markSeoAutoResult,
  requeueSeoAuthorizationFailures,
  listSeoAutoCandidates,
  seoUpdatesToday,
  listSeoNeedsAnalysis,
  nextSeoNeedsAnalysis
};
 THEN 0 ELSE 1 END,
        CASE WHEN p.source->>'viewCount' ~ '^[0-9]+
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
async function recoverStaleSeoClaims() {
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET status = 'retry', claim_token = NULL, claimed_at = NULL,
      next_attempt_at = NOW() + INTERVAL '1 hour',
      error = 'Previous processing lease expired; retry scheduled', updated_at = NOW()
    WHERE status = 'generating'
      AND COALESCE(claimed_at, last_attempt_at, updated_at, created_at) < NOW() - INTERVAL '20 minutes'`);
  return result.rowCount;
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
      ORDER BY CASE WHEN (source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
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

async function listSeoAutoCandidates(limit = 20, autopilotVersion = SEO_AUTOPILOT_VERSION) {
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
        OR (auto_result->>'state' = 'skipped'
          AND COALESCE(auto_result->>'reason', '') ~* '(closely matches existing channel metadata|metadata catalog is incomplete)'
          AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '24 hours')
        OR auto_result->>'reason' = 'Video analysis or owner supplied video context is required for automatic publishing'
        OR ((auto_result->>'packageGeneratedAt')::timestamptz = generated_at
          AND auto_result->>'thumbnailState' IS NULL)
        OR (auto_result->>'thumbnailState' = 'retry' AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '1 hour'))
    ORDER BY generated_at ASC NULLS LAST, video_id ASC`, [autopilotVersion]);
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
  listPublicGta6Candidates,
  markSeoPlaylistResult,
  resetSeoPlaylistResults,
  requeueSeoPlaylistResults,
  requeueSeoPlaylistAuthorizationFailures,
  getVideoAnalysis,
  saveVideoAnalysis,
  getVideoAnalysisFailure,
  stageSeoEvidenceRefresh,
  markVideoAnalysisFailure,
  seoCounts,
  seoQueueEligibility,
  listLocalSeoPreflightCandidates,
  saveLocalSeoPreflight,
  requeueLegacySeoTagFailures,
  updateSeoContext,
  claimSeoVideo,
  recoverStaleSeoClaims,
  finishSeoVideo,
  markSeoApplied,
  markSeoAutoResult,
  requeueSeoAuthorizationFailures,
  listSeoAutoCandidates,
  seoUpdatesToday,
  listSeoNeedsAnalysis,
  nextSeoNeedsAnalysis
};
 THEN (p.source->>'viewCount')::numeric END ASC NULLS LAST,
        p.created_at ASC,p.video_id ASC LIMIT $3`,[channelId,version,bounded]);
  return r.rows;
}
async function saveOfflineYoutubePreparation(candidate,result,channelId) {
  await init();
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('amaana-offline-youtube-v1:' || $1,0))",[channelId]);
    const count=await client.query('SELECT COUNT(*)::integer AS n FROM amaana_offline_youtube_receipts WHERE channel_id=$1',[channelId]);
    if(count.rows[0].n>=1000){await client.query('COMMIT');return false;}
    const prior=await client.query('SELECT 1 FROM amaana_offline_youtube_receipts WHERE video_id=$1',[candidate.videoId]);
    if(prior.rowCount){await client.query('COMMIT');return false;}
    const saved=await client.query(
      `INSERT INTO amaana_seo_local_preflight (video_id,fingerprint,version,result)
      SELECT p.video_id,$2,$3,$4::jsonb FROM amaana_seo_packages p
      WHERE p.video_id=$1 AND p.source->>'channelId'=$5 AND p.source->>'privacyStatus'='public'
        AND p.status IN ('queued','retry') AND ${localPreflightFingerprint}=$2
      ON CONFLICT (video_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,version=EXCLUDED.version,
        result=EXCLUDED.result,checked_at=NOW()
      WHERE amaana_seo_local_preflight.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint
         OR amaana_seo_local_preflight.version IS DISTINCT FROM EXCLUDED.version`,[candidate.videoId,candidate.fingerprint,result.version,JSON.stringify(result),channelId]);
    if(saved.rowCount!==1){await client.query('COMMIT');return false;}
    const outcome=['draft_ready','no_change'].includes(result.localDraft?.state)?result.localDraft.state:'held';
    await client.query('INSERT INTO amaana_offline_youtube_receipts(video_id,channel_id,fingerprint,outcome) VALUES($1,$2,$3,$4)',[candidate.videoId,channelId,candidate.fingerprint,outcome]);
    await client.query('COMMIT');return true;
  } catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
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
async function recoverStaleSeoClaims() {
  await init();
  const result = await pool.query(`UPDATE amaana_seo_packages
    SET status = 'retry', claim_token = NULL, claimed_at = NULL,
      next_attempt_at = NOW() + INTERVAL '1 hour',
      error = 'Previous processing lease expired; retry scheduled', updated_at = NOW()
    WHERE status = 'generating'
      AND COALESCE(claimed_at, last_attempt_at, updated_at, created_at) < NOW() - INTERVAL '20 minutes'`);
  return result.rowCount;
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
      ORDER BY CASE WHEN (source->>'publishedAt')::timestamptz >= NOW() - INTERVAL '14 days'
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

async function listSeoAutoCandidates(limit = 20, autopilotVersion = SEO_AUTOPILOT_VERSION) {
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
        OR (auto_result->>'state' = 'skipped'
          AND COALESCE(auto_result->>'reason', '') ~* '(closely matches existing channel metadata|metadata catalog is incomplete)'
          AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '24 hours')
        OR auto_result->>'reason' = 'Video analysis or owner supplied video context is required for automatic publishing'
        OR ((auto_result->>'packageGeneratedAt')::timestamptz = generated_at
          AND auto_result->>'thumbnailState' IS NULL)
        OR (auto_result->>'thumbnailState' = 'retry' AND (auto_result->>'at')::timestamptz < NOW() - INTERVAL '1 hour'))
    ORDER BY generated_at ASC NULLS LAST, video_id ASC`, [autopilotVersion]);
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
  listPublicGta6Candidates,
  markSeoPlaylistResult,
  resetSeoPlaylistResults,
  requeueSeoPlaylistResults,
  requeueSeoPlaylistAuthorizationFailures,
  getVideoAnalysis,
  saveVideoAnalysis,
  getVideoAnalysisFailure,
  stageSeoEvidenceRefresh,
  markVideoAnalysisFailure,
  seoCounts,
  seoQueueEligibility,
  listLocalSeoPreflightCandidates,
  saveLocalSeoPreflight,
  requeueLegacySeoTagFailures,
  updateSeoContext,
  claimSeoVideo,
  recoverStaleSeoClaims,
  finishSeoVideo,
  markSeoApplied,
  markSeoAutoResult,
  requeueSeoAuthorizationFailures,
  listSeoAutoCandidates,
  seoUpdatesToday,
  listSeoNeedsAnalysis,
  nextSeoNeedsAnalysis
};
