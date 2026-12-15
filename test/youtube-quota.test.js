'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { youtubeQuotaDate, nextYoutubeQuotaReset, isYouTubeDailyQuotaError,
  isYouTubeQuotaError, youtubeQuotaRetryAt, getYouTubeDataApiQuotaBlock,
  isYouTubeDataApiBlocked, recordYouTubeDataApiQuotaBlock, callYouTubeDataApi } = require('../src/youtube-quota');

test('YouTube quota day and reset use Pacific midnight through daylight-saving changes', () => {
  assert.equal(youtubeQuotaDate(Date.parse('2026-10-19T06:59:00Z')), '2026-10-18');
  assert.equal(nextYoutubeQuotaReset(Date.parse('2026-10-19T06:59:00Z')),
    Date.parse('2026-10-19T07:00:00Z'));
  assert.equal(nextYoutubeQuotaReset(Date.parse('2026-03-08T08:30:00Z')),
    Date.parse('2026-03-09T07:00:00Z'));
  assert.equal(nextYoutubeQuotaReset(Date.parse('2026-11-01T08:30:00Z')),
    Date.parse('2026-11-02T08:00:00Z'));
});

test('YouTube quota errors are distinguished from short rate limits', () => {
  const daily = { response: { status: 403, data: { error: { errors: [{ reason: 'quotaExceeded' }] } } } };
  const rate = { response: { status: 403, data: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } } };
  const now = Date.parse('2026-10-19T06:00:00Z');
  assert.equal(isYouTubeDailyQuotaError(daily), true);
  assert.equal(isYouTubeQuotaError(daily), true);
  assert.equal(youtubeQuotaRetryAt(daily, now), Date.parse('2026-10-19T07:00:00Z'));
  assert.equal(isYouTubeDailyQuotaError(rate), false);
  assert.equal(isYouTubeQuotaError(rate), true);
  assert.equal(youtubeQuotaRetryAt(rate, now), now + 5 * 60 * 1000);
  assert.equal(isYouTubeQuotaError(new Error('Video is private')), false);
});


test('linked YouTube quota message is detected as daily quota exhaustion', () => {
  const error = new Error('The request cannot be completed because you have exceeded ' +
    '<a href="/youtube/data/getting-started#quota">quota</a>.');
  const now = Date.parse('2026-10-19T06:00:00Z');
  assert.equal(isYouTubeDailyQuotaError(error), true);
  assert.equal(isYouTubeQuotaError(error), true);
  assert.equal(youtubeQuotaRetryAt(error, now), Date.parse('2026-10-19T07:00:00Z'));
});

test('daily quota pause persists across worker instances, does not shorten, and expires at Pacific reset', async () => {
  let saved = null;
  const store = {
    async getYoutubeDataApiQuotaBlock() { return saved && structuredClone(saved); },
    async saveYoutubeDataApiQuotaBlock(next) {
      if (!saved || Date.parse(saved.blockedUntil) < Date.parse(next.blockedUntil)) saved = structuredClone(next);
      return structuredClone(saved);
    }
  };
  const now = Date.parse('2026-10-19T06:00:00Z');
  const error = new Error('The request cannot be completed because you have exceeded <a>quota</a>.');
  const block = await recordYouTubeDataApiQuotaBlock(store, error, now);
  assert.equal(block.persisted, true);
  assert.equal(block.blockedUntil, Date.parse('2026-10-19T07:00:00Z'));
  assert.equal(await isYouTubeDataApiBlocked(store, now + 1000), true);

  const rateLimited = { response: { status: 403,
    data: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } } };
  const shorter = await recordYouTubeDataApiQuotaBlock(store, rateLimited, now + 1000);
  assert.equal(shorter.blockedUntil, block.blockedUntil);

  const restartedWorkerStore = {
    async getYoutubeDataApiQuotaBlock() { return structuredClone(saved); }
  };
  const restored = await getYouTubeDataApiQuotaBlock(restartedWorkerStore, now + 1000);
  assert.equal(restored.blockedUntil, block.blockedUntil);
  assert.equal(await getYouTubeDataApiQuotaBlock(restartedWorkerStore, block.blockedUntil), null);
});

test('after a quota response, subsequent Data API calls pause before invoking YouTube again', async () => {
  let saved = null;
  const store = {
    async getYoutubeDataApiQuotaBlock() { return saved && structuredClone(saved); },
    async saveYoutubeDataApiQuotaBlock(next) { saved = structuredClone(next); return structuredClone(saved); }
  };
  const now = Date.parse('2026-10-19T06:00:00Z');
  let calls = 0;
  const quotaError = new Error('The request cannot be completed because you have exceeded quota.');
  await assert.rejects(callYouTubeDataApi(store, async () => {
    calls += 1;
    throw quotaError;
  }, now), /exceeded quota/);
  await assert.rejects(callYouTubeDataApi(store, async () => {
    calls += 1;
  }, now + 1000), /paused until/);
  assert.equal(calls, 1);
});


test('unblocked workers share a short negative cache instead of querying storage for every API call', async () => {
  let reads = 0;
  const store = { async getYoutubeDataApiQuotaBlock() { reads += 1; return null; } };
  const now = Date.parse('2026-10-19T06:00:00Z');
  assert.equal(await getYouTubeDataApiQuotaBlock(store, now), null);
  assert.equal(await getYouTubeDataApiQuotaBlock(store, now + 500), null);
  assert.equal(reads, 1);
  assert.equal(await getYouTubeDataApiQuotaBlock(store, now + 1000), null);
  assert.equal(reads, 2);
});

test('overlapping asynchronous quota saves preserve the later stop',async()=>{
 const t=Date.parse('2026-12-11T18:00:00Z'),short=t+300000,long=t+3600000;
 let release;
 const store={saveYoutubeDataApiQuotaBlock:next=>Date.parse(next.blockedUntil)===short?new Promise(resolve=>{release=()=>resolve(next);}):Promise.resolve(next)};
 const pending=recordYouTubeDataApiQuotaBlock(store,short,t);
 await recordYouTubeDataApiQuotaBlock(store,long,t);
 release();
 assert.equal((await pending).blockedUntil,long);
 assert.equal((await getYouTubeDataApiQuotaBlock(store,t+600000)).blockedUntil,long);
});
test('in-flight negative storage read cannot bypass a newly published quota block',async()=>{
 const t=Date.parse('2026-12-11T18:00:00Z');let release,calls=0;
 const store={getYoutubeDataApiQuotaBlock:()=>new Promise(resolve=>{release=()=>resolve(null);}),saveYoutubeDataApiQuotaBlock:async next=>next};
 const pending=callYouTubeDataApi(store,async()=>{calls++;},t);
 await recordYouTubeDataApiQuotaBlock(store,t+3600000,t);
 release();
 await assert.rejects(pending,/paused until/);
 assert.equal(calls,0);
});

test('a shared pause propagates the original deadline instead of starting a new cooldown',async()=>{
 const t=Date.parse('2026-12-13T20:00:00Z'),until=Date.parse('2026-12-14T08:00:00Z');
 const store={getYoutubeDataApiQuotaBlock:async()=>({blockedUntil:new Date(until).toISOString(),reason:'daily quota exceeded'})};
 let calls=0;
 await assert.rejects(callYouTubeDataApi(store,async()=>{calls++;},t),error=>{
  assert.equal(isYouTubeQuotaError(error),true);
  assert.equal(youtubeQuotaRetryAt(error,t),until);
  assert.equal(youtubeQuotaRetryAt(error,until),null);
  return true;
 });
 assert.equal(calls,0);
});

test('central method guard records attempts by bucket and stops sibling requests after quota error',async()=>{
 const {instrumentYouTubeDataApi}=require('../src/youtube-quota');
 const t=Date.parse('2026-12-14T12:00:00Z'),attempts=[];let persisted=null,called=0;
 const store={getYoutubeDataApiQuotaBlock:async()=>persisted,saveYoutubeDataApiQuotaBlock:async b=>(persisted=b),
 recordYoutubeQuotaAttempt:async(...args)=>attempts.push(args)};
 const client=instrumentYouTubeDataApi({videos:{list:async()=>{called++;return {data:[]};},update:async()=>{called++;throw Error('quotaExceeded');}},search:{list:async()=>{called++;return {};}}},store,{now:()=>t});
 await client.search.list();await client.videos.list();
 await assert.rejects(client.videos.update(),/quotaExceeded/);
 await assert.rejects(client.videos.list(),e=>e.code==='YOUTUBE_DATA_API_QUOTA_PAUSED');
 assert.equal(called,3);assert.deepEqual(attempts.map(a=>a.slice(1)),[['search.list','search',1],['videos.list','general',1],['videos.update','general',50]]);
});
