'use strict';
const {createHash} = require('node:crypto');
const {isDeepStrictEqual: same} = require('node:util');
const owner = 'UC8C-RJ78JgAYHcNzptz2r7w';
// The digest binds the target, English baseline, translations and a private nonce.
const approved = 'b07cc96c98534573180d37b673a83ef9cd987d7d56949f002cabcf94a4a58973';
const deadline = Date.parse('2026-12-31T23:59:00Z');

async function apply(client, encoded) {
  if (Date.now() >= deadline || createHash('sha256').update(encoded).digest('hex') !== approved)
    return 'unapproved_or_expired';
  const job = JSON.parse(Buffer.from(encoded, 'base64').toString());
  const keys = Object.keys(job.localizations);
  if (keys.length !== 31 || keys.includes('en')) return 'invalid_batch';
  const yt = await client();
  const channels = await yt.channels.list({mine:true,part:['id'],fields:'items(id)'});
  if (channels.data.items?.length !== 1 || channels.data.items[0].id !== owner) return 'wrong_owner';
  async function read() {
    const {data} = await yt.videos.list({id:[job.id],part:['snippet','status','localizations','contentDetails']});
    const video = data.items?.[0];
    if (video?.id !== job.id || video.snippet?.channelId !== owner || !video.etag ||
        video.status?.privacyStatus !== 'private' || video.status.publishAt ||
        video.contentDetails?.duration !== 'PT7S') return null;
    return video;
  }
  const video = await read();
  if (!video) return 'target_unavailable_or_changed';
  const s = video.snippet;
  if (s.title !== job.title || s.description !== job.description || !s.categoryId) return 'english_changed';
  const previous = video.localizations || {};
  if (keys.some(k => previous[k] && !same(previous[k],job.localizations[k]))) return 'existing_conflict';
  const merged = {...previous,...job.localizations};
  if (same(previous,merged)) return 'already_verified_31';
  const body = {id:job.id,localizations:merged};
  const part = ['localizations'];
  // YouTube requires a default language. Copy all writable snippet values if needed.
  if (!/^en(-|$)/i.test(s.defaultLanguage || '')) {
    if (s.defaultLanguage && !keys.includes(s.defaultLanguage)) return 'unexpected_source_language';
    if (previous.en) return 'english_conflict';
    part.push('snippet');
    body.snippet = {title:s.title,description:s.description,categoryId:s.categoryId,defaultLanguage:'en'};
    for (const key of ['tags','defaultAudioLanguage']) if (s[key]) body.snippet[key] = s[key];
  }
  if (Date.now() >= deadline) return 'expired';
  await yt.videos.update({part,requestBody:body},{headers:{'If-Match':video.etag},retry:false});
  const saved = await read();
  if (!saved || !same(saved.localizations,merged) ||
      saved.snippet.defaultLanguage !== (body.snippet?.defaultLanguage || s.defaultLanguage) ||
      ['title','description','categoryId','tags','defaultAudioLanguage'].some(k=>!same(s[k],saved.snippet[k])))
    return 'readback_mismatch';
  return 'verified_31';
}

async function run(client) {
  const value = process.env.AMAANA_OWNER_LOCALE_BATCH;
  if (!value) return;
  let state;
  try { state = await apply(client,value); }
  catch (err) {
    const code = Number(err.response?.status || err.code) || 0;
    const reason = err.response?.data?.error?.errors?.[0]?.reason;
    state = 'failed_' + code + (['invalidVideoMetadata','invalidDefaultLanguage','invalidLocalization','quotaExceeded','forbidden','invalidValue','invalidItem'].includes(reason) ? '_' + reason : '');
  }
  console.info(JSON.stringify({event:'owner_locale_batch',state}));
}
module.exports = {apply,run};
