// CollisionWorld: overlap and push-out against circles and oriented boxes (rotations, corners, a circle
// exactly at a centre), many colliders against brute force, groups, invalid input and speed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { CollisionWorld } from '../../site/last-light/world/src/world/collision.js';
import { Rng } from '../../site/last-light/world/src/core/rng.js';

const near = (a, b, eps = 1e-4) => Math.abs(a - b) <= eps;

// exact distance from a point to a collider's shape (0 inside), independent of the implementation
function shapeDist(c, x, z) {
  if (c.kind === 'circle') return Math.max(0, Math.hypot(x - c.x, z - c.z) - c.r);
  const dx = x - c.x, dz = z - c.z;
  // three.js yaw: local +X = (cos, -sin), local +Z = (sin, cos)
  const lx = dx * Math.cos(c.rot) - dz * Math.sin(c.rot);
  const lz = dx * Math.sin(c.rot) + dz * Math.cos(c.rot);
  const ex = Math.max(Math.abs(lx) - c.hw, 0), ez = Math.max(Math.abs(lz) - c.hd, 0);
  return Math.hypot(ex, ez);
}

test('circles: overlap is strict, push-out goes along the centre line', () => {
  const w = new CollisionWorld();
  const id = w.addCircle(10, 5, 1, 'rock');
  assert.equal(w.count, 1);
  assert.equal(w.queryCircle(11.4, 5, 0.5).length, 1);
  assert.equal(w.queryCircle(11.5, 5, 0.5).length, 0, 'touching is not overlapping');
  assert.equal(w.queryCircle(11.6, 5, 0.5).length, 0);
  const hit = w.queryCircle(10.5, 5.2, 0.5)[0];
  assert.equal(hit.id, id);
  assert.equal(hit.tag, 'rock');
  assert.equal(hit.kind, 'circle');

  const out = {};
  const res = w.resolveCircle(10.6, 5.8, 0.5, out);
  assert.equal(res, out);
  assert.equal(res.hit, true);
  const d = Math.hypot(res.x - 10, res.z - 5);
  assert.ok(near(d, 1.5), `ends ${d} from the centre`);
  // direction kept: (0.6, 0.8)
  assert.ok(near(res.nx, 0.6) && near(res.nz, 0.8), `push ${res.nx}, ${res.nz}`);
  assert.ok(near((res.x - 10) / d, 0.6) && near((res.z - 5) / d, 0.8));

  const free = w.resolveCircle(20, 20, 0.5);
  assert.deepEqual({ ...free }, { x: 20, z: 20, hit: false, nx: 0, nz: 0 });
});

test('a circle exactly at a centre leaves in a stable direction, never NaN', () => {
  const w = new CollisionWorld();
  w.addCircle(3, -4, 2);
  const a = w.resolveCircle(3, -4, 0.5);
  const b = w.resolveCircle(3, -4, 0.5);
  assert.ok(Number.isFinite(a.x) && Number.isFinite(a.z) && Number.isFinite(a.nx) && Number.isFinite(a.nz));
  assert.deepEqual(a, b);
  assert.ok(near(Math.hypot(a.x - 3, a.z + 4), 2.5));
  assert.ok(near(Math.hypot(a.nx, a.nz), 1));

  for (const rot of [0, 0.3, Math.PI / 2, 2.5]) {
    const wb = new CollisionWorld();
    wb.addBox(-7, 9, 2, 1, rot);
    const r = wb.resolveCircle(-7, 9, 0.4);
    assert.ok(Number.isFinite(r.x) && Number.isFinite(r.z), `rot ${rot}`);
    // out through the nearer face (local z, 1 m away), plus the radius
    assert.ok(near(shapeDist(wb.get(1), r.x, r.z), 0.4, 1e-3), `rot ${rot}: ${shapeDist(wb.get(1), r.x, r.z)}`);
    assert.deepEqual(wb.resolveCircle(-7, 9, 0.4), r);
  }
  // a square box at its centre: also stable
  const ws = new CollisionWorld();
  ws.addBox(0, 0, 1, 1, 0.7);
  const s = ws.resolveCircle(0, 0, 0.3);
  assert.ok(near(shapeDist(ws.get(1), s.x, s.z), 0.3, 1e-3));
});

test('boxes: rotation follows three.js yaw (local +X = (cos, -sin))', () => {
  const w = new CollisionWorld();
  // a long box (8 m by 2 m) turned a quarter: its long axis now runs along world Z
  w.addBox(0, 0, 4, 1, Math.PI / 2);
  assert.equal(w.queryCircle(0, 3, 0.2).length, 1);
  assert.equal(w.queryCircle(3, 0, 0.2).length, 0);
  // yaw 0.6: a point on the local +X axis at 3 m sits at (3 cos, -3 sin)
  const w2 = new CollisionWorld();
  w2.addBox(5, 5, 4, 0.5, 0.6);
  assert.equal(w2.queryCircle(5 + 3 * Math.cos(0.6), 5 - 3 * Math.sin(0.6), 0.1).length, 1);
  assert.equal(w2.queryCircle(5 + 3 * Math.cos(0.6), 5 + 3 * Math.sin(0.6), 0.1).length, 0);
  // and its front (local +Z) along (sin, cos)
  assert.equal(w2.queryCircle(5 + 0.9 * Math.sin(0.6), 5 + 0.9 * Math.cos(0.6), 0.5).length, 1);
  assert.equal(w2.queryCircle(5 + 1.2 * Math.sin(0.6), 5 + 1.2 * Math.cos(0.6), 0.5).length, 0);
});

test('boxes: push-out through the nearest face, and radially off corners', () => {
  for (const rot of [0, 0.4, -1.2, Math.PI / 2, 3]) {
    const w = new CollisionWorld();
    w.addBox(2, 3, 3, 1.5, rot);
    const c = w.get(1);
    const cs = Math.cos(rot), sn = Math.sin(rot);
    const toWorld = (lx, lz) => [2 + lx * cs + lz * sn, 3 - lx * sn + lz * cs];

    // inside, near the local +X face: out through that face
    let [x, z] = toWorld(2.6, 0.2);
    let r = w.resolveCircle(x, z, 0.5);
    assert.ok(r.hit);
    assert.ok(near(r.nx, cs) && near(r.nz, -sn), `rot ${rot}: face normal ${r.nx}, ${r.nz}`);
    assert.ok(near(shapeDist(c, r.x, r.z), 0.5, 1e-3));

    // inside, near the local -Z face
    [x, z] = toWorld(-0.5, -1.3);
    r = w.resolveCircle(x, z, 0.3);
    assert.ok(near(r.nx, -sn) && near(r.nz, -cs), `rot ${rot}: -Z face ${r.nx}, ${r.nz}`);
    assert.ok(near(shapeDist(c, r.x, r.z), 0.3, 1e-3));

    // outside, overlapping a corner: away from the corner point
    const [kx, kz] = toWorld(3, 1.5);
    [x, z] = toWorld(3.2, 1.7);
    r = w.resolveCircle(x, z, 0.5);
    assert.ok(r.hit);
    const d = Math.hypot(r.x - kx, r.z - kz);
    assert.ok(near(d, 0.5, 1e-3), `rot ${rot}: ${d} from the corner`);
    const ex = (x - kx) / Math.hypot(x - kx, z - kz), ez = (z - kz) / Math.hypot(x - kx, z - kz);
    assert.ok(near(r.nx, ex) && near(r.nz, ez), `rot ${rot}: corner push ${r.nx}, ${r.nz}`);

    // outside, beyond the corner's reach: nothing
    [x, z] = toWorld(3.4, 1.9);
    assert.equal(w.resolveCircle(x, z, 0.5).hit, false);
    assert.equal(w.queryCircle(x, z, 0.5).length, 0);
  }
});

test('resolve: a gap between two colliders and a dead end both settle without overlap', () => {
  const w = new CollisionWorld();
  w.addCircle(-1.5, 0, 1);
  w.addCircle(1.5, 0, 1);
  // squeezed between two rocks 1 m apart: the circle of radius 0.45 fits in the gap
  const r = w.resolveCircle(0.2, 0.1, 0.45);
  for (const c of [w.get(1), w.get(2)]) assert.ok(shapeDist(c, r.x, r.z) >= 0.45 - 1e-6);
  // a corner made by two walls
  const w2 = new CollisionWorld();
  w2.addBox(0, -5, 10, 1, 0);
  w2.addBox(-5, 0, 1, 10, 0);
  const s = w2.resolveCircle(-3.8, -3.8, 0.5);
  assert.ok(s.hit);
  for (const c of [w2.get(1), w2.get(2)]) assert.ok(shapeDist(c, s.x, s.z) >= 0.5 - 1e-6, `${shapeDist(c, s.x, s.z)}`);
});

test('many colliders: queries match brute force, resolution leaves no overlap', () => {
  const rng = new Rng(7);
  const w = new CollisionWorld({ cellSize: 8 });
  const all = [];
  for (let i = 0; i < 3000; i++) {
    const x = rng.range(-400, 400), z = rng.range(-400, 400);
    let id;
    if (rng.chance(0.7)) id = w.addCircle(x, z, rng.range(0.2, 2.5), i);
    else id = w.addBox(x, z, rng.range(0.3, 6), rng.range(0.3, 3), rng.range(-Math.PI, Math.PI), i);
    all.push(w.get(id));
  }
  assert.equal(w.count, 3000);
  const out = [];
  for (let q = 0; q < 400; q++) {
    const x = rng.range(-420, 420), z = rng.range(-420, 420), r = rng.range(0.1, 4);
    const got = w.queryCircle(x, z, r, out).map((c) => c.id).sort((a, b) => a - b);
    const want = all.filter((c) => shapeDist(c, x, z) < r - 1e-9).map((c) => c.id).sort((a, b) => a - b);
    // shapes exactly at the boundary are numerically ambiguous; require the strict ones to agree
    const sure = all.filter((c) => shapeDist(c, x, z) < r - 1e-6).map((c) => c.id);
    for (const id of sure) assert.ok(got.includes(id), `query ${q} missed ${id}`);
    for (const id of got) assert.ok(want.includes(id) || all.find((c) => c.id === id && Math.abs(shapeDist(c, x, z) - r) < 1e-6), `query ${q} found ${id}`);
    assert.equal(w.hitsCircle(x, z, r), sure.length > 0 || got.length > 0);
  }
  let stuck = 0;
  const res = {};
  for (let q = 0; q < 1000; q++) {
    const x = rng.range(-400, 400), z = rng.range(-400, 400);
    w.resolveCircle(x, z, 0.42, res);
    assert.ok(Number.isFinite(res.x) && Number.isFinite(res.z));
    const deepest = Math.min(...all.filter((c) => Math.hypot(c.x - res.x, c.z - res.z) < c.br + 1).map((c) => shapeDist(c, res.x, res.z)), Infinity);
    if (deepest < 0.42 - 1e-4) stuck++;
  }
  // pockets enclosed by overlapping colliders can't always be left in 3 passes; they are rare
  assert.ok(stuck <= 10, `${stuck} of 1000 circles still overlap something`);
});

test('groups: added and removed together; remove() and clear()', () => {
  const w = new CollisionWorld();
  const g1 = w.addGroup([
    { kind: 'circle', x: 0, z: 0, r: 1, tag: 'a' },
    { kind: 'box', x: 10, z: 0, hw: 2, hd: 1, rot: 0.5, tag: 'b' },
    { kind: 'box', x: 20, z: 0, hw: 30, hd: 1 },          // a long wall spanning many cells
  ]);
  const g2 = w.addGroup([{ kind: 'circle', x: 5, z: 5, r: 1 }]);
  assert.ok(g1 > 0 && g2 > 0 && g1 !== g2);
  assert.equal(w.count, 4);
  assert.equal(w.queryCircle(10, 0, 0.5)[0].tag, 'b');
  assert.equal(w.queryCircle(10, 0, 0.5)[0].group, g1);
  assert.equal(w.queryCircle(45, 0, 0.5).length, 1, 'the wall reaches x = 50');
  assert.equal(w.removeGroup(g1), true);
  assert.equal(w.count, 1);
  assert.equal(w.queryCircle(0, 0, 0.5).length, 0);
  assert.equal(w.queryCircle(45, 0, 0.5).length, 0);
  assert.equal(w.queryCircle(5, 5, 0.5).length, 1);
  assert.equal(w.removeGroup(g1), false);
  const id = w.addCircle(1, 1, 1);
  assert.equal(w.remove(id), true);
  assert.equal(w.remove(id), false);
  assert.equal(w.removeGroup(g2), true);
  assert.equal(w.count, 0);
  assert.equal(w._cells.size, 0, 'cells are freed when empty');
  // empty and odd groups
  const g3 = w.addGroup([]);
  assert.equal(w.removeGroup(g3), true);
  w.addCircle(0, 0, 1); w.addGroup([{ kind: 'circle', x: 1, z: 1, r: 1 }]);
  w.clear();
  assert.equal(w.count, 0);
  assert.equal(w.queryCircle(0, 0, 5).length, 0);
});

test('invalid input is skipped with a warning, never poisons the world', () => {
  const w = new CollisionWorld();
  const warn = console.warn;
  const warnings = [];
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    assert.equal(w.addCircle(NaN, 0, 1), -1);
    assert.equal(w.addCircle(0, 0, -1), -1);
    assert.equal(w.addBox(0, 0, Infinity, 1, 0), -1);
    const g = w.addGroup([{ kind: 'circle', x: 0, z: 0, r: 1 }, { kind: 'blob', x: 1, z: 1 }, { kind: 'box', x: 'a', z: 0, hw: 1, hd: 1 }]);
    assert.equal(w.count, 1);
    w.removeGroup(g);
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 5);
  assert.ok(warnings.every((s) => s.startsWith('[LLW]')));
  assert.equal(w.count, 0);
  const r = w.resolveCircle(NaN, 0, 1);
  assert.equal(r.hit, false);
  assert.deepEqual(w.queryCircle(0, NaN, 1), []);
  assert.throws(() => new CollisionWorld({ cellSize: 0 }));
});

test('performance: 1000 resolves and 1000 queries against 4000 colliders take a few ms', () => {
  const rng = new Rng(11);
  const w = new CollisionWorld({ cellSize: 8 });
  for (let i = 0; i < 4000; i++) {
    const x = rng.range(-512, 512), z = rng.range(-512, 512);
    if (rng.chance(0.75)) w.addCircle(x, z, rng.range(0.25, 2.2));
    else w.addBox(x, z, rng.range(0.5, 5), rng.range(0.5, 3), rng.range(0, 6.28));
  }
  const pts = new Float64Array(2000);
  for (let i = 0; i < 2000; i++) pts[i] = rng.range(-500, 500);
  const res = {}, out = [];
  // warm up the JIT, then time the best of three runs
  let best = Infinity;
  for (let run = 0; run < 4; run++) {
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      w.resolveCircle(pts[2 * i % 2000], pts[(2 * i + 1) % 2000], 0.42, res);
      w.queryCircle(pts[(2 * i + 7) % 2000], pts[(2 * i + 3) % 2000], 1.5, out);
    }
    if (run > 0) best = Math.min(best, performance.now() - t0);
  }
  assert.ok(best < 10, `${best.toFixed(2)} ms for 1000 resolves + 1000 queries`);
});
