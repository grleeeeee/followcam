// Pure tracking + crop math, no browser APIs (so node can self-check it).
// Boxes are {x, y, w, h} in video pixels, origin top-left. A sample is {t: seconds, people: Box[]}.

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

/** The person under a tap: the smallest box containing the point. */
export function personAt(p, people) {
  let best = null;
  for (const b of people) {
    if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h && (!best || b.w * b.h < best.w * best.h)) best = b;
  }
  return best;
}

// ponytail: matches on position and size only, so two fighters who clinch can swap; the user re-taps to fix it.
// Upgrade path if that happens a lot: compare a colour histogram of each box with the picked person's.
function follow(samples, start, indices, out) {
  let last = start, missed = 0;
  for (const i of indices) {
    // ~0.35 box-heights per frame at 15 fps is already a fast lunge; look wider the longer they've been lost.
    const gate = Math.min(0.35 + 0.25 * missed, 2.5);
    let best = null, bestCost = Infinity;
    for (const p of samples[i].people) {
      const c = cost(p, last);
      if (c < bestCost) { best = p; bestCost = c; }
    }
    if (best && bestCost < gate) { out[i] = best; last = best; missed = 0; }
    else { out[i] = null; missed++; }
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
  keys.forEach((k, n) => follow(samples, keyframes.get(k), range(k, n + 1 < keys.length ? keys[n + 1] : samples.length), out));
  if (keys.length) follow(samples, keyframes.get(keys[0]), range(0, keys[0] + 1).reverse(), out);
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
