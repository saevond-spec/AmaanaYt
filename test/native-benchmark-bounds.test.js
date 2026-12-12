'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {inspectBounds}=require('../src/native-benchmark-bounds');
const media=(durationSeconds,width=1920,height=1080)=>({durationSeconds,width,height});
test('bounded container padding is accepted but never extends the analysis window',()=>{
 assert.equal(inspectBounds(media(60.08),60).analysisDuration,60);
 assert.equal(inspectBounds(media(30.2),30).analysisDuration,30);
 assert.equal(inspectBounds(media(29.8),30).analysisDuration,29.8);
});
test('portrait, low resolution, invalid duration and mismatched media retain distinct rejection reasons',()=>{
 assert.equal(inspectBounds(media(30,720,1280),30).reason,'non_landscape_or_low_resolution');
 assert.equal(inspectBounds(media(30,160,90),30).reason,'non_landscape_or_low_resolution');
 assert.equal(inspectBounds(media(61.6),60).reason,'duration_outside_supported_range');
 assert.equal(inspectBounds(media(40),30).reason,'duration_metadata_mismatch');
 assert.equal(inspectBounds(media(NaN),30).reason,'invalid_media_metadata');
});
