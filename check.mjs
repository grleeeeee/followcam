// Self-check for tracker.js. Run: node check.mjs
import assert from 'node:assert/strict';
import { track, trackBoth, cropPath, personAt, nearest, signature, colourGap, middle, merge, doubts, whose, repick, bystanders, ASPECTS } from './tracker.js';

// A walks right, B (bigger) walks left, they cross; A goes undetected at frame 30.
const samples = [];
for (let i = 0; i < 60; i++) {
  const a = { x: 100 + i * 10, y: 100, w: 100, h: 300 };
  const b = { x: 800 - i * 10, y: 100, w: 120, h: 340 };
  samples.push({ t: i / 15, people: i === 30 ? [b] : [b, a] });
}
const pickA = samples[10].people[1];
const boxes = track(samples, new Map([[10, pickA]]));
for (let i = 0; i < 60; i++) if (i !== 30) assert.equal(boxes[i]?.w, 100, `follows A at ${i}`);
assert.equal(boxes[30], null, 'A lost at 30');

const fixed = track(samples, new Map([[10, pickA], [40, samples[40].people[0]]]));
assert.ok(fixed[39].w === 100 && fixed[40].w === 120 && fixed[59].w === 120, 'correction switches to B');

const frame = { w: 1920, h: 1080 };
const path = cropPath(samples, [boxes], frame, ASPECTS['9:16']);
assert.ok(path.rects.every((r) => r.w === 607.5 && r.h === 1080), 'one person: the crop keeps its size');
for (const r of path.rects) assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= frame.w && r.y + r.h <= frame.h, 'crop inside frame');
assert.ok(path.rectAt(3).x > path.rectAt(0.5).x, 'camera follows A to the right');
const mid = path.rectAt((samples[20].t + samples[21].t) / 2).x;
assert.ok(mid > path.rects[20].x && mid < path.rects[21].x, 'interpolates between frames');
// Lost from 20 to 40: the camera keeps gliding instead of parking and jumping.
const gap = cropPath(samples, [boxes.map((b, i) => (i > 20 && i < 40 ? null : b))], frame, ASPECTS['9:16']);
assert.ok(Math.abs(gap.rectAt(2).x - path.rectAt(2).x) < 5, 'glides across a lost stretch');

// A tap where nobody was detected pins the camera there.
const pin = { x: 1500, y: 100, w: 100, h: 300 };
assert.equal(track(samples, new Map([[10, pickA], [30, pin]]))[30], pin, 'manual pin kept');

// Zoomed in on someone taller than the crop: the top of the box stays in frame.
const tall = samples.map(() => ({ x: 900, y: 200, w: 200, h: 800 }));
const head = cropPath(samples, [tall], frame, 1, 2.5);
assert.ok(head.rects[30].y <= 200 && head.rects[30].y + head.rects[30].h > 200, 'head stays in frame');
assert.deepEqual(cropPath([], [[]], frame, 1, 2).rects, [{ x: 690, y: 270, w: 540, h: 540 }], 'empty input');

assert.equal(personAt({ x: 150, y: 150 }, [{ x: 0, y: 0, w: 1000, h: 1000 }, { x: 100, y: 100, w: 100, h: 100 }]).w, 1000, 'ignores a small box inside the person');
const two = [{ x: 0, y: 0, w: 100, h: 300 }, { x: 60, y: 0, w: 100, h: 280 }];
assert.equal(personAt({ x: 95, y: 150 }, two), two[1], 'overlap: nearest middle');
assert.equal(personAt({ x: 500, y: 150 }, two), null, 'nobody under tap');
assert.equal(nearest([0, 1, 2], 1.4), 1);
// Kit colours: a 2x1 image, left pixel red, right pixel blue.
const img = { width: 2, height: 1, data: new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255]) };
const red = signature(img, { x: -0.5, y: 0, w: 2, h: 1 }), blue = signature(img, { x: 0.5, y: 0, w: 2, h: 1 });
assert.ok(colourGap(red, red) < 1e-6 && colourGap(red, blue) > 0.99, 'colour gap');

const who = (x, c) => ({ x, y: 100, w: 100, h: 300, c });
// Red is hidden at frame 5 while blue steps into the spot; then a cut moves red to the far side.
const scene = Array.from({ length: 16 }, (_, i) => ({
  t: i / 15,
  people: i < 5 ? [who(100, red), who(600, blue)] : i < 8 ? [who(110, blue)] : [who(100, blue), who(1500, red)],
}));
const seen = track(scene, new Map([[0, scene[0].people[0]]]));
assert.ok(seen.slice(5, 8).every((b) => b === null), 'does not jump to the other colour');
assert.ok(seen[15]?.x === 1500, 'finds the same kit again after a cut');
// Already drifted onto the look-alike position: the right kit elsewhere wins it back.
const similar = red.map((v, i) => 0.6 * v + 0.4 * blue[i]);
const drift = [[who(100, red)], [who(110, similar)], [who(110, similar), who(900, red)]].map((people, i) => ({ t: i / 15, people }));
assert.equal(track(drift, new Map([[0, drift[0].people[0]]]))[2].x, 900, 'leaves the opponent for the right kit');
// Merging the whole frame with its middle square drops cut-off and repeated boxes.
assert.deepEqual(middle(1280, 720), { x: 280, y: 0, side: 720 });
assert.deepEqual(middle(720, 1280), { x: 0, y: 280, side: 720 });
assert.equal(middle(1000, 1000), null);
const det = (x, s, tile, h = 300) => ({ x, y: 100, w: 100, h, s, tile });
const centre = middle(1280, 720);
assert.deepEqual(merge([det(500, 0.9), det(505, 0.5, centre), det(905, 0.8, centre), det(510, 0.4, undefined, 60), { ...det(510, 0.4, undefined, 60), y: 340 }], 1280, 720)
  .map((b) => [b.x, b.y]), [[500, 100], [510, 340]], 'merge');
// Lost for a long time: a small spectator is still not them.
const far = Array.from({ length: 12 }, (_, i) => ({ t: i / 15, people: i ? [{ x: 200, y: 100, w: 30, h: 90 }] : [who(100, red)] }));
assert.ok(track(far, new Map([[0, far[0].people[0]]])).slice(1).every((b) => b === null), 'ignores spectators');
// A clinch comes out as one wide box; afterwards we still pick ours, not whoever is nearest its middle.
const clinch = [[who(100, red)], [{ x: 80, y: 100, w: 320, h: 300, c: red }], [who(100, red), who(220, red)]].map((people, i) => ({ t: i / 15, people }));
const apart = track(clinch, new Map([[0, clinch[0].people[0]]]));
assert.ok(apart[1].w === 320 && apart[2].x === 100, 'clinch');

// Both: the crop holds them both, tightening when they're close.
const pickB = samples[10].people[0], boxesB = track(samples, new Map([[10, pickB]]), boxes);
assert.ok(boxesB.every((b) => b?.w === 120), 'follows B');
const pair = cropPath(samples, [boxes, boxesB], frame, 16 / 9, 3);
pair.rects.forEach((r, i) => {
  assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= frame.w + 1e-6 && r.y + r.h <= frame.h + 1e-6, 'pair crop inside frame');
  for (const b of [boxes[i], boxesB[i]]) if (b) assert.ok(b.x + b.w / 2 > r.x && b.x + b.w / 2 < r.x + r.w, `both in view at ${i}`);
});
assert.ok(pair.rects[35].h < pair.rects[0].h && pair.tight === 0, 'tightens when they meet');
assert.ok(cropPath(samples, [boxes, boxesB], { w: 1920, h: 400 }, 9 / 16, 3).tight > 0.5, 'says when they do not fit');

// Up-close mode: wide while apart, zoomed while within reach; a quick brush past changes nothing.
const ringside = (gapAt) => { const s = Array.from({ length: 150 }, (_, i) => ({ t: i / 15, people: [] })), at = (x) => ({ x, y: 300, w: 100, h: 300 }); return [s, [s.map((_, i) => at(900 - gapAt(i) / 2)), s.map((_, i) => at(900 + gapAt(i) / 2))]]; };
const [bout, two2] = ringside((i) => (i >= 50 && i < 100 ? 150 : 500)), shot = cropPath(bout, two2, frame, 9 / 16, 1.3, true);
assert.ok(shot.rects[10].h === 1080 && shot.rects[140].h === 1080 && Math.abs(shot.rects[75].h - 1080 / 1.3) < 1, 'wide apart, zoomed up close');
assert.ok(shot.rects.every((r, i) => !i || Math.abs(r.h - shot.rects[i - 1].h) < 25), 'eases in and out');
const [pass, passing] = ringside((i) => (i >= 70 && i < 79 ? 0 : 500));
assert.ok(cropPath(pass, passing, frame, 9 / 16, 1.3, true).rects.every((r) => r.h === 1080), 'ignores a quick brush past');
const [split, parting] = ringside((i) => (i >= 72 && i < 78 ? 400 : 150));
assert.ok(cropPath(split, parting, frame, 1, 1.3, true).rects.every((r) => r.h < 900), 'stays in through a quick step back');
const [deep, deepTwo] = ringside(() => 200);
assert.ok(cropPath(deep, deepTwo, frame, 9 / 16, 3, true).rects.every((r) => r.w > 299), 'never zooms past the two of them');

const big = [0, 1].map((k) => bout.map(() => ({ x: 700 + 200 * k, y: 100, w: 200, h: 900 })));
assert.ok(cropPath(bout, big, frame, 1, 3, true).rects.every((r) => r.h > 764 && r.y <= 100), 'filmed close: head to knees at least');

// Both lost: a tap goes to whoever wears that kit.
const R = who(0, red), B = who(0, blue), picks = [new Map([[0, R]]), new Map([[0, B]])];
assert.deepEqual([whose(who(5, red), picks), whose(who(5, blue), picks)], [0, 1], 'whose');
// Let go of blue, tap red instead: the taps on blue go, the ones on red stay. Same colours, or blue again: all stay.
const taps = new Map([[0, who(0, red)], [4, B], [9, who(9, blue)], [12, { not: B }]]);
assert.deepEqual([...repick(taps, who(5, red)).keys()], [0, 12], 'repick');
assert.equal(repick(taps, B).size, 4, 'repick: same person');

// Two in the same black kit: they close in, one hides behind the other at 5-20 while a spectator in black stands by on
// the right, and they step apart again.
const gapAt = (i) => (i < 5 ? 200 - 35 * i : 200), M = (i) => who(300 - i, red), N = (i) => who(300 - i + gapAt(i), red), idle = { ...who(1500, red), h: 220 };
const ring = Array.from({ length: 40 }, (_, i) => ({ t: i / 15, people: i < 5 || i > 20 ? [M(i), N(i), idle] : [M(i), idle] }));
const pickM = new Map([[0, ring[0].people[0]]]), pickN = new Map([[0, ring[0].people[1]]]);
const [m, n] = trackBoth(ring, [pickM, pickN]);
assert.ok(ring.every((_, i) => m[i].x === 300 - i && n[i].x === 300 - i + (i < 5 || i > 20 ? gapAt(i) : 0)), 'hidden: one box for both, then apart again');
assert.ok(cropPath(ring, [m, n], frame, 1, 3).rects.every((r) => r.x + r.w < 1400), 'the crop ignores the spectator');
assert.equal(doubts(ring, n, pickN, m).length, 0, 'hidden is not lost');
// "Not that one" at 30, where N had been put on the spectator at 25: it counts from there, the earlier part stays.
const wrong = new Map([...pickN, [25, idle], [30, { not: ring[30].people[2] }]]), after = trackBoth(ring, [pickM, wrong])[1];
assert.ok(after[10].x === 290 && after[27].x === 1500 && after[30].x === 270 && after[35].x === 465, 'let go from here on');

// Same kit, but the spectator is as tall as the boxers and N vanishes right in front of them: the camera must not go
// there. N then rests on one spot for 8 s, which must not turn N into a spectator.
const nAt = (i) => (i < 60 ? 900 + 5 * i : i < 80 ? null : 1100), fan = who(1290, red);
const corner = Array.from({ length: 200 }, (_, i) => ({ t: i / 15, people: [who(i < 60 ? 700 + 5 * i : i < 80 ? 1000 : 1000 - 5 * (i - 80), red), nAt(i) && who(nAt(i), red), fan].filter(Boolean) }));
const cornerN = trackBoth(corner, [0, 1].map((k) => new Map([[0, corner[0].people[k]]])))[1];
assert.ok(bystanders(corner).has(fan) && !cornerN.includes(fan), 'never jumps to a spectator');
assert.ok(cornerN.slice(85).every((b) => b?.x === 1100), 'someone resting is still followed');
assert.ok(track(corner, new Map([[0, fan]])).every((b) => b === fan), 'a spectator who is tapped is followed');

// Doubts: two people of the same height cross around sample 35; a tap just past it settles that.
const cross = samples.map(({ t }, i) => ({ t, people: [100 + i * 10, 800 - i * 10].map((x) => ({ x, y: 100, w: 100, h: 300 })) }));
const start = new Map([[10, cross[10].people[0]]]), mine = track(cross, start), unsure = doubts(cross, mine, start);
assert.ok(unsure.length === 1 && unsure[0].from > 25 && unsure[0].to < 45 && unsure[0].look > unsure[0].to, 'flags the crossing');
assert.equal(doubts(cross, mine, new Map([...start, [unsure[0].look, mine[unsure[0].look]]])).length, 0, 'a tap settles it');
const late = new Map([[59, cross[59].people[0]]]), [before] = doubts(cross, track(cross, late), late);
assert.ok(before.look < before.from, 'tracked backwards: look before it');
const [spot] = unsure, yes = new Map([[spot.look, mine[spot.look]]]);
assert.equal(doubts(cross, mine, start, undefined, yes).length, 0, 'so does saying it is right');
assert.equal(doubts(cross, mine, start, undefined, new Map([[spot.look, cross[0].people[0]]])).length, 1, 'but not once the box has changed');
assert.equal(doubts(cross, mine, start, mine).length, 0, 'both in frame: crossing is fine');

console.log('tracker self-check OK');
