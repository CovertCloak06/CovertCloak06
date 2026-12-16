// Terrain field of the Frontier: determinism, stamps, pads, roads, edge, biomes, colours, clearing,
// walkable routes and the heightAt budget.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { prepareRegion } from '../../site/last-light/world/src/world/region.js';
import { createTerrain } from '../../site/last-light/world/src/world/terrain.js';
import { BIOMES, SCATTER_TYPES, biomeIndex } from '../../site/last-light/world/src/world/biomes.js';
import { BIOME_IDS, RESOURCE_IDS, PLAYER } from '../../site/last-light/world/src/core/config.js';
import { Rng } from '../../site/last-light/world/src/core/rng.js';

const FRONTIER = JSON.parse(fs.readFileSync(new URL('../../site/last-light/world/data/regions/frontier.json', import.meta.url), 'utf8'));
const region = prepareRegion(FRONTIER);
const terrain = createTerrain({ region });
const stamp = (id) => region.stamps.find((s) => s.id === id);

function ringMean(t, x, z, r, n = 48) {
  let s = 0;
  for (let k = 0; k < n; k++) {
    const a = (k / n) * 2 * Math.PI;
    s += t.heightAt(x + r * Math.cos(a), z + r * Math.sin(a));
  }
  return s / n;
}

function randomPoints(n, seed, margin = 0) {
  const rng = new Rng(seed);
  const { minX, maxX, minZ, maxZ } = region.bounds;
  const pts = new Float64Array(2 * n);
  for (let k = 0; k < n; k++) {
    pts[2 * k] = rng.range(minX + margin, maxX - margin);
    pts[2 * k + 1] = rng.range(minZ + margin, maxZ - margin);
  }
  return pts;
}

test('biomes: one entry per BIOME_IDS with palettes, scatter rules and deposits', () => {
  assert.equal(BIOMES.length, BIOME_IDS.length);
  BIOMES.forEach((b, i) => {
    assert.equal(b.id, BIOME_IDS[i]);
    assert.equal(b.index, i);
    assert.equal(biomeIndex(b.id), i);
    for (const k of ['low', 'high', 'slope', 'accent']) {
      assert.match(b.colors[k], /^#[0-9a-f]{6}$/i);
      assert.equal(b.linear[k].length, 3);
      for (const c of b.linear[k]) assert.ok(c >= 0 && c <= 1);
    }
    assert.ok(b.scatter.length > 0);
    for (const r of b.scatter) {
      assert.ok(SCATTER_TYPES.includes(r.type), r.type);
      assert.ok(r.density > 0 && r.slope[0] <= r.slope[1] && r.scale[0] <= r.scale[1]);
      assert.equal(r.solid, !r.decor);
    }
    assert.ok(RESOURCE_IDS.includes(b.deposit.resource));
    assert.ok(b.deposit.chance > 0 && b.deposit.chance <= 1);
  });
});

test('deterministic: same seed same terrain, another seed another terrain', () => {
  const a = createTerrain({ region: prepareRegion(FRONTIER) });
  const b = createTerrain({ region });
  const c = createTerrain({ region, seed: 12345 });
  const pts = randomPoints(2000, 5);
  let differ = 0;
  const ca = [0, 0, 0], cb = [0, 0, 0];
  for (let k = 0; k < 2000; k++) {
    const x = pts[2 * k], z = pts[2 * k + 1];
    const ha = a.heightAt(x, z);
    assert.equal(ha, b.heightAt(x, z));
    assert.equal(a.colorAt(x, z, ha, 10, ca).join(), b.colorAt(x, z, ha, 10, cb).join());
    if (Math.abs(ha - c.heightAt(x, z)) > 0.01) differ++;
  }
  assert.equal(a.seed, FRONTIER.seed >>> 0);
  assert.equal(c.seed, 12345);
  assert.ok(differ > 1500, `only ${differ} of 2000 points differ between seeds`);
});

test('colony pad is flat at 1.2 m across radius 30', () => {
  for (const t of [terrain, createTerrain({ region, seed: 7 })]) {
    for (let k = 0; k < 600; k++) {
      const a = k * 2.39996, r = 30 * Math.sqrt(k / 600);
      assert.ok(Math.abs(t.heightAt(r * Math.cos(a), r * Math.sin(a)) - 1.2) <= 0.05);
    }
  }
});

test('every pad is flat at its centre; pads without h stay above the liquid', () => {
  for (const l of region.landmarks) {
    if (!l.pad) continue;
    assert.ok(terrain.slopeAt(l.x, l.z) < 3, `${l.id} slope ${terrain.slopeAt(l.x, l.z)}`);
    const h = terrain.heightAt(l.x, l.z);
    if (l.pad.h !== null && l.pad.h !== undefined) assert.ok(Math.abs(h - l.pad.h) < 0.01, l.id);
    else assert.ok(h > region.liquid.level, `${l.id} at ${h} floods`);
  }
});

test('crater centres sit well below their rims', () => {
  for (const seed of [undefined, 3, 99]) {
    const t = seed === undefined ? terrain : createTerrain({ region, seed });
    for (const s of region.stamps.filter((q) => q.type === 'crater')) {
      const c = t.heightAt(s.x, s.z), rim = ringMean(t, s.x, s.z, s.r);
      assert.ok(c < rim - 0.5 * s.depth, `${s.id} seed ${seed}: centre ${c.toFixed(2)} rim ${rim.toFixed(2)}`);
    }
  }
});

test('Meridian plateau top stands well above the land around it', () => {
  const s = stamp('meridian_mesa');
  const top = terrain.heightAt(s.x, s.z);
  const around = ringMean(terrain, s.x, s.z, s.r + s.falloff + 25);
  assert.ok(top - around > 0.6 * s.height, `top ${top.toFixed(2)} around ${around.toFixed(2)}`);
  for (let k = 0; k < 64; k++) {
    const a = (k / 64) * 2 * Math.PI, r = s.r * 0.6;
    assert.ok(terrain.heightAt(s.x + r * Math.cos(a), s.z + r * Math.sin(a)) > around + 0.6 * s.height);
  }
});

test('the impact gouge cuts a channel below its banks', () => {
  // once faded in, and outside the crater it runs into (the crater, a later stamp, replaces it)
  const s = stamp('impact_gouge'), crater = stamp('fallen_star_crater');
  const bank = s.width * 0.5 * 1.25;
  let n = 0;
  for (let k = 0; k < s.points.length - 1; k++) {
    const [ax, az] = s.points[k], [bx, bz] = s.points[k + 1];
    const L = Math.hypot(bx - ax, bz - az), nx = -(bz - az) / L, nz = (bx - ax) / L;
    for (let d = 0; d <= L; d += 3) {
      if (s.cum[k] + d < 0.5 * s.length) continue;
      const x = ax + ((bx - ax) * d) / L, z = az + ((bz - az) * d) / L;
      if (Math.hypot(x - crater.x, z - crater.z) < 1.15 * crater.r) continue;
      const banks = 0.5 * (terrain.heightAt(x + nx * bank, z + nz * bank) + terrain.heightAt(x - nx * bank, z - nz * bank));
      const floor = terrain.heightAt(x, z);
      assert.ok(floor < banks - 0.5 * s.depth, `at ${x.toFixed(0)}, ${z.toFixed(0)}: floor ${floor.toFixed(2)} banks ${banks.toFixed(2)}`);
      n++;
    }
  }
  assert.ok(n >= 8, `${n} samples`);
});

test('roads: smoother along the road than beside it, grades under 20 degrees', () => {
  const bump = (hs) => {
    let s = 0;
    for (let i = 1; i < hs.length - 1; i++) s += Math.abs(hs[i + 1] - 2 * hs[i] + hs[i - 1]);
    return s / (hs.length - 2);
  };
  for (const road of region.roads) {
    const line = (off) => {
      const hs = [];
      for (let k = 0; k < road.points.length - 1; k++) {
        const [ax, az] = road.points[k], [bx, bz] = road.points[k + 1];
        const L = Math.hypot(bx - ax, bz - az), nx = -(bz - az) / L, nz = (bx - ax) / L;
        for (let s = 0; s < L; s += 2) hs.push(terrain.heightAt(ax + ((bx - ax) * s) / L + nx * off, az + ((bz - az) * s) / L + nz * off));
      }
      return hs;
    };
    const along = line(0);
    const beside = 0.5 * (bump(line(25)) + bump(line(-25)));
    assert.ok(bump(along) < 0.75 * beside, `${road.id}: along ${bump(along).toFixed(4)} beside ${beside.toFixed(4)}`);
    for (let i = 1; i < along.length; i++) {
      const deg = Math.atan(Math.abs(along[i] - along[i - 1]) / 2) * (180 / Math.PI);
      assert.ok(deg < 20, `${road.id} grade ${deg.toFixed(1)} at sample ${i}`);
    }
  }
});

test('edge: the wall at x = 505 stands 30 m above x = 400, and rises on every side for any seed', () => {
  for (const z of [-300, -150, 0, 150, 300]) {
    const d = terrain.heightAt(505, z) - terrain.heightAt(400, z);
    assert.ok(d >= 30, `z ${z}: ${d.toFixed(1)}`);
  }
  for (const seed of [undefined, 2, 99]) {
    const t = seed === undefined ? terrain : createTerrain({ region, seed });
    for (const v of [-300, 0, 300]) {
      for (const [x, z] of [[505, v], [-505, v], [v, 505], [v, -505]]) {
        const rise = t.heightAt(x, z) - t.baseHeightAt(x, z);
        assert.ok(rise >= 30, `seed ${seed} (${x}, ${z}): ${rise.toFixed(1)}`);
        // walking outward from 70 m inside, the wall has a face too steep to climb
        const ux = Math.sign(x) * (Math.abs(x) === 505 ? 1 : 0), uz = Math.sign(z) * (Math.abs(z) === 505 ? 1 : 0);
        let steepest = 0;
        for (let d = 70; d >= 0; d -= 1) steepest = Math.max(steepest, t.slopeAt(x - ux * d, z - uz * d));
        assert.ok(steepest > PLAYER.maxSlopeDeg + 15, `seed ${seed} (${x}, ${z}) steepest ${steepest.toFixed(1)}`);
      }
    }
  }
});

test('biomes: zone centres carry their biome, the colony is ash, weights sum to 1', () => {
  assert.equal(terrain.biomeAt(0, 0), 'ash_flats');
  for (const zn of region.biomeZones) assert.equal(terrain.biomeAt(zn.x, zn.z), zn.biome, `zone at ${zn.x}, ${zn.z}`);
  const out = new Float32Array(5);
  const pts = randomPoints(3000, 9);
  const seen = new Set();
  for (let k = 0; k < 3000; k++) {
    const w = terrain.biomeWeights(pts[2 * k], pts[2 * k + 1], out);
    assert.equal(w, out);
    let sum = 0;
    for (const v of w) { assert.ok(v >= 0 && v <= 1); sum += v; }
    assert.ok(Math.abs(sum - 1) < 1e-5, `sum ${sum}`);
    seen.add(terrain.biomeAt(pts[2 * k], pts[2 * k + 1]));
  }
  assert.equal(seen.size, 5, 'every biome appears');
  assert.ok(terrain.biomeWeights(0, 0) instanceof Float32Array);
});

test('colorAt stays in [0, 1] and fills the out array', () => {
  const out = [0, 0, 0];
  const pts = randomPoints(3000, 11);
  for (let k = 0; k < 3000; k++) {
    const x = pts[2 * k], z = pts[2 * k + 1];
    for (const [h, sl] of [[terrain.heightAt(x, z), terrain.slopeAt(x, z)], [-3, 0], [90, 80]]) {
      const c = terrain.colorAt(x, z, h, sl, out);
      assert.equal(c, out);
      for (const v of c) assert.ok(v >= 0 && v <= 1 && Number.isFinite(v));
    }
  }
  const fresh = terrain.colorAt(0, 0, 1.2, 0);
  assert.equal(fresh.length, 3);
});

test('normals, slopes, roads, clearing and bounds', () => {
  const n = [0, 0, 0];
  assert.equal(terrain.normalAt(10, 10, n), n);
  assert.ok(Math.abs(Math.hypot(...n) - 1) < 1e-9 && n[1] > 0);
  const spawn = region.spawn;
  assert.ok(terrain.slopeAt(spawn.x, spawn.z) < 10, 'spawn walkable');
  for (const road of region.roads) {
    const [ax, az] = road.points[1], [bx, bz] = road.points[2];
    const x = (ax + bx) / 2, z = (az + bz) / 2;
    assert.equal(terrain.roadAt(x, z), 1, road.id);
    assert.equal(terrain.isClear(x, z), false, `${road.id} clear`);
  }
  for (const l of region.landmarks) if (l.pad) assert.equal(terrain.isClear(l.x, l.z), false, `${l.id} pad clear`);
  // open ground with no shape nearby is clear and off-road
  const pts = randomPoints(400, 13, 40);
  let open = 0;
  for (let k = 0; k < 400; k++) {
    const x = pts[2 * k], z = pts[2 * k + 1];
    if (region.index.query(x, z).length > 0) continue;
    open++;
    assert.equal(terrain.isClear(x, z), true);
    assert.equal(terrain.roadAt(x, z), 0);
  }
  assert.ok(open > 100);
  assert.equal(terrain.inBounds(0, 0), true);
  assert.equal(terrain.inBounds(510, 0), true);
  assert.equal(terrain.inBounds(510, 0, 14), false);
  assert.equal(terrain.inBounds(0, -513), false);
});

test('ground outside the marsh stays above the liquid; about a third of the marsh is under it', () => {
  const L = region.liquid.level;
  let marsh = 0, wet = 0;
  const w = new Float32Array(5), iM = BIOME_IDS.indexOf('blight_marsh');
  for (let z = -480; z <= 480; z += 4) {
    for (let x = -480; x <= 480; x += 4) {
      terrain.biomeWeights(x, z, w);
      const h = terrain.heightAt(x, z);
      if (w[iM] === 0) assert.ok(h > L, `dry ground at ${x}, ${z} under the liquid`);
      if (w[iM] > 0.5) { marsh++; if (h < L) wet++; }
    }
  }
  const share = wet / marsh;
  assert.ok(share > 0.2 && share < 0.45, `marsh under liquid ${share.toFixed(3)}`);
});

test('every landmark can be walked to from the spawn (2 m grid, uphill steps under 40 degrees)', () => {
  const M = 2, { minX, minZ } = region.bounds, N = Math.round((region.bounds.maxX - minX) / M);
  const H = new Float64Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) H[j * N + i] = terrain.heightAt(minX + (i + 0.5) * M, minZ + (j + 0.5) * M);
  const tanMax = Math.tan(PLAYER.maxSlopeDeg * (Math.PI / 180)) * M;
  const cell = (x, z) => Math.floor((z - minZ) / M) * N + Math.floor((x - minX) / M);
  const reach = new Uint8Array(N * N);
  const q = [cell(region.spawn.x, region.spawn.z)];
  reach[q[0]] = 1;
  const lim = Math.ceil(PLAYER.edgeMargin / M);
  while (q.length) {
    const k = q.pop(), i = k % N, j = (k - i) / N;
    for (const [a, b] of [[i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]]) {
      if (a < lim || b < lim || a >= N - lim || b >= N - lim) continue;
      const kk = b * N + a;
      if (reach[kk] || H[kk] - H[k] > tanMax) continue;
      reach[kk] = 1;
      q.push(kk);
    }
  }
  for (const l of region.landmarks) assert.equal(reach[cell(l.x, l.z)], 1, `${l.id} unreachable`);
  for (const d of region.deposits) assert.equal(reach[cell(d.x, d.z)], 1, `deposit ${d.id} unreachable`);
});

test('heightAt averages at most 3 microseconds over 100k points', () => {
  const pts = randomPoints(100000, 21);
  let sink = 0;
  for (let k = 0; k < 100000; k++) sink += terrain.heightAt(pts[2 * k], pts[2 * k + 1]);   // warm-up
  let best = Infinity;
  for (let rep = 0; rep < 3; rep++) {
    const t0 = performance.now();
    for (let k = 0; k < 100000; k++) sink += terrain.heightAt(pts[2 * k], pts[2 * k + 1]);
    best = Math.min(best, ((performance.now() - t0) * 1000) / 100000);
  }
  assert.ok(Number.isFinite(sink));
  assert.ok(best <= 3, `heightAt ${best.toFixed(3)} us`);
});
