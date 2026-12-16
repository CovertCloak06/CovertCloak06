// Unit tests for sim/territory.js: node --test tests/world/territory.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TerritorySystem, falloff, regionSources, OWNER_MIN, NO_OWNER } from '../../site/last-light/world/src/sim/territory.js';
import { FactionSystem } from '../../site/last-light/world/src/sim/factions.js';

const read = (p) => JSON.parse(fs.readFileSync(new URL(`../../site/last-light/world/data/${p}`, import.meta.url), 'utf8'));
const FACTIONS = read('factions.json');
const REGION = read('regions/frontier.json');
const clone = (o) => JSON.parse(JSON.stringify(o));
const make = (region = REGION) => {
  const factions = new FactionSystem({ data: clone(FACTIONS) });
  return { factions, territory: new TerritorySystem({ factions, region: clone(region) }) };
};
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

test('falloff: 1 inside half the radius, smooth to 0 at the radius', () => {
  assert.equal(falloff(0), 1);
  assert.equal(falloff(0.5), 1);
  assert.ok(near(falloff(0.75), 0.5));
  assert.equal(falloff(1), 0);
  assert.equal(falloff(3), 0);
  for (let t = 0.5; t < 1; t += 0.01) assert.ok(falloff(t + 0.01) <= falloff(t) + 1e-12);
});

test('regionSources: one per settlement, radius from strength', () => {
  const src = regionSources(REGION);
  assert.equal(src.length, REGION.landmarks.filter((l) => l.settlement).length);
  const fort = src.find((s) => s.id === 'fort_bastion');
  assert.deepEqual({ ...fort, radius: Math.round(fort.radius * 1000) / 1000 }, { id: 'fort_bastion', owner: 'vanguard', x: -70, z: 300, radius: 163.2, strength: 0.9 });
  assert.equal(src.find((s) => s.id === 'colony').owner, 'player');
});

test('each settlement holds its own ground', () => {
  const { territory } = make();
  for (const l of REGION.landmarks.filter((x) => x.settlement)) {
    const c = territory.controlAt(l.x, l.z);
    assert.equal(c.owner, l.owner, l.id);
    assert.ok(near(c.strength, l.settlement.strength, 1e-9) || c.strength > l.settlement.strength, `${l.id} strength ${c.strength}`);
    assert.equal(c.contested, false, l.id);
    assert.equal(c.rival, null);
    assert.equal(c.rivalStrength, 0);
    assert.equal(c.zone, null);
  }
  const empty = territory.controlAt(500, 500);
  assert.deepEqual(empty, { owner: null, strength: 0, contested: false, rival: null, rivalStrength: 0, zone: null });
});

test('influence sums per faction with the contract falloff', () => {
  const { territory } = make();
  territory.setSources([
    { id: 'a', owner: 'vanguard', x: 0, z: 0, radius: 100, strength: 0.8 },
    { id: 'b', owner: 'vanguard', x: 0, z: 0, radius: 100, strength: 0.7 },
    { id: 'c', owner: 'forsaken', x: 200, z: 0, radius: 100, strength: 1 },
  ]);
  assert.deepEqual(territory.influenceAt(0, 40), { vanguard: 1.5 });
  const i75 = territory.influenceAt(75, 0);
  assert.ok(near(i75.vanguard, 0.75));
  assert.equal(territory.influenceAt(100, 0).vanguard, undefined, 'zero at the radius');
  assert.ok(near(territory.controlAt(0, 10).strength, 1.5), 'overlapping sources can exceed 1');
});

test('owner threshold and natural contests', () => {
  const { territory } = make();
  territory.setSources([{ id: 'weak', owner: 'forsaken', x: 0, z: 0, radius: 100, strength: OWNER_MIN - 0.01 }]);
  assert.equal(territory.controlAt(0, 0).owner, null);
  territory.setSources([{ id: 'ok', owner: 'forsaken', x: 0, z: 0, radius: 100, strength: OWNER_MIN }]);
  assert.equal(territory.controlAt(0, 0).owner, 'forsaken');

  territory.setSources([
    { id: 'v', owner: 'vanguard', x: -60, z: 0, radius: 100, strength: 1 },
    { id: 'f', owner: 'forsaken', x: 60, z: 0, radius: 100, strength: 1 },
  ]);
  const mid = territory.controlAt(0, 0);
  assert.equal(mid.contested, true);
  assert.equal(mid.owner, 'vanguard', 'ties go to the first faction id');
  assert.equal(mid.rival, 'forsaken');
  assert.ok(near(mid.strength, mid.rivalStrength));
  const west = territory.controlAt(-60, 0);
  assert.equal(west.owner, 'vanguard');
  assert.equal(west.contested, false, 'the runner-up has no influence there');

  // runner-up below 60 % of the top: held, not contested
  territory.setSources([
    { id: 'v', owner: 'vanguard', x: -60, z: 0, radius: 100, strength: 1 },
    { id: 'f', owner: 'forsaken', x: 60, z: 0, radius: 100, strength: 0.59 },
  ]);
  const c = territory.controlAt(0, 0);
  assert.equal(c.owner, 'vanguard');
  assert.equal(c.contested, false);
  assert.equal(c.rival, null);
  territory.setSources([
    { id: 'v', owner: 'vanguard', x: -60, z: 0, radius: 100, strength: 1 },
    { id: 'f', owner: 'forsaken', x: 60, z: 0, radius: 100, strength: 0.61 },
  ]);
  assert.equal(territory.controlAt(0, 0).contested, true);
  assert.equal(territory.controlAt(0, 0).rival, 'forsaken');
});

test('explicit contested zones from frontier.json', () => {
  const { territory } = make();
  const fs0 = territory.controlAt(90, -215);
  assert.equal(fs0.contested, true);
  assert.deepEqual(fs0.zone, { id: 'fallen_star_zone', name: 'The Fallen Star' });
  assert.equal(fs0.owner, 'voidborn', 'nobody has influence there: listed order');
  assert.equal(fs0.rival, 'ascendancy');
  assert.equal(fs0.strength, 0);
  const edge = territory.controlAt(90 + 119, -215);
  assert.equal(edge.zone.id, 'fallen_star_zone');
  assert.equal(territory.controlAt(90 + 121, -215).zone, null);

  const bl = territory.controlAt(-190, 260);
  assert.deepEqual(bl.zone, { id: 'blight_line', name: 'The Blight Line' });
  assert.equal(bl.contested, true);
  assert.equal(bl.owner, 'vanguard', 'Fort Bastion reaches the Blight Line; the nests do not');
  assert.equal(bl.rival, 'collective');
  assert.ok(bl.strength > 0.3 && bl.rivalStrength === 0);

  // the zone faction with more influence owns the point
  territory.setSources([...regionSources(REGION), { id: 'swarm', owner: 'collective', x: -190, z: 260, radius: 120, strength: 1.2 }]);
  const bl2 = territory.controlAt(-190, 260);
  assert.equal(bl2.owner, 'collective');
  assert.equal(bl2.rival, 'vanguard');
});

test('zones listing one faction or none', () => {
  const region = clone(REGION);
  region.contested = [
    { id: 'one', name: 'One', x: -70, z: 300, r: 30, factions: ['voidborn'] },
    { id: 'none', name: 'None', x: 330, z: 40, r: 30 },
  ];
  const { territory } = make(region);
  const one = territory.controlAt(-70, 300);
  assert.equal(one.owner, 'voidborn');
  assert.equal(one.rival, 'vanguard');
  assert.equal(one.contested, true);
  const none = territory.controlAt(330, 40);
  assert.equal(none.owner, 'ascendancy');
  assert.equal(none.contested, true);
  assert.equal(none.rival, null);
  assert.equal(none.zone.id, 'none');
});

test('owners are effective faction ids and follow the allegiance', () => {
  const { factions, territory } = make();
  assert.equal(territory.controlAt(0, 0).owner, 'player');
  const v0 = territory.version;
  assert.equal(territory.version, v0, 'reading the version does not change it');
  factions.join('vanguard');
  assert.ok(territory.version > v0, 'an allegiance change bumps the version');
  assert.equal(territory.controlAt(0, 0).owner, 'vanguard');
  assert.deepEqual(territory.influenceAt(0, 0), { vanguard: 1 });
  const g = territory.sampleGrid(64);
  const k = Math.floor((0 + 512) / 16) * 64 + Math.floor((0 + 512) / 16);
  assert.equal(g.ids[g.owner[k]], 'vanguard');
  assert.notEqual(g.owner[k], g.ids.indexOf('player'), 'the colony cell is not "player" ground any more');
  factions.leave();
  assert.equal(territory.controlAt(0, 0).owner, 'player');
  // a zone listing 'player' follows the allegiance too
  const region = clone(REGION);
  region.contested = [{ id: 'home', name: 'Home', x: 0, z: 0, r: 20, factions: ['player', 'voidborn'] }];
  const t2 = make(region);
  t2.factions.join('vanguard');
  assert.equal(t2.territory.controlAt(0, 0).owner, 'vanguard');
});

test('setSources bumps the version only on change', () => {
  const { territory } = make();
  const src = regionSources(REGION);
  const v0 = territory.version;
  territory.setSources(src);
  assert.equal(territory.version, v0, 'same sources');
  src[1] = { ...src[1], radius: src[1].radius - 1 };
  territory.setSources(src);
  assert.equal(territory.version, v0 + 1);
  territory.setSources(src.slice(1));
  assert.equal(territory.version, v0 + 2);
  assert.equal(territory.sourceCount, src.length - 1);
  territory.setSources([{ id: 'junk', owner: 'nobody', x: NaN, z: 0, radius: -5, strength: 'x' }]);
  assert.equal(territory.controlAt(0, 0).owner, null);
  assert.equal(territory.sources()[0].resolved, null);
});

test('sampleGrid: shape, north row first, matches controlAt, fast', () => {
  const { territory } = make();
  const g = territory.sampleGrid(64);
  assert.equal(g.n, 64);
  assert.deepEqual([...g.ids], ['vanguard', 'forsaken', 'ascendancy', 'voidborn', 'obsidian', 'collective', 'player']);
  for (const a of [g.owner, g.contested]) assert.ok(a instanceof Uint8Array && a.length === 4096);
  assert.ok(g.strength instanceof Float32Array && g.strength.length === 4096);
  const cell = (x, z) => Math.floor((z + 512) / 16) * 64 + Math.floor((x + 512) / 16);
  assert.equal(g.ids[g.owner[cell(310, -340)]], 'obsidian', 'the Citadel (north) is in an early row');
  assert.ok(cell(310, -340) < 64 * 16);
  assert.equal(g.ids[g.owner[cell(-70, 300)]], 'vanguard');
  assert.equal(g.owner[cell(500, 500)], NO_OWNER);
  assert.equal(g.contested[cell(90, -215)], 1);
  assert.equal(g.contested[cell(0, 0)], 0);
  // every cell agrees with controlAt at its centre
  for (let j = 0; j < 64; j += 7) {
    for (let i = 0; i < 64; i += 5) {
      const c = territory.controlAt(-512 + (i + 0.5) * 16, -512 + (j + 0.5) * 16);
      const k = j * 64 + i;
      assert.equal(g.owner[k] === NO_OWNER ? null : g.ids[g.owner[k]], c.owner);
      assert.ok(near(g.strength[k], c.strength, 1e-6));
      assert.equal(g.contested[k] === 1, c.contested);
    }
  }
  assert.equal(territory.sampleGrid(1).owner.length, 1);
  // timing: well under 20 ms after warm-up
  for (let i = 0; i < 5; i++) territory.sampleGrid(64);
  const t0 = performance.now();
  const runs = 20;
  for (let i = 0; i < runs; i++) territory.sampleGrid(64);
  const ms = (performance.now() - t0) / runs;
  assert.ok(ms < 20, `${ms.toFixed(2)} ms per sampleGrid(64)`);
});

test('works with a prepared Region (same fields plus indexes)', () => {
  const prepared = { ...clone(REGION), landmarkById: new Map(REGION.landmarks.map((l) => [l.id, l])), index: { query: () => [] } };
  const a = make().territory.sampleGrid(32);
  const b = make(prepared).territory.sampleGrid(32);
  assert.deepEqual([...b.owner], [...a.owner]);
  assert.deepEqual([...b.contested], [...a.contested]);
  // and with missing optional fields
  const bare = new TerritorySystem({ factions: new FactionSystem({ data: clone(FACTIONS) }), region: {} });
  assert.deepEqual(bare.bounds, { minX: -512, maxX: 512, minZ: -512, maxZ: 512 });
  assert.equal(bare.controlAt(0, 0).owner, null);
});
