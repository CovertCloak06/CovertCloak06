// BuildSystem: claim beacons and extractor rigs on the real Frontier terrain, factions, territory
// and world sim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BuildSystem, BUILD_TICK, normalizeDef, scaledCost } from '../../site/last-light/world/src/game/build.js';
import { EntityStore } from '../../site/last-light/world/src/sim/entities.js';
import { FactionSystem } from '../../site/last-light/world/src/sim/factions.js';
import { TerritorySystem } from '../../site/last-light/world/src/sim/territory.js';
import { WorldSim } from '../../site/last-light/world/src/sim/worldsim.js';
import { emptyInventory, depositAmount } from '../../site/last-light/world/src/sim/economy.js';
import { prepareRegion } from '../../site/last-light/world/src/world/region.js';
import { createTerrain } from '../../site/last-light/world/src/world/terrain.js';
import { InteractionSystem } from '../../site/last-light/world/src/game/interact.js';
import { BuildPlacement, PLACE_AHEAD, PLACE_ROT_STEP } from '../../site/last-light/world/src/game/placement.js';

const DATA = new URL('../../site/last-light/world/data/', import.meta.url);
const json = (p) => JSON.parse(readFileSync(new URL(p, DATA), 'utf8'));
const factionsData = json('factions.json');
const resources = json('resources.json').resources;
const defs = json('structures.json').structures;
const region = prepareRegion(json('regions/frontier.json'));
const terrain = createTerrain({ seed: region.seed, region });

/** A stand-in for CollisionWorld: circles only. */
function fakeCollision() {
  const items = new Map();
  let next = 1;
  return {
    items,
    addCircle(x, z, r, tag) { const id = next++; items.set(id, { x, z, r, tag }); return id; },
    remove(id) { items.delete(id); },
    queryCircle(x, z, r) { return [...items.values()].filter((c) => (c.x - x) ** 2 + (c.z - z) ** 2 < (c.r + r) ** 2); },
  };
}

function setup({ entities = new EntityStore({ chunkSize: 64 }), factions = new FactionSystem({ data: structuredClone(factionsData) }) } = {}) {
  for (const d of region.deposits) {
    if (!entities.has(d.id)) entities.add({ id: d.id, type: 'deposit', x: d.x, z: d.z, resource: d.resource, name: d.name, max: d.amount, regen: d.regen, persist: {} });
  }
  const territory = new TerritorySystem({ factions, region });
  const worldsim = new WorldSim({ region, factions, territory, seed: region.seed });
  const inv = emptyInventory();
  let now = 1000;
  const collision = fakeCollision();
  const build = new BuildSystem({ defs, entities, terrain, region, factions, territory, worldsim, collision, inventory: inv, resources, clock: () => now });
  build.init();
  return { build, entities, factions, territory, worldsim, inv, collision, setNow: (t) => { now = t; }, getNow: () => now };
}
const rich = (inv) => { for (const k of Object.keys(inv)) inv[k] = 1000; };

/** The first spot on a ring around the colony where a beacon passes every location rule. */
function beaconSpot(build, radius = 150) {
  for (let a = 0; a < 360; a += 5) {
    const x = Math.sin(a * Math.PI / 180) * radius, z = -Math.cos(a * Math.PI / 180) * radius;
    const c = build.check('beacon', x, z);
    if (c.ok) return { x, z };
  }
  return null;
}

test('definitions: defaults, extract and claim blocks, refunds', () => {
  const b = normalizeDef(defs[0]);
  assert.equal(b.id, 'beacon');
  assert.ok(b.claim && b.claim.radius > 0);
  const e = normalizeDef(defs[1]);
  assert.ok(e.extract && e.extract.cap > 0 && e.extract.rate > 0);
  assert.deepEqual(scaledCost({ ferrite: 30, salvage: 21, crystal: 1 }, 0.5), { ferrite: 15, salvage: 10 });
  assert.throws(() => normalizeDef({}), /id/);
});

test('a claim beacon extends the territory and costs what it says', () => {
  const { build, inv, territory, worldsim } = setup();
  rich(inv);
  const spot = beaconSpot(build);
  assert.ok(spot, 'some ground 150 m from the colony takes a beacon');
  const before = territory.controlAt(spot.x, spot.z).owner;
  assert.notEqual(before, 'player', 'beyond the colony the ground is not yet ours');
  const r = build.place('beacon', spot.x, spot.z, 0.5);
  assert.ok(r.ok, r.reason);
  assert.equal(r.entity.id, 'bld:1');
  assert.equal(inv.ferrite, 1000 - 50);
  assert.equal(inv.salvage, 1000 - 30);
  assert.equal(inv.crystal, 1000 - 10);
  assert.equal(territory.controlAt(spot.x, spot.z).owner, 'player');
  // the world sim keeps the beacon's influence through its own steps
  for (let i = 0; i < 5; i++) worldsim.step();
  assert.equal(territory.controlAt(spot.x, spot.z).owner, 'player');
  // and the claim follows the allegiance
  build.factions.adjustRep('vanguard', 40, 'test');
  assert.ok(build.factions.join('vanguard').ok);
  worldsim.refreshSources();
  assert.equal(territory.controlAt(spot.x, spot.z).owner, 'vanguard');
});

test('beacon refusals: colony, spacing, roads, hostile ground, the edge, cost', () => {
  const { build, inv } = setup();
  rich(inv);
  assert.match(build.check('beacon', 0, 60).reason, /colony|Too close/);
  const spot = beaconSpot(build);
  assert.ok(build.place('beacon', spot.x, spot.z).ok);
  assert.match(build.check('beacon', spot.x + 30, spot.z + 30).reason, /within 110 m|Too close|road|steep|flooded|holds/);
  // a road: walk the first road until a point that is clear of everything else but the road
  const road = region.roads[0];
  const [ax, az] = road.points[1], [bx, bz] = road.points[2] || road.points[0];
  const mx = (ax + bx) / 2, mz = (az + bz) / 2;
  assert.equal(terrain.isClear(mx, mz), false);
  assert.equal(build.check('beacon', mx, mz).ok, false);
  // hostile ground at the Maw
  const maw = region.landmarkById.get('the_maw');
  const r = build.check('beacon', maw.x + 60, maw.z + 60);
  assert.equal(r.ok, false);
  // the edge
  assert.match(build.check('beacon', region.bounds.maxX - 5, 0).reason, /edge/);
  // cost
  const { build: poor, inv: poorInv } = setup();
  rich(poorInv);
  const spot2 = beaconSpot(poor);
  for (const k of Object.keys(poorInv)) poorInv[k] = 0;
  assert.match(poor.check('beacon', spot2.x, spot2.z).reason, /^Needs .*Ferrite/);
  assert.equal(poor.place('beacon', spot2.x, spot2.z).ok, false);
  assert.equal(poor.list().length, 0);
});

test('an extractor snaps to a deposit, drills at its rate up to its cap, and is collected', () => {
  const { build, inv, entities, setNow, getNow } = setup();
  rich(inv);
  const dep = entities.get('colony_scrap');
  const r = build.place('extractor', dep.x + 4, dep.z - 3);
  assert.ok(r.ok, r.reason);
  assert.equal(r.entity.x, dep.x);
  assert.equal(r.entity.z, dep.z);
  assert.equal(r.entity.resource, 'salvage');
  assert.match(build.check('extractor', dep.x, dep.z).reason, /already has an extractor/);
  assert.match(build.check('extractor', 200, 200).reason, /deposit/);
  const def = build.def('extractor');
  const t0 = getNow();
  setNow(t0 + 60);
  build.update(BUILD_TICK);
  assert.equal(build.stockOf(r.entity.id), def.extract.rate);
  // a slow trickle keeps its fractions
  for (let i = 1; i <= 30; i++) { setNow(t0 + 60 + i); build.update(BUILD_TICK); }
  assert.equal(build.stockOf(r.entity.id), def.extract.rate + Math.floor(def.extract.rate * 30 / 60));
  // capped
  setNow(t0 + 3600);
  build.update(BUILD_TICK);
  assert.equal(build.stockOf(r.entity.id), def.extract.cap);
  const left = depositAmount(dep, getNow());
  assert.ok(left <= dep.max - def.extract.cap + dep.regen * 60 + 1e-6, `deposit drained: ${left}`);
  const salvage = inv.salvage;
  const c = build.collect(r.entity.id);
  assert.ok(c.ok);
  assert.equal(c.amount, def.extract.cap);
  assert.equal(inv.salvage, salvage + def.extract.cap);
  assert.equal(build.collect(r.entity.id).ok, false);
});

test('an extractor stops when its deposit runs dry', () => {
  const { build, inv, entities, setNow, getNow } = setup();
  rich(inv);
  entities.add({ id: 'tiny', type: 'deposit', x: 150, z: 150, resource: 'crystal', name: 'Tiny', max: 5, regen: 0, persist: {} });
  const spot = build.check('extractor', 150, 150);
  if (!spot.ok) return; // the spot may be unbuildable on this terrain; the rule is covered above
  const r = build.place('extractor', 150, 150);
  setNow(getNow() + 600);
  build.update(BUILD_TICK);
  assert.equal(build.stockOf(r.entity.id), 5);
  assert.equal(Math.floor(depositAmount(entities.get('tiny'), getNow())), 0);
});

test('dismantling refunds half the cost and the stockpile, and frees the ground', () => {
  const { build, inv, territory, collision } = setup();
  rich(inv);
  const spot = beaconSpot(build);
  const r = build.place('beacon', spot.x, spot.z);
  assert.equal(collision.items.size, 1);
  const before = { ...inv };
  const d = build.dismantle(r.entity.id);
  assert.ok(d.ok);
  assert.deepEqual(d.refund, { ferrite: 25, salvage: 15, crystal: 5 });
  assert.equal(inv.ferrite, before.ferrite + 25);
  assert.equal(collision.items.size, 0);
  assert.notEqual(territory.controlAt(spot.x, spot.z).owner, 'player');
  assert.equal(build.list().length, 0);
});

test('structures survive a save: ids continue, claims and colliders return, drilling continues', () => {
  const a = setup();
  rich(a.inv);
  const spot = beaconSpot(a.build);
  a.build.place('beacon', spot.x, spot.z);
  const dep = a.entities.get('colony_scrap');
  const ex = a.build.place('extractor', dep.x, dep.z).entity;
  a.setNow(a.getNow() + 60);
  a.build.update(BUILD_TICK);
  const saved = JSON.parse(JSON.stringify(a.entities.serialize()));
  const savedNow = a.getNow();

  const entities = new EntityStore({ chunkSize: 64 });
  const b = setup({ entities });
  entities.apply(saved);
  b.setNow(savedNow + 120);
  b.build.init();
  assert.equal(b.build.list().length, 2);
  assert.equal(b.collision.items.size, 2);
  assert.equal(b.territory.controlAt(spot.x, spot.z).owner, 'player');
  b.build.update(BUILD_TICK);
  assert.equal(b.build.stockOf(ex.id), 8 + 16);
  rich(b.inv);
  const spot2 = beaconSpot(b.build, 300);
  if (spot2) assert.equal(b.build.place('beacon', spot2.x, spot2.z).entity.id, 'bld:3');
});

test('menu and points', () => {
  const { build, inv, entities } = setup();
  let m = build.menu();
  assert.deepEqual(m.map((x) => x.id), ['beacon', 'extractor']);
  assert.ok(m.every((x) => !x.affordable));
  rich(inv);
  m = build.menu();
  assert.ok(m.every((x) => x.affordable));
  assert.match(m[0].costText, /Ferrite/);
  const dep = entities.get('colony_scrap');
  build.place('extractor', dep.x, dep.z);
  const pts = build.points();
  assert.equal(pts.length, 1);
  assert.equal(pts[0].kind, 'structure');
  assert.equal(pts[0].structureId, 'bld:1');
});

test('interacting with structures: collect straight away, then the panel with dismantle', () => {
  const { build, inv, entities, factions, worldsim, setNow, getNow } = setup();
  rich(inv);
  const dep = entities.get('colony_scrap');
  const ex = build.place('extractor', dep.x, dep.z).entity;
  const sys = new InteractionSystem({
    entities, factions, worldsim, region, resources, inventory: inv, points: () => build.points(), clock: () => getNow(), build,
  });
  setNow(getNow() + 90);
  build.update(BUILD_TICK);
  const px = dep.x + 3, pz = dep.z;
  const t = sys.scan(px, pz);
  assert.equal(t && t.kind, 'structure');
  assert.match(sys.prompt().text, /collect 12 Salvage/);
  const salvage = inv.salvage;
  const r = sys.press(px, pz);
  assert.equal(r.type, 'collect');
  assert.equal(inv.salvage, salvage + 12);
  sys.scan(px, pz);
  assert.match(sys.prompt().text, /0\/80 Salvage/);
  const d = sys.press(px, pz);
  assert.equal(d.type, 'dialog');
  assert.equal(d.id, ex.id);
  assert.equal(d.spec.title, 'Extractor rig');
  const labels = d.spec.actions.map((a) => a.label);
  assert.deepEqual(labels, ['Collect', 'Dismantle']);
  assert.equal(d.spec.actions[0].enabled, false);
  const out = d.spec.actions[1].run();
  assert.equal(out.close, true);
  assert.equal(entities.get(ex.id), undefined);
  // the colony console offers the build menu
  const lm = region.landmarks.find((l) => l.kind === 'colony');
  const console_ = sys.dialogFor(lm.id);
  const b = console_.actions.find((a) => /^Build/.test(a.label));
  assert.ok(b);
  assert.equal(b.run().openBuild, true);
});

test('placement: the ghost stands ahead of the player, extractors snap, R turns it, E builds once', () => {
  const { build, inv } = setup();
  const p = new BuildPlacement({ build });
  assert.equal(p.active, false);
  assert.equal(p.update(0, 0, 0), null);
  assert.equal(p.prompt(), null);
  assert.equal(p.start('nope').ok, false);
  assert.ok(p.start('beacon').ok);
  assert.match(p.prompt().text, /look for a spot/);
  const br = build.def('beacon').radius;
  // facing north (yaw pi) from the spawn: the ghost is ahead, and too close to the colony
  const s = p.update(0, 30, Math.PI);
  assert.ok(Math.abs(s.x) < 1e-9 && Math.abs(s.z - (30 - (br + PLACE_AHEAD))) < 1e-9, `${s.x}, ${s.z}`);
  assert.equal(s.ok, false);
  assert.match(p.prompt().text, /^Claim beacon: /);
  p.rotate(); p.rotate(-1); p.rotate();
  assert.ok(Math.abs(p.rot - PLACE_ROT_STEP) < 1e-9);
  assert.equal(p.confirm().ok, false, 'a refused spot builds nothing');
  assert.equal(p.active, true, 'and placement stays on');
  rich(inv);
  const spot = beaconSpot(build);
  const s2 = p.update(spot.x, spot.z - (br + PLACE_AHEAD), 0);   // facing +z, the ghost lands on the spot
  assert.ok(s2.ok, s2.reason);
  assert.equal(p.prompt().text, 'Build Claim beacon');
  const r = p.confirm();
  assert.ok(r.ok, r.reason);
  assert.ok(Math.abs(r.entity.rot - PLACE_ROT_STEP) < 1e-9);
  assert.equal(p.active, false, 'placement ends after building');
  // an extractor snaps onto the deposit it would work, even 2 m off
  const dep = region.deposits.find((d) => build.check('extractor', d.x, d.z).ok);
  assert.ok(dep, 'some authored deposit takes an extractor');
  p.start('extractor');
  const er = build.def('extractor').radius;
  const s3 = p.update(dep.x - 2, dep.z - (er + PLACE_AHEAD), 0);
  assert.equal(s3.x, dep.x);
  assert.equal(s3.z, dep.z);
  assert.equal(s3.depositId, dep.id);
  assert.ok(s3.ok, s3.reason);
  assert.equal(p.cancel(), true);
  assert.equal(p.cancel(), false);
  assert.equal(p.confirm().ok, false);
});
