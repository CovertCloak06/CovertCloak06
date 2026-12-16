// Scatter and procedural deposits of the Frontier: determinism, quality independence, placement rules
// (roads, pads, liquid, slope), densities per biome, deposits per chunk, and the time budget.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { prepareRegion } from '../../site/last-light/world/src/world/region.js';
import { createTerrain } from '../../site/last-light/world/src/world/terrain.js';
import { BIOMES, SCATTER_TYPES } from '../../site/last-light/world/src/world/biomes.js';
import { scatterChunk, depositsForChunk, SCATTER_PARAMS, DEPOSIT_PARAMS } from '../../site/last-light/world/src/world/scatter.js';
import { BIOME_IDS, CHUNK, QUALITY, QUALITY_IDS, RESOURCE_IDS } from '../../site/last-light/world/src/core/config.js';
import { distToSegment2 } from '../../site/last-light/world/src/core/math.js';

const FRONTIER = JSON.parse(fs.readFileSync(new URL('../../site/last-light/world/data/regions/frontier.json', import.meta.url), 'utf8'));
const region = prepareRegion(FRONTIER);
const terrain = createTerrain({ region });
const SEED = region.seed;
const LIQ = terrain.liquidLevel;

// every chunk of the region, plus a ring outside it (the edge wall)
const IN_BOUNDS = [];
for (let cz = Math.floor(region.bounds.minZ / CHUNK); cz <= Math.floor((region.bounds.maxZ - 1) / CHUNK); cz++) {
  for (let cx = Math.floor(region.bounds.minX / CHUNK); cx <= Math.floor((region.bounds.maxX - 1) / CHUNK); cx++) IN_BOUNDS.push([cx, cz]);
}
const ALL = new Map();   // "cx,cz" -> placements, computed once
function placements(cx, cz) {
  const k = `${cx},${cz}`;
  if (!ALL.has(k)) ALL.set(k, scatterChunk(terrain, cx, cz, SEED));
  return ALL.get(k);
}
const everyPlacement = () => IN_BOUNDS.flatMap(([cx, cz]) => placements(cx, cz));

// slope limits by type (a type used by several biomes may have several ranges)
const SLOPE = {};
for (const b of BIOMES) for (const r of b.scatter) {
  const s = SLOPE[r.type] || (SLOPE[r.type] = [Infinity, -Infinity]);
  s[0] = Math.min(s[0], r.slope[0]); s[1] = Math.max(s[1], r.slope[1]);
}
const RULES = {};
for (const b of BIOMES) for (const r of b.scatter) (RULES[r.type] || (RULES[r.type] = [])).push(r);

test('placements are well formed', () => {
  const ps = everyPlacement();
  assert.ok(ps.length > 2000, `only ${ps.length} placements in the region`);
  const ids = new Set();
  for (const p of ps) {
    assert.ok(SCATTER_TYPES.includes(p.type), p.type);
    assert.match(p.id, /^-?\d+,-?\d+:\d+$/);
    assert.ok(!ids.has(p.id), `duplicate id ${p.id}`);
    ids.add(p.id);
    for (const k of ['x', 'y', 'z', 'rotY', 'scale', 'tiltX', 'tiltZ', 'r', 'keep']) assert.ok(Number.isFinite(p[k]), `${p.id}.${k}`);
    const [cx, cz] = p.id.split(':')[0].split(',').map(Number);
    assert.ok(p.x >= cx * CHUNK && p.x < cx * CHUNK + CHUNK && p.z >= cz * CHUNK && p.z < cz * CHUNK + CHUNK, `${p.id} outside its chunk`);
    assert.ok(p.rotY >= 0 && p.rotY < 2 * Math.PI);
    assert.equal(p.solid, !p.decor);
    const rules = RULES[p.type];
    assert.ok(rules.some((r) => r.solid === p.solid && p.scale >= r.scale[0] - 1e-9 && p.scale <= r.scale[1] + 1e-9), `${p.id} scale ${p.scale}`);
    const tilt = Math.max(...rules.map((r) => r.tilt));
    assert.ok(Math.abs(p.tiltX) <= tilt + 1e-9 && Math.abs(p.tiltZ) <= tilt + 1e-9, `${p.id} tilt`);
    if (p.solid) {
      assert.equal(p.keep, 0);
      assert.ok(rules.some((r) => Math.abs(r.radius * p.scale - p.r) < 1e-9), `${p.id} collider radius`);
    } else {
      assert.equal(p.r, 0);
      assert.ok(p.keep >= 0 && p.keep < 1);
    }
    // the base is at or below the ground at the centre (lowest ground under the footprint)
    assert.ok(p.y <= terrain.heightAt(p.x, p.z) + 1e-9, `${p.id} floats`);
    assert.ok(terrain.heightAt(p.x, p.z) - p.y < 3, `${p.id} sunk ${terrain.heightAt(p.x, p.z) - p.y} m`);
  }
});

test('deterministic: same seed, same placements; another seed, others', () => {
  const t2 = createTerrain({ region: prepareRegion(FRONTIER) });
  for (const [cx, cz] of [[0, 0], [-5, 4], [4, 1], [-3, -6], [6, -6], [-9, 2], [8, 8]]) {
    const a = scatterChunk(terrain, cx, cz, SEED);
    // interleave other chunks so hidden state would show
    scatterChunk(terrain, cx + 3, cz - 2, SEED);
    assert.deepEqual(scatterChunk(terrain, cx, cz, SEED), a);
    assert.deepEqual(scatterChunk(t2, cx, cz, SEED), a);
  }
  const t3 = createTerrain({ region, seed: 99 });
  let same = 0, total = 0;
  for (const [cx, cz] of [[-6, -6], [-2, 0], [4, 1], [-5, 5], [3, -3]]) {
    const a = scatterChunk(terrain, cx, cz, SEED), b = scatterChunk(t3, cx, cz, 99);
    total += a.length;
    for (const p of a) if (b.some((q) => Math.abs(q.x - p.x) < 1e-6 && Math.abs(q.z - p.z) < 1e-6)) same++;
  }
  assert.ok(total > 30 && same === 0, `another seed reused ${same} of ${total} positions`);
});

test('quality independent: tiers only thin decor by keep, solids are the same everywhere', () => {
  const ps = everyPlacement();
  const drawn = (tier) => new Set(ps.filter((p) => p.keep < QUALITY[tier].decorDensity).map((p) => p.id));
  const solids = ps.filter((p) => p.solid).map((p) => p.id);
  let prev = null;
  for (const id of QUALITY_IDS) {
    const set = drawn(id);
    for (const s of solids) assert.ok(set.has(s), `solid ${s} not drawn on ${id}`);
    if (prev) for (const p of prev) assert.ok(set.has(p), `${p} drawn on a lower tier but not on ${id}`);
    prev = set;
  }
  // the decor share drawn follows decorDensity
  const decor = ps.filter((p) => p.decor);
  for (const id of QUALITY_IDS) {
    const share = decor.filter((p) => p.keep < QUALITY[id].decorDensity).length / decor.length;
    assert.ok(Math.abs(share - QUALITY[id].decorDensity) < 0.05, `${id}: ${share.toFixed(3)} of decor drawn`);
  }
});

test('no placements on roads, pads, liquid or ground steeper than the rule', () => {
  const ps = everyPlacement();
  const seg = { d2: 0, t: 0 };
  for (const p of ps) {
    assert.ok(terrain.isClear(p.x, p.z), `${p.id} (${p.type}) on ground that is not clear`);
    assert.equal(terrain.roadAt(p.x, p.z), 0, `${p.id} on a road`);
    for (const road of region.roads) {
      for (let i = 1; i < road.points.length; i++) {
        const [ax, az] = road.points[i - 1], [bx, bz] = road.points[i];
        distToSegment2(p.x, p.z, ax, az, bx, bz, seg);
        assert.ok(Math.sqrt(seg.d2) > road.width / 2, `${p.id} on ${road.id}`);
      }
    }
    for (const pad of region.pads) assert.ok(Math.hypot(p.x - pad.x, p.z - pad.z) > pad.r, `${p.id} on pad ${pad.id}`);
    if (LIQ !== null) {
      assert.ok(terrain.heightAt(p.x, p.z) >= LIQ + SCATTER_PARAMS.liquidMargin, `${p.id} under the liquid`);
      assert.ok(p.y >= LIQ + SCATTER_PARAMS.liquidMargin - 1e-9, `${p.id} base under the liquid`);
    }
    const s = terrain.slopeAt(p.x, p.z);
    assert.ok(s >= SLOPE[p.type][0] && s <= SLOPE[p.type][1], `${p.id} (${p.type}) on a ${s.toFixed(1)} degree slope`);
  }
  // the pads, the roads and the marsh pools all have scatter around them, so the rules did bite
  const nearColony = ps.filter((p) => Math.hypot(p.x, p.z) < 70).length;
  assert.ok(nearColony > 0, 'nothing around the colony pad');
});

test('solids keep apart, decor keeps out of solids, solids keep off deposits', () => {
  const deposits = [...region.deposits];
  for (const [cx, cz] of IN_BOUNDS) deposits.push(...depositsForChunk(terrain, cx, cz, SEED));
  for (const [cx, cz] of IN_BOUNDS) {
    const ps = placements(cx, cz);
    const solids = ps.filter((p) => p.solid);
    for (let i = 0; i < solids.length; i++) {
      for (let j = i + 1; j < solids.length; j++) {
        const a = solids[i], b = solids[j];
        assert.ok(Math.hypot(a.x - b.x, a.z - b.z) >= (a.r + b.r) * SCATTER_PARAMS.solidSpacing - 1e-9, `${a.id} and ${b.id} overlap`);
      }
    }
    for (const d of ps.filter((p) => p.decor)) {
      for (const s of solids) assert.ok(Math.hypot(d.x - s.x, d.z - s.z) >= s.r, `decor ${d.id} inside ${s.id}`);
    }
    for (const s of solids) {
      for (const d of deposits) assert.ok(Math.hypot(d.x - s.x, d.z - s.z) >= SCATTER_PARAMS.depositClear + s.r - 1e-9, `${s.id} blocks deposit ${d.id}`);
    }
  }
});

test('densities per biome are in the expected range', () => {
  const w = new Float32Array(BIOME_IDS.length);
  for (const [bi, biome] of BIOMES.entries()) {
    // chunks where this biome holds at least 95 % everywhere
    const pure = [];
    for (let cz = -10; cz < 10; cz++) {
      for (let cx = -10; cx < 10; cx++) {
        let min = 1;
        for (let j = 0; j <= 4; j++) for (let i = 0; i <= 4; i++) { terrain.biomeWeights(cx * CHUNK + i * 16, cz * CHUNK + j * 16, w); min = Math.min(min, w[bi]); }
        if (min >= 0.95) pure.push([cx, cz]);
      }
    }
    assert.ok(pure.length >= 3, `${biome.id}: only ${pure.length} pure chunks`);
    const counts = {};
    let total = 0;
    for (const [cx, cz] of pure) for (const p of placements(cx, cz)) { counts[p.type] = (counts[p.type] || 0) + 1; total++; }
    const area = pure.length * CHUNK * CHUNK / 1000;
    const want = biome.scatter.reduce((s, r) => s + r.density, 0);
    const got = total / area;
    // rejection (slope, clearing, liquid, spacing) removes some; nothing adds any
    assert.ok(got >= 0.35 * want && got <= 1.1 * want, `${biome.id}: ${got.toFixed(2)} per 1000 m2, rules sum to ${want}`);
    for (const type of Object.keys(counts)) assert.ok(biome.scatter.some((r) => r.type === type), `${biome.id} grew ${type}`);
    if (pure.length >= 20) {
      for (const r of biome.scatter) {
        const ratio = (counts[r.type] || 0) / area / r.density;
        assert.ok(ratio >= 0.4 && ratio <= 1.15, `${biome.id}.${r.type}: ${ratio.toFixed(2)} of the rule density`);
      }
    }
  }
});

test('deposits: 0 or 1 per chunk, inside bounds, on clear, gentle, dry ground, stable ids', () => {
  const D = DEPOSIT_PARAMS;
  const b = region.bounds;
  let n = 0;
  const ids = new Set();
  const byRes = {};
  for (const [cx, cz] of IN_BOUNDS) {
    const list = depositsForChunk(terrain, cx, cz, SEED);
    assert.ok(list.length <= 1);
    assert.deepEqual(depositsForChunk(terrain, cx, cz, SEED), list);
    for (const d of list) {
      n++;
      assert.equal(d.id, `dep:${cx}:${cz}`);
      assert.ok(!ids.has(d.id));
      ids.add(d.id);
      assert.ok(RESOURCE_IDS.includes(d.resource));
      byRes[d.resource] = (byRes[d.resource] || 0) + 1;
      assert.equal(typeof d.name, 'string');
      assert.ok(d.name.length > 0);
      assert.ok(d.x >= cx * CHUNK + D.inset && d.x <= cx * CHUNK + CHUNK - D.inset && d.z >= cz * CHUNK + D.inset && d.z <= cz * CHUNK + CHUNK - D.inset, `${d.id} not inside its chunk`);
      assert.ok(d.x >= b.minX + D.boundsMargin && d.x <= b.maxX - D.boundsMargin && d.z >= b.minZ + D.boundsMargin && d.z <= b.maxZ - D.boundsMargin, `${d.id} outside bounds`);
      assert.ok(terrain.isClear(d.x, d.z), `${d.id} not on clear ground`);
      assert.ok(terrain.slopeAt(d.x, d.z) <= D.maxSlopeDeg, `${d.id} too steep`);
      if (LIQ !== null) assert.ok(terrain.heightAt(d.x, d.z) >= LIQ + D.dryMargin, `${d.id} wet`);
      assert.ok(Number.isInteger(d.amount) && d.amount >= 80 && d.amount <= 150, `${d.id} amount ${d.amount}`);
      assert.ok(d.regen >= 3 && d.regen <= 5, `${d.id} regen ${d.regen}`);
      const biome = BIOMES[BIOME_IDS.indexOf(terrain.biomeAt(d.x, d.z))];
      assert.equal(d.resource, biome.deposit.resource, `${d.id} resource vs biome ${biome.id}`);
      for (const a of region.deposits) assert.ok(Math.hypot(a.x - d.x, a.z - d.z) >= D.authoredGap, `${d.id} crowds ${a.id}`);
    }
  }
  // the chances (0.18..0.4 a chunk) give some dozens over the 256 chunks, of every resource
  assert.ok(n >= 30 && n <= 130, `${n} procedural deposits`);
  for (const r of RESOURCE_IDS) assert.ok(byRes[r] > 0, `no procedural ${r} deposits`);
  // chunks outside the bounds (and the edge strip) get none
  for (const [cx, cz] of [[-9, 0], [8, 0], [0, -9], [0, 8], [12, 12]]) assert.deepEqual(depositsForChunk(terrain, cx, cz, SEED), []);
  // another seed moves them
  const other = createTerrain({ region, seed: 4242 });
  let moved = 0, compared = 0;
  for (const [cx, cz] of IN_BOUNDS) {
    const a = depositsForChunk(terrain, cx, cz, SEED)[0], c = depositsForChunk(other, cx, cz, 4242)[0];
    if (a && c) { compared++; if (Math.hypot(a.x - c.x, a.z - c.z) > 0.01) moved++; }
  }
  assert.ok(compared > 5 && moved === compared);
});

test('performance: a chunk scatters in well under the frame budget', () => {
  const t0 = performance.now();
  let n = 0;
  for (let cz = -4; cz < 4; cz++) for (let cx = -4; cx < 4; cx++) { scatterChunk(terrain, cx + 20, cz + 20, SEED + 1); n++; }
  for (const [cx, cz] of IN_BOUNDS.slice(0, 64)) { scatterChunk(terrain, cx, cz, SEED + 2); n++; }
  const ms = (performance.now() - t0) / n;
  assert.ok(ms < 3, `${ms.toFixed(3)} ms a chunk`);
  const t1 = performance.now();
  for (const [cx, cz] of IN_BOUNDS) depositsForChunk(terrain, cx, cz, SEED + 3);
  const dms = (performance.now() - t1) / IN_BOUNDS.length;
  assert.ok(dms < 0.5, `${dms.toFixed(3)} ms a deposit chunk`);
});
