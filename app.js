import { FilesetResolver, ObjectDetector } from './vendor/vision_bundle.mjs';
import { ALL_FORMATS, BlobSource, BufferTarget, CanvasSink, Conversion, Input, Mp4OutputFormat, Output, Quality } from './vendor/mediabunny.min.mjs';
import { ASPECTS, track, cropPath, personAt, nearest, signature, middle, merge } from './tracker.js';

const $ = (id) => document.getElementById(id);
const video = $('video'), ov = $('ov'), out = $('out'), seek = $('seek');
const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

const SAMPLE_FPS = 15;
const SIZES = { '9:16': [1080, 1920], '4:5': [1080, 1350], '1:1': [1080, 1080], '16:9': [1920, 1080] };

// state: empty → analyzing → ready ⇄ exporting
const S = window.fc = {
  state: 'empty', progress: 0, error: '', hint: '',
  input: null, track: null, fps: 30, url: '', name: '',
  samples: [], times: [], frame: { w: 0, h: 0 }, duration: 0,
  keyframes: new Map(),   // sample index → person box the user tapped
  history: [],            // tap order, for undo
  boxes: [], path: null,  // tracked person per sample, crop window over time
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
  if (S.state === 'analyzing' || S.state === 'exporting') return;
  video.pause();
  if (S.url) URL.revokeObjectURL(S.url);
  dropResult();
  S.input?.dispose();
  Object.assign(S, {
    state: 'analyzing', progress: 0, error: '', hint: '', url: URL.createObjectURL(file), name: file.name.replace(/\.[^.]*$/, ''),
    samples: [], times: [], keyframes: new Map(), history: [], boxes: [], path: null, preview: false,
    zoom: 1, input: new Input({ source: new BlobSource(file), formats: ALL_FORMATS }), track: null,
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
    await awake(analyze);
    S.state = 'ready';
    video.currentTime = 0;
  } catch (e) {
    console.error(e);
    S.error = e.message;
    S.state = 'empty';
  }
  render();
}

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
  const first = await S.track.getFirstTimestamp();
  const k = Math.min(1, 960 / Math.max(S.frame.w, S.frame.h));
  const sink = new CanvasSink(S.track, { width: Math.round(S.frame.w * k), height: Math.round(S.frame.h * k), fit: 'fill', poolSize: 2 });
  const wanted = Array.from({ length: Math.max(1, Math.ceil((S.duration - first) * SAMPLE_FPS)) }, (_, i) => first + i / SAMPLE_FPS);
  const samples = [];
  for await (const f of sink.canvasesAtTimestamps(wanted)) {
    if (!f || f.timestamp <= samples.at(-1)?.t) continue;  // low-fps source: same frame twice
    const sx = S.frame.w / f.canvas.width, sy = S.frame.h / f.canvas.height;
    const pixels = f.canvas.getContext('2d').getImageData(0, 0, f.canvas.width, f.canvas.height);
    const people = detect(det, f.canvas).map((b) => (
      { x: b.x * sx, y: b.y * sy, w: b.w * sx, h: b.h * sy, c: signature(pixels, b) }));
    samples.push({ t: f.timestamp, people });
    S.progress = f.timestamp / S.duration;
    if (samples.length % 4 === 0) { render(); await new Promise((r) => setTimeout(r)); }  // let the page breathe
  }
  if (!samples.length) throw new Error('영상에서 프레임을 읽지 못했어요.');
  if (!samples.some((s) => s.people.length)) throw new Error('이 영상에선 사람을 찾지 못했어요.');
  S.samples = samples;
  S.times = samples.map((s) => s.t);
}

// ---------- picking + tracking ----------

function rebuild() {
  dropResult();
  if (!S.keyframes.size) {
    Object.assign(S, { boxes: [], path: null, preview: false });
  } else {
    S.boxes = track(S.samples, S.keyframes);
    S.path = cropPath(S.samples, S.boxes, S.frame, ASPECTS[S.aspect], S.zoom);
  }
  const [w, h] = SIZES[S.aspect];
  if (out.width !== w || out.height !== h) { out.width = w; out.height = h; }
  drawTimeline();
  render();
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
    const like = S.boxes.slice(0, i + 1).findLast(Boolean) || S.boxes.find(Boolean);
    if (!like) {
      S.hint = '거기선 사람을 못 찾았어요. 노란 박스를 탭하거나 다른 장면에서 골라 보세요.';
      return render();
    }
    box = { x: p.x - like.w / 2, y: p.y - like.h / 2, w: like.w, h: like.h };
    S.hint = '사람이 안 잡힌 장면이라 탭한 자리로 맞췄어요.';
  }
  S.keyframes.set(i, box);
  S.history = S.history.filter((k) => k !== i).concat(i);
  rebuild();
});
out.addEventListener('click', () => { if (S.state === 'ready') toggle(); });

const toggle = () => { S.hint = ''; render(); video.paused ? video.play() : video.pause(); };
$('play').onclick = toggle;
$('undo').onclick = () => { S.hint = ''; S.keyframes.delete(S.history.pop()); rebuild(); };
$('preview').onclick = () => { S.preview = !S.preview; render(); };
$('zoom').oninput = (e) => { S.zoom = +e.target.value; rebuild(); };
$('aspect').onclick = (e) => {
  const v = e.target.dataset.v;
  if (v) { S.aspect = v; rebuild(); }
};
seek.oninput = () => { video.pause(); video.currentTime = +seek.value; };

// ---------- drawing ----------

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
    for (const p of S.samples[i].people) if (p !== S.boxes[i] && p.h > 0.4 * tallest) box(p, '#ffd60a', 2);
  }
  if (S.boxes[i]) box(S.boxes[i], '#30d158', 3);
}

// Under the scrubber: green where the person is tracked, red where they're lost, a dot per tap.
function drawTimeline() {
  const { ctx, w, h } = sized($('map'));
  if (!S.path) return;
  const X = (i) => (S.times[i] / S.duration) * w;
  S.boxes.forEach((b, i) => {
    ctx.fillStyle = b ? '#30d158' : '#ff453a';
    ctx.fillRect(X(i), h / 2 - 2, (i + 1 < S.times.length ? X(i + 1) : w) - X(i) + 0.5, 4);
  });
  ctx.fillStyle = '#fff';
  for (const k of S.keyframes.keys()) {
    ctx.beginPath();
    ctx.arc(Math.min(Math.max(X(k), 5), w - 5), h / 2, 5, 0, 7);
    ctx.fill();
  }
}
addEventListener('resize', drawTimeline);

/**
 * Draws one cropped output frame: the whole picture, scaled and shifted so the crop fills the canvas, with the logo
 * in the bottom right corner.
 * Not drawImage's source rectangle: Safari ignores it for decoded frames and squashes the full picture in.
 */
function drawCrop(t, draw) {
  const r = S.path.rectAt(t), ctx = out.getContext('2d', { alpha: false });
  ctx.imageSmoothingQuality = 'high';
  const kx = out.width / r.w, ky = out.height / r.h;
  draw(ctx, -r.x * kx, -r.y * ky, S.frame.w * kx, S.frame.h * ky);
  const short = Math.min(out.width, out.height), size = short * 0.06, gap = short * 0.04;
  ctx.drawImage($('logo'), out.width - size - gap, out.height - size - gap, size, size);
}

(function loop() {
  requestAnimationFrame(loop);
  if (S.state !== 'ready') return;
  const t = video.currentTime;
  drawOverlay(t);
  if (S.path && S.preview) drawCrop(t, (ctx, ...a) => ctx.drawImage(video, ...a));
  seek.value = t;
  $('time').textContent = `${clock(t)} / ${clock(S.duration)}`;
  $('play').classList.toggle('playing', !video.paused);
})();

// ---------- export ----------

// Re-encodes every source frame through the crop: original frame rate and sound, nothing dropped.
// ponytail: the finished file is held in memory, fine for clips of a few minutes; stream to OPFS if long ones crash.
async function exportVideo() {
  const [w, h] = SIZES[S.aspect];
  const fps = Math.min(S.fps, 60);
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  S.job = await Conversion.init({
    input: S.input, output,
    tracks: 'primary',      // iPhones add a second, spatial audio track
    trim: { start: 0 },     // keeps output time = source time, which the crop path is indexed by
    tags: {},               // don't copy the source's metadata (phones store the location there)
    video: {
      codec: 'avc', forceTranscode: true, allowTransformationMetadata: false,
      quality: new Quality({ bitrate: fps > 40 ? 20e6 : 14e6 }),
      ...(S.fps > 62 && { frameRate: 60 }),  // slow-mo source
      processedWidth: w, processedHeight: h,
      process: (sample) => {
        drawCrop(sample.timestamp, (ctx, ...a) => sample.draw(ctx, ...a));
        return out;
      },
    },
  });
  if (!S.job.isValid) throw new Error('이 영상은 변환할 수 없어요.');
  if (S.job.discardedTracks.some((d) => d.track.isAudioTrack() && d.reason !== 'discarded_by_user')) console.warn('audio dropped', S.job.discardedTracks);
  S.job.onProgress = (p) => { S.progress = p; render(); };
  await S.job.execute();
  return new File([output.target.buffer], `${S.name}-followcam.mp4`, { type: 'video/mp4' });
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

function render() {
  const busy = S.state === 'analyzing' || S.state === 'exporting';
  document.body.dataset.state = S.result ? 'done' : S.state;
  out.hidden = !(S.path && (S.preview || S.state === 'exporting'));
  $('controls').disabled = S.state !== 'ready';
  $('undo').disabled = !S.history.length;
  $('preview').disabled = $('save').disabled = $('zoom').disabled = !S.path;
  $('preview').setAttribute('aria-pressed', S.preview);
  for (const b of $('aspect').children) b.setAttribute('aria-pressed', b.dataset.v === S.aspect);
  seek.max = S.duration;

  const pct = Math.round(Math.min(S.progress, 1) * 100);
  $('bar').value = pct;
  $('pct').textContent = `${pct}%`;
  $('busyText').textContent = S.state === 'exporting' ? '영상 만드는 중' : '사람 찾는 중';
  $('cancel').hidden = S.state !== 'exporting';
  $('status').textContent = busy ? '화면을 켜 둔 채로 기다려 주세요.'
    : S.error || S.hint
    || (S.state === 'empty' ? ''
      : !S.path ? '따라갈 사람의 노란 박스를 탭하세요.'
      : S.preview ? '저장될 화면이에요.'
      : '엉뚱한 사람을 따라가면, 멈추고 맞는 사람을 탭하세요.');
  $('status').classList.toggle('err', !!S.error && !busy);
}
render();
