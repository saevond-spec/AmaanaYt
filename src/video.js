const { spawn } = require('child_process');
const fs = require('fs');
const ffmpegPath = require('ffmpeg-static');
const { getGameplayVisionStatus } = require('./gameplay-vision');

function convertLandscapeToShort(inputPath, outputPath) {
  if (!ffmpegPath) throw new Error('FFmpeg is not available');
  const filter = [
    '[0:v]split=2[bgsrc][fgsrc]',
    '[bgsrc]scale=360:640:force_original_aspect_ratio=increase:flags=fast_bilinear,' +
      'crop=360:640,boxblur=9:1,scale=720:1280:flags=bilinear[bg]',
    '[fgsrc]scale=720:1280:force_original_aspect_ratio=decrease:flags=fast_bilinear[fg]',
    '[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuv420p[v]'
  ].join(';');
  const args = [
    '-filter_complex_threads', '1', '-y', '-i', inputPath,
    '-filter_complex', filter,
    '-map', '[v]', '-map', '0:a?',
    '-c:v', 'libx264', '-preset', 'superfast', '-crf', '24', '-threads', '1',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart', '-t', '60',
    outputPath
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-5000); });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Video formatting timed out'));
    }, 5 * 60 * 1000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg failed (${code}): ${stderr.slice(-800)}`));
    });
  });
}

function runFfmpeg(args, timeout = 15 * 60 * 1000) {
  if (!ffmpegPath) throw new Error('FFmpeg is not available');
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-3000); });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg failed (${code}): ${stderr.slice(-500)}`));
    });
  });
}


 // Owner-provided source only. A 1080 canvas is not a claim of native
 // vertical detail when the original footage is landscape.
function ownedHdShortLayout(media){
 const {width,height}=media||{};
 if(!Number.isInteger(width)||!Number.isInteger(height)||width>7680||height>4320)return null;
 if(width>=1080&&height>=1920&&width/height>=.55&&width/height<=.575)return 'portrait_native';
 if(width>=1920&&height>=1080&&width/height>=1.7&&width/height<=1.85)return 'landscape_fit';
 return null;
}
// Local-only selection within the first minute of an owner-supplied HD excerpt.
async function planOwnedHdShort(inputPath,{maxLength=60}={}){
 const media=await inspectMedia(inputPath),layout=ownedHdShortLayout(media);
 if(!layout||!Number.isFinite(media.durationSeconds)||media.durationSeconds<10)throw Error('Original HD source required');
 const {sampleMotion}=require('./native-motion');
 return require('./youtube-shorts-selection').distributedPlan({duration:media.durationSeconds,maxLength,sample:(start,length)=>sampleMotion(ffmpegPath,inputPath,length,start)});
}
async function renderOwnedHdShort(inputPath,outputPath,{start=0,length=10}={}){
 if(!Number.isFinite(start)||start<0||!Number.isFinite(length)||length<10||length>60)throw Error('Invalid HD clip window');
 const media=await inspectMedia(inputPath),layout=ownedHdShortLayout(media);
 if(!layout||start+length>media.durationSeconds+.05)throw Error('Original HD source or clip window insufficient');
 const filter=layout==='portrait_native'
  ?'scale=1080:1920:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black,setsar=1'
  :'scale=1080:1920:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black,setsar=1';
 // Fit rather than crop away gameplay/UI. No generated soundtrack or claims.
 await runFfmpeg(['-nostdin','-hide_banner','-v','error','-n','-ss',String(start),'-i',inputPath,
   '-t',String(length),'-map','0:v:0','-map','0:a:0?','-vf',filter,'-filter_threads','1',
   '-c:v','libx264','-threads','1','-preset','veryfast','-crf','20','-pix_fmt','yuv420p',
   '-c:a','aac','-b:a','160k','-movflags','+faststart',outputPath],180000);
 await runFfmpeg(['-nostdin','-v','error','-xerror','-threads','1','-i',outputPath,'-f','null','-'],60000);
 const checked=await validateShort(outputPath,length);
 if(checked.width!==1080||checked.height!==1920||Math.abs(checked.durationSeconds-length)>.3)throw Error('HD output geometry or timeline mismatch');
 return {width:checked.width,height:checked.height,durationSeconds:checked.durationSeconds,layout,
  sourceWidth:media.width,sourceHeight:media.height,nativeVerticalSource:layout==='portrait_native',
  decoded:true,publication:false,visualReviewVerified:false};
}

// Normalize every source so concat timestamps, codecs and dimensions match.
async function assembleHighlights(sources, outputPath, segmentDir, expectedDurations = [], targetDurationSeconds = null) {
  const normalized = [];
  const durations = [];
  for (let i = 0; i < sources.length; i += 1) {
    const target = require('path').join(segmentDir, `segment-${i}.mp4`);
    const requestedDuration = Array.isArray(expectedDurations) ? Number(expectedDurations[i]) : NaN;
    const outputDuration = Number.isFinite(requestedDuration) && requestedDuration > 0
      ? Math.min(requestedDuration, 59.8) : null;
    const sourceMedia = await inspectMedia(sources[i]);
    if (sourceMedia.width / sourceMedia.height < 1.6) {
      throw new Error('A landscape gameplay source is required; portrait-only Twitch clips are rejected');
    }
    const args = ['-y', '-i', sources[i]];
    if (outputDuration !== null) args.push('-t', String(outputDuration));
    args.push('-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1',
      '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-r', '30', '-c:a', 'aac', '-ar', '48000', '-ac', '2', target);
    await runFfmpeg(args);
    normalized.push(target);
    durations.push(await mediaDuration(target));
  }
  const list = require('path').join(segmentDir, 'concat.txt');
  await require('fs').promises.writeFile(list, normalized.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join('\n'));
  const target = Number(targetDurationSeconds);
  if (Number.isFinite(target) && target > 0) {
    const available = durations.reduce((sum, duration) => sum + duration, 0);
    if (available + 0.25 < target) {
      throw new Error(`Only ${available.toFixed(1)} seconds of landscape gameplay source are available; ${target} are required`);
    }
    await runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', list, '-t', String(target),
      '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-r', '30', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', outputPath],
    60 * 60 * 1000);
  } else {
    await runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', outputPath]);
  }
  return durations;
}

async function inspectMedia(inputPath) {
  if (!ffmpegPath) throw new Error('FFmpeg is not available');
  const stderr = await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, ['-i', inputPath], { stdio: ['ignore', 'ignore', 'pipe'] });
    let output = '';
    child.stderr.on('data', (chunk) => { output = (output + chunk).slice(-12000); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', () => { clearTimeout(timer); resolve(output); });
  });
  const duration = stderr.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  const dimensions = stderr.match(/Video:[^\n]*?(\d{2,5})x(\d{2,5})/);
  if (!duration || !dimensions) throw new Error('Could not verify rendered video duration and dimensions');
  return {
    durationSeconds: Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]),
    width: Number(dimensions[1]),
    height: Number(dimensions[2])
  };
}

async function inspectImageDimensions(inputPath) {
  if (!ffmpegPath) throw new Error('FFmpeg is not available');
  const stderr = await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, ['-i', inputPath], { stdio: ['ignore', 'ignore', 'pipe'] });
    let output = '';
    child.stderr.on('data', (chunk) => { output = (output + chunk).slice(-12000); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', () => { clearTimeout(timer); resolve(output); });
  });
  const dimensions = stderr.match(/Video:[^\n]*?(\d{2,5})x(\d{2,5})/);
  if (!dimensions) throw new Error('Could not verify thumbnail source dimensions');
  return { width: Number(dimensions[1]), height: Number(dimensions[2]) };
}

function durationMatches(actual, expected) {
  const tolerance = Math.max(1.5, Math.min(3, Number(expected) * 0.02));
  return Number.isFinite(Number(expected)) && Number(expected) > 0 &&
    Math.abs(actual - Number(expected)) <= tolerance;
}

async function validateHighlight(filePath, expectedDuration, { exactDuration = false } = {}) {
  const media = await inspectMedia(filePath);
  const aspect = media.width / media.height;
  const durationIsValid = exactDuration
    ? Number.isFinite(Number(expectedDuration)) && Math.abs(media.durationSeconds - Number(expectedDuration)) <= 0.5
    : durationMatches(media.durationSeconds, expectedDuration);
  if (media.width < 640 || media.height < 360 || aspect < 1.7 || aspect > 1.85 || !durationIsValid) {
    throw new Error('Rendered highlight failed landscape resolution, aspect, or duration checks');
  }
  return media;
}

async function validateShort(filePath, expectedDuration) {
  const media = await inspectMedia(filePath);
  const aspect = media.width / media.height;
  if (media.width < 360 || media.height < 640 || aspect < 0.55 || aspect > 0.575 ||
      media.durationSeconds < 5 || media.durationSeconds > 60 ||
      !durationMatches(media.durationSeconds, expectedDuration)) {
    throw new Error('Rendered Short failed vertical resolution, aspect, or duration checks');
  }
  return media;
}

async function mediaDuration(inputPath) {
  return (await inspectMedia(inputPath)).durationSeconds;
}

async function sampleGameplayFrames(inputPath, directory, count = 5) {
  const frameCount = Math.max(3, Math.min(8, Math.floor(Number(count) || 5)));
  const metadata = await inspectMedia(inputPath);
  const path = require('path');
  await require('fs').promises.mkdir(directory, { recursive: true });
  const frames = [];
  for (let index = 0; index < frameCount; index += 1) {
    const timestampSeconds = metadata.durationSeconds * (index + 1) / (frameCount + 1);
    const framePath = path.join(directory, `gameplay-frame-${index}.jpg`);
    await runFfmpeg(['-y', '-ss', String(timestampSeconds), '-i', inputPath, '-frames:v', '1',
      '-vf', 'scale=640:-1', '-q:v', '3', framePath]);
    frames.push({
      mimeType: 'image/jpeg',
      data: (await require('fs').promises.readFile(framePath)).toString('base64'),
      timestampSeconds: Number(timestampSeconds.toFixed(2))
    });
  }
  return frames;
}

// Bounded YouTube-owned source review. Requested seek offsets are not exact PTS.
async function sampleOwnedGameplayWindow(inputPath,directory,{start,end,canRender=()=>true}={}){
 const media=await inspectMedia(inputPath);
 if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end-start<5||end-start>60||end>media.durationSeconds+.001)throw Error('Invalid source review interval');
 const frames=[];
 for(let i=0;i<5;i++){
  if(!await canRender())throw Error('Render resource gate closed');
  const timestampSeconds=Number((start+(end-start)*(i+1)/6).toFixed(3));
  const file=require('path').join(directory,'lens-source-'+i+'.jpg');
  await runFfmpeg(['-nostdin','-v','error','-xerror','-n','-ss',String(timestampSeconds),'-threads','1','-i',inputPath,'-map','0:v:0','-vf','scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2','-frames:v','1','-threads','1','-q:v','4',file],15000);
  const bytes=await fs.promises.readFile(file);
  const {width,height}=require('./thumbnail-output-verification').jpegGeometry(bytes);
  if(width!==640||height!==360||bytes.length>256*1024)throw Error('Invalid gameplay sample');
  frames.push({mimeType:'image/jpeg',data:bytes.toString('base64'),timestampSeconds,sha256:require('node:crypto').createHash('sha256').update(bytes).digest('hex')});
 }
 return {durationSeconds:media.durationSeconds,frames};
}

function gameplayVisionStatus(env = process.env) {
  return getGameplayVisionStatus(env);
}

async function verifyGameplay(inputPath, { apiKey, model, timeoutMs, env = process.env } = {}) {
  const effectiveEnv = apiKey ? { ...env, GAMEPLAY_VISION_GEMINI_API_KEY: apiKey } : env;
  const status = gameplayVisionStatus(effectiveEnv);
  if (!status.enabled) {
    throw new Error(status.explicitlyDisabled
      ? 'Gameplay screening is explicitly disabled by ENABLE_GAMEPLAY_SCREENING'
      : 'Gameplay screening needs a configured vision provider or a reachable Ollama endpoint');
  }
  const frames = await sampleGameplayFrames(inputPath, require('path').dirname(inputPath), 5);
  const { analyzeGameplayFrames } = require('./video-analysis');
  return analyzeGameplayFrames(frames, { apiKey, model, timeoutMs, env: effectiveEnv });
}

async function combineLiveScreenSegments(inputPaths, outputPath) {
  const path = require('path');
  if (!Array.isArray(inputPaths) || inputPaths.length < 1 || inputPaths.length > 4 || !outputPath) {
    throw new Error('Live screen capture requires one to four video segments');
  }
  const listPath = outputPath + '.concat.txt';
  const quote = (value) => String(value).replace(/'/g, "'\\''");
  await fs.promises.writeFile(listPath, inputPaths.map((inputPath) => `file '${quote(path.resolve(inputPath))}'`).join('\n'));
  try {
    await runFfmpeg([
      '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
      '-map', '0:v:0', '-map', '0:a?', '-t', '90',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-threads', '1',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outputPath
    ], 6 * 60 * 1000);
  } finally {
    await fs.promises.rm(listPath, { force: true }).catch(() => {});
  }
}


async function shortFromHighlight(highlightPath, start, duration, outputPath) {
  await runFfmpeg(['-y', '-ss', String(start), '-i', highlightPath, '-t', String(duration),
    '-vf', 'split=2[bgsrc][fgsrc];[bgsrc]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,boxblur=18:2[bg];[fgsrc]scale=720:1280:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p',
    '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-movflags', '+faststart', outputPath]);
}


const zlib = require('zlib');

const THUMBNAIL_GLYPHS = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '10000', '11110', '00001', '00001', '11110'],
  6: ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00001', '01110']
};

function thumbnailHeadline(title) {
  const words = String(title || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const filler = new Set(['A', 'AN', 'AND', 'ARE', 'AS', 'AT', 'BUT', 'BY', 'DID', 'DO', 'FOR',
    'FROM', 'HOW', 'I', 'IN', 'IS', 'IT', 'MY', 'OF', 'ON', 'OR', 'THE', 'THIS', 'TO', 'WE', 'WHAT',
    'WHEN', 'WHERE', 'WHICH', 'WHO', 'WHY', 'WITH', 'YOU']);
  const useful = words.filter((word) => !filler.has(word));
  const selected = [];
  for (const word of useful.length ? useful : words) {
    if (selected.length >= 4) break;
    const candidate = selected.concat(word).join(' ');
    if (candidate.length > 22) {
      if (!selected.length) selected.push(word.slice(0, 22));
      break;
    }
    selected.push(word);
  }
  return selected.length ? selected.join(' ') : 'SAEVOND HIGHLIGHT';
}

const CRC_TABLE = Array.from({ length: 256 }, (_value, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});

function pngCrc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type);
  const body = Buffer.concat([name, data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(pngCrc32(body), 0);
  return Buffer.concat([length, body, checksum]);
}

function pngImage(width, height, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const scanlines = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    scanlines[row] = 0;
    pixels.copy(scanlines, row + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(scanlines)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function fillRect(pixels, width, height, x, y, rectWidth, rectHeight, color) {
  const left = Math.max(0, Math.floor(x));
  const top = Math.max(0, Math.floor(y));
  const right = Math.min(width, Math.ceil(x + rectWidth));
  const bottom = Math.min(height, Math.ceil(y + rectHeight));
  for (let row = top; row < bottom; row += 1) {
    for (let column = left; column < right; column += 1) {
      const offset = (row * width + column) * 4;
      pixels[offset] = color[0];
      pixels[offset + 1] = color[1];
      pixels[offset + 2] = color[2];
      pixels[offset + 3] = color[3];
    }
  }
}

function thumbnailDimensions(sourceWidth, sourceHeight) {
  const width = Number(sourceWidth);
  const height = Number(sourceHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('Thumbnail source dimensions must be positive numbers');
  }
  const widthLimit = Math.min(3840, width, height * 16 / 9);
  const outputWidth = Math.max(640, Math.floor(widthLimit));
  return { width: outputWidth, height: Math.round(outputWidth * 9 / 16) };
}

// Keep headline text away from the bottom-right duration badge. Use the
// largest feasible one- or two-line layout in a bounded left-aligned panel.
// This is geometric readability, not a prediction of clicks or visual appeal.
function thumbnailTextLayout(headline,width=1280,height=720,placement='bottom_left'){
 if(!['bottom_left','top_left'].includes(placement))throw Error('Unsupported thumbnail placement');
 if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<120||height<90)throw Error('Invalid thumbnail layout dimensions');
 const text=thumbnailHeadline(headline),words=text.split(' ');
 const margin=Math.ceil(width*.05),right=Math.floor(width*.78),available=right-margin;
 const maxPanel=Math.floor(height*.30),pad=Math.max(2,Math.round(height*.025));
 const lineUnits=line=>[...line].reduce((n,ch)=>n+(ch===' '?3:6),0);
 const options=[[text]];
 for(let i=1;i<words.length;i++)options.push([words.slice(0,i).join(' '),words.slice(i).join(' ')]);
 const layouts=options.map(lines=>{
  const maxUnits=Math.max(...lines.map(lineUnits));
  const scale=Math.floor(Math.min(available/maxUnits,
    (maxPanel-pad*2)/(lines.length*7+(lines.length-1)*2),width/100));
  return {lines,scale};
 }).filter(x=>x.scale>=1).sort((a,b)=>b.scale-a.scale||a.lines.length-b.lines.length);
 if(!layouts.length)throw Error('Thumbnail headline does not fit safe area');
 const {lines,scale}=layouts[0],textHeight=(lines.length*7+(lines.length-1)*2)*scale;
 const panelHeight=textHeight+pad*2,panelY=placement==='top_left'?Math.ceil(height*.045):height-panelHeight-Math.ceil(height*.045);
 return {lines,scale,x:margin,y:panelY+pad,panelY,panelHeight,
  panelWidth:right,margin,available,lineWidths:lines.map(l=>lineUnits(l)*scale),glyphHeight:7*scale,
  mobileGlyphHeightAt320:7*scale*320/width,placement,compositionVersion:3};
}
function thumbnailOverlay(headline,width=1280,height=720,{styleId=null,placement='bottom_left'}={}){
 const layout=thumbnailTextLayout(headline,width,height,placement);
 const pixels=Buffer.alloc(width*height*4);
 const {lines,scale,x,y,panelY,panelHeight,panelWidth}=layout;
 const recipe=styleId?require('./thumbnail-creative-styles').styleRecipe(styleId):null;
 if(styleId&&!recipe)throw Error('Unsupported thumbnail art direction');
 fillRect(pixels,width,height,0,panelY,panelWidth,panelHeight,[0,0,0,210]);
 fillRect(pixels,width,height,0,panelY,Math.max(1,Math.round(width*.009)),panelHeight,recipe?.accent||[255,214,0,255]);
 const outlineWidth=Math.max(1,Math.round(scale*.15));
 for(let i=0;i<lines.length;i++){
  let left=x;
  for(const character of lines[i]){
   const glyph=THUMBNAIL_GLYPHS[character];
   if(glyph)for(let row=0;row<glyph.length;row++)for(let col=0;col<glyph[row].length;col++){
    if(glyph[row][col]!=='1')continue;
    const gx=left+col*scale,gy=y+i*9*scale+row*scale;
    fillRect(pixels,width,height,gx-outlineWidth,gy-outlineWidth,scale+2*outlineWidth,scale+2*outlineWidth,[0,0,0,255]);
    fillRect(pixels,width,height,gx,gy,scale,scale,[255,255,255,255]);
   }
   left+=(character===' '?3:6)*scale;
  }
 }
 return pngImage(width,height,pixels);
}

// Candidate layouts differ in visual structure, not just color. No new scene
// is synthesized; image-only is an intentional option, not missing text.
function creativeThumbnailOverlay(headline,width,height,{styleId,placement,compositionId}){
 if(!['edge_gradient','floating_hook','image_only'].includes(compositionId))throw Error('Unsupported creative composition');
 const pixels=Buffer.alloc(width*height*4);
 if(compositionId==='image_only')return pngImage(width,height,pixels);
 const layout=thumbnailTextLayout(headline,width,height,placement);
 const {lines,scale,x,y,panelY,panelHeight,panelWidth}=layout;
 const recipe=require('./thumbnail-creative-styles').styleRecipe(styleId);
 if(!recipe)throw Error('Unsupported thumbnail art direction');
 // A soft edge gradient follows the text and leaves the rest of the frame
 // visible. The floating variant uses only a shadow and a short accent.
 if(compositionId==='edge_gradient'){
  const reach=Math.min(width,Math.ceil(Math.max(...layout.lineWidths)+x+width*.10));
  const center=panelY+panelHeight/2;
  const radius=Math.min(height*.26,panelHeight*.85);
  for(let yy=Math.max(0,Math.floor(center-radius));yy<Math.min(height,Math.ceil(center+radius));yy++){
   const vertical=Math.max(0,1-Math.abs(yy-center)/radius);
   for(let xx=0;xx<reach;xx++){
    const alpha=Math.round(190*Math.pow(Math.max(0,1-xx/reach),.65)*Math.pow(vertical,.35));
    pixels[(yy*width+xx)*4+3]=alpha;
   }
  }
 }else{
  const barY=Math.min(height-1,y+layout.glyphHeight+Math.round(scale*.8));
  if(lines.length===1)fillRect(pixels,width,height,x,barY,Math.min(Math.round(width*.16),layout.lineWidths[0]),Math.max(2,Math.round(scale*.33)),recipe.accent);
 }
 const stroke=Math.max(2,Math.round(scale*.24));
 for(let i=0;i<lines.length;i++){
  let left=x;
  for(const character of lines[i]){
   const glyph=THUMBNAIL_GLYPHS[character];
   if(glyph)for(let row=0;row<glyph.length;row++)for(let col=0;col<glyph[row].length;col++){
    if(glyph[row][col]!=='1')continue;
    const gx=left+col*scale,gy=y+i*9*scale+row*scale;
    fillRect(pixels,width,height,gx-stroke,gy-stroke,scale+2*stroke,scale+2*stroke,[0,0,0,255]);
   }
   left+=(character===' '?3:6)*scale;
  }
  left=x;
  for(const character of lines[i]){
   const glyph=THUMBNAIL_GLYPHS[character];
   if(glyph)for(let row=0;row<glyph.length;row++)for(let col=0;col<glyph[row].length;col++){
    if(glyph[row][col]!=='1')continue;
    fillRect(pixels,width,height,left+col*scale,y+i*9*scale+row*scale,scale,scale,[255,255,255,255]);
   }
   left+=(character===' '?3:6)*scale;
  }
 }
 return pngImage(width,height,pixels);
}

async function createThumbnail(inputPath, outputPath, { timestampSeconds = 0, headline } = {}) {
  if (!inputPath || !outputPath) throw new Error('A source video and thumbnail output path are required');
  const seek = Number(timestampSeconds);
  if (!Number.isFinite(seek) || seek < 0) throw new Error('Thumbnail timestamp must be non-negative');
  const source = await inspectMedia(inputPath);
  const size = thumbnailDimensions(source.width, source.height);
  const overlayPath = outputPath.replace(/\.[^.]+$/, '') + '-overlay.png';
  await fs.promises.writeFile(overlayPath, thumbnailOverlay(headline, size.width, size.height));
  try {
    await runFfmpeg([
      '-y', '-ss', String(seek), '-i', inputPath, '-i', overlayPath,
      '-filter_complex',
      `[0:v]scale=${size.width}:${size.height}:force_original_aspect_ratio=increase,` +
        `crop=${size.width}:${size.height}[base];` +
        '[base][1:v]overlay=0:0:format=auto,format=yuv420p[out]',
      '-map', '[out]', '-frames:v', '1', '-q:v', '2', outputPath
    ], 2 * 60 * 1000);
  } finally {
    await fs.promises.rm(overlayPath, { force: true }).catch(() => {});
  }
}


// Verify actual decoded source resolution and reject near-blank images.
// No upscaled SD source qualifies as native HD; this is not semantic review.
async function inspectThumbnailSource(inputPath){
 const source=await inspectImageDimensions(inputPath);
 if(source.width<1280||source.height<720||source.width>4096||source.height>4096||
    Math.abs(source.width/source.height-16/9)>.03)throw Object.assign(Error('Decoded HD landscape thumbnail source required'),{status:422});
 const path=require('node:path'),os=require('node:os');
 const dir=await fs.promises.mkdtemp(path.join(os.tmpdir(),'amaana-lumen-signal-'));
 try{
  const sample=path.join(dir,'gray.raw');
  await runFfmpeg(['-nostdin','-v','error','-xerror','-threads','1','-y','-i',inputPath,
   '-vf','scale=64:36:flags=area,format=gray','-frames:v','1','-threads','1','-f','rawvideo',sample],15000);
  const gray=await fs.promises.readFile(sample);
  const {thumbnailSourceSignal,thumbnailCompositionSignal}=require('./thumbnail-output-verification');
  const signal=thumbnailSourceSignal(gray);
  if(!signal.nonBlankSignal)throw Object.assign(Error('Thumbnail source is flat or lacks sufficient image detail'),{status:422});
  return {width:source.width,height:source.height,hdSourceGeometryVerified:true,...signal,composition:thumbnailCompositionSignal(gray)};
 }finally{await fs.promises.rm(dir,{recursive:true,force:true}).catch(()=>{});}
}

// Bounded, local preview for public-image visual advice. Caller owns privacy gates.
// Tiny RGB sample of a decoded, already geometry-validated thumbnail.
async function thumbnailReadbackSample(inputPath){
 const p=require('node:path'),os=require('node:os');
 const dir=await fs.promises.mkdtemp(p.join(os.tmpdir(),'amaana-thumbnail-compare-'));
 try{
  const file=p.join(dir,'rgb.raw');
  await runFfmpeg(['-nostdin','-v','error','-xerror','-threads','1','-y','-i',inputPath,
   '-vf','scale=64:36:flags=area,format=rgb24','-frames:v','1','-threads','1','-f','rawvideo',file],10000);
  const bytes=await fs.promises.readFile(file);
  if(bytes.length!==64*36*3)throw Error('Invalid thumbnail sample');
  return bytes;
 }finally{await fs.promises.rm(dir,{recursive:true,force:true}).catch(()=>{});}
}

// Decode a single original landscape frame without overlay, upscaling,
// soundtrack or generated content. Caller must establish source provenance.
async function extractOwnedThumbnailFrame(inputPath,outputPath,timestampSeconds){
 const media=await inspectMedia(inputPath);
 if(!Number.isFinite(timestampSeconds)||timestampSeconds<0||timestampSeconds>=media.durationSeconds||
    !Number.isFinite(media.durationSeconds)||!Number.isInteger(media.width)||!Number.isInteger(media.height)||
    media.width<1280||media.height<720||media.width>7680||media.height>4320||
    Math.abs(media.width/media.height-16/9)>.03)throw Error('Original landscape HD frame required');
 await runFfmpeg(['-nostdin','-v','error','-xerror','-n','-ss',String(timestampSeconds),'-threads','1','-i',inputPath,
  '-map','0:v:0','-vf','scale=1280:720:flags=lanczos,setsar=1','-frames:v','1','-threads','1','-q:v','2',outputPath],20000);
 const signal=await inspectThumbnailSource(outputPath);
 const bytes=await fs.promises.readFile(outputPath);
 const quality=require('./thumbnail-output-verification').verifyThumbnailOutput(bytes);
 if(quality.width!==1280||quality.height!==720)throw Error('Original thumbnail frame geometry mismatch');
 return {...signal,sha256:require('node:crypto').createHash('sha256').update(bytes).digest('hex'),
  timestampSeconds,sourceWidth:media.width,sourceHeight:media.height,decoded:true,
  semanticGameplayVerified:false,publication:false};
}

async function createLumenVisionSample(inputPath,outputPath){
 await runFfmpeg(['-nostdin','-v','error','-xerror','-threads','1','-y','-i',inputPath,
  '-vf','scale=512:288:force_original_aspect_ratio=decrease,pad=512:288:(ow-iw)/2:(oh-ih)/2','-frames:v','1','-threads','1','-q:v','5',outputPath],15000);
 const bytes=await fs.promises.readFile(outputPath);
 const {width,height}=require('./thumbnail-output-verification').jpegGeometry(bytes);
 if(width!==512||height!==288||bytes.length>256*1024)throw Error('Invalid bounded vision sample');
 return bytes;
}

async function createThumbnailFromImage(inputPath, outputPath, { headline, sourceWidth, sourceHeight, styleId=null, placement='bottom_left', maxWidth=3840, compositionId=null } = {}) {
  if (!inputPath || !outputPath || !String(headline || '').trim()) {
    throw new Error('A source thumbnail, output path, and headline are required');
  }
  // The CDN may return a fallback or placeholder rather than the advertised variant.
  // Decode the actual image geometry before allocating the overlay.
  const source = await inspectImageDimensions(inputPath);
  if (source.width < 480 || source.height < 270 || source.width > 4096 || source.height > 4096) {
    throw new Error('Thumbnail source geometry is outside supported bounds');
  }
  if(![1280,3840].includes(maxWidth))throw Error('Unsupported thumbnail width cap');
  const native=thumbnailDimensions(source.width,source.height);
  const width=Math.min(native.width,maxWidth),size={width,height:Math.round(width*9/16)};
  const recipe=styleId?require('./thumbnail-creative-styles').styleRecipe(styleId):null;
  if(styleId&&!recipe)throw Error('Unsupported thumbnail art direction');
  const overlayPath = outputPath.replace(/\.[^.]+$/, '') + '-overlay.png';
  await fs.promises.writeFile(overlayPath, compositionId?creativeThumbnailOverlay(headline,size.width,size.height,{styleId,placement,compositionId}):thumbnailOverlay(headline, size.width, size.height,{styleId,placement}));
  try {
    await runFfmpeg([
      '-filter_complex_threads', '1', '-threads', '1', '-y', '-i', inputPath, '-i', overlayPath,
      '-filter_complex',
      `[0:v]scale=${size.width}:${size.height}:force_original_aspect_ratio=increase,` +
        `crop=${size.width}:${size.height}${recipe?','+recipe.filter:''}[base];` +
        '[base][1:v]overlay=0:0:format=auto,format=yuv420p[out]',
      '-map', '[out]', '-frames:v', '1', '-q:v', '2', outputPath
    ], 2 * 60 * 1000);
    // Decode the generated JPEG with strict error handling before the
    // publisher can reserve a write or send the output to YouTube.
    await runFfmpeg([
      '-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode',
      '-threads', '1', '-i', outputPath, '-map', '0:v:0',
      '-frames:v', '1', '-f', 'null', '-'
    ], 30000);
  } finally {
    await fs.promises.rm(overlayPath, { force: true }).catch(() => {});
  }
}

function japaneseThumbnailHeadline(value){
  const text=String(value||'').normalize('NFC').trim();
  // Narrow filter grammar: no quotes, colons, expansions or control characters.
  if(!/^[A-Za-z0-9 \p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー]{1,18}$/u.test(text)||
     !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(text))return null;
  return text;
}

// Source-image renderer only. Publication still belongs to the existing
// publisher; this function cannot upload anything or use external services.
async function createJapaneseThumbnailFromImage(inputPath,outputPath,{headline,styleId=null,placement='bottom_left'}={}){
  const text=japaneseThumbnailHeadline(headline);
  if(!text||!inputPath||!outputPath)throw Error('Unsupported Japanese thumbnail headline');
  const pinned=require('../scripts/provision-japanese-font');
  if(!/^\/[A-Za-z0-9_./-]+$/.test(pinned.fontPath)||
     !pinned.validFont(await fs.promises.readFile(pinned.fontPath))||
     !pinned.validLicense(await fs.promises.readFile(pinned.licensePath)))throw Error('Verified Japanese font unavailable');
  const source=await inspectImageDimensions(inputPath);
  if(source.width<640||source.height<360||source.width>4096||source.height>4096)throw Error('Japanese thumbnail source geometry outside bounds');
  const width=Math.min(1280,Math.floor(Math.min(source.width,source.height*16/9)/16)*16),height=width*9/16;
  const path=require('node:path');
  const rasterDir=path.join(path.dirname(pinned.fontPath),'renderer');
  if((await fs.promises.readFile(path.join(rasterDir,'verified'),'utf8')).trim()!=='0.1.80')throw Error('Audited Japanese rasterizer unavailable');
  const {createCanvas,GlobalFonts}=require(path.join(rasterDir,'node_modules','@napi-rs','canvas'));
  if(!GlobalFonts.has('AmaanaNotoJP')&&!GlobalFonts.registerFromPath(pinned.fontPath,'AmaanaNotoJP'))throw Error('Japanese font registration failed');
  const canvas=createCanvas(width,height),ctx=canvas.getContext('2d');
  if(!['top_left','bottom_left'].includes(placement))throw Error('Unsupported thumbnail placement');
  const recipe=styleId?require('./thumbnail-creative-styles').styleRecipe(styleId):null;
  if(styleId&&!recipe)throw Error('Unsupported thumbnail art direction');
  const band=Math.round(height*0.25),panelWidth=Math.floor(width*.78),panelY=placement==='top_left'?Math.ceil(height*.045):height-band-Math.ceil(height*.045);
  let fontsize=Math.max(16,Math.min(Math.floor(height*0.102),Math.floor(panelWidth*0.86/[...text].length)));
  ctx.font=fontsize+'px AmaanaNotoJP';
  while(ctx.measureText(text).width>panelWidth*0.86&&fontsize>16){fontsize--;ctx.font=fontsize+'px AmaanaNotoJP';}
  if(ctx.measureText(text).width>panelWidth*0.86)throw Error('Japanese headline exceeds readable area');
  ctx.fillStyle='rgba(0,0,0,0.80)';ctx.fillRect(0,panelY,panelWidth,band);
  ctx.fillStyle=recipe?'rgb('+recipe.accent.slice(0,3).join(',')+')':'#ffd600';ctx.fillRect(0,panelY,Math.max(4,Math.round(width/100)),band);
  ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillStyle='#ffffff';
  ctx.fillText(text,panelWidth/2,panelY+band/2);
  const raster=ctx.getImageData(0,panelY,panelWidth,band).data;
  let lightPixels=0;
  for(let i=0;i<raster.length;i+=4)if(raster[i]>230&&raster[i+1]>230&&raster[i+2]>230&&raster[i+3]>240)lightPixels++;
  if(lightPixels<100)throw Error('Japanese overlay lacks visible text');
  const overlayPath=outputPath.replace(/\.[^.]+$/,'')+'-ja-overlay.png';
  try{
    await fs.promises.writeFile(overlayPath,canvas.toBuffer('image/png'));
    await runFfmpeg(['-nostdin','-v','error','-xerror','-filter_complex_threads','1','-threads','1','-y','-i',inputPath,'-i',overlayPath,
      '-filter_complex','[0:v]scale='+width+':'+height+':force_original_aspect_ratio=increase,crop='+width+':'+height+(recipe?','+recipe.filter:'')+'[base];[base][1:v]overlay=0:0:format=auto,format=yuv420p[out]',
      '-map','[out]','-frames:v','1','-threads','1','-q:v','3',outputPath],30000);
  }finally{await fs.promises.rm(overlayPath,{force:true}).catch(()=>{});}
  await runFfmpeg(['-nostdin','-v','error','-xerror','-err_detect','explode','-threads','1','-i',outputPath,
    '-map','0:v:0','-frames:v','1','-f','null','-'],10000);
  const quality=require('./thumbnail-output-verification').verifyThumbnailOutput(await fs.promises.readFile(outputPath));
  if(quality.width!==width||quality.height!==height)throw Error('Japanese thumbnail geometry mismatch');
  return {...quality,language:'ja',decoded:true,lightPixels,renderer:'canvas',publicationVerified:false};
}

module.exports = { convertLandscapeToShort, ownedHdShortLayout, renderOwnedHdShort, planOwnedHdShort, assembleHighlights, shortFromHighlight, inspectMedia, sampleGameplayFrames, sampleOwnedGameplayWindow,
  verifyGameplay, combineLiveScreenSegments, gameplayVisionStatus,
  validateHighlight, validateShort, createThumbnail, createThumbnailFromImage, thumbnailHeadline,
  thumbnailDimensions, thumbnailTextLayout, thumbnailOverlay, creativeThumbnailOverlay, japaneseThumbnailHeadline, createJapaneseThumbnailFromImage, inspectThumbnailSource, createLumenVisionSample, thumbnailReadbackSample, extractOwnedThumbnailFrame };
