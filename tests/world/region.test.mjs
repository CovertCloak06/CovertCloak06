// Region data: validation of frontier.json and broken copies, preparation (defaults, pads, roads) and the
// spatial index.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { validateRegion, prepareRegion, STAMP_TYPES, TID, INDEX_CELL } from '../../site/last-light/world/src/world/region.js';
import { Rng } from '../../site/last-light/world/src/core/rng.js';

const FRONTIER = JSON.parse(fs.readFileSync(new URL('../../site/last-light/world/data/regions/frontier.json', import.meta.url), 'utf8'));
const copy = () => structuredClone(FRONTIER);

test('validateRegion accepts frontier.json', () => {
  const res = validateRegion(FRONTIER);
  assert.equal(res.ok, true, res.errors.join('\n'));
  assert.deepEqual(res.errors, []);
});

test('validateRegion rejects broken copies with a message naming the problem', () => {
  const cases = [
    ['unknown biome', (j) => { j.biomeZones[0].biome = 'lava_lake'; }, /unknown biome "lava_lake"/],
    ['duplicate landmark id', (j) => { j.landmarks[1].id = j.landmarks[0].id; }, /duplicate landmark id "colony"/],
    ['unknown stamp type', (j) => { j.stamps[0].type = 'volcano'; }, /unknown stamp type "volcano"/],
    ['landmark outside bounds', (j) => { j.landmarks[2].x = j.bounds.maxX + 50; }, /outside bounds/],
    ['road point outside bounds', (j) => { j.roads[0].points[1] = [0, j.bounds.minZ - 1]; }, /outside bounds/],
    ['missing seed', (j) => { delete j.seed; }, /seed/],
    ['bad pad radius', (j) => { j.landmarks[0].pad.r = 0; }, /pad\.r/],
    ['unknown resource', (j) => { j.deposits[0].resource = 'gold'; }, /unknown resource "gold"/],
  ];
  for (const [name, breakIt, re] of cases) {
    const j = copy();
    breakIt(j);
    const res = validateRegion(j);
    assert.equal(res.ok, false, name);
    assert.ok(res.errors.some((e) => re.test(e)), `${name}: ${res.errors.join(' | ')}`);
  }
  assert.equal(validateRegion(null).ok, false);
  assert.equal(validateRegion([]).ok, false);
});

test('prepareRegion fills defaults, appends pads after the explicit stamps and leaves the input alone', () => {
  const before = JSON.stringify(FRONTIER);
  const r = prepareRegion(FRONTIER);
  assert.equal(JSON.stringify(FRONTIER), before, 'input untouched');
  assert.equal(r.id, FRONTIER.id);
  assert.equal(r.seed, FRONTIER.seed >>> 0);
  assert.equal(r.landmarkById.get('colony').name, 'Last Light Colony');
  assert.equal(r.landmarkById.size, FRONTIER.landmarks.length);
  const explicit = FRONTIER.stamps.length;
  const padded = FRONTIER.landmarks.filter((l) => l.pad).length;
  assert.equal(r.stamps.length, explicit + padded);
  r.stamps.forEach((s, i) => {
    assert.equal(s.order, i);
    assert.equal(s.kind, i < explicit ? 'stamp' : 'pad');
    assert.ok(STAMP_TYPES.includes(s.type));
  });
  const colonyPad = r.stamps.find((s) => s.landmarkId === 'colony');
  assert.equal(colonyPad.type, 'flatten');
  assert.equal(colonyPad.h, 1.2);
  assert.equal(colonyPad.r, 38);
  // a pad without h flattens to whatever the ground is (null until the terrain resolves it)
  const hollow = FRONTIER.landmarks.find((l) => l.pad && l.pad.h === undefined);
  if (hollow) assert.equal(r.stamps.find((s) => s.landmarkId === hollow.id).h, null);
  for (const road of r.roads) {
    assert.ok(road.width > 0 && road.halfWidth === road.width / 2);
    assert.equal(road.cum.length, road.points.length);
    assert.ok(Math.abs(road.cum[road.cum.length - 1] - road.length) < 1e-9);
  }
  for (const l of r.landmarks) assert.equal(typeof l.discovered, 'boolean');
  assert.ok(r.spawn && Number.isFinite(r.spawn.x) && Number.isFinite(r.spawn.z));
});

test('prepareRegion throws on invalid data, listing the problems', () => {
  const j = copy();
  j.biomeZones[0].biome = 'lava_lake';
  j.stamps[0].type = 'volcano';
  assert.throws(() => prepareRegion(j), (e) => /lava_lake/.test(e.message) && /volcano/.test(e.message));
});

test('index.query finds the colony pad at (0, 0) and the road under a road point', () => {
  const r = prepareRegion(FRONTIER);
  const at0 = r.index.query(0, 0);
  assert.ok(at0.some((s) => s.kind === 'pad' && s.landmarkId === 'colony'), 'colony pad at the origin');
  const road = r.roads[0];
  const [ax, az] = road.points[1], [bx, bz] = road.points[2];
  const mid = r.index.query((ax + bx) / 2, (az + bz) / 2);
  assert.ok(mid.some((s) => s.tid === TID.road && s.road === road), 'road segment under its midpoint');
  // out param is filled and returned
  const out = [];
  assert.equal(r.index.query(0, 0, out), out);
  assert.equal(out.length, at0.length);
});

test('index.query returns exactly the shapes whose box contains the point, in order', () => {
  const r = prepareRegion(FRONTIER);
  const rng = new Rng(77);
  const { minX, maxX, minZ, maxZ } = r.bounds;
  const out = [];
  for (let k = 0; k < 3000; k++) {
    const x = rng.range(minX, maxX), z = rng.range(minZ, maxZ);
    r.index.query(x, z, out);
    const brute = r.index.shapes.filter((s) => x >= s.minX && x <= s.maxX && z >= s.minZ && z <= s.maxZ);
    // a trench is registered only in the cells its segments pass near, so the index may skip it where
    // its (whole-polyline) box holds the point but its band cannot reach
    for (const s of out) assert.ok(brute.includes(s));
    for (const s of brute) {
      if (s.tid === TID.trench) continue;
      assert.ok(out.includes(s), `missing ${s.id} at ${x.toFixed(1)},${z.toFixed(1)}`);
    }
    for (let i = 1; i < out.length; i++) assert.ok(out[i - 1].order <= out[i].order);
  }
  assert.equal(INDEX_CELL, 32);
});

test('prepareRegion is deterministic', () => {
  const a = prepareRegion(FRONTIER), b = prepareRegion(copy());
  const strip = (r) => JSON.stringify(r.stamps.map((s) => [s.id, s.order, s.minX, s.minZ, s.maxX, s.maxZ]));
  assert.equal(strip(a), strip(b));
  assert.equal(a.index.shapes.length, b.index.shapes.length);
});
