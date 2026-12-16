// Last Light: The Frontier. Boot, the frame loop, and the wiring between the modules.
// The order of both is fixed by docs/last-light/ARCHITECTURE.md (section 5); test hooks live on window.__LLW.
import * as THREE from 'three';
import {
  VERSION, CHUNK, QUALITY, QUALITY_IDS, detectQuality, SAVE_KEY, SETTINGS_KEY, SAVE_VERSION,
  DEFAULT_PATHS, PLAYER, CAMERA, INTERACT, SIM, REP,
} from './core/config.js';
import { EventBus } from './core/events.js';
import { bearingDeg, DEG, wrapAngle } from './core/math.js';
import { BIOMES } from './world/biomes.js';
import { prepareRegion, validateRegion } from './world/region.js';
import { createTerrain } from './world/terrain.js';
import { depositsForChunk } from './world/scatter.js';
import { CollisionWorld } from './world/collision.js';
import { expandPrefab } from './world/prefabs.js';
import { EntityStore } from './sim/entities.js';
import { emptyInventory, canAfford, spend, formatCost } from './sim/economy.js';
import { FactionSystem } from './sim/factions.js';
import { TerritorySystem } from './sim/territory.js';
import { WorldSim } from './sim/worldsim.js';
import { SaveStore, Autosaver } from './save/store.js';
import { PlayerController } from './game/player.js';
import { InteractionSystem } from './game/interact.js';
import { BuildSystem } from './game/build.js';
import { BuildPlacement } from './game/placement.js';
import { createRenderer } from './render/renderer.js';
import { ChunkManager, FarTerrain, LiquidPlane } from './render/terrainview.js';
import { ScatterManager } from './render/scatterview.js';
import { AssetRegistry } from './render/assets.js';
import { LandmarkManager, DepositView } from './render/landmarkview.js';
import { StructureView } from './render/structureview.js';
import { loadCharacter, Avatar } from './render/character.js';
import { OrbitCamera } from './render/camera.js';
import { Input } from './ui/input.js';
import { HUD } from './ui/hud.js';
import { MapView } from './ui/mapview.js';

const params = new URLSearchParams(location.search);
const PAUSED = params.has('paused');
const log = (...a) => console.log('[LLW]', ...a);

const LLW = (window.__LLW = { ready: false, error: null, version: VERSION });

// ---------------------------------------------------------------------------------------------
// Small helpers that exist before the HUD does.

function bootText(text, fraction) {
  const msg = document.getElementById('loading-msg');
  if (msg) msg.textContent = text;
  const bar = document.querySelector('#loading-bar > *') || document.getElementById('loading-bar');
  if (bar && fraction != null) bar.style.width = `${Math.round(fraction * 100)}%`;
}

function bootError(err) {
  const text = err && err.message ? err.message : String(err);
  LLW.error = text;
  console.error('[LLW] boot failed:', err);
  const box = document.getElementById('loading');
  if (box) box.classList.add('error');
  bootText(`The Frontier failed to load: ${text}`);
}

/** localStorage when it works (sandboxed frames can refuse it), else an in-memory stand-in. */
function safeStorage() {
  try {
    const s = window.localStorage;
    s.setItem('__llw_probe', '1');
    s.removeItem('__llw_probe');
    return s;
  } catch {
    console.warn('[LLW] localStorage unavailable; progress will not survive a reload');
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => { m.set(k, String(v)); },
      removeItem: (k) => { m.delete(k); },
      key: (i) => [...m.keys()][i] ?? null,
      get length() { return m.size; },
    };
  }
}

async function fetchJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

/** Data and 3D-asset folders: window.LL_PATHS wins; otherwise probe for the 3D build's assets. */
async function resolvePaths() {
  const given = window.LL_PATHS || {};
  const paths = { ...DEFAULT_PATHS, ...given };
  let manifest = null;
  const candidates = given.assets3d ? [given.assets3d] : [DEFAULT_PATHS.assets3d, './assets3d/'];
  for (const dir of candidates) {
    try {
      const res = await fetch(dir + 'manifest.json');
      if (!res.ok) continue;
      manifest = await res.json();
      paths.assets3d = dir;
      break;
    } catch { /* try the next folder */ }
  }
  if (!manifest) console.warn('[LLW] no 3D asset manifest found; using placeholder art for the colony and the player');
  return { paths, manifest };
}

function readSettings(storage) {
  let s = {};
  try { s = JSON.parse(storage.getItem(SETTINGS_KEY) || '{}') || {}; } catch { s = {}; }
  const forced = params.get('quality');
  const env = {
    ua: navigator.userAgent,
    touch: 'ontouchstart' in window || navigator.maxTouchPoints > 0,
    w: screen.width,
    h: screen.height,
    memory: navigator.deviceMemory,
    cores: navigator.hardwareConcurrency,
  };
  const quality = QUALITY_IDS.includes(forced) ? forced : QUALITY_IDS.includes(s.quality) ? s.quality : detectQuality(env);
  return { ...s, quality };
}

/** A capsule trooper with the Avatar interface, used when the character model cannot load. */
function makeFallbackAvatar() {
  const root = new THREE.Group();
  const armour = new THREE.MeshStandardMaterial({ color: 0x4a4440, metalness: 0.7, roughness: 0.5 });
  const trim = new THREE.MeshStandardMaterial({ color: 0x8a2a1c, metalness: 0.4, roughness: 0.6 });
  const visor = new THREE.MeshStandardMaterial({ color: 0x110a05, emissive: 0xff9a3c, emissiveIntensity: 2.2 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.32, 0.9, 4, 10), armour);
  body.position.y = 0.95;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.22, 14, 10), armour);
  head.position.y = 1.62;
  const eye = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.07, 0.1), visor);
  eye.position.set(0, 1.64, 0.17);
  const pads = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.16, 0.36), trim);
  pads.position.y = 1.38;
  for (const m of [body, head, eye, pads]) { m.castShadow = true; root.add(m); }
  let busyFor = 0, phase = 0;
  return {
    root,
    fallback: true,
    get busy() { return busyFor > 0; },
    setLocomotion(speed, dt) { phase += dt * speed * 2.2; body.position.y = 0.95 + Math.abs(Math.sin(phase)) * 0.04 * Math.min(1, speed); },
    playOnce() { busyFor = 0.9; return 0.9; },
    update(dt) { busyFor = Math.max(0, busyFor - dt); pads.rotation.x = busyFor > 0 ? Math.sin(busyFor * 9) * 0.25 : 0; },
    setPosition(x, y, z) { root.position.set(x, y, z); },
    setYaw(yaw) { root.rotation.y = yaw; },
    dispose() { root.traverse((o) => { if (o.geometry) o.geometry.dispose(); }); },
  };
}

function fmtDuration(sec) {
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

// ---------------------------------------------------------------------------------------------

async function boot() {
  const storage = safeStorage();
  const settings = readSettings(storage);
  let quality = settings.quality;
  bootText('Reading the Frontier survey…', 0.05);

  const { paths, manifest } = await resolvePaths();
  const [factionsData, resourcesData, regionData, prefabsData, assetsData, structuresData] = await Promise.all([
    fetchJSON(paths.data + 'factions.json'),
    fetchJSON(paths.data + 'resources.json'),
    fetchJSON(paths.data + 'regions/frontier.json'),
    fetchJSON(paths.data + 'prefabs.json'),
    fetchJSON(paths.data + 'assets.json'),
    fetchJSON(paths.data + 'structures.json'),
  ]);
  const resources = resourcesData.resources;
  bootText('Raising the terrain…', 0.15);

  const check = validateRegion(regionData);
  if (!check.ok) throw new Error(`region data is invalid: ${check.errors.slice(0, 3).join('; ')}`);
  const region = prepareRegion(regionData);
  const terrain = createTerrain({ seed: region.seed, region });

  const canvas = document.getElementById('scene');
  const R = createRenderer({ canvas, quality: QUALITY[quality], atmosphere: region.atmosphere });
  const { scene, camera } = R;
  const bus = new EventBus();
  const collision = new CollisionWorld({ cellSize: 8 });

  // Entities: authored deposits, one small procedural deposit per suitable chunk, landmark caches.
  const entities = new EntityStore({ chunkSize: CHUNK });
  const addDeposit = (d) => entities.add({
    id: d.id, type: 'deposit', x: d.x, z: d.z, resource: d.resource, name: d.name,
    max: d.amount, regen: d.regen, persist: {}, // no saved amount = full (economy.depositAmount)
  });
  for (const d of region.deposits) addDeposit(d);
  const b = region.bounds;
  for (let cz = Math.floor(b.minZ / CHUNK); cz <= Math.floor((b.maxZ - 1) / CHUNK); cz++) {
    for (let cx = Math.floor(b.minX / CHUNK); cx <= Math.floor((b.maxX - 1) / CHUNK); cx++) {
      for (const d of depositsForChunk(terrain, cx, cz, region.seed)) addDeposit(d);
    }
  }
  for (const lm of region.landmarks) {
    if (!lm.cache) continue;
    entities.add({ id: 'cache:' + lm.id, type: 'cache', x: lm.x, z: lm.z, landmarkId: lm.id, loot: { ...lm.cache }, persist: { looted: false } });
  }
  bootText('Contacting the factions…', 0.3);

  const factions = new FactionSystem({ data: factionsData, bus });
  const territory = new TerritorySystem({ factions, region });
  const worldsim = new WorldSim({ region, factions, territory, bus, seed: region.seed });

  // Save: load, apply, catch up on the time the player was away.
  const store = new SaveStore({ storage, key: SAVE_KEY });
  const loaded = store.load();
  const inv = emptyInventory();
  const stats = { distance: 0, harvested: 0, discoveries: 0 };
  const discovered = new Set(region.landmarks.filter((l) => l.discovered).map((l) => l.id));
  let spawn = { x: region.spawn.x, z: region.spawn.z, yaw: region.spawn.yaw };
  let saveBlocked = false;
  const bootNotes = [];
  if (loaded.state) {
    const s = loaded.state;
    try {
      factions.apply(s.factions);
      worldsim.apply(s.sim);
      entities.apply(s.entities);
      Object.assign(inv, s.player.inv);
      Object.assign(stats, s.player.stats);
      for (const id of s.discovered || []) discovered.add(id);
      if (Number.isFinite(s.player.x) && Number.isFinite(s.player.z)) spawn = { x: s.player.x, z: s.player.z, yaw: s.player.yaw || 0 };
      const away = s.savedAt ? (Date.now() - s.savedAt) / 1000 : 0;
      if (away > 30) {
        // catchUp returns its events rather than announcing each one (hours of them would flood the HUD).
        const events = worldsim.catchUp(away) || [];
        const fights = events.filter((e) => e.kind === 'skirmish').length;
        const what = events.length ? `${events.length} reports${fights ? `, ${fights} skirmishes` : ''}` : 'a quiet Frontier';
        bootNotes.push({ text: `While you were away (${fmtDuration(Math.min(away, SIM.catchUpMax))}): ${what}`, tone: 'info' });
      }
      log(`save ${loaded.status}: game time ${Math.round(worldsim.time)} s`);
    } catch (err) {
      // Half-applied state is unsafe to play on: keep a copy under its own key, then start again.
      // Without a copy the save is left untouched and the game stops, rather than lose it.
      console.warn('[LLW] the save could not be applied', err);
      const backup = `${SAVE_KEY}_corrupt_${Number.isFinite(loaded.state.savedAt) ? loaded.state.savedAt : Date.now()}`;
      let kept = false;
      try { storage.setItem(backup, JSON.stringify(loaded.state)); kept = true; } catch { /* storage full or refused */ }
      if (!kept) throw new Error('your save could not be loaded or backed up, so it was left untouched (free some browser storage and reload)');
      store.clear();
      location.reload();
      return;
    }
  } else if (loaded.status === 'corrupt') {
    if (store.locked) {
      // the unreadable save could not be backed up, so it stays where it is and nothing overwrites it
      saveBlocked = true;
      bootNotes.push({ text: 'Your save could not be read or backed up (storage is full). It is kept untouched, and this session will not save until space is freed.', tone: 'bad' });
    } else {
      bootNotes.push({ text: 'Your save could not be read, so a new game started. A copy of it was kept.', tone: 'bad' });
    }
  } else if (loaded.status === 'newer') {
    // A save from a newer build: play on, but never overwrite it.
    saveBlocked = true;
    bootNotes.push({ text: 'Your save is from a newer version of Last Light, so this session will not save over it.', tone: 'warn' });
    console.warn('[LLW]', loaded.error || 'save from a newer version');
  }
  worldsim.refreshSources();

  // What the player built (claim beacons, extractor rigs): saved with the entities, so init()
  // restores their colliders and claims, and produce() credits the time since the last save.
  const build = new BuildSystem({
    defs: structuresData.structures, entities, terrain, region, factions, territory, worldsim, collision,
    inventory: inv, resources, clock: () => worldsim.time, bus,
  });
  build.init();
  build.produce();
  bootText('Unpacking the colony kit…', 0.45);

  const assets = new AssetRegistry({ paths, slots: assetsData.slots, manifest });
  await assets.init();
  const landmarks = new LandmarkManager({
    scene, terrain, region, prefabs: prefabsData.prefabs, slots: assetsData.slots, assets, factions, collision, seed: region.seed,
  });
  landmarks.registerColliders();
  const depositView = new DepositView({ scene, terrain, entities, assets });

  // Interaction points: the prefabs', plus a fallback search point for any cache a prefab forgot.
  const interactPoints = [...landmarks.interactables()];
  for (const lm of region.landmarks) {
    if (!lm.cache || interactPoints.some((p) => p.kind === 'cache' && p.landmarkId === lm.id)) continue;
    console.warn(`[LLW] prefab ${lm.prefab} has no cache point; searching ${lm.id} happens at its centre`);
    interactPoints.push({ id: `${lm.id}:cache:0`, landmarkId: lm.id, kind: 'cache', x: lm.x, z: lm.z, r: 6, label: 'Search the site' });
  }
  bootText('Waking the crew…', 0.6);

  let avatar;
  try {
    if (!manifest) throw new Error('no manifest');
    const proto = await loadCharacter(assets, 'hero');
    avatar = new Avatar({ proto });
  } catch (err) {
    console.warn('[LLW] character model unavailable, using a stand-in:', err && err.message ? err.message : err);
    avatar = makeFallbackAvatar();
  }
  scene.add(avatar.root);

  const chunks = new ChunkManager({ scene, terrain, quality: QUALITY[quality], bus });
  const far = new FarTerrain({ scene, terrain, quality: QUALITY[quality] });
  const liquid = region.liquid ? new LiquidPlane({ scene, liquid: region.liquid, bounds: region.bounds }) : null;
  const scatter = new ScatterManager({ scene, terrain, collision, quality: QUALITY[quality], seed: region.seed, assets });
  const ground = (x, z) => chunks.groundHeight(x, z);
  const structureView = new StructureView({ scene, ground, build, factions, resources });
  structureView.refresh();
  const placement = new BuildPlacement({ build });

  const player = new PlayerController({
    ground, slopeAt: (x, z) => terrain.slopeAt(x, z), collision, bounds: region.bounds, liquidLevel: terrain.liquidLevel, config: PLAYER,
  });
  bootText('Streaming the Frontier…', 0.7);
  chunks.prebuild(spawn.x, spawn.z);
  scatter.update(spawn.x, spawn.z);
  {
    // A save made beside a rock that now collides: nudge out before the first step.
    const out = collision.resolveCircle(spawn.x, spawn.z, PLAYER.radius);
    player.teleport(out.x, out.z, spawn.yaw);
  }

  const cam = new OrbitCamera({ camera, ground, config: CAMERA });
  const input = new Input({ canvas, win: window });
  const hud = new HUD({ doc: document, resources, factions, bus });
  const mapView = new MapView({ terrain, region, territory, factions });
  // Interaction points: the landmarks' and the player's structures (rebuilt when one is built or dismantled).
  let allPoints = interactPoints.concat(build.points());
  const interact = new InteractionSystem({
    entities, factions, worldsim, region, resources, inventory: inv, points: () => allPoints, clock: () => worldsim.time, bus, build,
  });

  /** Turns the camera to look along world direction (dx, dz), whatever yaw convention it uses. */
  function aimCamera(dx, dz) {
    cam.yaw = Math.atan2(dx, dz);
    const f = cam.forward();
    if (f.x * dx + f.z * dz < 0) cam.yaw = wrapAngle(cam.yaw + Math.PI);
  }
  {
    const st = player.state;
    aimCamera(Math.sin(st.yaw), Math.cos(st.yaw));
    cam.setFocus(st.x, st.y + CAMERA.focusHeight, st.z, true);
    cam.update(0);
  }

  // Saving.
  const autosaver = new Autosaver({ store, snapshot, bus, win: window });
  function snapshot() {
    const s = player.state;
    return {
      v: SAVE_VERSION, version: VERSION, region: region.id, seed: region.seed, time: worldsim.time,
      player: { x: s.x, y: s.y, z: s.z, yaw: s.yaw, inv: { ...inv }, stats: { ...stats } },
      factions: factions.serialize(), sim: worldsim.serialize(), entities: entities.serialize(), discovered: [...discovered],
    };
  }
  if (!saveBlocked) autosaver.start();
  const requestSave = (why) => { if (!saveBlocked) autosaver.request(why); };

  // ---- quality ------------------------------------------------------------------------------
  function setQuality(id) {
    if (!QUALITY_IDS.includes(id)) return false;
    quality = id;
    const tier = QUALITY[id];
    R.setQuality(tier);
    chunks.setQuality(tier);
    far.setQuality(tier);
    scatter.setQuality(tier);
    landmarks.setQuality(tier);
    try { storage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, quality: id })); } catch { /* settings are optional */ }
    log(`quality ${id}`);
    return true;
  }

  // ---- dialogs and faction actions ------------------------------------------------------------
  let dialogId = null;     // the landmark or structure whose dialog is open
  let dialogSpec = null;
  function openDialog(id) {
    interact.cancel();
    dialogId = id;
    dialogSpec = interact.dialogFor(id);
    hud.showDialog({
      title: dialogSpec.title,
      subtitle: dialogSpec.subtitle,
      body: dialogSpec.body,
      actions: dialogSpec.actions.map((a) => ({ label: a.label, hint: a.hint, enabled: a.enabled, danger: a.danger, onClick: () => runDialogAction(a) })),
    });
  }
  function runDialogAction(a) {
    const r = (a && a.run && a.run()) || {};
    if (r.toast) hud.toast(r.toast, r.tone || 'info');
    if (r.save) {
      const res = saveBlocked ? { ok: false, error: 'this session does not save (it would overwrite a save it cannot read)' } : autosaver.flush('console');
      hud.toast(res.ok ? 'Game saved' : `Not saved: ${res.error}`, res.ok ? 'good' : 'bad');
      saveWarned = res.ok ? null : res.error;
    }
    if (r.openFactions) {
      closeDialog();
      hud.toggleFactions();
      return r;
    }
    if (r.openBuild) {
      closeDialog();
      openBuildMenu();
      return r;
    }
    if (r.startBuild) {
      startPlacement(r.startBuild);
      return r;
    }
    if (r.close) {
      closeDialog();
      requestSave('dialog');
      return r;
    }
    if (r.refresh && dialogId) { openDialog(dialogId); requestSave('dialog'); }
    return r;
  }
  function closeDialog() {
    dialogId = null;
    dialogSpec = null;
    hud.closeDialog();
  }

  // ---- building -------------------------------------------------------------------------------
  /** The build menu: each structure with its cost; picking one starts placement. */
  function openBuildMenu() {
    if (placement.active) placement.cancel();
    interact.cancel();
    const items = build.menu(inv);
    const side = factions.def(factions.ownerOf('player'));
    dialogId = null;
    dialogSpec = {
      build: true,
      title: 'Build',
      subtitle: `Claims and rigs for ${side ? side.short || side.name : 'your colony'}`,
      body: 'Pick a structure, then walk to where it should stand. [E] builds it, [R] turns it, [Esc] or [B] cancels.',
      actions: items.map((m) => ({
        label: `${m.name} · ${m.costText}`, hint: m.affordable ? m.summary : `${m.summary} (you cannot afford it yet)`, enabled: true,
        run: () => ({ startBuild: m.id }),
      })),
    };
    hud.showDialog({
      title: dialogSpec.title, subtitle: dialogSpec.subtitle, body: dialogSpec.body,
      actions: dialogSpec.actions.map((a) => ({ label: a.label, hint: a.hint, enabled: a.enabled, onClick: () => runDialogAction(a) })),
    });
  }
  function startPlacement(kind) {
    closeDialog();
    const r = placement.start(kind);
    if (!r.ok) { hud.toast(r.reason, 'warn'); return r; }
    pendingUse = null;
    interact.cancel();
    if (hud.setBuildMode) hud.setBuildMode(true);
    return r;
  }
  function endPlacement() {
    placement.cancel();
    structureView.clearGhost();
    if (hud.setBuildMode) hud.setBuildMode(false);
  }
  function confirmPlacement() {
    const kind = placement.kind;
    const r = placement.confirm();
    if (!r.ok) { hud.toast(r.reason || 'You cannot build here', 'warn'); return r; }
    endPlacement();
    const def = build.def(kind);
    hud.toast(`${def ? def.name : 'Structure'} built`, 'good');
    avatar.playOnce('interact');
    return r;
  }
  /** B and the touch Build button: open the menu, or cancel placement. */
  function toggleBuild() {
    if (placement.active) { endPlacement(); return; }
    if (hud.isModalOpen()) return;
    openBuildMenu();
  }

  /** Factions the player has met: one of their landmarks is discovered. */
  const metFaction = (id) => region.landmarks.some((l) => l.owner === id && discovered.has(l.id));
  function joinFaction(id) {
    const def = factions.def(id);
    if (!def) return { ok: false, reason: 'Unknown faction' };
    if (!metFaction(id)) return { ok: false, reason: `Find one of the ${def.short || def.name} settlements first` };
    const can = factions.canJoin(id);
    if (!can.ok) return can;
    return factions.join(id) || { ok: true };
  }
  function foundFaction(name) {
    // factions.foundFaction validates the name by code points (an emoji is one character)
    const clean = String(name || '').replace(/\s+/g, ' ').trim();
    if (!clean) return { ok: false, reason: 'Give your faction a name' };
    const can = factions.canFound();
    if (!can.ok) return can;
    const cost = factionsData.player.foundCost || {};
    if (!canAfford(inv, cost)) return { ok: false, reason: `Founding needs ${formatCost(cost, resources)}` };
    // Pay only once the name is accepted.
    const r = factions.foundFaction(clean) || { ok: true };
    if (r.ok) {
      spend(inv, cost);
      bus.emit('inventory', { inv });
    }
    return r;
  }
  const report = (r, okText) => {
    if (r && r.ok === false) hud.toast(r.reason || 'Not possible', 'warn');
    else if (okText) hud.toast(okText, 'good');
    hud.renderFactions();
    if (dialogId) openDialog(dialogId);
    requestSave('faction');
    return r;
  };

  hud.onInteract = () => (placement.active ? confirmPlacement() : pressInteract());
  hud.onBuild = () => toggleBuild();
  hud.onJoin = (id) => report(joinFaction(id), `You joined ${factions.def(id)?.name || id}`);
  hud.onLeave = () => report(factions.leave() || { ok: true }, 'Your colony stands alone again');
  hud.onFound = (name) => report(foundFaction(name), `You founded ${String(name || '').trim()}`);
  hud.onQuality = (id) => setQuality(id);
  hud.onReset = () => resetWorld();
  hud.onMapOpen = () => drawBigMap();
  hud.onMapClose = () => {};

  function resetWorld() {
    const wasBlocked = saveBlocked;
    saveBlocked = true;
    autosaver.stop();
    if (!store.clear()) {
      // a newer build's save that could not be copied stays put; so does this session
      hud.toast('The world could not be reset: the browser refused to change the save. Free some storage and try again.', 'bad');
      saveBlocked = wasBlocked;
      if (!saveBlocked) autosaver.start();
      return false;
    }
    log('world reset');
    location.reload();
    return true;
  }

  // ---- events -------------------------------------------------------------------------------
  let factionsDirty = true;
  bus.on('inventory', () => hud.setInventory(inv));
  // failed autosaves reach the player once per distinct reason
  let saveWarned = null;
  bus.on('save', (e) => {
    if (e.ok) { saveWarned = null; return; }
    if (e.reason === 'console' || e.error === saveWarned) return;
    saveWarned = e.error;
    hud.toast(`Autosave failed: ${e.error}`, 'bad');
  });
  bus.on('rep', () => { factionsDirty = true; });
  const structuresChanged = (why) => {
    allPoints = interactPoints.concat(build.points());
    structureView.refresh();
    requestSave(why);
  };
  bus.on('build', () => structuresChanged('build'));
  bus.on('dismantle', () => structuresChanged('dismantle'));
  bus.on('allegiance', (e) => {
    factionsDirty = true;
    worldsim.refreshSources();
    structureView.setColors();
    lastControlOwner = undefined;
    requestSave('allegiance');
    log(`allegiance ${e.from} -> ${e.to} (${e.kind})`);
  });
  bus.on('sim', (e) => {
    const s = player.state;
    const near = (e.x - s.x) ** 2 + (e.z - s.z) ** 2 < 300 * 300;
    const ours = factions.allegiance !== 'player' && e.factions && e.factions.includes(factions.allegiance);
    if ((near || ours) && e.kind === 'skirmish') hud.toast(e.text, ours ? 'warn' : 'info');
  });

  // ---- interaction ----------------------------------------------------------------------------
  let pendingUse = null; // { id, x, z }: walk there, then use it (tap-to-use on touch screens)
  function pressInteract() {
    if (hud.isModalOpen()) return { type: 'none' };
    const s = player.state;
    interact.scan(s.x, s.z);
    const r = interact.press(s.x, s.z);
    if (r.type === 'harvest' || r.type === 'cache') {
      player.stop();
      if (interact.target) faceTowards(interact.target.x, interact.target.z);
      avatar.playOnce('interact');
    } else if (r.type === 'dialog') {
      player.stop();
      openDialog(r.id || interact.target.landmarkId);
    } else if (r.type === 'collect') {
      player.stop();
      if (interact.target) faceTowards(interact.target.x, interact.target.z);
      avatar.playOnce('interact');
      hud.toast(`Collected ${r.text}`, 'good');
      requestSave('collect');
    }
    return r;
  }
  function faceTowards(x, z) {
    const s = player.state;
    const yaw = Math.atan2(x - s.x, z - s.z);
    player.teleport(s.x, s.z, yaw);
  }

  /** Where a screen point meets the ground: ray-marched against the streamed height field. */
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  function groundPick(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const o = raycaster.ray.origin, d = raycaster.ray.direction;
    const above = (t) => o.y + d.y * t - ground(o.x + d.x * t, o.z + d.z * t);
    if (above(0) < 0) return null;
    let t0 = 0, t = 0.5, step = 0.5;
    while (t < 700) {
      if (above(t) < 0) {
        let a = t0, c = t;
        for (let i = 0; i < 16; i++) { const m = (a + c) / 2; if (above(m) < 0) c = m; else a = m; }
        return { x: o.x + d.x * c, z: o.z + d.z * c };
      }
      t0 = t; step = Math.min(6, step * 1.12); t += step;
    }
    return null;
  }

  function handleTap(tap) {
    const p = groundPick(tap.x, tap.y);
    if (!p) return;
    if (placement.active) { pendingUse = null; player.moveTo(p.x, p.z); return; }  // the ghost follows the player
    // A tap on something usable walks there and uses it; anywhere else just walks.
    let best = null, bestD2 = 9;
    for (const { e, d2 } of entities.queryRadius(p.x, p.z, 3, 'deposit')) if (d2 < bestD2) { best = { id: e.id, x: e.x, z: e.z }; bestD2 = d2; }
    for (const q of allPoints) {
      const d2 = (q.x - p.x) ** 2 + (q.z - p.z) ** 2;
      const reach = Math.max(3, (q.r || 1) + 1);
      if (d2 < reach * reach && d2 < bestD2 + 4) { best = { id: q.kind === 'cache' ? 'cache:' + q.landmarkId : q.id, x: q.x, z: q.z }; bestD2 = d2; }
    }
    pendingUse = best;
    const s = player.state;
    if (best) {
      const dx = s.x - best.x, dz = s.z - best.z, len = Math.hypot(dx, dz) || 1;
      const stand = Math.min(len, INTERACT.range * 0.6);
      player.moveTo(best.x + (dx / len) * stand, best.z + (dz / len) * stand);
    } else {
      player.moveTo(p.x, p.z);
    }
  }

  // ---- HUD helpers ----------------------------------------------------------------------------
  const ownerColor = (owner) => {
    const id = owner ? factions.ownerOf(owner) : null;
    const def = id ? factions.def(id) : null;
    return def ? def.colors.glow || def.colors.secondary : '#9aa3ad';
  };
  function compassMarkers(px, pz) {
    const out = [];
    for (const lm of region.landmarks) {
      if (!discovered.has(lm.id)) continue;
      const dx = lm.x - px, dz = lm.z - pz;
      const dist = Math.hypot(dx, dz);
      if (dist < 6) continue;
      out.push({ id: lm.id, label: lm.name, kind: lm.kind, bearing: bearingDeg(dx, dz), dist, color: ownerColor(lm.owner) });
    }
    for (const e of build.list()) {
      const dx = e.x - px, dz = e.z - pz;
      const dist = Math.hypot(dx, dz);
      if (dist < 6 || dist > 400) continue;
      const def = build.def(e.kind);
      out.push({ id: e.id, label: def ? def.short : 'Structure', kind: 'structure', bearing: bearingDeg(dx, dz), dist, color: ownerColor('player') });
    }
    return out;
  }
  function locationInfo(px, pz) {
    const biome = BIOMES.find((bm) => bm.id === terrain.biomeAt(px, pz));
    let place = null, dist = 0, best = Infinity;
    for (const lm of region.landmarks) {
      if (!discovered.has(lm.id)) continue;
      const d = Math.hypot(lm.x - px, lm.z - pz);
      if (d < best && d < 450) { best = d; place = lm.name; dist = d; }
    }
    return { biome: biome ? biome.name : '', place, dist };
  }
  function drawBigMap() {
    const c = hud.bigMapCanvas && hud.bigMapCanvas();
    if (!c) return;
    const s = player.state;
    const f = cam.forward();
    mapView.drawBigMap(c.getContext('2d'), c.width, c.height, {
      px: s.x, pz: s.z, yawDeg: bearingDeg(f.x, f.z), landmarks: region.landmarks, discovered, showTerritory: true,
    });
  }

  // ---- frame ----------------------------------------------------------------------------------
  let lastControlOwner;
  let hadAxes = false;
  let hudClock = 0, mapClock = 0, compassClock = 0;
  let debugOn = params.has('debug');
  let frames = 0, fps = 0, fpsClock = 0;
  const prevPos = { x: player.state.x, z: player.state.z };

  function update(dt) {
    const modal = hud.isModalOpen();

    // 1. Input.
    const orbit = input.consumeOrbit();
    const zoom = input.consumeZoom();
    const taps = input.consumeTaps();
    if (!modal) {
      if (orbit.dx || orbit.dy) cam.orbit(orbit.dx, orbit.dy);
      if (zoom) cam.zoom(zoom);
    }
    if (input.pressed('Escape')) {
      if (dialogSpec) closeDialog();
      else if (modal && hud.closeAll) hud.closeAll();
      else if (placement.active) endPlacement();
      else interact.cancel();
    }
    if (input.pressed('KeyB')) {
      if (dialogSpec && dialogSpec.build) closeDialog();
      else toggleBuild();
    }
    if (!modal || !dialogSpec) {
      if (input.pressed('KeyM')) { hud.toggleMap(); if (hud.isModalOpen()) drawBigMap(); }
      if (input.pressed('KeyU')) hud.toggleFactions();
    }
    if (input.pressed('F1')) { debugOn = !debugOn; if (!debugOn) hud.setDebug(null); }
    if (!modal && input.pressed('KeyE')) { if (placement.active) confirmPlacement(); else pressInteract(); }
    if (!modal && placement.active && input.pressed('KeyR')) placement.rotate();
    if (!modal) for (const tap of taps) handleTap(tap);
    if (hud.setTouch && input.touch) hud.setTouch(true);
    if (hud.setJoystick && input.joystick) hud.setJoystick(input.joystick);

    // 2. Player: camera-relative intent, or click-to-move.
    const axes = modal ? { x: 0, z: 0 } : input.axes();
    const steerYaw = !modal && input.steering ? Math.atan2(cam.forward().x, cam.forward().z) : undefined;
    if (axes.x || axes.z) {
      const f = cam.forward(), r = cam.right();
      let wx = f.x * axes.z + r.x * axes.x, wz = f.z * axes.z + r.z * axes.x;
      const len = Math.hypot(wx, wz);
      if (len > 1) { wx /= len; wz /= len; }
      player.setIntent({ x: wx, z: wz, run: !input.walk, faceYaw: steerYaw });
      hadAxes = true;
      pendingUse = null;
    } else if (hadAxes || steerYaw !== undefined) {
      player.setIntent({ x: 0, z: 0, run: false, faceYaw: steerYaw });
      hadAxes = false;
    }
    const s = player.update(dt);
    stats.distance += Math.hypot(s.x - prevPos.x, s.z - prevPos.z);
    prevPos.x = s.x; prevPos.z = s.z;

    // 3. Avatar.
    avatar.setPosition(s.x, s.y, s.z);
    avatar.setYaw(s.yaw);
    avatar.setLocomotion(s.speed, dt);
    avatar.update(dt);

    // 4. Camera.
    cam.setFocus(s.x, s.y + CAMERA.focusHeight, s.z);
    cam.update(dt);

    // 5. Streaming.
    chunks.update(s.x, s.z);
    far.update(s.x, s.z);
    scatter.update(s.x, s.z);
    landmarks.update(s.x, s.z);
    depositView.update(s.x, s.z, worldsim.time);
    {
      const f = cam.forward();
      R.followShadow(s.x, s.z, f.x * 10, f.z * 10);
    }

    // 6. Interaction and discovery.
    for (const lm of interact.discover(s.x, s.z, discovered)) {
      stats.discoveries++;
      const owner = lm.owner && lm.owner !== 'player' ? factions.def(lm.owner) : null;
      const rep = owner && owner.diplomacy !== false ? ` · +${REP.discover} standing with ${owner.short || owner.name}` : '';
      hud.toast(`Discovered: ${lm.name}${rep}`, 'good');
      requestSave('discover');
    }
    if (!modal && !placement.active) interact.scan(s.x, s.z);
    if (pendingUse && !modal && !placement.active) {
      const t = interact.target;
      if (t && t.id === pendingUse.id && !interact.action) { pendingUse = null; pressInteract(); }
      else if (!s.target && !s.moving) pendingUse = null; // arrived (or gave up) and nothing usable here
    }
    const res = interact.update(dt, s.x, s.z);
    if (res) {
      if (res.type === 'harvested') {
        stats.harvested += res.amount;
        const name = resources.find((r) => r.id === res.resource)?.name || res.resource;
        hud.toast(res.amount > 0 ? `+${res.amount} ${name}${res.left < 1 ? ' · deposit exhausted' : ''}` : `${name} deposit exhausted`, res.amount > 0 ? 'good' : 'warn');
        if (interact.target) depositView.refresh(interact.target.id);
        if (interact.action) avatar.playOnce('interact');
        requestSave('harvest');
      } else if (res.type === 'looted') {
        hud.toast(`Recovered ${res.text || 'supplies'}`, 'good');
        requestSave('loot');
      }
    }
    if (placement.active) {
      // the ghost stands in front of the player; E builds it there
      const spot = placement.update(s.x, s.z, s.yaw);
      if (spot) structureView.setGhost(placement.kind, spot.x, spot.z, spot.rot, spot.ok);
      const pp = placement.prompt();
      const keys = input.touch ? '' : (pp.ok ? '[E] ' : '');
      hud.setPrompt(`${keys}${pp.text}${input.touch ? '' : ' · [R] turn · [Esc] cancel'}`);
    } else {
      const p = interact.prompt();
      if (p) {
        const key = p.key && !input.touch ? `[${p.key}] ` : '';
        hud.setPrompt(key + p.text, p.progress);
      } else hud.setPrompt(null);
    }

    // 7. World simulation and the player's structures.
    worldsim.tick(dt);
    build.update(dt);
    structureView.update(dt);

    // 8. HUD.
    hudClock += dt; mapClock += dt; compassClock += dt;
    if (hudClock >= 0.25) {
      hudClock = 0;
      const control = territory.controlAt(s.x, s.z);
      hud.setTerritory(control);
      hud.setLocation(locationInfo(s.x, s.z));
      const owner = control.owner;
      if (owner !== lastControlOwner) {
        if (lastControlOwner !== undefined && owner && owner !== factions.allegiance && factions.isHostile('player', owner)) {
          const def = factions.def(owner);
          hud.toast(`Entering ${def ? def.name : owner} territory: they are hostile to you`, 'bad');
        }
        lastControlOwner = owner;
      }
      if (factionsDirty) { factionsDirty = false; hud.renderFactions(); }
    }
    if (compassClock >= 0.1) {
      compassClock = 0;
      const f = cam.forward();
      hud.setCompass(bearingDeg(f.x, f.z), compassMarkers(s.x, s.z));
    }
    if (mapClock >= 0.1) {
      mapClock = 0;
      const f = cam.forward();
      hud.drawMinimap((ctx) => mapView.drawMinimap(ctx, {
        px: s.x, pz: s.z, yawDeg: bearingDeg(f.x, f.z), radius: 150, landmarks: region.landmarks, discovered, markers: [],
      }));
    }
  }

  function render() {
    R.render();
  }

  function updateDebug(dt) {
    frames++; fpsClock += dt;
    if (fpsClock >= 0.5) { fps = frames / fpsClock; frames = 0; fpsClock = 0; }
    if (!debugOn) return;
    const s = player.state;
    const rs = R.stats(), cs = chunks.stats();
    hud.setDebug(`${fps.toFixed(0)} fps · ${quality} · calls ${rs.calls} · tris ${(rs.triangles / 1000).toFixed(0)}k\n`
      + `chunks ${cs.loaded} (+${cs.queued}) · pos ${s.x.toFixed(1)}, ${s.y.toFixed(1)}, ${s.z.toFixed(1)} · chunk ${Math.floor(s.x / CHUNK)},${Math.floor(s.z / CHUNK)}\n`
      + `${terrain.biomeAt(s.x, s.z)} · game time ${Math.round(worldsim.time)} s · ${s.speed.toFixed(2)} m/s`);
  }

  let last = performance.now();
  let needsRender = true;
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
    last = now;
    if (PAUSED) {
      if (needsRender) { needsRender = false; render(); }
      input.endFrame();
      return;
    }
    update(dt);
    updateDebug(dt);
    render();
    input.endFrame();
  }
  window.addEventListener('resize', () => { R.resize(); needsRender = true; });

  // ---- test hooks -----------------------------------------------------------------------------
  function state() {
    const s = player.state;
    const control = territory.controlAt(s.x, s.z);
    const rep = {};
    for (const id of factions.ids) if (id !== 'player') rep[id] = factions.rep(id);
    const p = interact.prompt();
    return {
      version: VERSION, quality, paused: PAUSED,
      x: s.x, y: s.y, z: s.z, yaw: s.yaw, speed: s.speed, moving: s.moving, running: s.running, wading: s.wading,
      chunk: [Math.floor(s.x / CHUNK), Math.floor(s.z / CHUNK)], biome: terrain.biomeAt(s.x, s.z),
      territory: { owner: control.owner, contested: control.contested, rival: control.rival, zone: control.zone ? control.zone.id : null },
      inv: { ...inv }, stats: { ...stats }, allegiance: factions.allegiance, player: { ...factions.player }, rep,
      discovered: [...discovered], time: worldsim.time,
      prompt: p ? p.text : null, target: interact.target ? { kind: interact.target.kind, id: interact.target.id } : null,
      action: interact.action ? { kind: interact.action.kind, t: interact.action.t, dur: interact.action.dur } : null,
      dialog: dialogSpec ? { title: dialogSpec.title, actions: dialogSpec.actions.map((a) => ({ label: a.label, enabled: a.enabled })) } : null,
      modal: hud.isModalOpen(), avatarFallback: !!avatar.fallback, saveBlocked,
      placing: placement.active ? { kind: placement.kind, rot: placement.rot, spot: placement.spot ? { x: placement.spot.x, z: placement.spot.z, ok: placement.spot.ok, reason: placement.spot.reason } : null } : null,
      structures: build.list().map((e) => ({ id: e.id, kind: e.kind, x: e.x, z: e.z, stock: build.stockOf(e.id) })),
      camera: { yaw: cam.yaw, pitch: cam.pitch, dist: cam.dist, x: camera.position.x, y: camera.position.y, z: camera.position.z },
    };
  }
  function teleport(x, z, yaw) {
    const s = player.state;
    player.teleport(x, z, yaw ?? s.yaw);
    chunks.prebuild(x, z);
    scatter.update(x, z);
    const out = collision.resolveCircle(x, z, PLAYER.radius);
    player.teleport(out.x, out.z, yaw ?? s.yaw);
    prevPos.x = out.x; prevPos.z = out.z;
    const st = player.update(0);
    cam.setFocus(st.x, st.y + CAMERA.focusHeight, st.z, true);
    cam.update(0);
    needsRender = true;
    return state();
  }

  Object.assign(LLW, {
    state,
    step(dt = 1 / 60, n = 1) {
      for (let i = 0; i < n; i++) { update(dt); input.endFrame(); }
      render();
      return state();
    },
    render() { render(); return true; },
    teleport,
    setIntent({ x = 0, z = 0, run = true } = {}) { player.setIntent({ x, z, run }); hadAxes = false; return true; },
    moveTo(x, z) { player.moveTo(x, z); return true; },
    stop() { player.stop(); return true; },
    interact() {
      const r = pressInteract();
      return { type: r.type, dialog: dialogSpec ? { title: dialogSpec.title, actions: dialogSpec.actions.map((a) => a.label) } : null };
    },
    dialogAction(i) {
      if (!dialogSpec || !dialogSpec.actions[i]) return null;
      const a = dialogSpec.actions[i];
      if (!a.enabled) return { refused: true, hint: a.hint };
      return runDialogAction(a);
    },
    closeDialog() { closeDialog(); return true; },
    setQuality,
    save() { return saveBlocked ? { ok: false, error: 'saving is blocked' } : store.save(snapshot()); },
    reset: resetWorld,
    simSteps(n = 1) { for (let i = 0; i < n; i++) worldsim.step(); return worldsim.log.slice(-5); },
    discover(id) {
      const lm = region.landmarkById.get(id);
      if (!lm) return false;
      const found = interact.discover(lm.x, lm.z, discovered);
      return found.length > 0 || discovered.has(id);
    },
    give(items) { for (const [k, v] of Object.entries(items || {})) if (k in inv) inv[k] += v; bus.emit('inventory', { inv }); return { ...inv }; },
    faction: {
      join: (id) => report(joinFaction(id)),
      leave: () => report(factions.leave() || { ok: true }),
      found: (name) => report(foundFaction(name)),
      adjust: (id, d) => factions.adjustRep(id, d, 'test'),
      list: () => factions.list().map((f) => ({ id: f.id, rep: factions.rep(f.id), tier: factions.tier(f.id).id })),
    },
    camera(yawDeg, pitchDeg, dist) {
      if (yawDeg != null) aimCamera(Math.sin(yawDeg * DEG), -Math.cos(yawDeg * DEG));
      if (pitchDeg != null) cam.pitch = pitchDeg * DEG;
      if (dist != null) cam.dist = dist;
      const s = player.state;
      cam.setFocus(s.x, s.y + CAMERA.focusHeight, s.z, true);
      cam.update(0);
      needsRender = true;
      return state().camera;
    },
    groundAt: (x, z) => ground(x, z),
    points: () => allPoints.map((q) => ({ ...q })),
    build: {
      menu: () => build.menu(inv),
      check: (kind, x, z) => { const c = build.check(kind, x, z); return { ok: c.ok, reason: c.reason || null, x: c.x, z: c.z, depositId: c.depositId || null }; },
      place: (kind, x, z, rot = 0) => { const r = build.place(kind, x, z, rot); return r.ok ? { ok: true, id: r.entity.id, x: r.entity.x, z: r.entity.z } : { ok: false, reason: r.reason }; },
      list: () => build.list().map((e) => ({ id: e.id, kind: e.kind, x: e.x, z: e.z, rot: e.rot, stock: build.stockOf(e.id), depositId: e.depositId || null })),
      collect: (id) => build.collect(id),
      dismantle: (id) => build.dismantle(id),
      openMenu: () => { openBuildMenu(); return state().dialog; },
      start: (kind) => startPlacement(kind),
      confirm: () => { const r = confirmPlacement(); return r.ok ? { ok: true, id: r.entity.id } : { ok: false, reason: r.reason }; },
      rotate: () => { placement.rotate(); return placement.rot; },
      cancel: () => { endPlacement(); return true; },
      view: () => structureView.stats(),
    },
    deposits: (x, z, r = 60) => entities.queryRadius(x, z, r, 'deposit').map(({ e, d2 }) => ({ id: e.id, resource: e.resource, x: e.x, z: e.z, d: Math.sqrt(d2) })),
    pick: (clientX, clientY) => groundPick(clientX, clientY),
    tap: (clientX, clientY) => { handleTap({ x: clientX, y: clientY }); return true; },
    stats() {
      return {
        fps, renderer: R.stats(), chunks: chunks.stats(), scatter: scatter.stats(), landmarks: landmarks.stats(),
        assets: assets.stats(), entities: entities.count, colliders: collision.count,
      };
    },
    hud, factions, worldsim, territory, entities, terrain, region,
  });

  // ---- go -------------------------------------------------------------------------------------
  hud.setInventory(inv);
  if (input.touch && hud.setTouch) hud.setTouch(true);
  hud.setLoading(0.9, 'Lighting the beacons…');
  landmarks.update(player.state.x, player.state.z);
  depositView.update(player.state.x, player.state.z, worldsim.time);
  update(0);
  render();
  hud.hideLoading();
  const welcome = loaded.state ? 'Welcome back to the Frontier' : 'The Frontier: find the other factions, gather resources, choose a side';
  hud.toast(welcome, 'info');
  if (!loaded.state) hud.toast(input.touch ? 'Tap the Build button to raise claim beacons and extractor rigs' : 'Press B to build claim beacons and extractor rigs', 'info');
  for (const n of bootNotes) hud.toast(n.text, n.tone);
  LLW.ready = true;
  log(`ready v${VERSION} · ${quality} · ${entities.count} entities · save ${loaded.status}${PAUSED ? ' · paused' : ''}`);
  requestAnimationFrame((t) => { last = t; frame(t); });
}

boot().catch(bootError);
