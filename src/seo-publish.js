const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { descriptionChapters } = require('./seo-package');
const { createThumbnailFromImage, thumbnailHeadline, japaneseThumbnailHeadline, createJapaneseThumbnailFromImage, inspectThumbnailSource, createLumenVisionSample } = require('./video');
const { verifyThumbnailOutput, compareThumbnailReadback, fetchPublicThumbnailReadback } = require('./thumbnail-output-verification');
const { rateThumbnailBriefs } = require('./thumbnail-rating');
const { ensureCreatorTag, youtubeTagCharacters, isYouTubeAuthorizationError } = require('./channel-tags');
const { findMetadataConflicts } = require('./metadata-uniqueness');
const SEO_AUTOPILOT_VERSION = require('./seo-autopilot-version');
const { isYouTubeQuotaError, youtubeQuotaRetryAt, callYouTubeDataApi } = require('./youtube-quota');
const { activeLiveRetryAt } = require('./seo-reliability');

function problem(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function retryablePublishError(error) {
  if (isYouTubeAuthorizationError(error)) return true;
  const code = Number(error?.status || error?.response?.status || error?.code);
  if ([401, 408, 425, 429, 500, 502, 503, 504].includes(code)) return true;
  if (code !== 403) return ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'EPIPE'].includes(error?.code);
  const apiError = error?.response?.data?.error || {};
  const reasons = [apiError.status, apiError.message, ...(apiError.errors || []).map((entry) => entry.reason),
    error?.message].filter(Boolean).join(' ').toLowerCase();
  return ['quotaexceeded', 'ratelimitexceeded', 'userratelimitexceeded', 'backenderror']
    .some((reason) => reasons.includes(reason));
}

function publishErrorMessage(error) {
  const data = error?.response?.data || {};
  const rawError = data.error;
  const apiError = rawError && typeof rawError === 'object' ? rawError : {};
  const details = [
    typeof rawError === 'string' ? rawError : '',
    apiError.code, apiError.status, apiError.message, apiError.error_description,
    data.error_description,
    ...(apiError.errors || []).map((entry) => entry?.reason || '')
  ].filter(Boolean);
  return [...new Set([error?.message, ...details].filter(Boolean).map(String))]
    .join(': ').slice(0, 300);
}

function sameTags(left, right) {
  return JSON.stringify(left || []) === JSON.stringify(right || []);
}

const ALLOWED_VIDEO_PRIVACY_STATUSES = new Set(['public']);

function auditVideo(item) {
  const source = item.source || {};
  const keyword = item.package?.primaryKeyword || item.context?.primaryKeyword || '';
  const hasVerifiedChapters = source.durationSeconds >= 60 &&
    descriptionChapters(source.description, source.durationSeconds).length > 0;
  const findings = [];
  if (!source.title?.trim()) findings.push('The video has no title.');
  if (source.title?.length > 70) findings.push('The title is long; review how it appears in search.');
  if ((source.description || '').trim().length < 100) findings.push('The description gives little context about the video.');
  if (keyword && !source.title?.toLocaleLowerCase().includes(keyword.toLocaleLowerCase())) {
    findings.push('The suggested primary keyword is absent from the current title.');
  }
  if (keyword && !source.description?.toLocaleLowerCase().includes(keyword.toLocaleLowerCase())) {
    findings.push('The suggested primary keyword is absent from the current description.');
  }
  if (/\[(?:add|insert|replace|your|tbd|todo)[^\]]*\]/i.test(source.description || '')) {
    findings.push('The public description appears to contain an unfinished placeholder.');
  }
  if (source.durationSeconds >= 60 && !hasVerifiedChapters) {
    findings.push('No verified chapter markers were detected in the current description.');
  }
  const evidence = Array.isArray(item.package?.missingEvidence) ? item.package.missingEvidence : [];
  const unresolvedEvidence = evidence.filter((warning) =>
    !hasVerifiedChapters || !/verified chapter markers/i.test(String(warning)));
  if (unresolvedEvidence.length) findings.push('The SEO package has limited evidence.');
  return findings;
}

function assertVideoMatchesCatalog(video, channelId, item) {
  if (!video || video.snippet?.channelId !== channelId || item.source?.channelId !== channelId) {
    throw problem('This video is not on the connected channel', 403);
  }
  const privacyStatus = item.source?.privacyStatus;
  if (!ALLOWED_VIDEO_PRIVACY_STATUSES.has(privacyStatus)) {
    throw problem('This video has an unsupported privacy status', 403);
  }
  if (video.status?.privacyStatus !== privacyStatus) {
    throw problem('Video visibility changed since the catalog scan', 409);
  }
  const canonicalCreatorOnly = channelId === 'UC8C-RJ78JgAYHcNzptz2r7w' &&
    require('./seo-tag-drift').losslessCreatorNormalization(item.source.tags, video.snippet.tags);
  if (video.snippet.title !== item.source.title ||
      (video.snippet.description || '') !== (item.source.description || '') ||
      (!sameTags(video.snippet.tags, item.source.tags) && !canonicalCreatorOnly)) {
    throw problem('YouTube metadata changed since the package was generated', 409);
  }
  if (!video.snippet.categoryId) throw problem('YouTube did not return the video category', 409);
}

function metadataOwnerReviewReason(item) {
  const pkg = item?.package || {};
  const warnings = Array.isArray(pkg.missingEvidence) ? pkg.missingEvidence : [];
  if (warnings.some((warning) => /vidiq keyword estimates are directional|market-led metadata/i.test(String(warning)))) {
    return 'VidIQ keyword evidence requires owner review before automatic SEO edits';
  }
  if (pkg.metadataConflicts?.length || warnings.some((warning) =>
    /duplicate titles|closely matches another public video/i.test(String(warning)))) {
    return 'Generated title or description closely matches existing channel metadata; owner review is required';
  }
  if (pkg.metadataCatalogComplete === false || warnings.some((warning) =>
    /public metadata catalog is incomplete/i.test(String(warning)))) {
    return 'Public video metadata catalog is incomplete; owner review is required before automatic edits';
  }
  return null;
}

function isSelfRecoveringReviewHold(reason) {
  return /closely matches existing channel metadata|metadata catalog is incomplete/i.test(String(reason || ''));
}

function refreshedPackageEvidence(item, currentPublicMetadata, catalogComplete) {
  if (!Array.isArray(currentPublicMetadata) || !item.package) return item;
  const source = item.source || {};
  const pkg = { ...item.package };
  let missingEvidence = (Array.isArray(pkg.missingEvidence) ? pkg.missingEvidence : []).filter((warning) =>
    !/^Generated (?:title|description) closely matches another public video; owner review is required$/i.test(String(warning)) &&
    !/public metadata catalog is incomplete/i.test(String(warning)));

  if (typeof catalogComplete === 'boolean') {
    pkg.metadataCatalogComplete = catalogComplete;
    if (!catalogComplete && source.privacyStatus === 'public') {
      missingEvidence.push('Public metadata catalog is incomplete; owner review is required before automatic edits');
    }
  }

  const title = (String(source.title || '').length > 70
    ? pkg.titles?.search?.[0] || pkg.titles?.hybrid?.[0]
    : pkg.titles?.hybrid?.[0] || pkg.titles?.search?.[0] || '').trim();
  const conflicts = findMetadataConflicts({ title, description: pkg.description || '',
    videoId: item.videoId, peers: currentPublicMetadata });
  for (const kind of new Set(conflicts.map((conflict) => conflict.kind))) {
    missingEvidence.push(`Generated ${kind} closely matches another public video; owner review is required`);
  }
  pkg.metadataConflicts = conflicts;
  pkg.missingEvidence = [...new Set(missingEvidence)];
  return { ...item, package: pkg };
}

function verifiedPackageChapters(item, originalDescription) {
  const pkg = item?.package || {};
  const source = item?.source || {};
  if (!['owner', 'twitch_highlight'].includes(pkg.evidence?.chapterSource)) return [];
  if (descriptionChapters(originalDescription, source.durationSeconds).length) return [];
  const existingTimestampLines = String(originalDescription || '').split(/\r?\n/)
    .some((line) => /^\d{1,2}:\d{2}(?::\d{2})?\s*(?:[-–—|:]\s*|\s+).{2,100}$/.test(line.trim()));
  if (existingTimestampLines) return [];
  const contextMarkers = Array.isArray(item.context?.markers)
    ? item.context.markers.filter((marker) => marker?.kind === 'chapter') : [];
  if (contextMarkers.length < 3) return [];
  const lines = Array.isArray(pkg.chapters) ? pkg.chapters.filter((line) =>
    typeof line === 'string' && line.trim()) : [];
  const parsed = descriptionChapters(lines.join('\n'), source.durationSeconds);
  if (parsed.length < 3) return [];
  const ownerTimes = new Set(contextMarkers.map((marker) => Number(marker.startSeconds))
    .filter(Number.isFinite));
  return parsed.every((marker) => ownerTimes.has(marker.startSeconds)) ? lines : [];
}

function automaticVideoEdit(item) {
  const source = item.source || {};
  const pkg = item.package;
  if (!ALLOWED_VIDEO_PRIVACY_STATUSES.has(source.privacyStatus)) {
    throw problem('Only public videos can be automatically updated');
  }
  if (!pkg || !['ready', 'needs_review'].includes(item.status)) throw problem('No generated SEO package');
  const ownerReviewReason = metadataOwnerReviewReason(item);
  if (ownerReviewReason) throw problem(ownerReviewReason);
  if (pkg.localDescriptionOnly === true) {
    const edit = require('./local-description-fallback').localDescriptionEdit(source);
    if (!require('./local-seo-specialists').verifyDescriptionSwap(source,pkg,source.channelId) ||
        !edit || edit.description !== pkg.description || edit.title !== pkg.titles?.search?.[0] ||
        !sameTags(edit.tags, pkg.tags)) throw problem('Local description evidence changed; owner review is required');
    return edit;
  }
  const hasOwnerContext = Boolean(item.context?.takeaways?.trim());
  const hasVideoAnalysis = Boolean(item.analysis);
  const hasDescriptionEvidence = String(source.description || '').trim().length >= 100;
  if (!hasVideoAnalysis && !hasOwnerContext && !hasDescriptionEvidence) {
    throw problem('Video analysis, owner takeaways, or a description of at least 100 characters is required');
  }
  if (pkg.missingEvidence?.some((warning) => /script or key takeaways/i.test(warning))) {
    throw problem('The package has insufficient evidence for its claims');
  }
  const sourceTitle = String(source.title || '').trim();
  const title = (sourceTitle.length > 70
    ? pkg.titles?.search?.[0] || pkg.titles?.hybrid?.[0]
    : pkg.titles?.hybrid?.[0] || pkg.titles?.search?.[0] || '').trim();
  if (!title || title.length > 59 || /[\r\n]/.test(title)) {
    throw problem('Invalid generated title; automatic titles must be 59 characters or fewer');
  }
  const summary = [pkg.hook, ...(pkg.paragraphs || [])].filter(Boolean).join('\n\n').trim();
  const prior = item.applied;
  const original = (prior && source.description === prior.description
    ? prior.originalDescription : source.description || '').trim()
    .split(/\r?\n/)
    .filter((line) => !/^\s*\[Add verified chapters after reviewing footage\]\s*$/i.test(line))
    .join('\n').trim();
  const hashtags = (pkg.hashtags || []).join(' ');
  if (/\[(?:add|insert|replace|your|tbd|todo)[^\]]*\]/i.test(summary) || !summary) {
    throw problem('Generated copy contains unfinished placeholders');
  }
  const chapters = verifiedPackageChapters(item, original);
  // Put useful context first; keep existing links, disclosures, and timestamps verbatim.
  let description = [summary, chapters.length ? ['Chapters', ...chapters].join('\n') : '',
    original, hashtags].filter(Boolean).join('\n\n');
  // A full existing description can still receive a better title and tags.
  // Keep its text intact instead of dropping links or disclosures to make room.
  if (Buffer.byteLength(description, 'utf8') > 5000) description = original;
  if (!description || Buffer.byteLength(description, 'utf8') > 5000) {
    throw problem('Description exceeds 5,000 bytes');
  }
  const originalTags = prior && sameTags(source.tags, prior.tags) ? prior.originalTags : source.tags;
  const packageTags = ensureCreatorTag(pkg.tags || [], { maxCharacters: 450, maxTags: 8, trimOverflow: true });
  const tags = [];
  for (const tag of [...packageTags, ...(originalTags || [])]) {
    if (typeof tag !== 'string' || !tag.trim()) continue;
    const value = tag.trim();
    // The package already contains the canonical creator tag. Never append its legacy alias.
    if (/^@?saevond$/i.test(value)) {
      if (tags.some(part => /^@?saevond$/i.test(part))) continue;
    }
    if (tags.some((part) => part.toLowerCase() === value.toLowerCase())) continue;
    if (tags.length >= 30) break;
    if (youtubeTagCharacters([...tags, value]) > 450) continue;
    tags.push(value);
  }
  return { title, description, tags: ensureCreatorTag(tags, { maxCharacters: 450, maxTags: 30, trimOverflow: false }) };
}

function channelSuggestions(videos) {
  const counts = new Map();
  for (const video of videos) {
    const keyword = video.package?.primaryKeyword?.trim();
    if (!keyword || keyword.length > 60 || video.source?.privacyStatus !== 'public' ||
        !video.analysis && !video.context?.takeaways?.trim()) continue;
    const key = keyword.toLocaleLowerCase();
    const prior = counts.get(key);
    counts.set(key, { keyword, count: (prior?.count || 0) + 1 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.keyword.localeCompare(b.keyword))
    .slice(0, 12).map((entry) => entry.keyword);
}

function channelEdit(current, suggestions) {
  if (!suggestions.length) return null;
  const currentKeywords = current.keywords.trim();
  const additions = [];
  for (const phrase of suggestions) {
    if (currentKeywords.toLocaleLowerCase().includes(phrase.toLocaleLowerCase())) continue;
    const clean = phrase.replaceAll('"', '').trim();
    if (!clean) continue;
    const candidate = /\s/.test(clean) ? `"${clean}"` : clean;
    if ([currentKeywords, ...additions, candidate].filter(Boolean).join(' ').length > 500) break;
    additions.push(candidate);
  }
  const keywords = [currentKeywords, ...additions].filter(Boolean).join(' ');
  const description = current.description.trim() ||
    `${current.title} shares gaming videos featuring ${suggestions.slice(0, 3).join(', ')}.`;
  if (description.length > 1000 || (description === current.description && keywords === current.keywords)) return null;
  return { description, keywords };
}

function safeHeadline(value) {
  const words = String(value || '').trim().toUpperCase().split(/\s+/).filter(Boolean);
  return words.length >= 1 && words.length <= 4 && words.join(' ').length <= 22 &&
    words.every((word) => /^[A-Z0-9]+$/.test(word));
}

function thumbnailChoiceFor(item) {
  if (item.package?.localDescriptionOnly === true) return null;
  const source = item.source || {};
  // A localized title alone must not change the shared global thumbnail.
  // Only the owner's actual, Japanese-declared main title is eligible.
  const mainJapanese = String(source.defaultLanguage||'').toLowerCase().split('-')[0]==='ja';
  if (mainJapanese) {
    const text = japaneseThumbnailHeadline(source.title);
    if (!text) return null;
    return {headline:text,language:'ja',selection:{option:null,score:null,grade:null,
      method:'japanese_main_title_exact',reasons:['Exact source title; no translated claims or inferred events.']}};
  }
  const result = rateThumbnailBriefs(item.package?.thumbnails || [], {
    source, context: item.context, analysis: item.analysis
  });
  const selected = result.selected;
  if (selected) {
    const brief = item.package.thumbnails[selected.index];
    if (safeHeadline(brief?.overlay)) {
      return {
        headline: brief.overlay.trim().toUpperCase(),
        selection: {
          option: selected.index + 1,
          score: selected.score,
          grade: selected.grade,
          method: result.method,
          reasons: selected.reasons
        }
      };
    }
  }

  // The current overlay is ASCII-only. Never silently strip Japanese
  // characters to manufacture a fallback from a localized title.
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(String(source.title || ''))) return null;
  if (!/[A-Za-z]/.test(String(source.title || ''))) return null;
  const fromTitle = thumbnailHeadline(source.title);
  if (!safeHeadline(fromTitle) || !/[A-Z]/.test(fromTitle) || fromTitle === 'SAEVOND HIGHLIGHT') return null;
  return {
    headline: fromTitle,
    selection: {
      option: null,
      score: null,
      grade: null,
      method: 'title_fallback',
      reasons: ['No grounded thumbnail concept met the readability and selection threshold; text was derived from the existing video title.']
    }
  };
}

const YOUTUBE_THUMBNAIL_HOSTS = new Set(['i.ytimg.com', 'img.youtube.com']);
const YOUTUBE_THUMBNAIL_DIMENSIONS = {
  default: { width: 120, height: 90 },
  medium: { width: 320, height: 180 },
  high: { width: 480, height: 360 },
  standard: { width: 640, height: 480 },
  maxres: { width: 1280, height: 720 },
  fhd: { width: 1920, height: 1080 },
  qhd: { width: 2560, height: 1440 },
  uhd: { width: 3840, height: 2160 }
};

async function youtubeThumbnailImage(video, fetchImpl = fetch, {expectedVideoId=null}={}) {
  const matchesIdentity=url=>!expectedVideoId||(/^[A-Za-z0-9_-]{11}$/.test(expectedVideoId)&&['vi','vi_webp'].includes(url.pathname.split('/')[1])&&url.pathname.split('/')[2]===expectedVideoId);
  const candidates = Object.entries(video?.snippet?.thumbnails || {}).map(([variant, image]) => {
    const fallback = YOUTUBE_THUMBNAIL_DIMENSIONS[variant] || {};
    return { ...image, width: Number(image?.width) || fallback.width,
      height: Number(image?.height) || fallback.height };
  }).filter((image) => image?.url && Number(image.width) >= 480 && Number(image.height) >= 270)
    .sort((left, right) => Number(right.width) * Number(right.height) - Number(left.width) * Number(left.height));
  if (!candidates.length) throw problem('YouTube did not provide a usable thumbnail image', 422);

  let lastError = null;
  for (const image of candidates) {
    try {
      const url = new URL(image.url);
      if (url.protocol !== 'https:' || !YOUTUBE_THUMBNAIL_HOSTS.has(url.hostname)||!matchesIdentity(url)) {
        throw problem('Thumbnail URL was not served by YouTube', 400);
      }
      const response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(15000) });
      if (!response.ok) {
        lastError = Object.assign(new Error('YouTube thumbnail download returned HTTP ' + response.status), { status: response.status });
        continue;
      }
      const finalUrl = response.url ? new URL(response.url) : url;
      if (finalUrl.protocol !== 'https:' || !YOUTUBE_THUMBNAIL_HOSTS.has(finalUrl.hostname)||!matchesIdentity(finalUrl)) {
        throw problem('Thumbnail redirect left YouTube image hosting', 400);
      }
      const contentType = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!/^image\/(jpeg|png|webp)$/.test(contentType)) {
        throw problem('YouTube thumbnail did not return a supported image', 422);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length || buffer.length > 10 * 1024 * 1024) {
        throw problem('YouTube thumbnail image is empty or oversized', 413);
      }
      const extension = contentType === 'image/png' ? '.png' :
        contentType === 'image/webp' ? '.webp' : '.jpg';
      return { buffer, extension, width: Number(image.width), height: Number(image.height) };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || problem('YouTube thumbnail image could not be downloaded', 502);
}

async function uploadSeoThumbnail(videoId, video, item, { store, youtube, fetchImpl, renderThumbnail, selection }) {
  const choice = selection || thumbnailChoiceFor(item);
  const headline = choice?.headline;
  if (!headline) return { state: 'skipped', reason: 'No supported, evidence-grounded thumbnail text is available' };
  if (typeof youtube.setThumbnail !== 'function') {
    return { state: 'skipped', reason: 'YouTube thumbnail upload is unavailable' };
  }
  if(choice.language==='ja' &&
    (String(video?.snippet?.defaultLanguage||'').toLowerCase().split('-')[0]!=='ja'||
      japaneseThumbnailHeadline(video?.snippet?.title)!==headline||
      video?.snippet?.channelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||video?.status?.privacyStatus!=='public'||
      typeof store?.claimThumbnailIntent!=='function'||typeof store?.finishThumbnailIntent!=='function')){
    return {state:'skipped',reason:'Japanese thumbnail requires matching owned public Japanese main title and durable write receipt'};
  }
  const strictSource=video?.snippet?.channelId==='UC8C-RJ78JgAYHcNzptz2r7w';
  // Resolve inexpensive eligibility and shared budget first. A positive
  // preflight is advisory; the actual model claim remains transactional.
  const creative=strictSource&&video.status?.privacyStatus==='public'
    ?require('./thumbnail-creative-styles').creativePlan(item.source,videoId):null;
  if(strictSource){
    const hold=reason=>({state:'skipped',reason:'Creative thumbnail held: '+reason,selection:choice.selection});
    if(!creative||video.snippet?.title!==item.source?.title||Number(item.source?.viewCount)<1000)
      return hold('bounded finished-image review not eligible');
    if(process.env.AMAANA_GEMMA_WORKERS!=='true')return hold('finished-image review disabled');
    if(typeof store?.lumenRenderAdmission!=='function')return hold('review_budget_unavailable');
    let admission;
    try{admission=await store.lumenRenderAdmission({videoId,title:item.source.title},video.snippet.channelId);}
    catch{return hold('review_budget_unavailable');}
    if(admission!=='render_eligible')return hold(['review_already_claimed','review_budget_deferred','review_unavailable'].includes(admission)?admission:'review_budget_unavailable');
  }
  const image = await youtubeThumbnailImage(video, fetchImpl, {expectedVideoId:strictSource?videoId:null});
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'amaana-seo-thumbnail-'));
  const inputPath = path.join(directory, 'source' + image.extension);
  const outputPath = path.join(directory, 'thumbnail.jpg');
  try {
    await fs.writeFile(inputPath, image.buffer);
    const sourceQuality=strictSource?await inspectThumbnailSource(inputPath):null;
    let gemmaState=null;
    let japaneseQuality=null,candidateReceipt=null;
    // Existing low-volume free-model budget only. Do not replace a real
    // channel thumbnail with a text heuristic or unreviewed color filter.
    if(strictSource){
      const result=await require('./lumen-creative-candidates').renderCreativeCandidates({
        plan:creative,headline,language:choice.language,sourceQuality,inputPath,outputPath,
        renderThumbnail,renderJapanese:createJapaneseThumbnailFromImage,
        screenSample:require('./video').thumbnailReadbackSample,
        reviewCandidates:(candidates,files)=>require('./lumen-gemma-advisor').reviewRenderedCandidates({
          store,source:item.source,videoId,plan:creative,signal:sourceQuality,candidates,
          makeImageSample:index=>createLumenVisionSample(index<0?inputPath:files[index],path.join(directory,'review-'+index+'.jpg'))
        })});
      candidateReceipt=result.receipt;
      gemmaState=candidateReceipt.reviewState;
      if(!result.approved){
        return {state:'skipped',reason:'Creative thumbnail held: '+gemmaState,selection:choice.selection,
          quality:{creativeCandidates:candidateReceipt,publicationVerified:false,visualQuality:'unverified'}};
      }
      japaneseQuality=choice.language==='ja'?result.selectedQuality:null;
    }else if(choice.language==='ja'){
      japaneseQuality=await createJapaneseThumbnailFromImage(inputPath,outputPath,{headline,
        ...(creative?{styleId:creative.selected}:{}),...(sourceQuality?.composition?{placement:sourceQuality.composition.placement}:{})});
    }else{
      await renderThumbnail(inputPath,outputPath,{headline,sourceWidth:image.width,sourceHeight:image.height,
        ...(creative?{styleId:creative.selected}:{}),...(sourceQuality?.composition?{placement:sourceQuality.composition.placement}:{})});
    }
    const output = await fs.readFile(outputPath);
    const quality = {...verifyThumbnailOutput(output),...(japaneseQuality?{language:'ja',decoded:japaneseQuality.decoded===true,renderer:japaneseQuality.renderer,lightPixels:japaneseQuality.lightPixels}:{})};
    if(sourceQuality){
      if(quality.width<1280||quality.height<720||quality.width>sourceQuality.width||quality.height>sourceQuality.height)
        throw Error('Thumbnail output does not preserve decoded HD source bounds');
      quality.sourceQuality=sourceQuality;
      if(creative)quality.creativePlan=creative;
      if(candidateReceipt)quality.creativeCandidates=candidateReceipt;
      if(gemmaState)quality.gemmaAdvisoryState=gemmaState;
    }
    if(choice.language==='ja'&&(!quality.decoded||!Number.isSafeInteger(quality.lightPixels)||quality.lightPixels<100))
      throw Error('Japanese thumbnail render validation failed');
    let intent=null;
    if(typeof store?.claimThumbnailIntent==='function'){
      intent=await store.claimThumbnailIntent(video.snippet?.channelId,videoId,quality);
      if(!intent)return {state:'skipped',reason:'Existing thumbnail write or reconciliation hold prevents duplicate editing'};
    }
    try{
      await callYouTubeDataApi(store,()=>youtube.setThumbnail(videoId, outputPath));
    }catch(error){
      if(intent){
        const status=Number(error?.response?.status||error?.status);
        // An explicit rate-limit rejection can retry; ambiguous outcomes never do.
        await store.finishThumbnailIntent(intent,(status===429||error?.code==='YOUTUBE_DATA_API_QUOTA_PAUSED')?'rejected':'uncertain').catch(()=>{});
      }
      throw error;
    }
    if(intent&&!await store.finishThumbnailIntent(intent,'accepted')){
      return {state:'skipped',reason:'Thumbnail upload accepted but durable receipt requires reconciliation',quality};
    }
    if(strictSource){
      // An accepted upload remains accepted even if CDN propagation is delayed.
      // Readback never issues a second upload or a YouTube Data API request.
      try{
        const sample=require('./video').thumbnailReadbackSample;
        const observed=path.join(directory,'public-readback.jpg');
        await fs.writeFile(observed,await fetchPublicThumbnailReadback(videoId,{fetchImpl}));
        const receipt=compareThumbnailReadback(await sample(inputPath),await sample(outputPath),await sample(observed));
        quality.publicReadback={...receipt,checkedAt:new Date().toISOString()};
        quality.publicationVerified=receipt.publicationVerified;
      }catch{
        quality.publicReadback={state:'public_cdn_unavailable',publicationVerified:false,checkedAt:new Date().toISOString()};
      }
    }
    return { state: 'applied', headline, selection: choice.selection, quality };
  } finally {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

function createSeoPublisher({ store, youtube, logger = console, fetchImpl = fetch,
  renderThumbnail = createThumbnailFromImage }) {
  const configuredLimit = Number(process.env.SEO_AUTO_DAILY_LIMIT);
  const dailyLimit = Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : 15;
  const legacyContextBlock = 'Video analysis or owner supplied video context is required for automatic publishing';

  async function recordResult(videoId, generation, metadata, thumbnail, prior = {}, liveRetryAfter = null) {
    const at = new Date().toISOString();
    const result = {
      ...(metadata || { state: 'skipped', reason: 'Metadata update was not eligible' }),
      at,
      packageGeneratedAt: generation,
      autopilotVersion: SEO_AUTOPILOT_VERSION
    };
    if (liveRetryAfter) result.liveRetryAfter = liveRetryAfter;
    if (thumbnail) {
      result.thumbnailState = thumbnail.state;
      if (thumbnail.reason) result.thumbnailReason = thumbnail.reason;
      if (thumbnail.headline) result.thumbnailHeadline = thumbnail.headline;
      if (thumbnail.selection) result.thumbnailSelection = thumbnail.selection;
      if (thumbnail.quality) result.thumbnailQuality = thumbnail.quality;
      else if (prior.thumbnailQuality) result.thumbnailQuality = prior.thumbnailQuality;
      if (thumbnail.state === 'applied') result.thumbnailAt = at;
      else if (prior.thumbnailAt) result.thumbnailAt = prior.thumbnailAt;
    } else if (prior.thumbnailState) {
      result.thumbnailState = prior.thumbnailState;
      if (prior.thumbnailReason) result.thumbnailReason = prior.thumbnailReason;
      if (prior.thumbnailHeadline) result.thumbnailHeadline = prior.thumbnailHeadline;
      if (prior.thumbnailSelection) result.thumbnailSelection = prior.thumbnailSelection;
      if (prior.thumbnailQuality) result.thumbnailQuality = prior.thumbnailQuality;
      if (prior.thumbnailAt) result.thumbnailAt = prior.thumbnailAt;
    }
    await store.markSeoAutoResult(videoId, result);
    return result;
  }

  async function recordFailure(videoId, generation, metadata, thumbnail, prior, error) {
    const result = await recordResult(videoId, generation, metadata, thumbnail, prior, activeLiveRetryAt(error));
    if (error?.code === 'AMAANA_LOCAL_QUOTA_RESERVE') {
      return { ...result, deferred: true, localQuotaDeferred: true,
        localQuotaRetryAt: Number.isFinite(error.localQuotaRetryAt) ? error.localQuotaRetryAt : null };
    }
    return isYouTubeQuotaError(error)
      ? { ...result, quotaBlocked: true, quotaRetryAt: youtubeQuotaRetryAt(error) }
      : result;
  }

  async function publishVideo(videoId, currentPublicMetadata = null, { catalogComplete } = {}) {
    let item = await store.getSeoVideo(videoId);
    if (!item || !item.package) return;
    item = refreshedPackageEvidence(item, currentPublicMetadata, catalogComplete);
    const privacyStatus = item.source?.privacyStatus;
    if (!ALLOWED_VIDEO_PRIVACY_STATUSES.has(privacyStatus)) return;

    const generation = new Date(item.generatedAt).toISOString();
    const prior = item.autoResult || {};
    const sameGeneration = prior.packageGeneratedAt === generation;
    if (sameGeneration && Date.parse(prior.liveRetryAfter || '') > Date.now()) return prior;
    const legacyContextSkip = sameGeneration && prior.state === 'skipped' && prior.reason === legacyContextBlock;
    const recoverableReviewHold = sameGeneration && prior.state === 'skipped' &&
      isSelfRecoveringReviewHold(prior.reason);
    const metadataDone = sameGeneration && prior.autopilotVersion === SEO_AUTOPILOT_VERSION &&
      prior.state !== 'retry' && !legacyContextSkip && !recoverableReviewHold;
    const deferredCreativeReview = prior.thumbnailState==='skipped' &&
      /^Creative thumbnail held: review_(budget_deferred|budget_unavailable|budget_or_claim_blocked)$/.test(String(prior.thumbnailReason||'')) &&
      Date.parse(prior.at||'')<=Date.now()-86400000;
    const thumbnailDone = sameGeneration && ['applied', 'skipped'].includes(prior.thumbnailState) &&
      !deferredCreativeReview &&
      !(recoverableReviewHold && /all automatic seo edits are blocked while metadata is in owner review/i
        .test(String(prior.thumbnailReason || '')));
    if (metadataDone && thumbnailDone) return prior;

    const ownerReviewReason = metadataOwnerReviewReason(item);
    if (ownerReviewReason) {
      return recordResult(videoId, generation,
        { state: 'skipped', reason: ownerReviewReason },
        { state: 'skipped', reason: 'All automatic SEO edits are blocked while metadata is in owner review' },
        prior);
    }

    let metadata = metadataDone ? { state: prior.state, reason: prior.reason } : null;
    let quotaFailure = null;
    let edit = null;
    if (!metadataDone) {
      try {
        edit = automaticVideoEdit(item);
        // On the designated creator channel, do not consume video-update quota
        // for tags or cosmetic whitespace alone. Keep thumbnail work independent.
        const normalizedText=value=>String(value||'').replace(/\s+/gu,' ').trim();
        if(item.source?.channelId==='UC8C-RJ78JgAYHcNzptz2r7w'&&
          normalizedText(edit.title)===normalizedText(item.source.title)&&
          normalizedText(edit.description)===normalizedText(item.source.description)){
          edit=null;
          metadata={state:'skipped',reason:'No substantive title or description change; tag-only cleanup does not qualify'};
        }
      } catch (error) {
        metadata = { state: 'skipped', reason: publishErrorMessage(error) };
      }
    }

    let thumbnail = thumbnailDone
      ? { state: prior.thumbnailState, reason: prior.thumbnailReason, headline: prior.thumbnailHeadline,
        selection: prior.thumbnailSelection, quality: prior.thumbnailQuality }
      : null;
    let selectedThumbnail = null;
    let headline = null;
    if (!thumbnailDone) {
      selectedThumbnail = thumbnailChoiceFor(item);
      headline = selectedThumbnail?.headline || null;
      if (!headline) thumbnail = { state: 'skipped',
        reason: 'No supported, evidence-grounded thumbnail text is available' };
      else if (typeof youtube.setThumbnail !== 'function') thumbnail = { state: 'skipped',
        reason: 'YouTube thumbnail upload is unavailable', selection: selectedThumbnail.selection };
    }
    const metadataWritePending = Boolean(edit);
    const thumbnailWritePending = Boolean(headline && !thumbnailDone);
    if (!metadataWritePending && !thumbnailWritePending) {
      return recordResult(videoId, generation, metadata, thumbnail, prior);
    }

    // Budget preflight is read-only and precedes every live API request.
    // Retain the existing recheck immediately before writing.
    if (typeof store.seoUpdatesToday === 'function' && await store.seoUpdatesToday() >= dailyLimit) {
      logger.info?.('SEO update budget reached; remaining candidates will wait until the Pacific quota day resets');
      return { state: 'deferred', reason: 'Daily automatic metadata and thumbnail update budget reached', deferred: true };
    }

    let channel;
    let video;
    try {
      const values = await Promise.all([callYouTubeDataApi(store,()=>youtube.ownedChannel()), store.getSeoSyncState(), callYouTubeDataApi(store,()=>youtube.getVideo(videoId))]);
      channel = values[0];
      const state = values[1];
      video = values[2];
      if (state.channelId !== channel.id) throw problem('Connected channel differs from the SEO catalog', 409);
      await callYouTubeDataApi(store,()=>youtube.assertTargetChannel(channel.id));
      if (video?.status?.privacyStatus !== privacyStatus) {
        throw problem('Video visibility changed since the catalog scan', 409);
      }
      if (video.snippet?.liveBroadcastContent && video.snippet.liveBroadcastContent !== 'none') {
        throw problem('Livestream has not ended; SEO will retry later', 425);
      }
      assertVideoMatchesCatalog(video, channel.id, item);
      // A source-only description reorder must not undo a concurrently
      // observed lossless creator-tag normalization. The live catalog guard
      // above rejects all other metadata drift.
      if (edit && item.package?.localDescriptionOnly === true &&
          channel.id === 'UC8C-RJ78JgAYHcNzptz2r7w' &&
          require('./seo-tag-drift').losslessCreatorNormalization(edit.tags, video.snippet.tags)) {
        edit = { ...edit, tags: video.snippet.tags.slice() };
      }
    } catch (error) {
      const staleMetadata = Number(error?.status || error?.response?.status || error?.code) === 409 &&
        /metadata changed since the package was generated/i.test(String(error?.message || ''));
      const retry = retryablePublishError(error);
      if (isYouTubeQuotaError(error) || error?.code === 'AMAANA_LOCAL_QUOTA_RESERVE') quotaFailure = error;
      const metadataReason = staleMetadata
        ? publishErrorMessage(error) + '; owner review is required before updating this video'
        : publishErrorMessage(error);
      if (metadataWritePending) metadata = { state: retry ? 'retry' : 'skipped', reason: metadataReason };
      if (thumbnailWritePending) thumbnail = {
        state: staleMetadata ? 'skipped' : retry ? 'retry' : 'skipped',
        reason: staleMetadata
          ? 'Thumbnail held because YouTube metadata changed after package generation; owner review is required'
          : publishErrorMessage(error)
      };
      const log = staleMetadata ? logger.info : logger.warn;
      log?.call(logger, 'SEO auto publish ' + videoId + ': ' + metadataReason);
      return recordFailure(videoId, generation, metadata, thumbnail, prior, error);
    }

    if (typeof store.seoUpdatesToday === 'function' &&
        await store.seoUpdatesToday() >= dailyLimit) {
      const reason = 'Daily automatic metadata and thumbnail update budget reached';
      logger.info?.('SEO update budget reached; remaining candidates will wait until the Pacific quota day resets');
      return { state: 'deferred', reason, deferred: true };
    }

    if (edit) {
      try {
        const accepted = await callYouTubeDataApi(store,()=>youtube.updateVideoSeo(videoId, video, edit));
        const providerReceipt = require('./seo-tag-drift').acceptedSnippetReceipt(accepted, videoId, channel.id);
        const oldApplied = item.applied;
        const originalDescription = oldApplied && item.source.description === oldApplied.description
          ? oldApplied.originalDescription : item.source.description;
        const originalTags = oldApplied && sameTags(item.source.tags, oldApplied.tags)
          ? oldApplied.originalTags : item.source.tags;
        const applied = { ...edit, originalDescription, originalTags, at: new Date().toISOString(),
          packageGeneratedAt: generation, privacyStatus, ...(item.package.localDescriptionOnly === true ? {scope:'existing_description_reorder_only'} : {}), ...(providerReceipt ? { providerReceipt } : {}) };
        await store.markSeoApplied(videoId, applied);
        await store.upsertSeoVideo(videoId, { ...item.source, ...edit });
        video.snippet = { ...video.snippet, ...edit };
        metadata = { state: 'applied' };
        logger.info?.('SEO metadata applied to public video ' + videoId);
        if (item.package.localDescriptionOnly === true) logger.info?.('Local description-only fallback applied to public video ' + videoId);
      } catch (error) {
        const retry = retryablePublishError(error);
        if (isYouTubeQuotaError(error) || error?.code === 'AMAANA_LOCAL_QUOTA_RESERVE') quotaFailure = error;
        metadata = { state: retry ? 'retry' : 'skipped', reason: publishErrorMessage(error) };
        if (thumbnailWritePending) thumbnail = { state: retry ? 'retry' : 'skipped',
          reason: 'Thumbnail waits for metadata write: ' + publishErrorMessage(error).slice(0, 220) };
        logger.warn?.('SEO auto publish ' + videoId + ': ' + metadata.reason);
      }
    }

    if (thumbnailWritePending && !quotaFailure && metadata?.state !== 'retry') {
      try {
        const result = await uploadSeoThumbnail(videoId, video, item, {
          store, youtube, fetchImpl, renderThumbnail, selection: selectedThumbnail
        });
        thumbnail = result;
        if (result.state === 'applied') logger.info?.('SEO thumbnail applied to public video ' + videoId);
         else if(String(result.reason||'').startsWith('Creative thumbnail held:')) logger.info?.('SEO thumbnail held '+videoId+': '+result.reason);
      } catch (error) {
        const thumbnailNotReady = Number(error?.status || error?.response?.status || error?.code) === 404 &&
          /YouTube thumbnail download returned HTTP 404/i.test(String(error?.message || ''));
        const retry = thumbnailNotReady || retryablePublishError(error);
        if (isYouTubeQuotaError(error) || error?.code === 'AMAANA_LOCAL_QUOTA_RESERVE') quotaFailure = error;
        const reason = thumbnailNotReady
          ? publishErrorMessage(error) + '; will retry in one hour if the image becomes available'
          : publishErrorMessage(error);
        thumbnail = { state: retry ? 'retry' : 'skipped', reason };
        logger.warn?.('SEO thumbnail ' + videoId + ': ' + thumbnail.reason);
      }
    }

    return recordFailure(videoId, generation, metadata, thumbnail, prior, quotaFailure);
  }

  async function publishPending(limit = 20, currentPublicMetadata = null,
    catalogComplete = Array.isArray(currentPublicMetadata)) {
    const candidates = await store.listSeoAutoCandidates(limit, SEO_AUTOPILOT_VERSION, catalogComplete === true);
    logger.info?.('SEO metadata and thumbnail candidates: ' + candidates.length);
    let processed = 0;
    for (const candidate of candidates) {
      const result = await publishVideo(candidate.videoId, currentPublicMetadata, { catalogComplete });
      processed += 1;
      if (result?.quotaBlocked) {
        return { processed, quotaBlocked: true, quotaRetryAt: result.quotaRetryAt };
      }
      if (result?.localQuotaDeferred) return { processed, quotaBlocked: false, localQuotaDeferred: true, localQuotaRetryAt: result.localQuotaRetryAt };
      if (result?.deferred) break;
    }
    return { processed, quotaBlocked: false };
  }

  async function updateChannel() {
    const [channel, state, videos] = await Promise.all([
      callYouTubeDataApi(store,()=>youtube.channelSeo()), store.getSeoSyncState(),
      typeof store.listSeoChannelCandidates === 'function'
        ? store.listSeoChannelCandidates(100) : store.listSeoVideos(100)
    ]);
    if (state.channelId !== channel.id) return;
    await callYouTubeDataApi(store,()=>youtube.assertTargetChannel(channel.id));
    const edit = channelEdit(channel, channelSuggestions(
      videos.filter((video) => video.source?.channelId === channel.id)));
    if (edit) {
      await callYouTubeDataApi(store,()=>youtube.updateChannelSeo(channel, edit));
      logger.info?.('SEO channel keywords updated for ' + channel.id);
    } else {
      logger.info?.('SEO channel unchanged for ' + channel.id + ': no new grounded keywords');
    }
  }

  return { publishVideo, publishPending, updateChannel };
}

module.exports = { problem, auditVideo, assertVideoMatchesCatalog, automaticVideoEdit,
  channelSuggestions, channelEdit, isSelfRecoveringReviewHold, retryablePublishError, createSeoPublisher, uploadSeoThumbnail };
