// Self-check for tracker.js. Run: node check.mjs
import assert from 'node:assert/strict';
import { track, cropPath, personAt, nearest, ASPECTS } from './tracker.js';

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
const path = cropPath(samples, boxes, frame, ASPECTS['9:16']);
assert.deepEqual(path.size, { w: 606, h: 1080 });
for (const r of path.rects) assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= frame.w && r.y + r.h <= frame.h, 'crop inside frame');
assert.ok(path.rectAt(3).x > path.rectAt(0.5).x, 'camera follows A to the right');
const mid = path.rectAt((samples[20].t + samples[21].t) / 2).x;
assert.ok(mid > path.rects[20].x && mid < path.rects[21].x, 'interpolates between frames');
// Lost from 20 to 40: the camera keeps gliding instead of parking and jumping.
const gap = cropPath(samples, boxes.map((b, i) => (i > 20 && i < 40 ? null : b)), frame, ASPECTS['9:16']);
assert.ok(Math.abs(gap.rectAt(2).x - path.rectAt(2).x) < 5, 'glides across a lost stretch');

// A tap where nobody was detected pins the camera there.
const pin = { x: 1500, y: 100, w: 100, h: 300 };
assert.equal(track(samples, new Map([[10, pickA], [30, pin]]))[30], pin, 'manual pin kept');

// Zoomed in on someone taller than the crop: the top of the box stays in frame.
const tall = samples.map(() => ({ x: 900, y: 200, w: 200, h: 800 }));
const head = cropPath(samples, tall, frame, 1, 2.5);
assert.ok(head.rects[30].y <= 200 && head.rects[30].y + head.size.h > 200, 'head stays in frame');
assert.deepEqual(cropPath([], [], frame, 1, 2).size, { w: 540, h: 540 }, 'empty input');

assert.equal(personAt({ x: 150, y: 150 }, [{ x: 0, y: 0, w: 1000, h: 1000 }, { x: 100, y: 100, w: 100, h: 100 }]).w, 100, 'smallest box under tap');
assert.equal(nearest([0, 1, 2], 1.4), 1);
console.log('tracker self-check OK');
