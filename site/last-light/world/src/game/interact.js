// Interactions: what the player can act on nearby, and what pressing E does.
// Pure: it reads and changes game state (entities, factions, the inventory) and returns plain
// descriptions (prompts, dialog specs, results) that main.js shows through the HUD and the avatar.
import { INTERACT, REP } from '../core/config.js';
import { depositAmount, harvestDeposit, canAfford, spend, addItems, formatCost, tradeAllowed, donationFor, donationCost } from '../sim/economy.js';

const DEPOSIT_REACH = 1.1;   // a deposit cluster's own radius, added to the interaction range
const MOVE_CANCEL = 0.6;     // moving this far from where an action began cancels it
const CACHE_TIME = 1.8;      // seconds to search a cache

const STATUS_LABEL = { stable: 'Stable', thriving: 'Thriving', raided: 'Recently raided', besieged: 'Under siege' };

/**
 * @typedef {{ kind: 'deposit'|'settlement'|'colony'|'cache'|'structure', id: string, label: string, x: number, z: number, d2: number, landmarkId?: string, structureId?: string, entity?: object, available: boolean }} Target
 */

export class InteractionSystem {
  /**
   * @param {object} o
   * @param {import('../sim/entities.js').EntityStore} o.entities
   * @param {import('../sim/factions.js').FactionSystem} o.factions
   * @param {object} o.worldsim  WorldSim (settlement status for dialogs)
   * @param {object} o.region    prepared Region (landmarkById)
   * @param {Array} o.resources  resources.json `resources`
   * @param {object} o.inventory the player's inventory object (mutated in place)
   * @param {() => object[]} o.points landmark interact points (LandmarkManager.interactables())
   * @param {() => number} o.clock game time in seconds (WorldSim.time)
   * @param {import('../core/events.js').EventBus} [o.bus]
   * @param {import('./build.js').BuildSystem} [o.build] the player's structures (points of kind 'structure')
   */
  constructor({ entities, factions, worldsim, region, resources, inventory, points, clock, bus = null, config = INTERACT, build = null }) {
    this.entities = entities;
    this.factions = factions;
    this.worldsim = worldsim;
    this.region = region;
    this.resources = resources;
    this.inv = inventory;
    this.points = points;
    this.clock = clock;
    this.bus = bus;
    this.cfg = config;
    this.build = build;
    /** @type {Target|null} */
    this.target = null;
    /** the action in progress: { kind: 'harvest'|'cache', id, t, dur, x, z } */
    this.action = null;
    this._near = [];
  }

  resourceName(id) {
    const r = this.resources.find((x) => x.id === id);
    return r ? r.name : id;
  }

  /** Picks the nearest thing to act on around (px, pz); returns it (or null) and keeps it as `target`. */
  scan(px, pz) {
    const range = this.cfg.range;
    let best = null, bestD2 = Infinity;
    const now = this.clock();
    // scan runs every frame: reuse one result array (and its hit objects) instead of allocating
    for (const { e, d2 } of this.entities.queryRadius(px, pz, range + DEPOSIT_REACH, 'deposit', this._near)) {
      if (d2 >= bestD2 || (this.build && this.build.isWorked(e.id))) continue;
      const amount = Math.floor(depositAmount(e, now));
      best = { kind: 'deposit', id: e.id, label: e.name || this.resourceName(e.resource), x: e.x, z: e.z, d2, entity: e, available: amount >= 1, amount };
      bestD2 = d2;
    }
    for (const p of this.points()) {
      const dx = p.x - px, dz = p.z - pz, d2 = dx * dx + dz * dz;
      const reach = range + (p.r || 1);
      if (d2 > reach * reach || d2 >= bestD2) continue;
      if (p.kind === 'cache') {
        const e = this.entities.get('cache:' + p.landmarkId);
        if (!e) continue;
        best = { kind: 'cache', id: e.id, label: p.label || 'Search', x: p.x, z: p.z, d2, entity: e, landmarkId: p.landmarkId, available: !(e.persist && e.persist.looted) };
      } else if (p.kind === 'settlement' || p.kind === 'colony') {
        best = { kind: p.kind, id: p.id, label: p.label || 'Talk', x: p.x, z: p.z, d2, landmarkId: p.landmarkId, available: true };
      } else if (p.kind === 'structure' && this.build) {
        const e = this.entities.get(p.structureId);
        if (!e) continue;
        best = { kind: 'structure', id: e.id, label: p.label || 'Structure', x: p.x, z: p.z, d2, structureId: e.id, entity: e, available: true };
      } else continue;
      bestD2 = d2;
    }
    this.target = best;
    return best;
  }

  /** The prompt line for the current target or action, or null. */
  prompt() {
    const a = this.action;
    if (a) {
      const what = a.kind === 'cache' ? 'Searching' : `Harvesting ${a.label}`;
      return { text: `${what}… (move to stop)`, progress: Math.min(1, a.t / a.dur) };
    }
    const t = this.target;
    if (!t) return null;
    if (t.kind === 'deposit') {
      return t.available
        ? { text: `Harvest ${t.label} · ${t.amount} ${this.resourceName(t.entity.resource)}`, key: 'E' }
        : { text: `${t.label} · depleted, regrowing`, key: null };
    }
    if (t.kind === 'cache') return t.available ? { text: t.label, key: 'E' } : { text: `${t.label} · already searched`, key: null };
    if (t.kind === 'structure') {
      const e = t.entity;
      if (e.resource && this.build) {
        const stock = this.build.stockOf(e.id), def = this.build.def(e.kind);
        const res = this.resourceName(e.resource);
        return stock >= 1
          ? { text: `${t.label} · collect ${stock} ${res}`, key: 'E' }
          : { text: `${t.label} · ${stock}/${def ? def.extract.cap : '?'} ${res}`, key: 'E' };
      }
      return { text: t.label, key: 'E' };
    }
    const lm = this.region.landmarkById.get(t.landmarkId);
    if (t.kind === 'colony') return { text: `${lm ? lm.name : 'Colony'} · command console`, key: 'E' };
    return { text: `${lm ? lm.name : 'Settlement'} · ${t.label}`, key: 'E' };
  }

  /**
   * E pressed. Starts or stops an action, or opens a dialog.
   * @returns {{ type: 'none'|'harvest'|'cache'|'stop'|'dialog', spec?: object, duration?: number }}
   */
  press(px, pz) {
    if (this.action) { this.action = null; return { type: 'stop' }; }
    const t = this.target;
    if (!t || !t.available) return { type: 'none' };
    if (t.kind === 'deposit') {
      this.action = { kind: 'harvest', id: t.id, label: t.label, t: 0, dur: this.cfg.harvestTime, x: px, z: pz };
      return { type: 'harvest', duration: this.cfg.harvestTime };
    }
    if (t.kind === 'cache') {
      this.action = { kind: 'cache', id: t.id, label: t.label, t: 0, dur: CACHE_TIME, x: px, z: pz };
      return { type: 'cache', duration: CACHE_TIME };
    }
    if (t.kind === 'structure') {
      // a rig with something in it is emptied straight away; otherwise E opens its panel
      if (this.build && t.entity.resource && this.build.stockOf(t.id) >= 1) {
        const c = this.build.collect(t.id);
        if (c.ok) return { type: 'collect', resource: c.resource, amount: c.amount, text: formatCost({ [c.resource]: c.amount }, this.resources) };
      }
      return { type: 'dialog', id: t.id, spec: this.dialogFor(t.id) };
    }
    return { type: 'dialog', id: t.landmarkId, spec: this.dialogFor(t.landmarkId) };
  }

  /** Cancels any action in progress (the player moved, a dialog opened). */
  cancel() { this.action = null; }

  /**
   * Advances an action. Harvesting repeats cycle after cycle until the deposit runs dry or the
   * player moves away; a cache is searched once.
   * @returns {null | { type: 'harvested', resource, amount, left } | { type: 'looted', items } | { type: 'cancelled' } | { type: 'cycle' }}
   */
  update(dt, px, pz) {
    const a = this.action;
    if (!a) return null;
    const dx = px - a.x, dz = pz - a.z;
    if (dx * dx + dz * dz > MOVE_CANCEL * MOVE_CANCEL) { this.action = null; return { type: 'cancelled' }; }
    a.t += dt;
    if (a.t < a.dur) return null;
    const now = this.clock();
    const e = this.entities.get(a.id);
    if (!e) { this.action = null; return { type: 'cancelled' }; }
    if (a.kind === 'cache') {
      this.action = null;
      const items = { ...(e.loot || {}) };
      addItems(this.inv, items);
      this.entities.setPersist(e.id, { looted: true });
      if (this.bus) this.bus.emit('inventory', { inv: this.inv });
      return { type: 'looted', items, text: formatCost(items, this.resources) };
    }
    const { taken, persist } = harvestDeposit(e, now, this.cfg.harvestYield);
    this.entities.setPersist(e.id, persist);
    if (taken > 0) {
      addItems(this.inv, { [e.resource]: taken });
      if (this.bus) {
        this.bus.emit('harvest', { id: e.id, resource: e.resource, amount: taken });
        this.bus.emit('inventory', { inv: this.inv });
      }
    }
    const left = Math.floor(depositAmount(e, now));
    if (left >= 1) { a.t = 0; } else { this.action = null; }
    return { type: 'harvested', resource: e.resource, amount: taken, left };
  }

  /**
   * Landmarks newly within their discovery radius of (px, pz).
   * @param {Set<string>} discovered ids already discovered (updated in place)
   * @returns {object[]} the landmarks just discovered
   */
  discover(px, pz, discovered) {
    const found = [];
    for (const lm of this.region.landmarks) {
      if (discovered.has(lm.id)) continue;
      const r = lm.discoverRadius || this.cfg.discoverRadius;
      const dx = lm.x - px, dz = lm.z - pz;
      if (dx * dx + dz * dz > r * r) continue;
      discovered.add(lm.id);
      found.push(lm);
      const owner = lm.owner && lm.owner !== 'player' ? lm.owner : null;
      if (owner && this.factions.def(owner) && this.factions.def(owner).diplomacy !== false) {
        this.factions.adjustRep(owner, REP.discover, `discovered ${lm.name}`, { propagate: false });
      }
      if (this.bus) this.bus.emit('discover', { id: lm.id, name: lm.name, kind: lm.kind });
    }
    return found;
  }

  /**
   * The dialog for a settlement, stronghold, the colony console or one of the player's structures
   * (by landmark id or structure id). Actions run immediately.
   */
  dialogFor(id) {
    if (this.build && this.entities.get(id) && this.entities.get(id).type === 'structure') return this._structureDialog(this.entities.get(id));
    const lm = this.region.landmarkById.get(id);
    if (!lm) return { title: 'Nothing here', body: '', actions: [] };
    return lm.kind === 'colony' ? this._colonyDialog(lm) : this._settlementDialog(lm);
  }

  _structureDialog(e) {
    const B = this.build;
    const def = B.def(e.kind);
    const name = def ? def.name : 'Structure';
    const lines = [def ? def.summary : ''];
    const actions = [];
    let subtitle = '';
    if (def && def.extract) {
      const dep = e.depositId ? this.entities.get(e.depositId) : null;
      const res = this.resourceName(e.resource);
      const left = dep ? Math.floor(depositAmount(dep, this.clock())) : 0;
      const stock = B.stockOf(e.id);
      subtitle = `${dep ? dep.name || 'Deposit' : 'Deposit'} · ${res}`;
      lines.push(`Stockpile ${stock}/${def.extract.cap} ${res}. Drills ${def.extract.rate} a minute while the deposit lasts (${left} left).`);
      actions.push({
        label: stock >= 1 ? `Collect ${stock} ${res}` : 'Collect',
        hint: stock >= 1 ? '' : 'Nothing drilled yet',
        enabled: stock >= 1,
        run: () => {
          const c = B.collect(e.id);
          return c.ok ? { toast: `Collected ${formatCost({ [c.resource]: c.amount }, this.resources)}`, tone: 'good', refresh: true } : { toast: c.reason, tone: 'warn' };
        },
      });
    } else if (def && def.claim) {
      const mine = this.factions.ownerOf('player');
      const f = this.factions.def(mine);
      subtitle = `Claims ${def.claim.radius} m for ${f ? f.name : 'your colony'}`;
    }
    const refund = def ? Object.fromEntries(Object.entries(def.cost).map(([k, v]) => [k, Math.floor(v * def.refund)]).filter(([, v]) => v > 0)) : {};
    actions.push({
      label: 'Dismantle',
      hint: Object.keys(refund).length ? `Returns ${formatCost(refund, this.resources)}` : 'Returns nothing',
      enabled: true, danger: true,
      run: () => {
        const r = B.dismantle(e.id);
        return r.ok ? { toast: `${name} dismantled`, tone: 'warn', close: true } : { toast: r.reason, tone: 'warn' };
      },
    });
    return { title: name, subtitle, body: lines.filter(Boolean).join('\n'), actions };
  }

  _settlementState(id) {
    const list = this.worldsim && this.worldsim.settlements;
    return list ? list.find((s) => s.id === id) : null;
  }

  _settlementDialog(lm) {
    const F = this.factions;
    const fid = lm.owner;
    const f = F.def(fid);
    if (!f) return { title: lm.name, body: lm.desc || '', actions: [] };
    const rep = F.rep(fid), tier = F.tier(fid);
    const s = this._settlementState(lm.id);
    const lines = [lm.desc || ''];
    if (s) lines.push(`${f.short || f.name} strength ${Math.round(s.strength * 100)}% · ${STATUS_LABEL[s.status] || s.status}`);
    const member = F.allegiance === fid;
    if (member) lines.push('Your colony flies their banner.');
    const actions = [];
    const name = f.short || f.name;
    if (f.diplomacy === false) {
      lines.push('There is no one here to talk to.');
    } else {
      // Gifts are accepted at any standing: giving is how a hostile faction is won round.
      const gift = donationCost(f);
      if (gift) {
        const affordable = canAfford(this.inv, gift);
        const maxed = rep >= REP.max;
        actions.push({
          label: `Offer ${formatCost(gift, this.resources)}`,
          hint: maxed ? 'They could not think more highly of you' : affordable ? `+${REP.donate} standing with ${name}` : `You need ${formatCost(gift, this.resources)}`,
          enabled: affordable && !maxed,
          run: () => {
            if (F.rep(fid) >= REP.max) return { toast: `${name} already hold you in the highest regard`, tone: 'info' };
            const don = donationFor(f, this.inv);
            if (!don) return { toast: 'Not enough supplies', tone: 'warn' };
            spend(this.inv, don.cost);
            F.adjustRep(fid, don.rep, 'donation');
            if (this.bus) this.bus.emit('inventory', { inv: this.inv });
            return { toast: `${name} accept your supplies`, tone: 'good', refresh: true };
          },
        });
      }
    }
    if (f.diplomacy !== false && tier.id === 'hostile') {
      lines.push('They will not trade with you. A gift might soften them.');
    } else if (f.diplomacy !== false) {
      const trades = (lm.settlement && lm.settlement.trades) || [];
      for (const t of trades) {
        const ok = tradeAllowed(tier);
        actions.push({
          label: `Trade ${formatCost(t.give, this.resources)} → ${formatCost(t.get, this.resources)}`,
          hint: ok ? '' : 'They will not trade with you',
          enabled: ok && canAfford(this.inv, t.give),
          run: () => {
            if (!tradeAllowed(F.tier(fid)) || !canAfford(this.inv, t.give)) return { toast: 'Trade refused', tone: 'warn' };
            spend(this.inv, t.give);
            addItems(this.inv, t.get);
            if (this.bus) this.bus.emit('inventory', { inv: this.inv });
            return { toast: `Traded for ${formatCost(t.get, this.resources)}`, tone: 'good', refresh: true };
          },
        });
      }
      if (!member && f.recruits) {
        const can = F.canJoin(fid);
        // already sworn to someone else: joining here defects from them, so say so
        const cur = F.allegiance !== 'player' ? F.def(F.allegiance) : null;
        const curName = cur ? cur.short || cur.name : '';
        actions.push({
          label: `Join ${f.name}`,
          hint: !can.ok ? can.reason
            : cur ? `Leaves ${curName}: -${REP.defectPenalty} standing with them; ${name}'s enemies become yours`
              : 'Your colony will fly their banner; their enemies become yours',
          enabled: can.ok,
          danger: !!cur,
          run: () => {
            const r = F.join(fid) || { ok: true };
            if (!r.ok) return { toast: r.reason, tone: 'warn' };
            return { toast: cur ? `You left ${cur.name} and joined ${f.name}` : `You joined ${f.name}`, tone: cur ? 'warn' : 'good', refresh: true };
          },
        });
      }
    }
    if (member) {
      actions.push({
        label: `Defect from ${name}`,
        hint: `Leave them: -${REP.defectPenalty} standing with ${name}`,
        enabled: true, danger: true,
        run: () => {
          const r = F.leave() || { ok: true };
          return r.ok ? { toast: `You left ${f.name}`, tone: 'warn', refresh: true } : { toast: r.reason, tone: 'warn' };
        },
      });
    }
    const sign = rep > 0 ? '+' : '';
    return { title: lm.name, subtitle: `${f.name} · ${tier.label} (${sign}${Math.round(rep)})`, body: lines.filter(Boolean).join('\n'), actions };
  }

  _colonyDialog(lm) {
    const F = this.factions;
    const pf = F.player;
    const lines = [lm.desc || ''];
    const actions = [];
    if (F.allegiance === 'player') {
      lines.push(pf.founded ? `Your colony leads ${pf.name}, a sovereign faction.` : 'Your colony answers to no one yet.');
      const can = F.canFound();
      if (can.ok) {
        actions.push({ label: 'Found your own faction…', hint: 'Name it and raise your banner (Factions panel)', enabled: true, run: () => ({ openFactions: true }) });
      }
    } else {
      const f = F.def(F.allegiance);
      lines.push(`Your colony serves ${f ? f.name : F.allegiance}.`);
      actions.push({
        label: 'Declare independence',
        hint: `Leave ${f ? f.short || f.name : 'them'}: -${REP.defectPenalty} standing`,
        enabled: true, danger: true,
        run: () => {
          const r = F.leave();
          return r.ok ? { toast: 'Your colony stands alone again', tone: 'warn', refresh: true } : { toast: r.reason, tone: 'warn' };
        },
      });
    }
    if (this.build) actions.push({ label: 'Build structures…', hint: 'Claim beacons and extractor rigs (B)', enabled: true, run: () => ({ openBuild: true }) });
    // main.js saves and reports the real result (a full or locked store must not say "saved")
    actions.push({ label: 'Save the colony log', hint: 'Saves the game now', enabled: true, run: () => ({ save: true }) });
    return { title: lm.name, subtitle: 'Command console', body: lines.filter(Boolean).join('\n'), actions };
  }
}
