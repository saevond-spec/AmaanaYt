'use strict';
const { youtubeTagCharacters } = require('./channel-tags');
const { descriptionChapters } = require('./seo-package');

const LOCAL_PREFLIGHT_VERSION = 2;
const STOP = new Set('a an and are as at be by for from in is it of on or that the this to was with you your video gameplay gaming channel live stream full watch subscribe follow like share welcome thanks thank official part episode match clips clip'.split(' '));
function words(value) {
  return String(value || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}
function substantiveLines(value) {
  return String(value || '').split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !/https?:\/\/|www\.|(?:^|\s)@[A-Za-z0-9_]|#\p{L}|^\d{1,2}:\d{2}|subscribe|follow me|affiliate|sponsor|donat|copyright|discord|social media|all rights reserved|ignore (?:all |previous |prior )?instructions|system prompt|as an ai/iu.test(line));
}
function localMetadataPreflight(source = {}, context = {}) {
  const title = String(source.title || '').trim();
  const description = String(source.description || '');
  const prose = substantiveLines(description).join(' ');
  const notes = substantiveLines(context.takeaways).join(' ');
  const text = [prose, notes].filter(Boolean).join(' ');
  const titleTerms = [...new Set(words(title).filter(w => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)))];
  const contentWords = words(text);
  const contentTerms = new Set(contentWords.filter(w => w.length >= 3 && !STOP.has(w)));
  const overlap = titleTerms.filter(w => contentTerms.has(w));
  const strongText = titleTerms.length >= 2 && overlap.length >= 2 &&
    text.length >= 240 && contentWords.length >= 40 && contentTerms.size >= 25 &&
    contentTerms.size / Math.max(1, contentWords.length) >= .3 &&
    !/\[(?:add|insert|replace|your|tbd|todo)[^\]]*\]/i.test(text);
  // Require meaningful explicit owner notes to skip footage, rather than treating a
  // lengthy description as independent proof of events in the video.
  const ownerWords = words(notes);
  const ownerTerms = new Set(ownerWords.filter(w => w.length >= 3 && !STOP.has(w)));
  const ownerEvidence = notes.length >= 160 && ownerWords.length >= 25 && ownerTerms.size >= 15 &&
    titleTerms.filter(w => ownerTerms.has(w)).length >= 2 &&
    !/\[(?:add|insert|replace|your|tbd|todo)[^\]]*\]/i.test(notes);
  const tags = Array.isArray(source.tags) ? source.tags : [];
  const warnings = [];
  if (title.length > 70) warnings.push('long_title');
  if (prose.length < 100) warnings.push('limited_description');
  if (!tags.length) warnings.push('no_existing_tags');
  if (youtubeTagCharacters(tags) > 500) warnings.push('tag_limit');
  if (source.durationSeconds >= 60 && !descriptionChapters(description, source.durationSeconds).length)
    warnings.push('no_valid_existing_chapter_structure');
  if (!strongText) warnings.push('footage_evidence_needed');
  return { version: LOCAL_PREFLIGHT_VERSION, lane: strongText ? 'substantial_text' : 'needs_evidence',
    skipFootage: Boolean(source.privacyStatus === 'public' && strongText && ownerEvidence),
    titleLength: title.length, substantiveCharacters: text.length, uniqueContentTerms: contentTerms.size,
    matchingTitleTerms: overlap.length, warnings, scope: 'metadata_only_not_full_seo' };
}
module.exports = { LOCAL_PREFLIGHT_VERSION, localMetadataPreflight };
