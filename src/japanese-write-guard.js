'use strict';

// A catalog ETag can include volatile statistics. Compare translation inputs
// against the owner read and still require If-Match on the actual write.
function canLocalize(expected, current, source) {
  if (!expected?.id || expected.id !== current?.id || !expected.etag || !current.etag) return false;
  if (!source) return expected.etag === current.etag; // manual editor
  const live = current.snippet || current;
  const input = source.snippet || source;
  if (source.id !== current.id || source.etag !== expected.etag ||
      !input.title || input.title !== live.title ||
      (input.description ?? '') !== (live.description ?? '') ||
      (input.defaultLanguage || '') !== (live.defaultLanguage || '')) return false;
  if (current.snippet && (!input.channelId || live.channelId !== input.channelId)) return false;
  return !Object.hasOwn(current.localizations || {}, 'ja') &&
    !Object.hasOwn(source.localizations || {}, 'ja');
}
module.exports = { canLocalize };
