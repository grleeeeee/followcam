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

// Tuned on one sparring clip with clearly different kit: OTHER rejects a neighbour, SAME is sure enough to jump to,
// RIVAL is how close a second candidate has to come to be worth a second look.
const OTHER = 0.33, SAME = 0.2, CLEARLY = 0.1, RIVAL = 0.1;

// Two are followed and one vanished right beside the other: how far from the other's box they can come out again.
const BESIDE = 1.2;

/** Sideways overlap of two boxes, as a share of the narrower one. */
const overlap = (a, b) => (Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) / Math.min(a.w, b.w);

const seen = new WeakMap();
/**
 * People who stay on one spot of the picture for seconds, as someone watching from outside the ring does and a boxer
 * does not. Set of boxes, worked out once per video.
 * ponytail: only where the camera holds still; with a moving one nobody counts and a spectator can still be mistaken.
 */
export function bystanders(samples) {
  if (seen.has(samples)) return seen.get(samples);
  const found = new Set(), times = samples.map((s) => s.t), there = (s, p, d) => s.people.some((q) => cost(q, p) < d);
  const around = times.map((t) => samples.slice(firstIndex(times, t - 3), firstIndex(times, t + 3)));
  samples.forEach((s, i) => {
    if (around[i].at(-1).t - around[i][0].t < 2.9) return;  // too short to tell
    for (const p of s.people) if (around[i].filter((q) => there(q, p, 0.15)).length >= 0.8 * around[i].length) found.add(p);
  });
  const sure = samples.map((s) => ({ people: s.people.filter((p) => found.has(p)) }));
  // The same person in the frames nearby where the box wobbled or the video ends.
  samples.forEach((s, i) => {
    const near = sure.slice(firstIndex(times, s.t - 3), firstIndex(times, s.t + 3));
    for (const p of s.people) if (near.some((q) => there(q, p, 0.25))) found.add(p);
  });
  seen.set(samples, found);
  return found;
}

// ponytail: position + kit colour. Two people in the same colours can still swap in a clinch; the user re-taps.
// Upgrade path: a person re-identification model.
// strangers = bystanders seen at the start, apart from whoever is followed.
// start = where they are, or {not: box}: "not that one", so they must be hidden by the other person.
function follow(samples, start, kit, indices, out, other, strangers) {
  const still = bystanders(samples);
  let last = start.not ? null : start, missed = 0, hidden = !last, ban = start.not;
  for (const i of indices) {
    const beside = other?.[i];
    // Behind the other person: move along with them, size too. Anywhere else a spectator in the same colours would do.
    if (hidden && beside) last = beside;
    if (!last) continue;
    // ~0.35 box-heights per frame at 15 fps is already a fast lunge; look wider the longer they've been lost.
    const gate = hidden ? BESIDE : Math.min(0.35 + 0.25 * missed, 2.5);
    let best = null, bestScore = Infinity;
    // Not a box someone else is already on, nor a bystander who stood there while ours was somewhere else.
    let people = samples[i].people.filter((p) => p !== beside && !(still.has(p) && strangers.some((q) => cost(q, p) < 0.25)));
    if (ban) {  // whoever the user let go stays let go
      const still = people.filter((p) => cost(p, ban) < 0.25).sort((p, q) => cost(p, ban) - cost(q, ban))[0];
      if (still) { ban = still; people = people.filter((p) => p !== still); }
    }
    for (const p of people) {
      const near = cost(p, last), gap = colourGap(p.c, kit), size = p.h / last.h;
      // Spectators further back and head-only boxes are not them, however long they've been lost.
      if (size > 0.6 && size < 1.6 && near < gate && gap < OTHER && near + 2 * gap < bestScore) { best = p; bestScore = near + 2 * gap; }
    }
    if (!best && beside && (hidden || overlap(last, beside) > 0.25)) {
      hidden = true;
      out[i] = beside;  // one box for the two of them
      continue;
    }
    // One person anywhere who is dressed like them: take them if we've been lost for a moment (occlusion, a cut in the
    // video), or if the one nearby is clearly worse, which means we drifted onto the opponent.
    if (kit && !hidden) {
      const [a, b] = people.map((p) => ({ p, gap: p.c ? colourGap(p.c, kit) : 1 })).sort((x, y) => x.gap - y.gap);
      const sure = a && a.gap < SAME && (!b || b.gap - a.gap > CLEARLY);
      if (sure && a.p.h > 0.6 * last.h && (best ? colourGap(best.c, kit) - a.gap > CLEARLY : missed >= 3)) best = a.p;
    }
    out[i] = best;
    if (best) {
      hidden = false;
      strangers = [...strangers, ...samples[i].people.filter((p) => p !== best && p !== beside && still.has(p))].slice(-20);
    }
    // Two people in a clinch come out as one box wider than tall. Keep the camera on it, but don't move our idea of
    // where ours is: once they separate, look from where they were alone.
    if (best && best.w <= best.h) { last = best; missed = 0; }
    else missed++;
  }
}

const range = (a, b) => Array.from({ length: Math.max(b - a, 0) }, (_, i) => a + i);

/**
 * Follows a picked person through the other frames. keyframes: Map sampleIndex → box the user tapped, or {not: box}
 * where they said "not that one". A tap owns the frames up to the next one; the first also runs backward to the start.
 * After a "not", the next tap runs backward to it. other = the second person's boxes when two are followed; where one
 * hides the other, both have the same box.
 */
export function track(samples, keyframes, other) {
  const out = new Array(samples.length).fill(null);
  const keys = [...keyframes.keys()].sort((a, b) => a - b), at = (k) => keyframes.get(k);
  // A hand-placed pin has no colours of its own, so it borrows them from another tap.
  const known = keys.map((k) => at(k).c).find(Boolean);
  const run = (k, indices) => follow(samples, at(k), at(k).c || known, indices, out, other,
    samples[k].people.filter((p) => p !== at(k) && p !== other?.[k] && bystanders(samples).has(p)));
  keys.forEach((k, n) => {
    const next = keys[n + 1], between = range(k + 1, next ?? samples.length);
    if (at(k).not && next !== undefined && !at(next).not) run(next, between.reverse());
    else run(k, between);
  });
  if (keys.length) run(keys[0], range(0, keys[0]).reverse());
  for (const k of keys) out[k] = at(k).not ? other?.[k] ?? null : at(k);  // a tap always counts, even where the detector saw nobody
  return out;
}

/** Follows two people. Each needs to know where the other is, so the first is followed again once the second is known. */
export function trackBoth(samples, [one, two]) {
  const alone = track(samples, one), second = track(samples, two, alone);
  const first = track(samples, one, second.map((b, i) => (b === alone[i] ? null : b)));
  return [first, track(samples, two, first)];
}

const kitOf = (keyframes) => [...keyframes.values()].find((b) => b.c)?.c;

/** Two people are followed, both lost at this moment, and someone was tapped: which of the two is it (0 or 1)? */
export function whose(box, picks) {
  const [a, b] = picks.map((keys) => colourGap(box.c, kitOf(keys)));
  return b < a ? 1 : 0;
}

/**
 * Someone was let go somewhere and another person (now) is tapped instead: drops the earlier taps that were clearly on
 * the one let go. In doubt a tap stays, because losing the user's work is worse than one more correction.
 */
export function repick(keyframes, now) {
  const gone = [...keyframes.values()].flatMap((b) => b.not ?? []);
  const theirs = (b) => gone.some((g) => b.c && g.c && colourGap(b.c, g.c) < SAME && colourGap(b.c, now.c) - colourGap(b.c, g.c) > CLEARLY);
  return new Map([...keyframes].filter(([, b]) => b.not || !theirs(b)));
}

/**
 * Stretches worth a second look: a clinch, found again after being lost, or a neighbour who fits nearly as well.
 * Returns [{from, to, look}] in sample indices; look = just past it, where it shows whether we came out on the right
 * person. A tap in there settles it, and so does an entry in sure (Map sampleIndex → box the user said is right) for as
 * long as that box is still the one followed. other = the second person's boxes: with both in frame only getting lost
 * matters, and hidden by the other is not lost.
 */
export function doubts(samples, boxes, keyframes, other, sure = new Map()) {
  const keys = [...keyframes.keys()].sort((a, b) => a - b), kit = kitOf(keyframes), found = [];
  if (!keys.length) return found;
  const walk = (indices) => {
    let last = keyframes.get(keys[0]), missed = 0, open = null;
    for (const i of indices) {
      const b = boxes[i];
      if (keyframes.has(i)) { last = b; missed = 0; continue; }
      if (!b) { missed++; continue; }
      const score = (p) => cost(p, last) + 2 * colourGap(p.c, kit);
      const rival = !other && samples[i].people.some((p) => p !== b && p.h > 0.6 * last.h && p.h < 1.6 * last.h && score(p) < score(b) + RIVAL);
      const odd = missed >= 3 || rival || (!other && b.w > b.h);
      if (b.w <= b.h) { last = b; missed = 0; }
      if (!odd) continue;
      if (open && Math.abs(samples[i].t - samples[open.end].t) < 1) open.end = i;
      else found.push(open = { start: i, end: i });
    }
  };
  walk(range(keys[0] + 1, samples.length));
  const forward = found.length;
  walk(range(0, keys[0]).reverse());
  return found.map(({ start, end }, n) => {
    const look = [3, 2, 1, 0].map((d) => end + (n < forward ? d : -d)).find((i) => boxes[i]);  // somewhere there is a box to judge
    return { from: Math.min(start, end), to: Math.max(start, end), look };
  }).filter(({ from, to, look }) => {
    const settled = samples[look].t;
    if ([...sure].some(([i, b]) => i >= Math.min(from, look) && i <= Math.max(to, look) && boxes[i] === b)) return false;
    return !keys.some((k) => (k >= from && k <= to) || (look >= to ? k > to && samples[k].t < settled + 1 : k < from && samples[k].t > settled - 1));
  }).sort((a, b) => a.from - b.from);
}

/** Box per sample with the gaps filled: it glides from the last known spot to the next one. null if never seen. */
function fill(times, boxes) {
  const known = boxes.flatMap((b, i) => (b ? [i] : []));
  if (!known.length) return null;
  let n = 0;
  return times.map((t, i) => {
    while (n < known.length && known[n] < i) n++;
    const a = known[n - 1] ?? known[n], b = known[n] ?? a, p = boxes[a], q = boxes[b];
    const f = a === b ? 0 : (t - times[a]) / (times[b] - times[a]);
    return { x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f, w: p.w + (q.w - p.w) * f, h: p.h + (q.h - p.h) * f };
  });
}

const around = (all) => {
  const x = Math.min(...all.map((b) => b.x)), y = Math.min(...all.map((b) => b.y));
  return { x, y, w: Math.max(...all.map((b) => b.x + b.w)) - x, h: Math.max(...all.map((b) => b.y + b.h)) - y };
};

/** Centred moving average over ±win seconds (prefix sums keep it O(n)). */
function smooth(times, values, win) {
  const sum = [0];
  values.forEach((v, i) => sum.push(sum[i] + v));
  return times.map((t) => {
    const lo = firstIndex(times, t - win), hi = firstIndex(times, t + win + 1e-9);
    return (sum[hi] - sum[lo]) / (hi - lo);
  });
}

/** Per sample: are the two within reach of each other? Distance is measured in body heights, so it works at any size. */
function withinReach(times, [a, b]) {
  const gap = smooth(times, a.map((p, i) => Math.abs(p.x + p.w / 2 - b[i].x - b[i].w / 2) / ((p.h + b[i].h) / 2)), 0.3);
  let on = false;
  // ponytail: thresholds tuned by eye on sparring clips; two limits so it doesn't flicker around one.
  const near = gap.map((g) => (on = g < (on ? 0.9 : 0.75)));
  // Skip a quick step back first, then a quick brush past.
  for (const [state, least] of [[false, 1], [true, 0.7]]) {
    for (let from = 0, to; from < near.length; from = to) {
      for (to = from; to < near.length && near[to] === near[from]; to++);
      if (near[from] === state && from && to < near.length && times[to] - times[from] < least) near.fill(!state, from, to);
    }
  }
  return near;
}

/**
 * Smooth crop window over time. tracks = one or two lists of boxes. One person: they stay centred and zoom >= 1
 * tightens the crop. Two: both stay in view, and the crop widens and tightens with them, up to zoom.
 * upClose (two people): widest while they're apart, zoomed in by zoom while they're within reach.
 * smoothing = averaging window (± seconds, applied twice so the camera eases in and out):
 * bigger = calmer camera, looser on fast moves.
 * Returns {times, rects, rectAt(t), tight}; tight = share of the time two people don't fit side by side.
 */
export function cropPath(samples, tracks, frame, aspect, zoom = 1, upClose = false, smoothing = 0.35) {
  const full = Math.min(frame.h, frame.w / aspect);  // the tallest crop that fits the frame
  const times = samples.length ? samples.map((s) => s.t) : [0];
  const people = tracks.map((boxes) => fill(times, boxes)).filter(Boolean);
  const target = times.map((_, i) => (people.length ? around(people.map((p) => p[i])) : { x: frame.w / 2, y: frame.h / 2, w: 0, h: 0 }));
  let heights = times.map(() => full / zoom), tight = 0;
  if (tracks.length > 1) {
    // One box for the two of them: whoever is behind sticks out a little.
    if (samples.length) target.forEach((b, i) => { if (tracks[0][i] && tracks[0][i] === tracks[1][i]) { b.x -= 0.2 * b.h; b.w += 0.4 * b.h; } });
    let need;
    if (upClose) {
      // Backs may be cut off here, but both faces stay in: half the gap between them is left over at the sides.
      // Feet too, but never above the knees.
      const near = people.length > 1 && withinReach(times, people), [a, b] = people;
      need = times.map((_, i) => (near[i] ? Math.min(Math.max((1.5 * Math.abs(a[i].x + a[i].w / 2 - b[i].x - b[i].w / 2)) / aspect, 0.85 * target[i].h, full / zoom), full) : full));
    } else {
      need = target.map((b) => Math.min(Math.max(1.1 * b.h, (1.1 * b.w) / aspect, full / zoom), full));
      // Widest over the window first, so averaging never cuts someone off. Slower than the pan, or the zoom pumps.
      need = times.map((t) => Math.max(...need.slice(firstIndex(times, t - 1), firstIndex(times, t + 1 + 1e-9))));
    }
    heights = smooth(times, smooth(times, need, 0.5), 0.5);
    tight = target.filter((b) => b.w > full * aspect).length / times.length;
  }
  const pan = (values) => smooth(times, smooth(times, values, smoothing), smoothing);
  const xs = pan(target.map((b) => b.x + b.w / 2));
  // Person taller than the crop: keep the head in frame instead of centring on the waist.
  const ys = pan(target.map((b, i) => Math.min(b.y + b.h / 2, b.y + heights[i] * 0.45)));
  const clamp = (v, max) => Math.min(Math.max(v, 0), Math.max(max, 0));
  const rects = heights.map((h, i) => {
    const w = h * aspect;
    return { x: clamp(xs[i] - w / 2, frame.w - w), y: clamp(ys[i] - h / 2, frame.h - h), w, h };
  });
  const rectAt = (t) => {
    const i = firstIndex(times, t);
    if (i === 0) return rects[0];
    if (i === rects.length) return rects[rects.length - 1];
    const a = rects[i - 1], b = rects[i], f = (t - times[i - 1]) / (times[i] - times[i - 1]);
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, w: a.w + (b.w - a.w) * f, h: a.h + (b.h - a.h) * f };
  };
  return { times, rects, rectAt, tight };
}
