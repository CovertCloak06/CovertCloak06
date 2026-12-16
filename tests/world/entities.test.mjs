// Unit tests for sim/entities.js: node --test tests/world/entities.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { EntityStore } from '../../site/last-light/world/src/sim/entities.js';
import { rand01 } from '../../site/last-light/world/src/core/rng.js';

const dep = (id, x, z, extra = {}) => ({ id, type: 'deposit', x, z, resource: 'ferrite', name: id, max: 100, regen: 5, persist: { amount: 100, t: 0 }, ...extra });

test('add, get, has, remove, count and chunk bookkeeping', () => {
  const s = new EntityStore();
  assert.equal(s.count, 0);
  const e = s.add(dep('a', 10, -1));
  assert.equal(e, s.get('a'));
  assert.ok(s.has('a'));
  assert.equal(e.cx, 0);
  assert.equal(e.cz, -1, 'z = -1 is in chunk -1');
  s.add(dep('b', 64, 63.9));
  assert.deepEqual([s.get('b').cx, s.get('b').cz], [1, 0]);
  s.add({ id: 'c', type: 'cache', x: -0.5, z: 200, landmarkId: 'fallen_star', loot: { salvage: 60 } });
  assert.deepEqual(s.get('c').persist, {}, 'persist defaults to {}');
  assert.equal(s.count, 3);
  assert.equal(s.add({ id: 'bad', x: NaN, z: 0 }), null);
  assert.equal(s.add({ x: 1, z: 2 }), null);
  assert.equal(s.count, 3);
  assert.deepEqual(s.all().map((x) => x.id), ['a', 'b', 'c']);
  assert.deepEqual(s.all('cache').map((x) => x.id), ['c']);
  assert.deepEqual(s.inChunk(0, -1).map((x) => x.id), ['a']);
  assert.deepEqual(s.inChunk(-1, 3, 'deposit'), []);
  assert.deepEqual(s.inChunk(-1, 3, 'cache').map((x) => x.id), ['c']);
  assert.ok(s.remove('a'));
  assert.ok(!s.remove('a'));
  assert.ok(!s.has('a'));
  assert.deepEqual(s.inChunk(0, -1), []);
  assert.equal(s.count, 2);
});

test('move re-bins across chunk borders', () => {
  const s = new EntityStore({ chunkSize: 64 });
  s.add(dep('a', 1, 1));
  assert.ok(s.move('a', 63, 2));
  assert.deepEqual(s.inChunk(0, 0).map((x) => x.id), ['a']);
  assert.ok(s.move('a', 64, 2));
  assert.deepEqual(s.inChunk(0, 0), []);
  assert.deepEqual(s.inChunk(1, 0).map((x) => x.id), ['a']);
  assert.equal(s.get('a').cx, 1);
  assert.ok(!s.move('nobody', 0, 0));
  assert.ok(!s.move('a', NaN, 0));
  assert.equal(s.queryRadius(64, 2, 0.5)[0].e.id, 'a');
});

test('queryRadius and nearest: nearest first, type and predicate filters', () => {
  const s = new EntityStore();
  s.add(dep('far', 30, 0));
  s.add(dep('near', 3, 4));
  s.add(dep('mid', -10, 0));
  s.add({ id: 'cache', type: 'cache', x: 1, z: 0 });
  s.add(dep('other-chunk', -70, 5));
  const hits = s.queryRadius(0, 0, 31);
  assert.deepEqual(hits.map((h) => h.e.id), ['cache', 'near', 'mid', 'far']);
  assert.deepEqual(hits.map((h) => h.d2), [1, 25, 100, 900]);
  assert.deepEqual(s.queryRadius(0, 0, 31, 'deposit').map((h) => h.e.id), ['near', 'mid', 'far']);
  assert.deepEqual(s.queryRadius(0, 0, 5).map((h) => h.e.id), ['cache', 'near'], 'the radius is inclusive');
  assert.deepEqual(s.queryRadius(0, 0, 100).map((h) => h.e.id).slice(-1), ['other-chunk']);
  assert.equal(s.queryRadius(0, 0, Infinity).length, 5);
  assert.deepEqual(s.queryRadius(0, 0, -1), []);
  // out reuse: same array and the same hit objects
  const out = [];
  const r1 = s.queryRadius(0, 0, 31, null, out);
  const firstHit = out[0];
  const r2 = s.queryRadius(-10, 0, 2, null, out);
  assert.equal(r1, out);
  assert.equal(r2, out);
  assert.equal(out.length, 1);
  assert.equal(out[0], firstHit);
  assert.equal(out[0].e.id, 'mid');

  assert.equal(s.nearest(0, 0, 50).id, 'cache');
  assert.equal(s.nearest(0, 0, 50, 'deposit').id, 'near');
  assert.equal(s.nearest(0, 0, 50, (e) => e.id.startsWith('m')).id, 'mid');
  assert.equal(s.nearest(0, 0, 0.5), null);
  assert.equal(s.nearest(-69, 5, Infinity).id, 'other-chunk');
});

test('queryRadius stays fast with a few hundred entities', () => {
  const s = new EntityStore();
  for (let i = 0; i < 400; i++) s.add(dep(`d${i}`, -512 + rand01(5, i) * 1024, -512 + rand01(6, i) * 1024));
  const out = [];
  let found = 0;
  for (let i = 0; i < 2000; i++) found += s.queryRadius(-512 + rand01(7, i) * 1024, -512 + rand01(8, i) * 1024, 220, 'deposit', out).length;  // warm-up
  const t0 = performance.now();
  for (let i = 0; i < 20000; i++) found += s.queryRadius(-512 + rand01(9, i) * 1024, -512 + rand01(10, i) * 1024, 3.2, null, out).length;
  const tSmall = performance.now() - t0;
  const t1 = performance.now();
  for (let i = 0; i < 2000; i++) found += s.queryRadius(-512 + rand01(11, i) * 1024, -512 + rand01(12, i) * 1024, 220, 'deposit', out).length;
  const tBig = performance.now() - t1;
  let near = 0;
  const t2 = performance.now();
  for (let i = 0; i < 20000; i++) if (s.nearest(-512 + rand01(13, i) * 1024, -512 + rand01(14, i) * 1024, 40, 'deposit')) near++;
  const tNear = performance.now() - t2;
  assert.ok(found > 0 && near > 0);
  assert.ok(tSmall / 20000 < 0.01, `${(tSmall / 20000 * 1000).toFixed(2)} us per small query`);
  assert.ok(tBig / 2000 < 0.1, `${(tBig / 2000 * 1000).toFixed(2)} us per 220 m query`);
  assert.ok(tNear / 20000 < 0.01, `${(tNear / 20000 * 1000).toFixed(2)} us per nearest`);
  // the binned answer matches brute force
  const q = s.queryRadius(100, -50, 180, 'deposit').map((h) => h.e.id).sort();
  const brute = s.all('deposit').filter((e) => (e.x - 100) ** 2 + (e.z + 50) ** 2 <= 180 * 180).map((e) => e.id).sort();
  assert.deepEqual(q, brute);
});

test('setPersist marks dirty; serialize writes only dirty deltas and whole spawned records', () => {
  const s = new EntityStore();
  s.add(dep('a', 0, 0));
  s.add(dep('b', 100, 0));
  s.add({ id: 'c', type: 'cache', x: 5, z: 5, landmarkId: 'x', loot: { salvage: 10 }, persist: { looted: false } });
  assert.deepEqual(s.serialize(), { deltas: {}, spawned: [] }, 'nothing changed yet');
  assert.equal(s.setPersist('a', { amount: 40, t: 120 }), s.get('a'));
  s.setPersist('c', { looted: true });
  assert.equal(s.setPersist('nobody', { x: 1 }), null);
  const crate = s.add({ id: 'crate:1', type: 'cache', x: 7, z: 8, spawned: true, loot: { ferrite: 3 }, persist: { looted: false }, _mesh: { big: true }, view: new Map() });
  s.setPersist('crate:1', { looted: true });
  const saved = s.serialize();
  assert.deepEqual(saved.deltas, { a: { amount: 40, t: 120 }, c: { looted: true } });
  assert.equal(saved.spawned.length, 1);
  assert.deepEqual(saved.spawned[0], { id: 'crate:1', type: 'cache', x: 7, z: 8, spawned: true, loot: { ferrite: 3 }, persist: { looted: true } },
    'whole record, without cx/cz, _ fields or class instances');
  // deep copies: later changes do not leak into a snapshot
  s.setPersist('a', { amount: 1 });
  crate.loot.ferrite = 99;
  assert.equal(saved.deltas.a.amount, 40);
  assert.equal(saved.spawned[0].loot.ferrite, 3);
});

test('apply overlays deltas, keeps pending deltas for unknown ids, re-adds spawned records', () => {
  const s = new EntityStore();
  s.add(dep('a', 0, 0));
  s.add(dep('b', 100, 0));
  s.setPersist('a', { amount: 12, t: 30 });
  s.add({ id: 'crate:1', type: 'cache', x: 7, z: 8, spawned: true, persist: { looted: true } });
  const saved = JSON.parse(JSON.stringify(s.serialize()));
  saved.deltas['dep:9:9'] = { amount: 7, t: 50 };   // a chunk deposit this session has not created yet

  const t = new EntityStore();
  t.add(dep('a', 0, 0));
  t.add(dep('b', 100, 0));
  t.apply(saved);
  assert.deepEqual(t.get('a').persist, { amount: 12, t: 30 });
  assert.deepEqual(t.get('b').persist, { amount: 100, t: 0 });
  assert.ok(t.get('crate:1').spawned);
  assert.deepEqual(t.get('crate:1').persist, { looted: true });
  assert.equal(t.get('crate:1').cx, 0);
  assert.equal(t.pendingCount, 1);
  // pending deltas survive a save even before their entity exists ...
  assert.deepEqual(JSON.parse(JSON.stringify(t.serialize())), saved);
  // ... and are picked up when it is added
  const late = t.add(dep('dep:9:9', 9 * 64 + 3, 9 * 64 + 3, { persist: { amount: 120, t: 0 } }));
  assert.deepEqual(late.persist, { amount: 7, t: 50 });
  assert.equal(t.pendingCount, 0);
  assert.deepEqual(t.serialize().deltas['dep:9:9'], { amount: 7, t: 50 }, 'still saved after being picked up');
  // round trip again is stable
  const u = new EntityStore();
  u.add(dep('a', 0, 0));
  u.add(dep('b', 100, 0));
  u.add(dep('dep:9:9', 9 * 64 + 3, 9 * 64 + 3));
  u.apply(JSON.parse(JSON.stringify(t.serialize())));
  assert.deepEqual(u.serialize(), t.serialize());
  u.apply(null);
  u.apply({ deltas: 'junk', spawned: [null, 5, { id: 'nopos' }] });
  assert.equal(u.count, 4);
});

test('removing a changed authored entity keeps its delta; re-adding restores it', () => {
  const s = new EntityStore();
  s.add({ id: 'cache:fallen_star', type: 'cache', x: 90, z: -215, persist: { looted: false } });
  s.setPersist('cache:fallen_star', { looted: true });
  s.remove('cache:fallen_star');
  assert.deepEqual(s.serialize().deltas, { 'cache:fallen_star': { looted: true } });
  const again = s.add({ id: 'cache:fallen_star', type: 'cache', x: 90, z: -215, persist: { looted: false } });
  assert.equal(again.persist.looted, true);
  // spawned entities are simply gone
  s.add({ id: 'tmp', type: 'cache', x: 0, z: 0, spawned: true });
  s.remove('tmp');
  assert.deepEqual(s.serialize().spawned, []);
  // adding the same id twice replaces the entity and carries its changes over
  s.add(dep('d', 0, 0));
  s.setPersist('d', { amount: 3 });
  const d2 = s.add(dep('d', 1, 1));
  assert.equal(s.get('d'), d2);
  assert.equal(d2.persist.amount, 3);
  assert.equal(s.all('deposit').length, 1);
});
