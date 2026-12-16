// Unit tests for the world build's core helpers: node --test tests/world/core.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { hash32, hashStr, rand01, Rng } from '../../site/last-light/world/src/core/rng.js';
import { makeNoise2D, fbm, ridged } from '../../site/last-light/world/src/core/noise.js';
import { clamp, smoothstep, wrapAngle, angleLerp, bearingDeg, yawTo, hexToRgb, hexToLinear, distToSegment2 } from '../../site/last-light/world/src/core/math.js';
import { EventBus } from '../../site/last-light/world/src/core/events.js';
import { detectQuality, QUALITY, QUALITY_IDS } from '../../site/last-light/world/src/core/config.js';

test('hash32 is deterministic, unsigned and sensitive to every argument', () => {
  assert.equal(hash32(1, 2, 3, 4), hash32(1, 2, 3, 4));
  const seen = new Set([hash32(1, 2, 3, 4), hash32(2, 2, 3, 4), hash32(1, 3, 3, 4), hash32(1, 2, 4, 4), hash32(1, 2, 3, 5), hash32(-1, 2, 3, 4)]);
  assert.equal(seen.size, 6);
  for (const v of seen) assert.ok(v >= 0 && v < 2 ** 32 && Number.isInteger(v));
  assert.equal(hashStr('frontier'), hashStr('frontier'));
  assert.notEqual(hashStr('frontier'), hashStr('frontieR'));
});

test('rand01 and Rng are uniform enough and restorable', () => {
  let sum = 0;
  for (let i = 0; i < 20000; i++) { const r = rand01(7, i, -i); assert.ok(r >= 0 && r < 1); sum += r; }
  assert.ok(Math.abs(sum / 20000 - 0.5) < 0.01);
  const a = new Rng(42), b = new Rng(42);
  for (let i = 0; i < 100; i++) assert.equal(a.next(), b.next());
  const saved = a.state; const x = a.next(); a.state = saved; assert.equal(a.next(), x);
  for (let i = 0; i < 1000; i++) { const n = a.int(-3, 3); assert.ok(n >= -3 && n <= 3 && Number.isInteger(n)); }
});

test('simplex noise is seeded, bounded and continuous', () => {
  const n1 = makeNoise2D(1), n2 = makeNoise2D(1), n3 = makeNoise2D(2);
  let diff = 0, lo = 1, hi = -1;
  for (let i = 0; i < 5000; i++) {
    const x = i * 0.137, y = i * -0.071;
    const v = n1(x, y);
    assert.equal(v, n2(x, y));
    diff += Math.abs(v - n3(x, y));
    lo = Math.min(lo, v); hi = Math.max(hi, v);
    assert.ok(Math.abs(n1(x + 1e-4, y) - v) < 0.01, 'continuous');
  }
  assert.ok(diff > 500, 'different seeds differ');
  assert.ok(lo < -0.6 && hi > 0.6 && lo >= -1 && hi <= 1, `range ${lo}..${hi}`);
  const f = fbm(n1, 3.3, 4.4), r = ridged(n1, 3.3, 4.4);
  assert.ok(f >= -1 && f <= 1 && r >= 0 && r <= 1);
});

test('noise is fast enough for terrain sampling', () => {
  const n = makeNoise2D(9);
  let s = 0;
  for (let i = 0; i < 200000; i++) s += n(i * 0.01, i * 0.013);   // warm up
  const t0 = performance.now();
  for (let i = 0; i < 1000000; i++) s += n(i * 0.0101, i * -0.0127);
  const ns = (performance.now() - t0) * 1e6 / 1e6;
  assert.ok(Number.isFinite(s));
  assert.ok(ns < 250, `${ns.toFixed(0)} ns per call`);
});

test('math helpers', () => {
  assert.equal(clamp(5, 0, 1), 1);
  assert.equal(smoothstep(0, 1, 0.5), 0.5);
  assert.equal(smoothstep(1, 0, 0.25), smoothstep(0, 1, 0.75));
  assert.ok(Math.abs(wrapAngle(3 * Math.PI) - Math.PI) < 1e-9);
  assert.ok(Math.abs(wrapAngle(-Math.PI / 2) + Math.PI / 2) < 1e-9);
  assert.ok(Math.abs(angleLerp(3, -3, 0.5) - Math.PI) < 0.15, 'short way round');
  assert.equal(bearingDeg(0, -1), 0);
  assert.equal(bearingDeg(1, 0), 90);
  assert.equal(bearingDeg(0, 1), 180);
  assert.equal(bearingDeg(-1, 0), 270);
  assert.ok(Math.abs(yawTo(0, -1) - Math.PI) < 1e-9, 'yaw PI faces north');
  assert.deepEqual(hexToRgb('#ff0000'), [1, 0, 0]);
  const lin = hexToLinear('#808080');
  assert.ok(Math.abs(lin[0] - 0.2158) < 0.001);
  const o = distToSegment2(0, 1, -1, 0, 1, 0);
  assert.equal(o.d2, 1); assert.equal(o.t, 0.5);
});

test('event bus delivers, unsubscribes and isolates failing listeners', () => {
  const bus = new EventBus();
  const got = [];
  const off = bus.on('x', (p) => got.push(p));
  bus.once('x', (p) => got.push('once:' + p));
  const origError = console.error; console.error = () => {};
  bus.on('x', () => { throw new Error('boom'); });
  bus.emit('x', 1);
  console.error = origError;
  off();
  bus.emit('x', 2);
  assert.deepEqual(got, [1, 'once:1']);
});

test('quality detection and tiers', () => {
  assert.equal(detectQuality({ ua: 'Mozilla/5.0 (Linux; Android 14) Mobile' }), 'low');
  assert.equal(detectQuality({ ua: 'Mozilla/5.0 (X11; Linux x86_64)', w: 1920, h: 1080, memory: 8, cores: 8 }), 'medium');
  for (const id of QUALITY_IDS) {
    const q = QUALITY[id];
    assert.equal(q.id, id);
    assert.ok(q.lodDist[0] < q.lodDist[1] && q.lodDist[1] < q.viewDist);
    assert.ok(q.fogDensity * q.viewDist < 2, 'fog leaves the loaded ring visible');
  }
});
