import { FilesetResolver, ObjectDetector } from './vendor/vision_bundle.mjs';
import { ALL_FORMATS, AudioSample, BlobSource, BufferTarget, canEncodeAudio, CanvasSink, Conversion, Input, Mp4OutputFormat, Output, Quality, VideoSample } from './vendor/mediabunny.min.mjs';
import { ASPECTS, SLOW, track, cropPath, personAt, nearest, signature, middle, merge, doubts, whose, slowAt, toggleSlow, slowMap, slowSound } from './tracker.js?v=1.1.0';  // same number as app.js in index.html: phones keep old files for a while

const $ = (id) => document.getElementById(id);
const video = $('video'), ov = $('ov'), out = $('out'), seek = $('seek');
const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

const SAMPLE_FPS = 15;
const SIZES = { '9:16': [1080, 1920], '4:5': [1080, 1350], '1:1': [1080, 1080], '16:9': [1920, 1080] };

// state: empty → opening → trim → analyzing → ready ⇄ exporting
const S = window.fc = {
  state: 'empty', progress: 0, error: '', hint: '',
  input: null, track: null, fps: 30, url: '', name: '',
  samples: [], times: [], frame: { w: 0, h: 0 }, duration: 0,
  from: 0, to: 0,         // the part of the video to use
  both: false,            // follow two people
  picks: [new Map(), new Map()],  // per person: sample index → box the user tapped
  history: [],            // picks before each change, for undo
  tracks: [], path: null, // per person: box per sample; crop window over time
  doubts: [],             // stretches worth a second look
  slows: [],              // [from, to] in source seconds
  aspect: '9:16', zoom: 1, preview: false, result: null, job: null,
};

// Phones stop decoding when the screen sleeps, so hold it awake during long work.
async function awake(work) {
  const lock = await navigator.wakeLock?.request('screen').catch(() => null);
  try { return await work(); } finally { lock?.release(); }
}

// Home is a plain link: reloading the page also stops any running work and frees its memory.
$('home').onclick = (e) => {
  if (S.state !== 'empty' && !confirm('처음으로 돌아갈까요? 저장하지 않은 작업은 사라져요.')) e.preventDefault();
};
$('help').onclick = () => { video.pause(); $('guide').showModal(); };

// ---------- load + analyze ----------

$('file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) load(file);
});

async function load(file) {
  if (busy()) return;
  video.pause();
  if (S.url) URL.revokeObjectURL(S.url);
  dropResult();
  S.input?.dispose();
  Object.assign(S, {
    state: 'opening', progress: 0, error: '', hint: '', url: URL.createObjectURL(file), name: file.name.replace(/\.[^.]*$/, ''),
    samples: [], times: [], both: false, picks: [new Map(), new Map()], history: [], tracks: [], path: null, doubts: [], slows: [],
    preview: false, zoom: 1, input: new Input({ source: new BlobSource(file), formats: ALL_FORMATS }), track: null,
  });
  $('zoom').value = 1;
  render();
  try {
    if (!window.VideoEncoder) throw new Error('이 브라우저에선 안 돼요. iOS를 최신으로 올리고 사파리에서 열어 주세요.');
    const track = S.track = await S.input.getPrimaryVideoTrack().catch(() => null);
    if (!track || !(await track.canDecode())) throw new Error('이 영상 형식은 읽을 수 없어요.');
    S.frame = { w: await track.getDisplayWidth(), h: await track.getDisplayHeight() };
    S.duration = await track.computeDuration();
    S.fps = (await track.computePacketStats(120)).averagePacketRate;
    video.src = S.url;
    video.load();
    Object.assign(S, { state: 'trim', from: 0, to: S.duration });
    video.currentTime = 0;
  } catch (e) {
    console.error(e);
    S.error = e.message;
    S.state = 'empty';
  }
  drawTimeline();
  render();
}

// Keep only part of the video: everything after this looks at from..to alone.
const SHORTEST = 0.5;
$('from').onclick = () => {
  S.from = Math.max(0, Math.min(video.currentTime, S.duration - SHORTEST));
  if (S.to < S.from + SHORTEST) S.to = S.duration;
  drawTimeline();
  render();
};
$('to').onclick = () => {
  S.to = Math.min(S.duration, Math.max(video.currentTime, SHORTEST));
  if (S.from > S.to - SHORTEST) S.from = 0;
  drawTimeline();
  render();
};
$('start').onclick = async () => {
  if (S.state !== 'trim') return;
  video.pause();
  Object.assign(S, { state: 'analyzing', progress: 0, error: '' });
  render();
  try {
    await awake(analyze);
    S.state = 'ready';
    video.currentTime = S.from;
  } catch (e) {
    console.error(e);
    S.error = e.message;
    S.state = 'trim';
  }
  drawTimeline();
  render();
};

let detector;  // loaded once, reused for every video
async function getDetector() {
  // ponytail: CPU (wasm) delegate; GPU is faster but flaky on some iOS versions.
  return detector ??= await ObjectDetector.createFromOptions(await FilesetResolver.forVisionTasks('./vendor'), {
    baseOptions: { modelAssetPath: './vendor/efficientdet_lite0.tflite' },
    runningMode: 'IMAGE', scoreThreshold: 0.3, maxResults: 20, categoryAllowlist: ['person'],
  });
}

// The model shrinks its input to 320x320, so in a wide shot it misses people. Look at the middle square too.
// ponytail: twice the work per frame. Squares at both ends as well made it 4x for almost no gain on test clips.
const square = document.createElement('canvas');
function detect(det, frame) {
  const look = (src, tile) => det.detect(src).detections.map(({ boundingBox: b, categories }) => (
    { x: b.originX + (tile?.x || 0), y: b.originY + (tile?.y || 0), w: b.width, h: b.height, s: categories[0].score, tile }));
  const found = look(frame);
  const t = middle(frame.width, frame.height);
  if (t) {
    square.width = square.height = t.side;
    // No source rectangle: WebKit ignores it for decoded frames.
    square.getContext('2d').drawImage(frame, -t.x, -t.y);
    found.push(...look(square, t));
  }
  return merge(found, frame.width, frame.height);
}

// Decodes the file itself (no playback), so every phone gets the same evenly spaced samples however slow it is.
async function analyze() {
  const det = await getDetector();
  const first = Math.max(await S.track.getFirstTimestamp(), S.from);
  const k = Math.min(1, 960 / Math.max(S.frame.w, S.frame.h));
  const sink = new CanvasSink(S.track, { width: Math.round(S.frame.w * k), height: Math.round(S.frame.h * k), fit: 'fill', poolSize: 2 });
  const wanted = Array.from({ length: Math.max(1, Math.ceil((S.to - first) * SAMPLE_FPS)) }, (_, i) => first + i / SAMPLE_FPS);
  const samples = [];
  for await (const f of sink.canvasesAtTimestamps(wanted)) {
    if (!f || f.timestamp <= samples.at(-1)?.t) continue;  // low-fps source: same frame twice
    const sx = S.frame.w / f.canvas.width, sy = S.frame.h / f.canvas.height;
    const pixels = f.canvas.getContext('2d').getImageData(0, 0, f.canvas.width, f.canvas.height);
    const people = detect(det, f.canvas).map((b) => (
      { x: b.x * sx, y: b.y * sy, w: b.w * sx, h: b.h * sy, c: signature(pixels, b) }));
    samples.push({ t: f.timestamp, people });
    S.progress = (f.timestamp - S.from) / (S.to - S.from);
    if (samples.length % 4 === 0) { render(); await new Promise((r) => setTimeout(r)); }  // let the page breathe
  }
  if (!samples.length) throw new Error('영상에서 프레임을 읽지 못했어요.');
  if (!samples.some((s) => s.people.length)) throw new Error('여기선 사람을 찾지 못했어요. 다른 구간을 골라 보세요.');
  S.samples = samples;
  S.times = samples.map((s) => s.t);
}

// ---------- picking + tracking ----------

function rebuild() {
  dropResult();
  const [a, b] = S.picks;
  if (!a.size) {
    Object.assign(S, { tracks: [], path: null, doubts: [], preview: false });
  } else {
    const first = track(S.samples, a);
    S.tracks = S.both ? [first, track(S.samples, b, first)] : [first];
    S.path = cropPath(S.samples, S.tracks, S.frame, ASPECTS[S.aspect], S.zoom);
    S.doubts = S.tracks.flatMap((boxes, k) => doubts(S.samples, boxes, S.picks[k], S.tracks[1 - k])).sort((p, q) => p.from - q.from);
  }
  const [w, h] = SIZES[S.aspect];
  if (out.width !== w || out.height !== h) { out.width = w; out.height = h; }
  drawTimeline();
  render();
}

function remember() {
  S.history.push({ both: S.both, zoom: S.zoom, picks: S.picks.map((keys) => new Map(keys)) });
}

function dropResult() {
  if (S.result) URL.revokeObjectURL(S.result.url);
  S.result = null;
}

ov.addEventListener('click', (e) => {
  if (S.state !== 'ready') return;
  if (!video.paused) return video.pause();
  const { s, ox, oy } = fit();
  const p = { x: (e.offsetX - ox) / s, y: (e.offsetY - oy) / s };
  if (p.x < 0 || p.y < 0 || p.x > S.frame.w || p.y > S.frame.h) return;
  const i = nearest(S.times, video.currentTime);
  let box = personAt(p, S.samples[i].people);
  S.hint = '';
  if (!box) {
    // Nobody detected here. Mid-correction, pin the camera to the tap using the person's last known size.
    const like = S.tracks.map((boxes) => boxes.slice(0, i + 1).findLast(Boolean) || boxes.find(Boolean)).find(Boolean);
    if (!like) {
      S.hint = '거기선 사람을 못 찾았어요. 노란 박스를 탭하거나 다른 장면에서 골라 보세요.';
      return render();
    }
    box = { x: p.x - like.w / 2, y: p.y - like.h / 2, w: like.w, h: like.h };
    S.hint = '사람이 안 잡힌 장면이라 탭한 자리로 맞췄어요.';
  }
  let k = 0;
  if (S.both && S.picks[0].size) {
    k = S.tracks.findIndex((boxes) => boxes[i] === box);  // already followed: a tap confirms them
    if (!S.picks[1].size) {
      if (k === 0) { S.hint = '이미 고른 사람이에요. 같이 담을 다른 사람을 탭하세요.'; return render(); }
      k = 1;
    } else if (k < 0) {
      k = whose(box, S.picks, S.tracks, i);
    }
  }
  remember();
  S.picks[k].set(i, box);
  rebuild();
});
out.addEventListener('click', () => { if (S.state === 'ready') toggle(); });

const toggle = () => {
  S.hint = '';
  render();
  if (!video.paused) return video.pause();
  const [from, to] = span();
  if (video.ended || video.currentTime >= to - 0.05) video.currentTime = from;
  video.play();
};
$('play').onclick = toggle;
$('undo').onclick = () => {
  const { both, zoom, picks } = S.history.pop();
  if (both !== S.both) S.zoom = +($('zoom').value = zoom);
  Object.assign(S, { hint: '', both, picks });
  rebuild();
};
$('who').onclick = (e) => {
  const both = e.target.dataset.v === '2';
  if (!e.target.dataset.v || both === S.both) return;
  remember();
  // Two people: let the camera tighten when they're close. One: start from the widest crop.
  Object.assign(S, { both, hint: '', zoom: +($('zoom').value = both ? 2 : 1) });
  if (!both) S.picks[1] = new Map();
  rebuild();
};
$('slow').onclick = () => {
  dropResult();
  S.hint = '';
  S.slows = toggleSlow(S.slows, Math.min(video.currentTime, S.to - 0.01), S.from, S.to);
  drawTimeline();
  render();
};
// The first doubtful spot past the playhead, else the first of all.
$('next').onclick = () => {
  video.pause();
  const at = (d) => S.times[d.look];
  const spots = [...S.doubts].sort((a, b) => a.look - b.look);
  video.currentTime = at(spots.find((d) => at(d) > video.currentTime + 0.05) || spots[0]);
  S.hint = S.both ? '두 사람이 다 초록 박스인지 보세요. 아니면 빠진 사람을 탭하세요.' : '초록 박스가 맞는 사람인지 보고, 맞는 사람을 탭하세요. 그러면 표시가 없어져요.';
  render();
};
$('preview').onclick = () => { S.preview = !S.preview; render(); };
$('zoom').oninput = (e) => { S.zoom = +e.target.value; rebuild(); };
$('aspect').onclick = (e) => {
  const v = e.target.dataset.v;
  if (v) { S.aspect = v; rebuild(); }
};
seek.oninput = () => { video.pause(); video.currentTime = +seek.value; };

// ---------- drawing ----------

/** What the scrubber covers: the whole video while trimming, then only the chosen part. */
const span = () => (S.state === 'trim' ? [0, S.duration] : [S.from, S.to]);

function fit() {
  const cw = ov.clientWidth, ch = ov.clientHeight;
  const s = Math.min(cw / S.frame.w, ch / S.frame.h);
  return { s, ox: (cw - S.frame.w * s) / 2, oy: (ch - S.frame.h * s) / 2 };
}

function sized(canvas) {
  const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function drawOverlay(t) {
  const { ctx } = sized(ov);
  if (S.state !== 'ready') return;
  const { s, ox, oy } = fit();
  const R = (b) => [ox + b.x * s, oy + b.y * s, b.w * s, b.h * s];
  const box = (b, color, width) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.roundRect(...R(b), 8);
    ctx.stroke();
  };
  if (S.path) {
    const c = R(S.path.rectAt(t));
    ctx.fillStyle = 'rgba(0,0,0,.6)';
    ctx.beginPath();
    ctx.rect(ox, oy, S.frame.w * s, S.frame.h * s);
    ctx.rect(...c);
    ctx.fill('evenodd');
    ctx.strokeStyle = 'rgba(255,255,255,.9)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(...c);
  }
  const i = nearest(S.times, t);
  if (video.paused) {
    // Leave spectators and head-only boxes unmarked, or a busy gym is all yellow.
    const tallest = Math.max(0, ...S.samples[i].people.map((p) => p.h));
    for (const p of S.samples[i].people) if (!S.tracks.some((boxes) => boxes[i] === p) && p.h > 0.4 * tallest) box(p, '#ffd60a', 2);
  }
  for (const boxes of S.tracks) if (boxes[i]) box(boxes[i], '#30d158', 3);
}

// Under the scrubber. Trimming: the chosen part. After: green where they're tracked, red where someone is lost, thick
// orange where it's worth a look, a dot per tap, and a blue line below for slow motion.
function drawTimeline() {
  const { ctx, w } = sized($('map')), [from, to] = span(), mid = 6;
  const X = (t) => ((t - from) / (to - from)) * w;
  const bar = (a, b, colour, y, h) => { ctx.fillStyle = colour; ctx.fillRect(X(a), y, Math.max(X(b) - X(a), 2), h); };
  if (S.state === 'trim') {
    bar(from, to, '#48484a', mid - 2, 4);
    bar(S.from, S.to, '#30d158', mid - 4, 8);
    return;
  }
  for (const [a, b] of S.slows) bar(a, b, '#0a84ff', 13, 3);
  if (!S.path) return;
  const chosen = S.tracks.filter((_, k) => S.picks[k].size), end = (i) => S.times[i + 1] ?? to;
  S.times.forEach((t, i) => bar(t, end(i) + 0.01, chosen.every((boxes) => boxes[i]) ? '#30d158' : '#ff453a', mid - 2, 4));
  for (const d of S.doubts) bar(S.times[d.from], Math.max(end(d.to), S.times[d.from] + (to - from) / 60), '#ff9f0a', mid - 4, 8);
  ctx.fillStyle = '#fff';
  for (const i of S.picks.flatMap((keys) => [...keys.keys()])) {
    ctx.beginPath();
    ctx.arc(Math.min(Math.max(X(S.times[i]), 5), w - 5), mid, 5, 0, 7);
    ctx.fill();
  }
}
addEventListener('resize', drawTimeline);

/**
 * Draws one cropped output frame: the whole picture, scaled and shifted so the crop fills the canvas, with the logo
 * in the bottom right corner. Reels covers that corner (and the top 14%, and 6% at the sides), so in 9:16 it sits at the
 * upper right, just inside.
 * Not drawImage's source rectangle: Safari ignores it for decoded frames and squashes the full picture in.
 */
function drawCrop(t, draw) {
  const r = S.path.rectAt(t), ctx = out.getContext('2d', { alpha: false });
  ctx.imageSmoothingQuality = 'high';
  const kx = out.width / r.w, ky = out.height / r.h;
  draw(ctx, -r.x * kx, -r.y * ky, S.frame.w * kx, S.frame.h * ky);
  const short = Math.min(out.width, out.height), size = short * 0.06, gap = short * 0.04;
  if (S.aspect === '9:16') ctx.drawImage($('logo'), out.width * 0.94 - size, out.height * 0.15, size, size);
  else ctx.drawImage($('logo'), out.width - size - gap, out.height - size - gap, size, size);
}

(function loop() {
  requestAnimationFrame(loop);
  if (S.state !== 'ready' && S.state !== 'trim') return;
  const [from, to] = span();
  if (!video.paused && video.currentTime >= to) { video.pause(); video.currentTime = to; }
  const t = Math.min(Math.max(video.currentTime, from), to), slow = !!slowAt(S.slows, t);
  drawOverlay(t);
  if (S.path && S.preview) drawCrop(t, (ctx, ...a) => ctx.drawImage(video, ...a));
  const speed = slow ? SLOW : 1;
  if (video.playbackRate !== speed) video.playbackRate = speed;
  if (($('slow').getAttribute('aria-pressed') === 'true') !== slow) $('slow').setAttribute('aria-pressed', slow);
  seek.value = t;
  $('time').textContent = `${clock(t - from)} / ${clock(to - from)}`;
  $('play').classList.toggle('playing', !video.paused);
})();

// ---------- export ----------

// Re-encodes every source frame through the crop: original frame rate and sound, nothing dropped. Slow stretches keep
// the source's frames and show them for longer.
// ponytail: the finished file is held in memory, fine for clips of a few minutes; stream to OPFS if long ones crash.
async function exportVideo() {
  const [w, h] = SIZES[S.aspect];
  const fps = Math.min(S.fps, 60), map = slowMap(S.slows, S.from);
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  let slot = -1;
  S.job = await Conversion.init({
    input: S.input, output,
    tracks: 'primary',      // iPhones add a second, spatial audio track
    trim: { start: S.from, end: S.to < S.duration ? S.to : undefined },
    tags: {},               // don't copy the source's metadata (phones store the location there)
    video: {
      codec: 'avc', forceTranscode: true, allowTransformationMetadata: false,
      quality: new Quality({ bitrate: fps > 40 ? 20e6 : 14e6 }),
      processedWidth: w, processedHeight: h,
      process: (sample) => {
        const t = sample.timestamp + S.from, at = map.out(t);
        // A 120/240 fps source: one frame per 1/60 s of the result, so slow stretches still use the extra frames.
        if (S.fps > 62) {
          const n = Math.floor(at * 60 + 1e-3);
          if (n === slot) return null;
          slot = n;
        }
        drawCrop(t, (ctx, ...a) => sample.draw(ctx, ...a));
        return new VideoSample(out, { timestamp: at, duration: map.out(t + sample.duration) - at });
      },
    },
    ...(S.slows.length && { audio: await slowAudio(map) }),
  });
  if (!S.job.isValid) throw new Error('이 영상은 변환할 수 없어요.');
  if (S.job.discardedTracks.some((d) => d.track.isAudioTrack() && d.reason !== 'discarded_by_user')) console.warn('audio dropped', S.job.discardedTracks);
  S.job.onProgress = (p) => { S.progress = p; render(); };
  await S.job.execute();
  return new File([output.target.buffer], `${S.name}-followcam.mp4`, { type: 'video/mp4' });
}

/** Conversion options that stretch the sound along with the picture; drops it where the browser can't encode sound. */
async function slowAudio(map) {
  const source = await S.input.getPrimaryAudioTrack();
  if (!source) return {};
  const shape = { numberOfChannels: await source.getNumberOfChannels(), sampleRate: await source.getSampleRate() };
  if (!(await canEncodeAudio('aac', shape))) {
    S.hint = '이 기기에선 슬로모션에 소리를 넣을 수 없어서 소리 없이 만들었어요.';
    return { discard: true };
  }
  let tail = null;
  return {
    codec: 'aac', forceTranscode: true,
    process: (sample) => {
      const { sampleRate, numberOfChannels, numberOfFrames } = sample;
      const channels = Array.from({ length: numberOfChannels }, (_, planeIndex) => {
        const plane = new Float32Array(numberOfFrames);
        sample.copyTo(plane, { planeIndex, format: 'f32-planar' });
        return plane;
      });
      const slowed = slowSound(channels, sampleRate, sample.timestamp + S.from, map, tail);
      tail = channels.map((c) => c.at(-1));
      const frames = slowed.channels[0].length, data = new Float32Array(frames * numberOfChannels);
      if (!frames) return null;
      slowed.channels.forEach((c, k) => data.set(c, k * frames));
      return new AudioSample({ data, format: 'f32-planar', numberOfChannels, sampleRate, timestamp: slowed.at });
    },
  };
}

$('save').onclick = async () => {
  if (!S.path || S.state !== 'ready') return;
  video.pause();
  dropResult();
  Object.assign(S, { state: 'exporting', progress: 0, error: '', hint: '' });
  render();
  try {
    const file = await awake(exportVideo);
    S.result = { file, url: URL.createObjectURL(file) };
    $('resultVideo').src = S.result.url;
    $('download').href = S.result.url;
    $('download').download = file.name;
  } catch (e) {
    if (S.job?.state !== 'canceled') { console.error(e); S.error = `저장하지 못했어요. ${e.message}`; }
  }
  S.job = null;
  S.state = 'ready';
  render();
};
$('cancel').onclick = () => S.job?.cancel();

$('share').onclick = async () => {
  const { file } = S.result;
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); } catch { /* user closed the sheet */ }
  } else {
    $('download').click();
  }
};
$('back').onclick = () => { $('resultVideo').pause(); dropResult(); render(); };

// ---------- panel ----------

const busy = () => ['opening', 'analyzing', 'exporting'].includes(S.state);

function render() {
  document.body.dataset.state = S.result ? 'done' : S.state;
  out.hidden = !(S.path && (S.preview || S.state === 'exporting'));
  $('controls').disabled = S.state !== 'ready' && S.state !== 'trim';
  $('undo').disabled = !S.history.length;
  $('preview').disabled = $('save').disabled = $('zoom').disabled = !S.path;
  $('preview').setAttribute('aria-pressed', S.preview);
  for (const b of $('aspect').children) b.setAttribute('aria-pressed', b.dataset.v === S.aspect);
  for (const b of $('who').children) b.setAttribute('aria-pressed', (b.dataset.v === '2') === S.both);
  $('next').textContent = `확인할 곳 ${S.doubts.length}`;
  $('next').disabled = !S.doubts.length;
  [seek.min, seek.max] = span();

  const pct = Math.round(Math.min(S.progress, 1) * 100);
  $('bar').value = pct;
  $('pct').textContent = `${pct}%`;
  $('busyText').textContent = { opening: '영상 여는 중', exporting: '영상 만드는 중' }[S.state] || '사람 찾는 중';
  $('cancel').hidden = S.state !== 'exporting';
  $('status').textContent = busy() ? '화면을 켜 둔 채로 기다려 주세요.'
    : S.error || S.hint
    || (S.state === 'empty' ? ''
      : S.state === 'trim' ? `쓸 부분만 남기세요. 짧을수록 빨리 끝나요. 지금 ${(S.to - S.from).toFixed(1)}초`
      : !S.path ? (S.both ? '같이 담을 두 사람을 차례로 탭하세요.' : '따라갈 사람의 노란 박스를 탭하세요.')
      : S.both && !S.picks[1].size ? '이제 같이 담을 다른 사람을 탭하세요.'
      : S.path.tight > 0.1 ? `${S.aspect}에는 둘이 다 안 들어가는 장면이 있어요. 더 넓은 비율을 골라 보세요.`
      : S.preview ? '저장될 화면이에요.'
      : '엉뚱한 사람을 따라가면, 멈추고 맞는 사람을 탭하세요.');
  $('note').textContent = S.hint;
  $('note').hidden = !S.hint;
  $('status').classList.toggle('err', !!S.error && !busy());
}
render();
