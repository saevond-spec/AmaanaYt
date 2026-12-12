'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {reviewPath,reviewSourceMatches}=require('../src/owner-edit-review');
test('review routes only accept the two fixed media filenames',()=>{
 assert.equal(reviewPath('/tmp/a','fast'),'/tmp/a/.owner-edit-review/fast.mp4');
 assert.equal(reviewPath('/tmp/a','hd'),'/tmp/a/.owner-edit-review/hd.mp4');
 assert.equal(reviewPath('/tmp/a','../secret'),null);
 assert.equal(reviewPath('/tmp/a','__proto__'),null);
});
test('review accepts only matching source media bounds',()=>{
 const media={width:1920,height:1080,durationSeconds:60.01};
 assert.equal(reviewSourceMatches(media,47452273),true);
 assert.equal(reviewSourceMatches(media,47452274),false);
 assert.equal(reviewSourceMatches({...media,width:720},47452273),false);
});
