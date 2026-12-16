// Unit tests for prefab expansion and the landmark data: node --test tests/world/prefabs.test.mjs
// Every Frontier landmark is expanded with its prefab and checked for what the game relies on: slots that
// exist, parts on the pad, finite colliders, interaction points the player can reach from outside, passable
// gates, determinism, and a clear spawn approach at the colony.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandPrefab, prefabLimit, colliderDistance, partCollider, footprintRadius, OVERHEAD_Y } from '../../site/last-light/world/src/world/prefabs.js';
import { prepareRegion } from '../../site/last-light/world/src/world/region.js';
import { PLAYER } from '../../site/last-light/world/src/core/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const WORLD = path.join(here, '../../site/last-light/world');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(WORLD, rel), 'utf8'));

const prefabsDoc = readJSON('data/prefabs.json');
const assetsDoc = readJSON('data/assets.json');
const regionJson = readJSON('data/regions/frontier.json');
const region = prepareRegion(regionJson);
const PREFABS = prefabsDoc.prefabs;
const SLOTS = assetsDoc.slots;
const SEED = region.seed;

const EXPECTED_PREFABS = ['colony', 'vanguard_fort', 'forsaken_town', 'ascendancy_spire', 'voidborn_camp', 'covenant_citadel',
  'swarm_nest', 'crash_site', 'lander_wreck', 'research_ruin', 'survey_outpost'];

// Prefab-local position of a world point (inverse of the landmark's yaw).
function toLocal(lm, x, z) {
  const dx = x - lm.x, dz = z - lm.z, c = Math.cos(lm.rot), s = Math.sin(lm.rot);
  return [c * dx - s * dz, s * dx + c * dz];
}

/**
 * Grid flood fill over the landmark's colliders: cells whose centre lies within `clearance` of a collider
 * are blocked; the fill starts from every free cell beyond the prefab's radius (+ margin). Returns a
 * function telling whether some reached cell lies within `d` of a world point.
 */
function floodFrom(lm, exp, clearance, cell = 0.4) {
  const half = exp.radius + 14;
  const n = Math.ceil((2 * half) / cell);
  const x0 = lm.x - half, z0 = lm.z - half;
  const blocked = new Uint8Array(n * n), seen = new Uint8Array(n * n);
  const cols = exp.colliders;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const x = x0 + (i + 0.5) * cell, z = z0 + (j + 0.5) * cell;
      for (const c of cols) if (colliderDistance(c, x, z) < clearance) { blocked[j * n + i] = 1; break; }
    }
  }
  const queue = new Int32Array(n * n);
  let head = 0, tail = 0;
  const outside = exp.radius + 6;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const x = x0 + (i + 0.5) * cell - lm.x, z = z0 + (j + 0.5) * cell - lm.z;
      const k = j * n + i;
      if (!blocked[k] && Math.hypot(x, z) >= outside) { seen[k] = 1; queue[tail++] = k; }
    }
  }
  while (head < tail) {
    const k = queue[head++], i = k % n, j = (k - i) / n;
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const a = i + di, b = j + dj;
      if (a < 0 || b < 0 || a >= n || b >= n) continue;
      const kk = b * n + a;
      if (seen[kk] || blocked[kk]) continue;
      seen[kk] = 1;
      queue[tail++] = kk;
    }
  }
  return (wx, wz, d) => {
    const i0 = Math.max(0, Math.floor((wx - d - x0) / cell)), i1 = Math.min(n - 1, Math.floor((wx + d - x0) / cell));
    const j0 = Math.max(0, Math.floor((wz - d - z0) / cell)), j1 = Math.min(n - 1, Math.floor((wz + d - z0) / cell));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        if (!seen[j * n + i]) continue;
        const x = x0 + (i + 0.5) * cell, z = z0 + (j + 0.5) * cell;
        if (Math.hypot(x - wx, z - wz) <= d) return true;
      }
    }
    return false;
  };
}

const expansions = new Map(region.landmarks.map((lm) => [lm.id, expandPrefab(PREFABS[lm.prefab], lm, SLOTS, SEED)]));

test('the data files declare the eleven Frontier prefabs and every landmark names one', () => {
  for (const id of EXPECTED_PREFABS) assert.ok(PREFABS[id], `prefab ${id} missing`);
  for (const lm of region.landmarks) assert.ok(PREFABS[lm.prefab], `${lm.id} names unknown prefab ${lm.prefab}`);
  assert.ok(Array.isArray(prefabsDoc._doc) && prefabsDoc.version >= 1);
  assert.ok(Array.isArray(assetsDoc._doc) && assetsDoc.version >= 1);
});

test('every slot in assets.json is well formed', () => {
  const statuses = new Set(['placeholder', 'requested', 'delivered', 'approved']);
  for (const [id, s] of Object.entries(SLOTS)) {
    assert.match(id, /^[a-z0-9_]+\.[a-z0-9_]+$/, `slot id ${id}`);
    assert.ok(statuses.has(s.status), `${id} status ${s.status}`);
    assert.ok(typeof s.category === 'string' && s.category, `${id} category`);
    assert.ok(s.placeholder && typeof s.placeholder.shape === 'string', `${id} placeholder shape`);
    const sp = s.spec;
    assert.ok(sp && Array.isArray(sp.footprint) && sp.footprint.length === 2 && sp.footprint.every((v) => v > 0), `${id} footprint`);
    assert.ok(sp.height > 0 && sp.tris > 0 && typeof sp.textures === 'string', `${id} height/tris/textures`);
    assert.ok(typeof sp.notes === 'string' && sp.notes.length >= 80, `${id} needs a real art brief`);
    assert.ok(['footprint', 'height'].includes(s.fit), `${id} fit`);
    assert.ok(['box', 'circle', 'none'].includes(s.collider), `${id} collider`);
    assert.equal(typeof s.castShadow, 'boolean', `${id} castShadow`);
    if (s.status === 'requested' || s.status === 'placeholder') assert.equal(s.file, null, `${id}: a requested slot has no file yet`);
    else assert.ok(typeof s.file === 'string' && s.file, `${id}: a ${s.status} slot needs a file`);
    const budget = sp.tris <= 2000 ? 512 : sp.tris <= 8000 ? 1024 : 2048;
    assert.ok(sp.tris <= 20000 && sp.textures.startsWith(String(budget)), `${id}: budget ${sp.tris} / ${sp.textures}`);
  }
});

test('the six colony buildings point at the 3D build\'s GLBs, approved and fitted to 8 m plots', () => {
  for (const b of ['command', 'reactor', 'habitat', 'greenhouse', 'salvage', 'turret']) {
    const s = SLOTS[`colony.${b}`];
    assert.ok(s, `colony.${b}`);
    assert.equal(s.status, 'approved');
    assert.equal(s.file, `3d:bld_${b}.glb`);
    assert.deepEqual(s.spec.footprint, [8, 8]);
    assert.equal(s.fit, 'footprint');
    assert.ok(fs.existsSync(path.join(WORLD, '../3d/assets', `bld_${b}.glb`)), `bld_${b}.glb exists`);
  }
  for (const r of ['ferrite', 'crystal', 'salvage', 'biomass']) assert.ok(SLOTS[`deposit.${r}`], `deposit.${r}`);
});

test('every placeholder shape named in assets.json is implemented in placeholders.js', () => {
  const src = fs.readFileSync(path.join(WORLD, 'src/render/placeholders.js'), 'utf8');
  const shapes = new Set([...src.matchAll(/^ {2}([a-z0-9_]+)\(k, c\) \{/gm)].map((m) => m[1]));
  assert.ok(shapes.size > 20, 'SHAPES table found');
  for (const [id, s] of Object.entries(SLOTS)) assert.ok(shapes.has(s.placeholder.shape), `${id}: shape ${s.placeholder.shape} not implemented`);
});

test('every prefab expands at every Frontier landmark that uses it, with known slots', () => {
  for (const lm of region.landmarks) {
    const exp = expansions.get(lm.id);
    assert.ok(exp.parts.length > 0, `${lm.id}: no parts`);
    for (const p of exp.parts) {
      assert.ok(SLOTS[p.slot], `${lm.id}: slot ${p.slot} is not in assets.json`);
      assert.ok([p.x, p.z, p.y, p.rot, p.scale].every(Number.isFinite), `${lm.id}: ${p.slot} has a non-finite field`);
      assert.equal(p.owner, lm.owner);
    }
    for (const entry of PREFABS[lm.prefab].parts) {
      const slot = entry.slot || (entry.ring || entry.row || entry.scatter).slot;
      assert.ok(SLOTS[slot], `${lm.prefab}: slot ${slot} is not in assets.json`);
    }
    for (const l of exp.lights) {
      assert.ok([l.x, l.z, l.y, l.intensity, l.range].every(Number.isFinite) && l.range > 0, `${lm.id}: light`);
      assert.ok(['primary', 'secondary', 'glow'].includes(l.color) || /^#[0-9a-f]{6}$/i.test(l.color), `${lm.id}: light colour ${l.color}`);
    }
  }
});

test('parts stay within the pad (pad.r - 2 for their centres, the whole footprint on the pad)', () => {
  for (const lm of region.landmarks) {
    const exp = expansions.get(lm.id);
    const limit = prefabLimit(PREFABS[lm.prefab], lm);
    assert.equal(exp.radius, limit);
    const outer = lm.pad ? lm.pad.r : limit;
    for (const p of exp.parts) {
      const d = Math.hypot(p.x - lm.x, p.z - lm.z);
      assert.ok(d <= limit + 1e-6, `${lm.id}: ${p.slot} centre ${d.toFixed(2)} m out, limit ${limit}`);
      const fp = SLOTS[p.slot].spec.footprint;
      const hw = fp[0] * p.scale / 2, hd = fp[1] * p.scale / 2, c = Math.cos(p.rot), s = Math.sin(p.rot);
      for (const [ax, az] of [[hw, hd], [-hw, hd], [hw, -hd], [-hw, -hd]]) {
        const x = p.x + c * ax + s * az, z = p.z - s * ax + c * az;
        const dc = Math.hypot(x - lm.x, z - lm.z);
        assert.ok(dc <= outer + 1e-6, `${lm.id}: ${p.slot} footprint corner ${dc.toFixed(2)} m out, pad ${outer}`);
      }
    }
  }
});

test('colliders are finite, sized, and come from the parts\' slots', () => {
  for (const lm of region.landmarks) {
    const exp = expansions.get(lm.id);
    let solid = 0;
    for (const p of exp.parts) if (partCollider(p, SLOTS[p.slot])) solid++;
    assert.equal(exp.colliders.length, solid, `${lm.id}: one collider per solid part`);
    for (const c of exp.colliders) {
      assert.ok(Number.isFinite(c.x) && Number.isFinite(c.z), `${lm.id}: collider position`);
      if (c.kind === 'circle') assert.ok(Number.isFinite(c.r) && c.r > 0 && c.r < 20, `${lm.id}: circle r ${c.r}`);
      else {
        assert.equal(c.kind, 'box');
        assert.ok([c.hw, c.hd, c.rot].every(Number.isFinite) && c.hw > 0 && c.hd > 0 && c.hw < 30 && c.hd < 30, `${lm.id}: box ${c.hw} x ${c.hd}`);
      }
      assert.equal(c.tag, `landmark:${lm.id}`);
    }
  }
  // a box slot keeps its footprint, scaled; an overhead part gets no collider
  const box = partCollider({ slot: 'prop.crates', x: 1, z: 2, rot: 0.5, scale: 2 }, SLOTS['prop.crates']);
  assert.deepEqual([box.kind, box.hw, box.hd, box.rot], ['box', 3, 2, 0.5]);
  const circ = partCollider({ slot: 'prop.lamp', x: 0, z: 0, scale: 1 }, SLOTS['prop.lamp']);
  assert.equal(circ.r, 0.25);
  assert.equal(partCollider({ slot: 'prop.crates', x: 0, z: 0, y: OVERHEAD_Y }, SLOTS['prop.crates']), null);
  assert.equal(partCollider({ slot: 'colony.deck', x: 0, z: 0 }, SLOTS['colony.deck']), null);
});

test('each landmark gets the interaction points its kind needs', () => {
  for (const lm of region.landmarks) {
    const pts = expansions.get(lm.id).interact;
    const kinds = pts.map((p) => p.kind);
    if (lm.kind === 'colony') assert.deepEqual(kinds, ['colony'], lm.id);
    else if (lm.kind === 'settlement' || lm.kind === 'stronghold') assert.deepEqual(kinds, ['settlement'], lm.id);
    else if (lm.kind === 'nest') assert.deepEqual(kinds, [], lm.id);
    else assert.deepEqual(kinds, ['cache'], lm.id);
    pts.forEach((p) => {
      assert.equal(p.id, `${lm.id}:${p.kind}:0`);
      assert.equal(p.landmarkId, lm.id);
      assert.ok(p.r > 0 && typeof p.label === 'string' && p.label.length > 3);
    });
    if (lm.cache) assert.ok(kinds.includes('cache') || lm.kind === 'colony', `${lm.id} has loot but no cache point`);
  }
});

test('interaction points are outside every collider and reachable from beyond the prefab radius', () => {
  for (const lm of region.landmarks) {
    const exp = expansions.get(lm.id);
    if (!exp.interact.length) continue;
    const reach = floodFrom(lm, exp, PLAYER.radius);
    for (const p of exp.interact) {
      for (const c of exp.colliders) {
        assert.ok(colliderDistance(c, p.x, p.z) > 0.5, `${p.id} is inside or against ${c.slot}`);
      }
      assert.ok(reach(p.x, p.z, p.r + 1), `${p.id} cannot be reached from outside the landmark`);
    }
  }
});

test('gates are passable: a 4 m wide body reaches each prefab\'s inner points from outside', () => {
  for (const lm of region.landmarks) {
    const pf = PREFABS[lm.prefab];
    if (!pf.reach || !pf.reach.length) continue;
    const exp = expansions.get(lm.id);
    const reach = floodFrom(lm, exp, 2.0);
    for (const [lx, lz] of pf.reach) {
      const c = Math.cos(lm.rot), s = Math.sin(lm.rot);
      const x = lm.x + c * lx + s * lz, z = lm.z - s * lx + c * lz;
      assert.ok(reach(x, z, 2.5), `${lm.id}: inner point [${lx}, ${lz}] is not reachable through a 4 m gate`);
    }
  }
});

test('walled prefabs really enclose their courtyards (the gate is the way in)', () => {
  // without the gate gap the courtyard must be sealed to a player: remove the gate by checking that the
  // inner point is unreachable when the fill starts outside but may not pass within 6 m of the gate centre
  for (const id of ['vanguard_fort', 'forsaken_town', 'voidborn_camp', 'covenant_citadel']) {
    const lm = region.landmarks.find((l) => l.prefab === id);
    const exp = expansions.get(lm.id);
    const gate = toLocal(lm, exp.interact[0].x, exp.interact[0].z);
    // block the gate with a box across the opening, in world space
    const c = Math.cos(lm.rot), s = Math.sin(lm.rot);
    const gz = gate[1] - 6;
    const plug = { kind: 'box', x: lm.x + s * gz, z: lm.z + c * gz, hw: 9, hd: 6, rot: lm.rot };
    const sealed = { ...exp, colliders: [...exp.colliders, plug] };
    const reach = floodFrom(lm, sealed, PLAYER.radius);
    const [lx, lz] = PREFABS[id].reach[0];
    const x = lm.x + c * lx + s * lz, z = lm.z - s * lx + c * lz;
    if (id === 'forsaken_town') continue; // Scrapjaw has a second, back breach by design
    assert.ok(!reach(x, z, 1), `${lm.id}: the walls leak somewhere other than the gate`);
  }
});

test('expansion is deterministic and the scatter depends on the seed', () => {
  for (const lm of region.landmarks) {
    const a = expandPrefab(PREFABS[lm.prefab], lm, SLOTS, SEED);
    const b = expandPrefab(PREFABS[lm.prefab], lm, SLOTS, SEED);
    assert.deepEqual(a, b, lm.id);
  }
  const crash = region.landmarkById.get('fallen_star');
  const a = expandPrefab(PREFABS.crash_site, crash, SLOTS, SEED);
  const b = expandPrefab(PREFABS.crash_site, crash, SLOTS, SEED + 1);
  assert.notDeepEqual(a.parts.map((p) => [p.x, p.z]), b.parts.map((p) => [p.x, p.z]));
  assert.ok(a.parts.filter((p) => p.slot === 'crash.plate').length >= 10, 'scatter placed most plates');
});

test('scattered parts keep clear of solid parts, each other and interaction points', () => {
  for (const lm of region.landmarks) {
    const pf = PREFABS[lm.prefab];
    const exp = expansions.get(lm.id);
    const scatterSlots = new Set(pf.parts.filter((e) => e.scatter).map((e) => e.scatter.slot));
    const fixedCount = pf.parts.filter((e) => !e.scatter).reduce((n, e) => n + (e.ring ? e.ring.count - (e.ring.skip || []).length : e.row ? e.row.count : 1), 0);
    const scattered = exp.parts.slice(fixedCount);
    for (const p of scattered) {
      assert.ok(scatterSlots.has(p.slot));
      const r = footprintRadius(SLOTS[p.slot], p.scale);
      for (const q of exp.interact) assert.ok(Math.hypot(p.x - q.x, p.z - q.z) >= q.r + r, `${lm.id}: ${p.slot} crowds ${q.id}`);
      for (const c of exp.colliders) {
        if (c.x === p.x && c.z === p.z) continue;
        const isScatter = scattered.some((o) => o.x === c.x && o.z === c.z);
        if (!isScatter) assert.ok(colliderDistance(c, p.x, p.z) >= r, `${lm.id}: ${p.slot} overlaps ${c.slot}`);
      }
    }
  }
});

test('the colony keeps its spawn point and a 6 m approach clear', () => {
  const colony = region.landmarkById.get('colony');
  const exp = expansions.get('colony');
  const sp = region.spawn;
  assert.deepEqual([sp.x, sp.z], [0, 30]);
  for (const c of exp.colliders) {
    assert.ok(colliderDistance(c, sp.x, sp.z) > 3, `spawn is within 3 m of ${c.slot}`);
    // the approach: the gate lane from the plaza out to the road, 6 m wide (x in -3..3)
    for (let z = 2; z <= 40; z += 0.25) {
      const [wx, wz] = [colony.x, colony.z + z];
      assert.ok(colliderDistance(c, wx, wz) > 3, `${c.slot} intrudes on the approach at z ${z}`);
    }
  }
  // the six buildings sit on the 3D build's grid, facing as they do there
  const where = Object.fromEntries(exp.parts.filter((p) => /^colony\.(command|reactor|habitat|greenhouse|salvage|turret)$/.test(p.slot)).map((p) => [p.slot.slice(7), [p.x, p.z]]));
  assert.deepEqual(where, { reactor: [-12, -12], turret: [0, -12], salvage: [12, -12], command: [-12, 0], greenhouse: [12, 0], habitat: [-12, 12] });
  const console0 = exp.interact[0];
  const cmd = exp.parts.find((p) => p.slot === 'colony.command');
  assert.ok(Math.hypot(console0.x - cmd.x, console0.z - cmd.z) < 9, 'the console is by the command building');
});

test('ring, row and scatter forms follow the contract', () => {
  const lm = { id: 't', x: 10, z: -5, rot: Math.PI / 2, owner: 'vanguard' };
  const slots = { 'a.b': { collider: 'box', spec: { footprint: [2, 1] } } };
  const ring = expandPrefab({ radius: 20, parts: [{ ring: { slot: 'a.b', radius: 10, count: 4, skip: [2] } }] }, lm, slots, 1);
  assert.equal(ring.parts.length, 3);
  // index 0 sits at local +Z, which the landmark's yaw of PI/2 turns to world +X
  assert.ok(Math.abs(ring.parts[0].x - 20) < 1e-9 && Math.abs(ring.parts[0].z + 5) < 1e-9);
  assert.ok(Math.abs(ring.parts[0].rot - Math.PI / 2) < 1e-9);
  assert.equal(ring.parts[0].owner, 'vanguard');
  const row = expandPrefab({ radius: 20, parts: [{ row: { slot: 'a.b', from: [-4, 0], to: [4, 0], count: 3 } }] }, { id: 'r', x: 0, z: 0, rot: 0 }, slots, 1);
  assert.deepEqual(row.parts.map((p) => p.x), [-4, 0, 4]);
  assert.ok(row.parts.every((p) => Math.abs(p.rot) < 1e-12));
  const sc = expandPrefab({ radius: 20, parts: [{ scatter: { slot: 'a.b', count: 30, radius: [5, 12] } }] }, { id: 's', x: 0, z: 0, rot: 0 }, slots, 9);
  assert.ok(sc.parts.length >= 20);
  for (const p of sc.parts) {
    const d = Math.hypot(p.x, p.z);
    assert.ok(d >= 5 - 1e-9 && d <= 12 + 1e-9, `scatter radius ${d}`);
  }
  const empty = expandPrefab(undefined, lm, slots, 1);
  assert.deepEqual([empty.parts, empty.colliders, empty.interact, empty.lights], [[], [], [], []]);
});
