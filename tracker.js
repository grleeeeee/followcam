// Pure tracking + crop math, no browser APIs (so node can self-check it).
// Boxes are {x, y, w, h} in video pixels, origin top-left, optionally with c = colour signature (their kit).
// A sample is {t: seconds, people: Box[]}.

export const ASPECTS = { '9:16': 9 / 16, '4:5': 4 / 5, '1:1': 1, '16:9': 16 / 9 };

/** First index whose time is >= t (binary search; times is sorted). */
export function firstIndex(times, t) {
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

export function nearest(times, t) {
  if (!times.length) return -1;
  const i = firstIndex(times, t);
  if (i === 0) return 0;
  if (i === times.length) return i - 1;
  return t - times[i - 1] < times[i] - t ? i - 1 : i;
}

/** How far b is from a, in units of a's height: centre distance plus size change. */
export function cost(b, a) {
  const h = Math.max(a.h, 1);
  return Math.hypot(b.x + b.w / 2 - (a.x + a.w / 2), b.y + b.h / 2 - (a.y + a.h / 2)) / h + Math.abs(b.h - a.h) / h;
}

/**
 * What someone is wearing: colour histograms of the upper and lower half of the middle of their box.
 * img is ImageData-like {data, width, height}; b is in its pixels. The two halves together sum to 1.
 */
export function signature(img, b) {
  const hist = new Float32Array(128), count = [0, 0];
  for (let row = 0; row < 48; row++) {
    const y = Math.floor(b.y + b.h * (0.05 + (0.9 * row) / 48)), half = row < 24 ? 0 : 1;
    if (y < 0 || y >= img.height) continue;
    for (let col = 0; col < 16; col++) {
      const x = Math.floor(b.x + b.w * (0.25 + (0.5 * col) / 16));
      if (x < 0 || x >= img.width) continue;
      const i = (y * img.width + x) * 4, d = img.data;
      hist[half * 64 + (d[i] >> 6) * 16 + (d[i + 1] >> 6) * 4 + (d[i + 2] >> 6)]++;
      count[half]++;
    }
  }
  return hist.map((v, i) => v / (2 * (count[i >> 6] || 1)));
}

/** 0 = same colours, 1 = nothing in common. Unknown (no signature) counts as the same. */
export function colourGap(a, b) {
  if (!a || !b) return 0;
  let same = 0;
  for (let i = 0; i < a.length; i++) same += Math.sqrt(a[i] * b[i]);
  return Math.max(0, 1 - same);
}

/** The middle square of a w x h frame; null if the frame is already squarish. */
export function middle(w, h) {
  const side = Math.min(w, h), spare = Math.max(w, h) - side;
  if (spare < side / 4) return null;
  return { x: w > h ? Math.round(spare / 2) : 0, y: w > h ? 0 : Math.round(spare / 2), side };
}

/**
 * Joins detections from the whole frame and from a tile of it (box.tile, box.s = score): drops people cut off by
 * the tile's edge and repeats of the same person.
 */
export function merge(found, width, height) {
  const cut = ({ x, y, w, h, tile: t }) => {
    if (!t) return false;
    const e = t.side * 0.02;
    return (t.x > 0 && x <= t.x + e) || (t.x + t.side < width && x + w >= t.x + t.side - e)
      || (t.y > 0 && y <= t.y + e) || (t.y + t.side < height && y + h >= t.y + t.side - e);
  };
  const shared = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const same = (a, b) => {
    const i = shared(a, b), [small, big] = [a.w * a.h, b.w * b.h].sort((p, q) => p - q);
    return i > 0.7 * small && small > 0.5 * big;  // a small person behind a big one stays separate
  };
  const kept = [];
  for (const b of found.filter((b) => !cut(b)).sort((a, b) => b.s - a.s)) if (!kept.some((k) => same(k, b))) kept.push(b);
  // A head or torso reported on its own, inside a whole person: following it would shrink our idea of their height.
  const part = (a, b) => a.h < 0.6 * b.h && a.y - b.y < 0.2 * b.h && shared(a, b) > 0.8 * a.w * a.h;
  return kept.filter((a) => !kept.some((b) => part(a, b)));
}

/**
 * The person under a tap. Head-only boxes and people further back are much shorter than whoever is meant, so they are
 * ignored; of the rest, the one whose middle is closest to the tap.
 */
export function personAt(p, people) {
  const under = people.filter((b) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h);
  const tallest = Math.max(0, ...under.map((b) => b.h));
  const off = (b) => Math.hypot((p.x - b.x - b.w / 2) / b.w, (p.y - b.y - b.h / 2) / b.h);
  return under.filter((b) => b.h > 0.6 * tallest).sort((a, b) => off(a) - off(b))[0] ?? null;
}

// Tuned on one sparring clip with clearly different kit: OTHER rejects a neighbour, SAME is sure enough to jump to.
const OTHER = 0.33, SAME = 0.2, CLEARLY = 0.1;

// ponytail: position + kit colour. Two people in the same colours can still swap in a clinch; the user re-taps.
// Upgrade path: a person re-identification model.
function follow(samples, start, kit, indices, out) {
  let last = start, missed = 0;
  for (const i of indices) {
    // ~0.35 box-heights per frame at 15 fps is already a fast lunge; look wider the longer they've been lost.
    const gate = Math.min(0.35 + 0.25 * missed, 2.5);
    let best = null, bestScore = Infinity;
    for (const p of samples[i].people) {
      const near = cost(p, last), gap = colourGap(p.c, kit), size = p.h / last.h;
      // Spectators further back and head-only boxes are not them, however long they've been lost.
      if (size > 0.6 && size < 1.6 && near < gate && gap < OTHER && near + 2 * gap < bestScore) { best = p; bestScore = near + 2 * gap; }
    }
    // One person anywhere who is dressed like them: take them if we've been lost for a moment (occlusion, a cut in the
    // video), or if the one nearby is clearly worse, which means we drifted onto the opponent.
    if (kit) {
      const [a, b] = samples[i].people.map((p) => ({ p, gap: p.c ? colourGap(p.c, kit) : 1 })).sort((x, y) => x.gap - y.gap);
      const sure = a && a.gap < SAME && (!b || b.gap - a.gap > CLEARLY);
      if (sure && a.p.h > 0.6 * last.h && (best ? colourGap(best.c, kit) - a.gap > CLEARLY : missed >= 3)) best = a.p;
    }
    out[i] = best;
    // Two people in a clinch come out as one box wider than tall. Keep the camera on it, but don't move our idea of
    // where ours is: once they separate, look from where they were alone.
    if (best && best.w <= best.h) { last = best; missed = 0; }
    else missed++;
  }
}

const range = (a, b) => Array.from({ length: Math.max(b - a, 0) }, (_, i) => a + i);

/**
 * Follows each picked person (keyframes: Map sampleIndex → box the user tapped) through the other frames.
 * A pick owns the frames up to the next pick; the first pick also runs backward to the start.
 */
export function track(samples, keyframes) {
  const out = new Array(samples.length).fill(null);
  const keys = [...keyframes.keys()].sort((a, b) => a - b);
  // A hand-placed pin has no colours of its own, so it borrows them from another tap.
  const known = keys.map((k) => keyframes.get(k).c).find(Boolean);
  const kit = (k) => keyframes.get(k).c || known;
  keys.forEach((k, n) => follow(samples, keyframes.get(k), kit(k), range(k + 1, n + 1 < keys.length ? keys[n + 1] : samples.length), out));
  if (keys.length) follow(samples, keyframes.get(keys[0]), kit(keys[0]), range(0, keys[0]).reverse(), out);
  for (const k of keys) out[k] = keyframes.get(k);  // a tap always counts, even where the detector saw nobody
  return out;
}

const even = (x) => Math.max(2, Math.floor(x / 2) * 2);

/** Person centre per sample; while they're lost the camera glides from the last known spot to the next one. */
function centers(times, boxes, cropH) {
  const known = [];
  boxes.forEach((b, i) => {
    // Person taller than the crop: keep the head in frame instead of centring on the waist.
    if (b) known.push({ i, x: b.x + b.w / 2, y: Math.min(b.y + b.h / 2, b.y + cropH * 0.45) });
  });
  let n = 0;
  return times.map((t, i) => {
    while (n < known.length && known[n].i < i) n++;
    const a = known[n - 1], b = known[n];
    if (!a || !b) return a || b;
    const f = (t - times[a.i]) / (times[b.i] - times[a.i]);
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
  });
}

/** Centred moving average over ±win seconds (prefix sums keep it O(n)). */
function smooth(times, pts, win) {
  const sx = [0], sy = [0];
  pts.forEach((p, i) => { sx.push(sx[i] + p.x); sy.push(sy[i] + p.y); });
  return times.map((t) => {
    const lo = firstIndex(times, t - win), hi = firstIndex(times, t + win + 1e-9);
    return { x: (sx[hi] - sx[lo]) / (hi - lo), y: (sy[hi] - sy[lo]) / (hi - lo) };
  });
}

/**
 * Smooth crop window that keeps the tracked person centred. zoom >= 1 tightens it.
 * smoothing = averaging window (± seconds, applied twice so the camera eases in and out):
 * bigger = calmer camera, looser on fast moves.
 * Returns {times, rects, size, rectAt(t)}; every rect has the same size.
 */
export function cropPath(samples, boxes, frame, aspect, zoom = 1, smoothing = 0.35) {
  let w = frame.w, h = frame.h;
  if (w / h > aspect) w = h * aspect; else h = w / aspect;
  w = even(w / zoom);
  h = even(h / zoom);
  const place = (c) => ({
    x: Math.min(Math.max(c.x - w / 2, 0), frame.w - w),
    y: Math.min(Math.max(c.y - h / 2, 0), frame.h - h),
    w, h,
  });
  const times = samples.map((s) => s.t);
  let rects;
  if (!boxes.some(Boolean)) {
    if (!times.length) times.push(0);
    rects = times.map(() => place({ x: frame.w / 2, y: frame.h / 2 }));
  } else {
    rects = smooth(times, smooth(times, centers(times, boxes, h), smoothing), smoothing).map(place);
  }
  const rectAt = (t) => {
    const i = firstIndex(times, t);
    if (i === 0) return rects[0];
    if (i === rects.length) return rects[rects.length - 1];
    const a = rects[i - 1], b = rects[i], f = (t - times[i - 1]) / (times[i] - times[i - 1]);
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, w: a.w, h: a.h };
  };
  return { times, rects, size: { w, h }, rectAt };
}
