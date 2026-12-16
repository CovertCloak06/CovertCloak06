// Unit tests for sim/factions.js: node --test tests/world/factions.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FactionSystem, TIERS, tierOf, validateFactionName, PLAYER } from '../../site/last-light/world/src/sim/factions.js';
import { EventBus } from '../../site/last-light/world/src/core/events.js';
import { REP } from '../../site/last-light/world/src/core/config.js';

const DATA = JSON.parse(fs.readFileSync(new URL('../../site/last-light/world/data/factions.json', import.meta.url), 'utf8'));
const clone = (o) => JSON.parse(JSON.stringify(o));
const make = (data = DATA) => {
  const bus = new EventBus();
  const events = { rep: [], allegiance: [] };
  bus.on('rep', (e) => events.rep.push(e));
  bus.on('allegiance', (e) => events.allegiance.push(e));
  return { f: new FactionSystem({ data: clone(data), bus }), bus, events };
};

test('tier boundaries', () => {
  const cases = [[-100, 'hostile'], [-50, 'hostile'], [-49, 'unfriendly'], [-15, 'unfriendly'], [-14, 'neutral'], [0, 'neutral'],
    [14, 'neutral'], [15, 'friendly'], [49, 'friendly'], [50, 'allied'], [100, 'allied'], [-500, 'hostile'], [500, 'allied']];
  for (const [rep, id] of cases) assert.equal(tierOf(rep).id, id, `rep ${rep}`);
  assert.equal(tierOf(NaN).id, 'neutral');
  assert.equal(tierOf(-49.5).id, 'unfriendly');
  assert.deepEqual(TIERS.map((t) => [t.min, t.max]), [[-100, -50], [-49, -15], [-14, 14], [15, 49], [50, 100]]);
  for (let i = 1; i < TIERS.length; i++) assert.equal(TIERS[i].min, TIERS[i - 1].max + 1);
});

test('ids, defs, start reputations and relations from the data', () => {
  const { f } = make();
  assert.deepEqual([...f.ids], ['vanguard', 'forsaken', 'ascendancy', 'voidborn', 'obsidian', 'collective', 'player']);
  assert.equal(f.list().length, 7);
  assert.equal(f.list()[6].id, 'player');
  assert.equal(f.def('vanguard').short, 'Vanguard');
  assert.equal(f.def('player').name, 'Last Light Colony');
  assert.deepEqual(f.def('player').colors, DATA.player.colors);
  assert.equal(f.def('nobody'), null);
  assert.ok(f.isPlayer('player') && !f.isPlayer('vanguard'));
  for (const d of DATA.factions) assert.equal(f.rep(d.id), d.startRep);
  assert.equal(f.tier('vanguard').id, 'friendly');
  assert.equal(f.tier('voidborn').id, 'hostile');
  // symmetric, from the table, 0 when unlisted, 100 with itself
  assert.equal(f.relation('vanguard', 'voidborn'), -80);
  assert.equal(f.relation('voidborn', 'vanguard'), -80);
  assert.equal(f.relation('collective', 'obsidian'), -90);
  assert.equal(f.relation('vanguard', 'vanguard'), 100);
  const d2 = clone(DATA);
  delete d2.relations.forsaken.ascendancy;
  assert.equal(new FactionSystem({ data: d2 }).relation('ascendancy', 'forsaken'), 0);
  // with the player it is the reputation
  assert.equal(f.relation('player', 'vanguard'), 15);
  assert.equal(f.relation('voidborn', 'player'), -60);
  assert.equal(f.relation('player', 'player'), 100);
  assert.ok(f.isHostile('vanguard', 'voidborn'));
  assert.ok(f.isHostile('vanguard', 'obsidian'));       // exactly -50
  assert.ok(!f.isHostile('vanguard', 'forsaken'));
  assert.ok(f.isHostile('player', 'voidborn'));
  assert.ok(!f.isHostile('player', 'vanguard'));
  assert.ok(!f.isHostile('vanguard', 'vanguard'));
});

test('adjustRep clamps, propagates through relations and emits rep events', () => {
  const { f, events } = make();
  const v = f.adjustRep('vanguard', 20, 'test');
  assert.equal(v, 35);
  // 20 * relation / 100 * 0.25, rounded half away from zero, when at least 1
  assert.equal(f.rep('voidborn'), -60 - 4);          // -80 -> -4
  assert.equal(f.rep('obsidian'), -35 - 3);          // -50 -> -2.5 -> -3
  assert.equal(f.rep('ascendancy'), -5 + 1);         // 10 -> 0.5 -> 1
  assert.equal(f.rep('forsaken'), 0 - 1);            // -10 -> -0.5 -> -1
  assert.equal(f.rep('collective'), -100);           // locked
  assert.equal(events.rep.length, 5);
  const first = events.rep[0];
  assert.deepEqual({ id: first.id, delta: first.delta, value: first.value, tier: first.tier.id, reason: first.reason, via: first.via },
    { id: 'vanguard', delta: 20, value: 35, tier: 'friendly', reason: 'test', via: null });
  assert.ok(events.rep.slice(1).every((e) => e.via === 'vanguard' && e.reason === 'test'));
  // no propagation when asked, small propagations are dropped
  const before = f.serialize().rep;
  f.adjustRep('forsaken', 1, 'tiny');
  const after = f.serialize().rep;
  for (const id of Object.keys(before)) if (id !== 'forsaken') assert.equal(after[id], before[id], id);
  f.adjustRep('vanguard', 40, 'x', { propagate: false });
  assert.equal(f.rep('voidborn'), -64);
  // clamping, and the event carries the delta actually applied
  events.rep.length = 0;
  assert.equal(f.adjustRep('vanguard', 500, 'max', { propagate: false }), 100);
  assert.equal(events.rep[0].delta, 25);
  assert.equal(f.adjustRep('vanguard', 5, 'over'), 100);
  assert.equal(f.adjustRep('voidborn', -500, 'min', { propagate: false }), -100);
  assert.equal(f.adjustRep('nobody', 5), 0);
  assert.equal(f.adjustRep('vanguard', NaN), 100);
});

test('locked factions never change', () => {
  const { f, events } = make();
  assert.ok(f.isLocked('collective'));
  assert.equal(f.adjustRep('collective', 50, 'gift'), -100);
  assert.equal(f.adjustRep('collective', -50, 'war'), -100);
  assert.equal(events.rep.length, 0, 'no propagation from a locked faction either');
  assert.equal(f.setRelation('collective', 'vanguard', 0), -100);
  assert.equal(f.adjustRelation('collective', 'forsaken', 30), -100);
  // propagation from another faction skips it
  f.adjustRep('vanguard', 40, 'test');
  assert.equal(f.rep('collective'), -100);
  f.apply({ rep: { collective: 50 } });
  assert.equal(f.rep('collective'), -100);
});

test('relations: set, adjust, clamp, base, symmetric', () => {
  const { f } = make();
  assert.equal(f.setRelation('forsaken', 'voidborn', -70), -70);
  assert.equal(f.relation('voidborn', 'forsaken'), -70);
  assert.ok(f.isHostile('forsaken', 'voidborn'));
  assert.equal(f.baseRelation('forsaken', 'voidborn'), -20);
  assert.equal(f.adjustRelation('voidborn', 'forsaken', -100), -100);
  assert.equal(f.adjustRelation('voidborn', 'forsaken', 500), 100);
  assert.equal(f.setRelation('vanguard', 'vanguard', -10), 100);
  assert.equal(f.baseRelation('player', 'vanguard'), 15);
  assert.equal(f.baseRelation('vanguard', 'ascendancy'), 10);
});

test('joining: rules and effects', () => {
  const { f, events } = make();
  assert.deepEqual(f.canJoin('vanguard'), { ok: true, reason: '' });
  for (const [id, re] of [['forsaken', /only accepts friends/], ['voidborn', /does not take recruits/], ['collective', /does not take recruits/], ['nobody', /No such faction/]]) {
    const r = f.canJoin(id);
    assert.equal(r.ok, false, id);
    assert.match(r.reason, re);
    assert.equal(f.join(id).ok, false);
  }
  assert.equal(f.canJoin('player').ok, false);
  assert.equal(events.allegiance.length, 0);

  const r = f.join('vanguard');
  assert.deepEqual(r, { ok: true, reason: '', from: 'player', to: 'vanguard' });
  assert.equal(f.allegiance, 'vanguard');
  assert.equal(f.rep('vanguard'), 15 + REP.joinBonus);
  // factions hostile to the Vanguard: Voidborn (-80) and the Covenant (-50); the Collective is locked
  assert.equal(f.rep('voidborn'), -60 - REP.enemyJoinPenalty);
  assert.equal(f.rep('obsidian'), -35 - REP.enemyJoinPenalty);
  assert.equal(f.rep('forsaken'), 0, 'not hostile, and join effects do not propagate');
  assert.equal(f.rep('ascendancy'), -5);
  assert.equal(f.rep('collective'), -100);
  assert.deepEqual(events.allegiance, [{ from: 'player', to: 'vanguard', kind: 'join' }]);
  assert.match(f.canJoin('vanguard').reason, /already serve/);
  assert.equal(f.relation('player', 'vanguard'), 100, 'the player is one of them');
});

test('leaving and defecting: penalties with the old faction and its allies', () => {
  const data = clone(DATA);
  data.relations.vanguard.ascendancy = 30;          // make the Ascendancy a Vanguard ally (>= 15)
  data.factions.find((x) => x.id === 'forsaken').startRep = 20;
  const { f, events } = make(data);
  assert.equal(f.leave().ok, false);
  f.join('vanguard');
  events.allegiance.length = 0;
  const asc = f.rep('ascendancy'), van = f.rep('vanguard');
  const r = f.leave();
  assert.deepEqual(r, { ok: true, reason: '', from: 'vanguard', to: 'player' });
  assert.equal(f.allegiance, 'player');
  assert.equal(f.rep('vanguard'), van - REP.defectPenalty);
  assert.equal(f.rep('ascendancy'), asc - REP.defectAllyPenalty);
  assert.deepEqual(events.allegiance, [{ from: 'vanguard', to: 'player', kind: 'defect' }]);

  // joining another faction while a member defects from the first one, in one allegiance event
  const g = make(data);
  g.f.join('vanguard');
  g.events.allegiance.length = 0;
  const before = { van: g.f.rep('vanguard'), asc: g.f.rep('ascendancy'), fors: g.f.rep('forsaken') };
  const j = g.f.join('forsaken');
  assert.equal(j.ok, true);
  assert.equal(g.f.allegiance, 'forsaken');
  assert.equal(g.f.rep('vanguard'), before.van - REP.defectPenalty);
  assert.equal(g.f.rep('ascendancy'), before.asc - REP.defectAllyPenalty, 'ally of the faction left; not hostile to the Forsaken');
  assert.equal(g.f.rep('forsaken'), before.fors + REP.joinBonus);
  assert.deepEqual(g.events.allegiance, [{ from: 'vanguard', to: 'forsaken', kind: 'join' }]);
});

test('founding a faction: rules, name validation and effects', () => {
  const { f, events } = make();
  assert.deepEqual(f.canFound(), { ok: true, reason: '' });
  assert.equal(f.canFound({ salvage: 10, ferrite: 0 }).ok, false, 'checks foundCost when given an inventory');
  assert.equal(f.canFound({ salvage: 60, ferrite: 40 }).ok, true);
  for (const bad of ['', '   ', 'x'.repeat(33), 'Iron\u0007Dawn', 'Iron​Dawn', 42, null]) {
    const r = f.foundFaction(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.ok(r.reason.length > 0);
  }
  assert.equal(f.foundFaction('the last vanguard').ok, false, 'a faction name is taken');
  assert.equal(f.foundFaction('Iron Dawn', 'red').ok, false, 'bad colour');
  assert.equal(events.allegiance.length, 0);
  assert.equal(f.player.founded, false);

  assert.equal(validateFactionName('  Iron   Dawn  ').name, 'Iron Dawn');
  assert.equal(validateFactionName('x'.repeat(32)).ok, true);
  assert.equal(validateFactionName('Ünïcödé Ørder').ok, true);

  const r = f.foundFaction('  The Iron Dawn of the Red Chevron ', '#2a6fdb');
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.player.name, 'The Iron Dawn of the Red Chevron');
  assert.ok(f.player.short.length <= 16 && f.player.name.startsWith(f.player.short), f.player.short);
  assert.equal(f.player.colors.primary, '#2a6fdb');
  assert.match(f.player.colors.glow, /^#[0-9a-f]{6}$/);
  assert.equal(f.player.founded, true);
  assert.equal(f.def('player').name, f.player.name);
  assert.equal(f.allegiance, 'player');
  assert.deepEqual(events.allegiance, [{ from: 'player', to: 'player', kind: 'found', name: 'The Iron Dawn of the Red Chevron' }]);
  assert.match(f.canFound().reason, /already/);
  assert.equal(f.foundFaction('Again').ok, false);

  // a member of a faction cannot found one
  const g = make();
  g.f.join('vanguard');
  assert.match(g.f.canFound().reason, /Leave/);
  assert.equal(g.f.foundFaction('Iron Dawn').ok, false);
});

test('ownerOf follows the allegiance', () => {
  const { f } = make();
  assert.equal(f.ownerOf('player'), 'player');
  assert.equal(f.ownerOf('forsaken'), 'forsaken');
  assert.equal(f.ownerOf(null), null);
  assert.equal(f.ownerOf(undefined), null);
  assert.equal(f.ownerOf('nobody'), null);
  f.join('vanguard');
  assert.equal(f.ownerOf('player'), 'vanguard');
  assert.equal(f.ownerOf('vanguard'), 'vanguard');
  f.leave();
  assert.equal(f.ownerOf('player'), 'player');
});

test('serialize and apply round trip', () => {
  const { f } = make();
  f.adjustRep('vanguard', 12, 'a');
  f.adjustRelation('forsaken', 'voidborn', -33.25);
  f.join('vanguard');
  const saved = JSON.parse(JSON.stringify(f.serialize()));
  assert.ok(!('collective' in saved.rep), 'locked factions are not stored');
  assert.deepEqual(saved.relations, { forsaken: { voidborn: -53.25 } }, 'only changed relations');

  const { f: g, events } = make();
  g.apply(saved);
  assert.deepEqual(g.serialize(), f.serialize());
  assert.equal(g.allegiance, 'vanguard');
  assert.equal(g.relation('voidborn', 'forsaken'), -53.25);
  assert.equal(events.rep.length + events.allegiance.length, 0, 'apply is silent');

  const { f: h } = make();
  h.foundFaction('Iron Dawn', '#336699');
  const hs = JSON.parse(JSON.stringify(h.serialize()));
  const { f: k } = make();
  k.apply(hs);
  assert.equal(k.player.name, 'Iron Dawn');
  assert.equal(k.player.founded, true);
  assert.equal(k.player.colors.primary, '#336699');

  // tolerant of junk
  const { f: m } = make();
  m.apply({ rep: { vanguard: 'lots', nobody: 5, forsaken: 999 }, relations: { vanguard: { nobody: 3 } }, allegiance: 'nobody', player: { name: '\u0000', colors: { primary: 'red' } } });
  assert.equal(m.rep('vanguard'), 15);
  assert.equal(m.rep('forsaken'), 100);
  assert.equal(m.allegiance, PLAYER);
  assert.equal(m.player.name, 'Last Light Colony');
  m.apply(null);
  m.apply('junk');
});

test('a change clamped away at +-100 does not spread to allies and enemies', () => {
  const { f, events } = make();
  f.adjustRep('vanguard', 200, 'test');
  assert.equal(f.rep('vanguard'), 100);
  const others = Object.fromEntries(f.ids.filter((id) => id !== 'vanguard' && id !== PLAYER).map((id) => [id, f.rep(id)]));
  events.rep.length = 0;
  f.adjustRep('vanguard', 5, 'donation');
  assert.equal(f.rep('vanguard'), 100);
  assert.equal(events.rep.length, 0, 'nothing changed, so nothing spreads');
  for (const [id, v] of Object.entries(others)) assert.equal(f.rep(id), v, id);
});

test('an unfounded colony keeps the identity in the data when a save is applied', () => {
  const { f } = make();
  const saved = f.serialize();
  const revised = clone(DATA);
  revised.player.name = 'Ember Hold';
  revised.player.short = 'Ember';
  revised.player.colors = { primary: '#802010', secondary: '#ffaa55', glow: '#ffcc77' };
  const g = new FactionSystem({ data: revised });
  g.apply(saved);
  assert.equal(g.player.name, 'Ember Hold');
  assert.equal(g.player.short, 'Ember');
  assert.equal(g.player.colors.primary, '#802010');
  assert.equal(g.player.founded, false);
  // a founded faction's own name survives the same change
  const { f: h } = make();
  for (const id of h.ids) if (id !== PLAYER && !h.def(id).locked) h.adjustRep(id, 0);
  const r = h.foundFaction('Ash Wardens');
  if (r.ok) {
    const k = new FactionSystem({ data: revised });
    k.apply(h.serialize());
    assert.equal(k.player.name, 'Ash Wardens');
    assert.equal(k.player.founded, true);
  }
});
