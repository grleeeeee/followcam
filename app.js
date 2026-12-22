import { FilesetResolver, ObjectDetector } from './vendor/vision_bundle.mjs';
import { ALL_FORMATS, BlobSource, BufferTarget, CanvasSink, Conversion, Input, Mp4OutputFormat, Output, Quality } from './vendor/mediabunny.min.mjs';
import { ASPECTS, track, trackBoth, cropPath, personAt, nearest, signature, middle, merge, doubts, whose, repick } from './tracker.js?v=1.4.1';  // same number as app.js in index.html: phones keep old files for a while

const $ = (id) => document.getElementById(id);
const video = $('video'), ov = $('ov'), out = $('out'), seek = $('seek');
const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

const SAMPLE_FPS = 15;
// 붙으면 확대, per ratio: about as tight as 거리에 맞춰 gets when they're close. 9:16 has the least room at the sides.
const CLOSE_UP = { '9:16': 1.3, '4:5': 1.5, '1:1': 1.8, '16:9': 2 };
const SIZES = { '9:16': [1080, 1920], '4:5': [1080, 1350], '1:1': [1080, 1080], '16:9': [1920, 1080] };

// state: empty → opening → trim → analyzing → ready ⇄ exporting
const S = window.fc = {
  state: 'empty', progress: 0, error: '', hint: '',
  input: null, track: null, fps: 30, url: '', name: '',
  samples: [], times: [], frame: { w: 0, h: 0 }, duration: 0,
  from: 0, to: 0,         // the part of the video to use
  both: false,            // follow two people
  picks: [new Map(), new Map()],  // per person: sample index → box the user tapped, or {not: box} where they let one go
  sure: [new Map(), new Map()],   // per person: sample index → box the user said is right
  at: -1,                 // the doubtful spot being looked at (its sample index)
  history: [],            // picks before each change, for undo
  tracks: [], path: null, // per person: box per sample; crop window over time
  doubts: [],             // stretches worth a second look
  aspect: '9:16', zoom: 1, upClose: false, preview: false, result: null, job: null,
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
    samples: [], times: [], both: false, picks: [new Map(), new Map()], sure: [new Map(), new Map()], at: -1, history: [], tracks: [], path: null, doubts: [],
    preview: false, zoom: 1, upClose: false, input: new Input({ source: new BlobSource(file), formats: ALL_FORMATS }), track: null,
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

/** The taps that count for person k. Following one, letting go doesn't exist. */
const live = (k) => (S.both ? S.picks[k] : new Map([...S.picks[k]].filter(([, b]) => !b.not)));

function rebuild() {
  dropResult();
  const keys = [live(0), live(1)];
  if (!keys[0].size && !keys[1].size) {
    Object.assign(S, { tracks: [], path: null, doubts: [], preview: false });
  } else {
    S.tracks = S.both ? trackBoth(S.samples, keys) : [track(S.samples, keys[0])];
    S.path = cropPath(S.samples, S.tracks, S.frame, ASPECTS[S.aspect], S.zoom, S.upClose);
    S.doubts = S.tracks.flatMap((boxes, k) => doubts(S.samples, boxes, keys[k], S.tracks[1 - k], S.sure[k]).map((d) => ({ ...d, k }))).sort((p, q) => p.from - q.from);
  }
  const [w, h] = SIZES[S.aspect];
  if (out.width !== w || out.height !== h) { out.width = w; out.height = h; }
  drawTimeline();
  render();
}

const nobody = () => ({ picks: [new Map(), new Map()], sure: [new Map(), new Map()] });

/** view: this step changes the zoom too, so undo puts it back. */
function remember(view = false) {
  const copy = (maps) => maps.map((m) => new Map(m));
  S.history.push({ view, both: S.both, zoom: S.zoom, upClose: S.upClose, picks: copy(S.picks), sure: copy(S.sure) });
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
  const held = S.both ? [...new Set(S.tracks.map((boxes) => boxes[i]).filter(Boolean))] : [];
  const out = [0, 1].filter((n) => S.picks[n].get(i)?.not);  // let go right here
  const together = held.length === 1 && !out.length && S.tracks.every((boxes) => boxes[i]);  // one hides the other: one box for both
  const anyone = [...new Set([...S.samples[i].people, ...held])];
  // Both in place: a tap can only let one go, so a green box wins even behind a bigger yellow one.
  let box = (held.length === 2 && personAt(p, held)) || personAt(p, anyone);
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
  if (S.both) {
    if (held.includes(box)) {
      remember();
      if (together) {
        for (const n of [0, 1]) S.sure[n].set(i, box);
        S.hint = '둘이 겹친 장면으로 확인했어요.';
        return rebuild();
      }
      // Let go from here to the next tap only: what was fixed elsewhere stays.
      const keys = S.picks[[0, 1].find((n) => S.tracks[n][i] === box && !out.includes(n))];
      keys.set(i, { not: box });
      if ([...keys.values()].every((b) => b.not)) keys.clear();
      S.hint = keys.size ? '해제했어요. 맞는 사람을 탭하거나, 겹쳐 있으면 그냥 넘어가세요.' : '해제했어요. 대신 따라갈 사람을 탭하세요.';
      return rebuild();
    }
    k = [0, 1].findIndex((n) => !live(n).size);
    if (k < 0) {
      const lost = out.length ? out : [0, 1].filter((n) => together || !S.tracks[n][i]);
      if (!lost.length) {  // guessing whom to swap out went wrong too often
        S.hint = '이미 두 명이에요. 뺄 사람의 초록 박스를 먼저 탭해서 해제하세요.';
        return render();
      }
      k = lost.length === 1 ? lost[0] : whose(box, S.picks);
    }
  }
  remember();
  S.picks[k] = repick(S.picks[k], box).set(i, box);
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
  const { view, both, zoom, upClose, picks, sure } = S.history.pop();
  if (view) Object.assign(S, { upClose, zoom: +($('zoom').value = zoom) });
  Object.assign(S, { hint: '', both, picks, sure });
  rebuild();
};
// Back to right after 사람 찾기: the people found stay, every choice goes. Undo brings it all back.
$('reset').onclick = () => {
  video.pause();
  remember(true);
  Object.assign(S, nobody(), { both: false, upClose: false, hint: '', at: -1, zoom: +($('zoom').value = 1) });
  rebuild();
};
$('who').onclick = (e) => {
  const both = e.target.dataset.v === '2';
  if (!e.target.dataset.v || both === S.both) return;
  remember(true);
  // Two people: let the camera tighten when they're close. One: start from the widest crop.
  Object.assign(S, { both, upClose: false, hint: '', zoom: +($('zoom').value = both ? 2 : 1) });
  if (!both && S.picks.every((m) => m.size)) Object.assign(S, nobody());  // which of the two? ask
  else if (!both && !S.picks[0].size) { S.picks.reverse(); S.sure.reverse(); }  // keep whoever is still followed
  rebuild();
};
/** The doubts being looked at, while the playhead is still around there. */
const here = () => S.doubts.filter((d) => d.look === S.at && Math.abs(video.currentTime - S.times[d.look]) < 1);
// Looking at a doubtful spot: it's right, so settle it. Then on to the first one past the playhead, else the first of all.
$('next').onclick = () => {
  video.pause();
  const fine = here();
  if (fine.length) {
    remember();
    for (const { k, look } of fine) S.sure[k].set(look, S.tracks[k][look]);
    S.hint = '다 확인했어요. 한 번 재생해 보고 저장하세요.';
    rebuild();
    if (!S.doubts.length) return;
  }
  const at = (d) => S.times[d.look];
  const spots = [...S.doubts].sort((a, b) => a.look - b.look), spot = spots.find((d) => at(d) > video.currentTime + 0.05) || spots[0];
  S.at = spot.look;
  video.currentTime = at(spot);
  S.hint = S.both ? '맞으면 ‘맞아요, 다음’, 틀린 박스는 탭해서 해제하세요.' : '맞으면 ‘맞아요, 다음’, 아니면 맞는 사람을 탭하세요.';
  render();
};
$('preview').onclick = () => { S.preview = !S.preview; render(); };
$('mode').onclick = (e) => {
  const upClose = e.target.dataset.v === 'close';
  if (!e.target.dataset.v || upClose === S.upClose) return;
  Object.assign(S, { upClose, hint: '', zoom: +($('zoom').value = upClose ? CLOSE_UP[S.aspect] : 2) });
  rebuild();
};
$('zoom').oninput = (e) => { S.zoom = +e.target.value; rebuild(); };
$('aspect').onclick = (e) => {
  const v = e.target.dataset.v;
  if (!v || v === S.aspect) return;
  S.aspect = v;
  if (S.upClose) S.zoom = +($('zoom').value = CLOSE_UP[v]);
  rebuild();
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
// orange where it's worth a look, and a dot per tap.
function drawTimeline() {
  const { ctx, w } = sized($('map')), [from, to] = span(), mid = 6;
  const X = (t) => ((t - from) / (to - from)) * w;
  const bar = (a, b, colour, y, h) => { ctx.fillStyle = colour; ctx.fillRect(X(a), y, Math.max(X(b) - X(a), 2), h); };
  if (S.state === 'trim') {
    bar(from, to, '#48484a', mid - 2, 4);
    bar(S.from, S.to, '#30d158', mid - 4, 8);
    return;
  }
  if (!S.path) return;
  const chosen = S.tracks.filter((_, k) => live(k).size), end = (i) => S.times[i + 1] ?? to;
  S.times.forEach((t, i) => bar(t, end(i) + 0.01, chosen.every((boxes) => boxes[i]) ? '#30d158' : '#ff453a', mid - 2, 4));
  for (const d of S.doubts) bar(S.times[d.from], Math.max(end(d.to), S.times[d.from] + (to - from) / 60), '#ff9f0a', mid - 4, 8);
  ctx.fillStyle = '#fff';
  for (const i of [0, 1].flatMap((k) => [...live(k).keys()])) {
    ctx.beginPath();
    ctx.arc(Math.min(Math.max(X(S.times[i]), 5), w - 5), mid, 5, 0, 7);
    ctx.fill();
  }
}
addEventListener('resize', drawTimeline);

/**
 * Draws one cropped output frame: the whole picture, scaled and shifted so the crop fills the canvas.
 * Not drawImage's source rectangle: Safari ignores it for decoded frames and squashes the full picture in.
 */
function drawCrop(t, draw) {
  const r = S.path.rectAt(t), ctx = out.getContext('2d', { alpha: false });
  ctx.imageSmoothingQuality = 'high';
  const kx = out.width / r.w, ky = out.height / r.h;
  draw(ctx, -r.x * kx, -r.y * ky, S.frame.w * kx, S.frame.h * ky);
}

(function loop() {
  requestAnimationFrame(loop);
  if (S.state !== 'ready' && S.state !== 'trim') return;
  const [from, to] = span();
  if (!video.paused && video.currentTime >= to) { video.pause(); video.currentTime = to; }
  const t = Math.min(Math.max(video.currentTime, from), to);
  drawOverlay(t);
  if (S.path && S.preview) drawCrop(t, (ctx, ...a) => ctx.drawImage(video, ...a));
  seek.value = t;
  $('time').textContent = `${clock(t - from)} / ${clock(to - from)}`;
  $('play').classList.toggle('playing', !video.paused);
  $('next').textContent = here().length ? '맞아요, 다음' : `확인할 곳 ${S.doubts.length}`;
})();

// ---------- export ----------

// Re-encodes every source frame through the crop: original frame rate and sound, nothing dropped.
// ponytail: the finished file is held in memory, fine for clips of a few minutes; stream to OPFS if long ones crash.
async function exportVideo() {
  const [w, h] = SIZES[S.aspect];
  const fps = Math.min(S.fps, 60);
  let first = true;
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  S.job = await Conversion.init({
    input: S.input, output,
    tracks: 'primary',      // iPhones add a second, spatial audio track
    trim: { start: S.from, end: S.to < S.duration ? S.to : undefined },
    tags: {},               // don't copy the source's metadata (phones store the location there)
    video: {
      codec: 'avc', forceTranscode: true, allowTransformationMetadata: false,
      quality: new Quality({ bitrate: fps > 40 ? 20e6 : 14e6 }),
      ...(S.fps > 62 && { frameRate: 60 }),  // slow-mo source
      processedWidth: w, processedHeight: h,
      process: (sample) => {
        drawCrop(sample.timestamp + S.from, (ctx, ...a) => sample.draw(ctx, ...a));  // the saved video starts at S.from
        // Phones show a black box until play is pressed, so the first frame is the cover.
        if (first) $('resultVideo').poster = out.toDataURL('image/jpeg', 0.8);
        first = false;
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
    $('share').textContent = SHARE;
  } catch (e) {
    if (S.job?.state !== 'canceled') { console.error(e); S.error = `저장하지 못했어요. ${e.message}`; }
  }
  S.job = null;
  S.state = 'ready';
  render();
};
$('cancel').onclick = () => S.job?.cancel();

// The phone's share sheet does the copying and tells a page nothing but "done" or "closed", so no percentage here.
const SHARE = $('share').textContent;
$('share').onclick = async () => {
  const { file } = S.result, say = (text) => { if (S.result?.file === file) $('share').textContent = text; };
  if (navigator.canShare?.({ files: [file] })) {
    say('저장 창 여는 중…');
    try { await navigator.share({ files: [file] }); say('다 됐어요 ✓'); } catch { say(SHARE); /* user closed the sheet */ }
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
  $('reset').disabled = !S.both && !S.picks[0].size;
  $('preview').disabled = $('save').disabled = $('zoom').disabled = !S.path;
  $('preview').setAttribute('aria-pressed', S.preview);
  for (const b of $('aspect').children) b.setAttribute('aria-pressed', b.dataset.v === S.aspect);
  for (const b of $('who').children) b.setAttribute('aria-pressed', (b.dataset.v === '2') === S.both);
  $('modeRow').hidden = !S.both;
  for (const b of $('mode').children) b.setAttribute('aria-pressed', (b.dataset.v === 'close') === S.upClose);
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
      : S.both && !(live(0).size && live(1).size) ? '이제 같이 담을 다른 사람을 탭하세요.'
      : S.path.tight > 0.1 ? `${S.aspect}에는 둘이 다 안 들어가는 장면이 있어요. 더 넓은 비율을 골라 보세요.`
      : S.preview ? '저장될 화면이에요.'
      : S.both ? '잘못 잡힌 사람은 초록 박스를 탭해서 해제하세요.'
      : '엉뚱한 사람을 따라가면, 멈추고 맞는 사람을 탭하세요.');
  $('status').classList.toggle('err', !!S.error && !busy());
}
render();
