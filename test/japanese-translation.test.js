'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeJapaneseVideoLocalization,
  retryInfoDelay,
  translateJapaneseVideoLocalizations
} = require('../src/japanese-translation');

const source = {
  id: 'abcdefghijk',
  title: 'Apex Legends clutch #Shorts',
  description: 'Watch here: https://example.com/vod\n00:01:23 - Final fight\nFollow @Saevond'
};

 test('Japanese localization preserves URLs, hashtags, handles, and timestamps', () => {
  assert.deepEqual(normalizeJapaneseVideoLocalization({
    title: 'Apex Legendsのクラッチ #Shorts',
    description: 'ここで見てください: https://example.com/vod\n00:01:23 - 最後の戦い\n@Saevondをフォロー'
  }, source), {
    title: 'Apex Legendsのクラッチ #Shorts',
    description: 'ここで見てください: https://example.com/vod\n00:01:23 - 最後の戦い\n@Saevondをフォロー'
  });
  assert.throws(() => normalizeJapaneseVideoLocalization({
    title: 'Apex Legendsのクラッチ', description: 'ここで見てください: https://example.com/vod\n00:01:23 - 最後の戦い\n@Saevondをフォロー'
  }, source), /preserve every URL/);
});

test('Japanese localization validates YouTube title and description limits', () => {
  assert.throws(() => normalizeJapaneseVideoLocalization({ title: '日'.repeat(101), description: '' }, { title: '', description: '' }), /1–100/);
  assert.throws(() => normalizeJapaneseVideoLocalization({ title: '日本語', description: '日'.repeat(5001) }, { title: '', description: '' }), /5,000/);
  assert.equal(normalizeJapaneseVideoLocalization({ title: '日'.repeat(120), description: '' },
    { title: 'Long English playlist', description: '' }, { titleLimit: 150 }).title.length, 120);
  assert.throws(() => normalizeJapaneseVideoLocalization({ title: '日本語', description: '日'.repeat(1001) },
    { title: 'Channel', description: '' }, { descriptionLimit: 1000 }), /1,000/);
});

test('translator sends bounded inputs and maps output to the exact video IDs', async () => {
  let request;
  const result = await translateJapaneseVideoLocalizations([source], {
    apiKey: 'test-key', model: 'test-model', baseUrl: 'https://api.example.test/v1',
    fetchImpl: async (url, options) => {
      request = { url: String(url), options, body: JSON.parse(options.body) };
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ items: [{
        id: source.id,
        title: 'Apex Legendsのクラッチ #Shorts',
        description: 'ここで見てください: https://example.com/vod\n00:01:23 - 最後の戦い\n@Saevondをフォロー'
      }] }) } }] }) };
    }
  });
  assert.equal(request.url, 'https://api.example.test/v1/chat/completions');
  assert.equal(request.body.model, 'test-model');
  assert.deepEqual(result, [{ id: source.id, title: 'Apex Legendsのクラッチ #Shorts',
    description: 'ここで見てください: https://example.com/vod\n00:01:23 - 最後の戦い\n@Saevondをフォロー' }]);
});

test('translator rejects incomplete and oversized batches before provider use', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error('should not be called'); };
  await assert.rejects(translateJapaneseVideoLocalizations([], { apiKey: 'x', model: 'y', fetchImpl }), /between 1 and 5/);
  await assert.rejects(translateJapaneseVideoLocalizations(Array.from({ length: 6 }, (_, index) => ({
    id: `abcdefghij${index}`, title: 'Title', description: ''
  })), { apiKey: 'x', model: 'y', fetchImpl }), /between 1 and 5/);
  assert.equal(called, false);
});

test('translator preserves Gemini Retry-After and RPC RetryInfo hints on provider quota errors', async () => {
  const retryResponse = (body, headers = {}) => new Response(JSON.stringify(body), {
    status: 429, headers: { 'content-type': 'application/json', ...headers }
  });
  await assert.rejects(translateJapaneseVideoLocalizations([source], {
    apiKey: 'test-key', model: 'test-model',
    fetchImpl: async () => retryResponse({ error: { status: 'RESOURCE_EXHAUSTED' } }, { 'retry-after': '90' })
  }), (error) => error.status === 429 && error.retryAfterPresent &&
    error.retryAfterMs === 90_000 && error.providerCode === 'RESOURCE_EXHAUSTED');

  const rpc = { error: { details: [{
    '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '12.5s'
  }] } };
  assert.equal(retryInfoDelay(rpc), 12_500);
  await assert.rejects(translateJapaneseVideoLocalizations([source], {
    apiKey: 'test-key', model: 'test-model', fetchImpl: async () => retryResponse(rpc)
  }), (error) => error.status === 429 && error.retryAfterPresent && error.retryAfterMs === 12_500);
});


test('long playlist identity is accepted only when explicitly typed as a playlist',async()=>{
 const {normalizeBatchEntries}=require('../src/japanese-translation');
 const id='PL1234567890abcdefghijklmnopqrstuv';
 assert.equal(normalizeBatchEntries([{id,kind:'playlist',title:'Gameplay',titleLimit:150}])[0].id,id);
 assert.throws(()=>normalizeBatchEntries([{id,title:'Gameplay'}]),/valid YouTube/);
 assert.throws(()=>normalizeBatchEntries([{id:'PL/invalid',kind:'playlist'}]),/valid YouTube/);
});

test('partial validation preserves valid entries only after validating all batch IDs',async()=>{
 const sources=[source,{id:'bbbbbbbbbbb',title:'Gameplay',description:'Original description'}];
 const valid={id:source.id,title:'Apex Legendsのクラッチ #Shorts',description:'ここで見てください: https://example.com/vod\n00:01:23 - 最後の戦い\n@Saevondをフォロー'};
 const bad={id:'bbbbbbbbbbb',title:'ゲームプレイ',description:''};
 let calls=0;
 const opts=items=>({apiKey:'test',model:'test',allowPartialValidation:true,fetchImpl:async()=>{calls++;return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify({items})}}]})};}});
 await assert.rejects(translateJapaneseVideoLocalizations(sources,opts([valid,bad])),e=>e.status===422&&e.partialTranslations.length===1&&e.partialTranslations[0].id===source.id);
 assert.equal(calls,1);
 await assert.rejects(translateJapaneseVideoLocalizations(sources,opts([valid,{...bad,id:source.id}])),e=>!e.partialTranslations&&/unexpected video IDs/.test(e.message));
 await assert.rejects(translateJapaneseVideoLocalizations(sources,{...opts([valid,bad]),allowPartialValidation:false}),e=>e.status===400&&!e.partialTranslations);
});
