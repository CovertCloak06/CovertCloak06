# Last Light: technical architecture (world build)

Status: foundation in progress (world build v0.1.0, December 2026).
Owner of this document: Claude (technical architecture, programming, implementation, optimization, testing).
Creative direction, world and faction design, concept art and asset production: ChatGPT (see `COLLABORATION.md`).

Last Light is becoming a persistent open-world dark sci-fi survival RPG: colony construction, faction allegiance, squad command, territorial warfare, exploration, vehicles, resource management and, later, planetary travel. This document fixes the engine choice, the module layout, the conventions, and the exact contracts between modules. Change a contract here first, then in code.

## 1. Engine decision: keep three.js (WebGL, in the browser)

Decision: **retain three.js, pinned at 0.170.0**, as already recorded in `CLAUDE.md`. Re-checked against the expanded requirements on 2026-12-16:

| Requirement | How the choice meets it |
|---|---|
| PC and Android | Runs in any WebGL2 browser on both. Quality tiers (`QUALITY` in `src/core/config.js`) scale view distance, terrain LOD, shadows and pixel ratio; touch controls ship with the first slice. A store app later wraps the same build (Capacitor for Android; Tauri or Electron for a PC download) without a rewrite. |
| Chunk streaming, procedural terrain | Terrain is generated in plain JavaScript from a seed; chunk meshes are built inside a per-frame time budget. The generator is pure, so it can move to a Web Worker when the world grows. |
| GLB models with PBR materials | glTF 2.0 is three.js's native format (`GLTFLoader`, `MeshStandardMaterial`), which matches the asset contract in `COLLABORATION.md`. |
| Persistent world | Saves are JSON in `localStorage` (versioned, migrated); a server or cloud save can replace the storage adapter later. |
| Testability by an AI developer | No editor GUI is needed: everything is code and data, runs headless in Chromium (Playwright with SwiftShader) and the pure modules run under Node's test runner. |
| Existing work | The 3D prototype's characters, clip mapping, buildings, asset pipeline (Meshy, Blender scripts) and the artifact packaging carry over unchanged. |

Rejected: Godot 4 (a rewrite, and its web export is single-threaded with larger downloads; no headless editor here), Unity and Unreal (editor-centric, licensing, impossible to drive or test from this environment), Babylon.js (no gain over three.js for a rewrite cost). Libraries are added only when a task needs them: Rapier (vehicle physics), recast-navigation (navmesh for squads), three-mesh-bvh (raycasts against large meshes).

## 2. Builds in this repository

| Path | What it is |
|---|---|
| `site/last-light/world/` | **The open-world build (main line).** ES modules, three.js through an import map, no build step. |
| `site/last-light/3d/` | The 3D colony-defence prototype (v0.7.0): units, melee and ranged combat, the tank, the Conqueror boss. Its systems move into the world build as the gameplay loop grows. Its `assets/` folder (characters, buildings, the tank; `manifest.json`) is shared with the world build. |
| `site/last-light/index.html` | The original DOM build (save key `lastLightSave_v2`); untouched. |

Serve `site/` over HTTP (`python3 -m http.server --directory site`) and open `/last-light/world/`.

## 3. Conventions

- Units: metres, seconds, radians (names ending in `Deg` are degrees).
- Axes: +Y up, **north = -Z**, east = +X. Yaw is rotation about +Y; forward = `(sin yaw, 0, cos yaw)`, so yaw 0 faces south and yaw PI faces north. Compass bearing of a direction (dx, dz): `atan2(dx, -dz)` in degrees, 0 = north, 90 = east.
- The Frontier spans x, z in [-512, 512] (from the region file's `bounds`). Chunks are 64 m squares: chunk `(cx, cz)` covers `[cx*64, cx*64+64) x [cz*64, cz*64+64)`, `cx = Math.floor(x / 64)`, key `"cx,cz"`.
- Determinism: all generation derives from the region seed and stable keys through `core/rng.js` hashes. Never use `Math.random()` for anything that affects the world or a save (cosmetic effects only).
- Purity: `src/core`, `src/world`, `src/sim`, `src/save` and `src/game` import neither three.js nor the DOM. They run in Node for tests. Data (JSON) is passed in as objects; pure modules never fetch.
- Colours: data files use sRGB `#rrggbb`. Vertex colours and anything fed to shaders are **linear** (convert with `srgbToLinear` in `core/math.js`).
- Logging: `console.info('[LLW] ...')` for notable events, `console.warn` for fallbacks (a missing asset), `console.error` only for real faults. The headless tests fail on console errors.
- Ids: data ids are stable save keys. Never rename an id that has shipped; add a migration if one must change.

## 4. Module map

```
site/last-light/world/
  index.html              DOM skeleton (canvas, loading screen, HUD containers), CSS, import map
  src/main.js             boot, frame loop, wiring, window.__LLW test hooks
  src/core/               config.js, rng.js, noise.js, math.js, events.js
  src/world/              biomes.js, terrain.js, region.js, scatter.js, collision.js, prefabs.js   (pure)
  src/sim/                factions.js, territory.js, worldsim.js, entities.js, economy.js          (pure)
  src/save/               store.js                                                                (pure)
  src/game/               player.js, interact.js, build.js, placement.js                          (pure)
  src/render/             renderer.js, terrainview.js, scatterview.js, assets.js, placeholders.js,
                          landmarkview.js, structureview.js, character.js, camera.js              (three.js)
  src/ui/                 input.js, hud.js, mapview.js                                            (DOM)
  data/                   factions.json, resources.json, regions/frontier.json, prefabs.json, assets.json,
                          structures.json
tests/world/              node --test unit tests for the pure modules
```

## 5. Boot and frame loop

Boot (`main.js`): read settings, pick the quality tier -> create renderer and scene -> fetch the data files -> `prepareRegion` -> `createTerrain` -> collision world -> entities (authored deposits, procedural deposits for every chunk in bounds, caches) -> factions -> territory -> world sim -> load the save (or start new) and apply it -> catch up offline time -> build system (`init`, then `produce` for the time away) -> asset registry -> landmark colliders -> player character -> prebuild the chunks around the player -> HUD, input, camera -> hide the loading screen.

Each frame (`dt` clamped to 0.1 s; `?paused` stops the clock and `__LLW.step(dt)` advances it):
1. Input: read axes, drags, zoom, taps and key presses (ignored while a modal is open).
2. Player controller: intent from input (camera-relative) or click-to-move, then slope limit, collision, bounds, ground height.
3. Avatar: position, facing, locomotion animation.
4. Camera: follow, orbit, zoom, terrain collision.
5. Streaming: chunks (time budget), scatter, landmarks, deposits.
6. Interaction: nearest interactable, prompt, E, harvest progress; discovery checks.
7. World sim: accumulate game time, run steps, territory sources; extractor production; structure animation. While placing a structure, step 6 is replaced by the placement ghost and its prompt.
8. HUD: location, territory chip (4 times a second), compass, minimap (10 times a second), prompt.
9. Render. Autosave every 30 s, on page hide, and soon after important events.

## 6. Module contracts

Signatures are JavaScript; `?` marks an optional argument. Every class takes one options object.

### core/config.js (written)
`VERSION`, `CHUNK`, `SAVE_KEY`, `SETTINGS_KEY`, `SAVE_VERSION`, `AUTOSAVE_SEC`, `RESOURCE_IDS`, `BIOME_IDS`, `DEFAULT_PATHS`, `QUALITY` (tiers), `QUALITY_IDS`, `detectQuality(env)`, `PLAYER`, `CAMERA`, `INTERACT`, `SIM`, `REP`. Read the file for values and comments.

### core/rng.js
- `hash32(a, b?, c?, d?) -> uint32`: integer hash of up to four integers (inputs truncated with `| 0`); well mixed (murmur3 finalizer style).
- `hashStr(s) -> uint32`: FNV-1a.
- `rand01(seed, a, b?, c?) -> [0, 1)`.
- `class Rng(seed)`: mulberry32. `next() -> [0,1)`, `int(lo, hi)` inclusive, `range(lo, hi)`, `pick(array)`, `chance(p) -> boolean`, `state` getter/setter (uint32) so saves can restore it.

### core/noise.js
- `makeNoise2D(seed) -> noise(x, y)`: seeded 2D simplex noise in [-1, 1], at most about 0.1 microseconds a call in V8.
- `fbm(noise, x, y, octaves = 5, lacunarity = 2, gain = 0.5) -> [-1, 1]` (normalized by the amplitude sum).
- `ridged(noise, x, y, octaves = 5, lacunarity = 2, gain = 0.5) -> [0, 1]` (ridged multifractal: sharp crests at 1).

### core/math.js
`clamp(v, a, b)`, `lerp(a, b, t)`, `invLerp(a, b, v)`, `smoothstep(e0, e1, x)`, `saturate(v)`, `TAU`, `DEG`, `wrapAngle(a) -> (-PI, PI]`, `angleLerp(a, b, t)` (shortest way), `dist2(ax, az, bx, bz)` (squared), `bearingDeg(dx, dz)` (0 = north, clockwise), `yawTo(dx, dz)` (= `atan2(dx, dz)`), `srgbToLinear(c)` (one channel 0..1), `hexToRgb(hex) -> [r, g, b] 0..1 sRGB`, `hexToLinear(hex) -> [r, g, b] linear`, `distToSegment2(px, pz, ax, az, bx, bz) -> {d2, t}`.

### core/events.js
`class EventBus`: `on(type, fn) -> off()`, `off(type, fn)`, `once(type, fn)`, `emit(type, payload)`. A throwing listener is logged with `console.error` and does not stop the others. Event types are listed in section 9.

### world/biomes.js
`BIOMES`: one entry per id in `BIOME_IDS`, in that order: `{ id, index, name, colors: { low, high, slope, accent } (sRGB hex), linear: { low, high, slope, accent } ([r, g, b] linear, precomputed), scatter: [rule], deposit: { resource, chance } }`. Terrain shape parameters for each biome live in `terrain.js`.

Scatter rule: `{ type, density, slope: [minDeg, maxDeg], scale: [min, max], solid, radius, tilt, decor }`. `density` = placements per 1000 m² before rejection; `solid` placements collide (collider radius = `radius * scale`) and are placed on every quality tier; `decor` placements never collide and are thinned by the tier's `decorDensity`; `tilt` = largest random lean in radians. Scatter types (the visuals live in `render/scatterview.js`): `rock_small`, `rock_large`, `dune_rock`, `boulder_obsidian`, `shard_obsidian`, `crystal_cluster`, `crystal_spire`, `dead_spire`, `bone_arch`, `blight_pod`, `debris_plate`, `ash_weed`.

The five biomes: **Ash Flats** (grey-brown ash plains, gentle swells; the default), **Rust Dunes** (orange-red wind-shaped dunes), **Obsidian Ridges** (black glassy ridges up to about 40 m, cliffs and passes), **Crystal Fields** (pale rolling ground with cyan crystal outcrops), **Blight Marsh** (dark green-brown lowland with sludge pools below the liquid level).

### world/region.js
- `validateRegion(json) -> { ok, errors: string[] }`: checks required fields, known biome ids and stamp types, landmark ids unique, positions inside bounds.
- `prepareRegion(json) -> Region`: fills defaults and builds indexes. `Region = { id, name, seed, bounds, edge, liquid, spawn, atmosphere, defaultBiome, biomeZones, stamps, roads, landmarks, landmarkById: Map, deposits, contested, index }`. Each landmark with a `pad` contributes a `flatten` stamp (after the explicit stamps). `index.query(x, z) -> shapes[]` returns the stamps, pads and road segments whose bounding box (including falloff and shoulders) contains the point, from a 32 m grid, so terrain sampling touches only nearby shapes.

### world/terrain.js
`createTerrain({ seed, region }) -> Terrain`:
- `heightAt(x, z) -> number`: final height (biomes blended, stamps in array order, landmark pads, roads, edge cliffs). Budget: 3 microseconds a call on average (Node benchmark in the tests).
- `baseHeightAt(x, z)`: blended biome height before stamps.
- `biomeWeights(x, z, out?) -> Float32Array(5)`: weights in `BIOME_IDS` order summing to 1 (zones blended with domain-warped noise; `defaultBiome` fills the rest).
- `biomeAt(x, z) -> biome id` (largest weight).
- `colorAt(x, z, h, slopeDeg, out?) -> [r, g, b]` **linear**: biome colours blended by weight, darker and toward the biome's slope colour on steep ground, high/low by height, small noise variation, packed-ash tint on roads, a dark wet tint just above the liquid level.
- `normalAt(x, z, out?) -> [nx, ny, nz]` (central differences, 0.5 m) and `slopeAt(x, z) -> degrees`.
- `roadAt(x, z) -> 0..1` (1 on a road), `isClear(x, z) -> boolean` (false on roads, inside landmark pads and stamps marked for clearing; scatter and procedural deposits avoid those), `inBounds(x, z, margin = 0)`.
- `seed`, `bounds`, `liquidLevel` (number or null), `region`.

Stamp types (region `stamps[]`, applied in order; all blend smoothly):
- `flatten { x, z, r, falloff, h? }`: height becomes `h` (default: the height at the centre before this stamp) inside `r`, blending out over `falloff`.
- `plateau { x, z, r, height, falloff }`: raises the ground by `height` inside `r`, blending over `falloff`.
- `crater { x, z, r, depth, rim }`: a bowl `depth` deep with a raised rim `rim` high just outside `r`.
- `trench { points, width, depth }`: carves a channel along a polyline (fading in from the first point).
Roads (`roads[]`: `{ id, width, points }`): the surface follows the stamped height smoothed along the road (average of samples at 0, ±8 and ±16 m along the segment), fully inside `width / 2` and blending out over a 5 m shoulder. Edge: beyond `bounds` minus `edge.margin`, the ground rises by up to `edge.height` over `edge.falloff` metres with rough noise, an unwalkable wall.

### world/scatter.js
- `scatterChunk(terrain, cx, cz, seed) -> Placement[]`: deterministic and quality-independent. `Placement = { id: "cx,cz:i", type, x, y, z, rotY, scale, tiltX, tiltZ, solid, r, decor, keep }` where `r` is the collider radius (0 when not solid) and `keep` in [0, 1) thins decor (`draw if keep < decorDensity`). Jittered-grid candidates per rule, accepted with probability equal to the rule's biome weight there, within the slope range, not under liquid, and where `terrain.isClear`.
- `depositsForChunk(terrain, cx, cz, seed) -> DepositSpawn[]`: 0 or 1 small procedural deposits per chunk inside bounds, by biome (`biome.deposit`): `{ id: "dep:cx:cz", name, resource, x, z, amount, regen }` (amount 80..150, regen 3..5 a minute), on clear, gently sloped, dry ground.

### world/collision.js
`class CollisionWorld({ cellSize = 8 })` (2D, the XZ plane):
- `addCircle(x, z, r, tag?) -> id`, `addBox(x, z, hw, hd, rot, tag?) -> id` (oriented box: half extents along its local x and z, rotated by yaw `rot`), `remove(id)`.
- `addGroup(colliders) -> groupId` and `removeGroup(groupId)`: colliders are `{ kind: 'circle', x, z, r }` or `{ kind: 'box', x, z, hw, hd, rot }`, plus an optional `tag`.
- `queryCircle(x, z, r, out = []) -> colliders`.
- `resolveCircle(x, z, r, out = {}) -> { x, z, hit, nx, nz }`: pushes a circle out of everything it overlaps (up to 3 passes); `nx, nz` = the last push direction.
- `count`.

### world/prefabs.js
`expandPrefab(prefab, landmark, slots, seed) -> { parts, colliders, interact, lights }`, world space:
- `parts: [{ slot, x, z, y, rot, scale, owner }]` (`y` is an offset above the ground, usually 0; `owner` = the landmark's owner).
- `colliders`: from each part's slot (`collider` and `spec.footprint` in assets.json), scaled and rotated.
- `interact: [{ id: "<landmarkId>:<kind>:<i>", landmarkId, kind, x, z, r, label }]`.
- `lights: [{ x, z, y, color, intensity, range }]`.
Prefab local frame: origin at the landmark position, the main entrance toward local +Z; the landmark's `rot` turns it. Parts stay within the landmark's `pad.r - 2` (or the prefab `radius` when the landmark has no pad).

### sim/entities.js
`class EntityStore({ chunkSize = 64 })`. Entity: `{ id, type, x, z, y?, rot?, ...static fields, persist: {} }`; `cx`, `cz` are maintained by the store.
- `add(e)`, `get(id)`, `has(id)`, `remove(id)`, `move(id, x, z)`, `all(type?) -> array`, `inChunk(cx, cz, type?)`, `queryRadius(x, z, r, type?) -> [{ e, d2 }]` (nearest first), `nearest(x, z, r, filter?) -> e | null`, `count`.
- `setPersist(id, patch)`: merges into `e.persist` and marks the entity dirty (saved).
- `serialize() -> { deltas: { id: persist }, spawned: [records] }` (`spawned` = entities added at run time with `e.spawned = true`, saved whole). `apply(saved)` overlays deltas onto existing ids and re-adds spawned records; unknown ids are kept in a pending map so a later `add` with that id picks them up.
Entity types now: `deposit { resource, name, max, regen, persist: { amount, t } }`, `cache { landmarkId, loot, persist: { looted } }`.

### sim/economy.js
- `depositAmount(e, now) -> number` (regenerates `regen` units per game minute up to `max`, from `persist.amount` at `persist.t`).
- `harvestDeposit(e, now, want) -> { taken, persist }` (pure; the caller applies `persist` with `setPersist`).
- `emptyInventory() -> { ferrite: 0, crystal: 0, salvage: 0, biomass: 0 }`, `canAfford(inv, cost)`, `spend(inv, cost) -> inv`, `addItems(inv, items) -> inv`, `formatCost(cost, resources) -> "20 Salvage, 5 Crystal"`.
- `tradeAllowed(tier) -> boolean` (not when hostile), `donationFor(faction, inv) -> { cost, rep } | null` (20 of the faction's `wants`, worth `REP.donate`).

### sim/factions.js
`TIERS` = hostile (-100..-50), unfriendly (-49..-15), neutral (-14..14), friendly (15..49), allied (50..100), each `{ id, label, min, max }`; `tierOf(rep)`.
`class FactionSystem({ data (factions.json), bus? })`:
- `ids` (the six, then `'player'`), `def(id)` (`'player'` returns the runtime name and colours), `list()` (defs in display order), `isPlayer(id)`.
- `rep(id)`, `tier(id)`, `relation(a, b)` (faction to faction, symmetric; 100 for a == b; with `'player'` it is the reputation, and 100 for the player's own allegiance), `isHostile(a, b)` (relation <= -50).
- `adjustRep(id, delta, reason, { propagate = true }?) -> number`: clamps to -100..100; locked when `diplomacy` is false; propagates `applied * relation(id, f) / 100 * REP.propagate` (applied = the change actually made after clamping; rounded, when at least 1) to the other diplomatic factions; emits `rep` for each change.
- `setRelation(a, b, v)`, `adjustRelation(a, b, d)`, `baseRelation(a, b)`.
- `allegiance` (`'player'` or a faction id). `canJoin(id) -> { ok, reason }` (recruits, at least friendly, not already a member). `join(id)` (leaving a faction you belong to counts as defecting from it), `leave()` (defect to independence), `canFound() -> { ok, reason }` (independent and not founded), `foundFaction(name, color?)`. Effects: join +`REP.joinBonus` with it and -`REP.enemyJoinPenalty` with factions hostile to it; defect -`REP.defectPenalty` with the old faction and -`REP.defectAllyPenalty` with its allies. Each emits `allegiance { from, to, kind: 'join' | 'defect' | 'found' }`.
- `ownerOf(owner) -> id | null`: maps a landmark owner to the faction that holds its territory (`'player'` -> the allegiance, so a colony of a player who joined the Vanguard counts as Vanguard ground).
- `player -> { name, short, colors, founded }`. `serialize()` / `apply(saved)`.

### sim/territory.js
`class TerritorySystem({ factions, region })`:
- `setSources([{ id, owner, x, z, radius, strength }])` (owner raw, resolved with `factions.ownerOf`), `version` (increments on change).
- `influenceAt(x, z) -> { [factionId]: influence }`: each source adds `strength * falloff(d / radius)`, falloff 1 inside half the radius and smoothstep to 0 at the radius.
- `controlAt(x, z) -> { owner, strength, contested, rival, rivalStrength, zone }`: owner = the strongest faction with influence >= 0.15 (else null); contested when the runner-up has >= 0.6 of the top and >= 0.15, or when the point is inside a region `contested` zone (then owner and rival come from the zone's factions when present); `zone` = that zone's `{ id, name }` or null.
- `sampleGrid(n) -> { n, ids, owner: Uint8Array (index into ids, 255 = none), strength: Float32Array, contested: Uint8Array }` over the region bounds (row-major, z rows, north first) for the map overlay.

### sim/worldsim.js
`class WorldSim({ region, factions, territory, bus?, seed })`, background simulation of every settlement, near or far:
- `settlements: [{ id, name, kind, owner, x, z, baseRadius, strength, capacity, stock: {}, production: {}, status, grows }]` from landmarks with a `settlement` block.
- `tick(dt) -> events[]`: accumulates game time and runs `step()` every `SIM.step` game seconds. `time` = game seconds.
- `step()`: production into stock (units per game minute), strength recovering toward capacity, nests growing (capacity up to 1.4), skirmishes between settlements of mutually hostile factions whose radii overlap (chance from the overlap; winner by strength and the sim's seeded `Rng`; the loser loses 0.05..0.12 strength, the winner gains 0.02), relations drifting back toward their base, statuses (`stable`, `thriving`, `raided`, `besieged`), territory sources updated (radius = `baseRadius * (0.6 + 0.4 * strength)`). The player's colony takes part in production only (no raids on it until the combat loop).
- `setExtraSources(list)` (territory sources that are not settlements, such as the player's claim beacons; no skirmishes), `refreshSources()` (after an allegiance change), `catchUp(seconds)` (offline progress, capped at `SIM.catchUpMax`, in `SIM.catchUpStep` steps), `log` (last 30 events), `serialize()` / `apply(saved)` (includes the Rng state).
- Event: `{ t, kind: 'skirmish' | 'repelled' | 'growth' | 'recovered', text, factions: [a, b], landmarkId, x, z }`, also emitted on the bus as `sim`.

### save/store.js
- `class SaveStore({ storage, key = SAVE_KEY, now = Date.now })`: `load() -> { state | null, status: 'new' | 'loaded' | 'migrated' | 'corrupt', error? }` (a corrupt save is copied to `<key>_corrupt` and a new game starts), `save(state) -> { ok, bytes, error? }` (stamps `v` and `savedAt`; a quota error returns ok false), `clear()`, `hasSave()`.
- `MIGRATIONS = { [fromVersion]: (state) => state }`, `migrate(raw) -> state` (applies them in order; a save from a newer version is refused, not overwritten), `validateSave(state) -> { ok, errors }`.
- `class Autosaver({ store, snapshot: () => state, interval = AUTOSAVE_SEC, win?, bus? })`: `start()` (timer plus `visibilitychange` to hidden and `pagehide`), `request(reason)` (debounced 2 s), `flush(reason)`, `stop()`, `lastSave`.

### game/player.js
`class PlayerController({ ground: (x, z) => h, slopeAt?, collision, bounds, liquidLevel, config = PLAYER })`, pure:
- `state = { x, y, z, yaw, vx, vz, speed, moving, running, wading, target }`.
- `setIntent({ x, z, run, faceYaw? })`: x, z in -1..1 are already in world space (the caller turns camera-relative input into world directions); any intent cancels click-to-move. `moveTo(x, z)`, `stop()`, `teleport(x, z, yaw?)`.
- `update(dt) -> state`: accelerates toward the wanted velocity, turns toward the move direction (or `faceYaw`), refuses to climb ground steeper than `maxSlopeDeg` (it can always walk down), resolves collisions, clamps to bounds minus `edgeMargin`, sets `y = ground(x, z)`, slows in liquid deeper than `wadeDepth`.

### game/interact.js
Integration glue (written by the integrator): nearest interactable (deposits within `INTERACT.range`, prefab interact points, the player's structures), prompts, harvesting, settlement dialogs (donate, trade, join, defect), the colony console (found a faction, open the build menu), structure dialogs (collect, dismantle), caches, discovery. With `build` set it skips deposits that carry an extractor, and `press` on an extractor with stock collects at once (`{ type: 'collect', resource, amount, text }`); otherwise structures open their dialog (`{ type: 'dialog', id }`).

### game/build.js
`class BuildSystem({ defs, entities, terrain, region, factions, territory?, worldsim?, collision?, inventory, resources, clock, bus? })`, pure. Structures are entities `{ id: 'bld:N', type: 'structure', kind, x, z, rot, spawned: true, builtAt, persist, depositId?, resource? }`, so they save with the entities and need no save-format change.
- `init()` after the save is applied: colliders, worked deposits, the id sequence and the claims come back. `produce()` credits the time since each extractor's stamp (call it after `init` for the time away); `update(dt)` calls it every `BUILD_TICK` (2) game seconds.
- `check(kind, x, z, inv?) -> { ok, reason?, x, z, depositId?, resource?, def }`, in this order: inside the Frontier with a 12 m margin; extractors snap to the nearest deposit within `extract.snap` that has no extractor and is not exhausted; not flooded; slope at most `maxSlope`; clear of every landmark's pad plus `clearance`; `spacing` from the same kind and no overlap with other structures; beacons keep `spacing` from the colony and need clear ground (no road); nothing in the way (collision); beacons only on unclaimed or own ground, extractors anywhere but hostile ground; affordable. Reasons are short sentences for the HUD.
- `place(kind, x, z, rot) -> { ok, reason?, entity? }` spends the cost and emits `inventory` and `build`. `collect(id) -> { ok, resource, amount }`, `stockOf(id)`, `dismantle(id) -> { ok, refund }` (collects first, refunds `refund` of the cost rounded down, emits `dismantle`). `list()`, `def(kind)`, `defs()`, `isWorked(depositId)`, `menu(inv) -> [{ id, name, summary, costText, affordable }]`, `points()` (interact points of kind `structure`).
- Claim beacons add `{ id, owner: 'player', x, z, radius, strength }` territory sources through `worldsim.setExtraSources`, so the ground follows the allegiance like the colony's. Extractors fill a stockpile at `extract.rate` per game minute up to `extract.cap`, drawing the deposit down through `harvestDeposit` (an exhausted deposit stops them).

### game/placement.js
`class BuildPlacement({ build })`, pure: `start(kind)`, `cancel()`, `rotate(dir = 1)` (45 degree steps), `update(px, pz, yaw) -> spot` (the ghost stands `def.radius + PLACE_AHEAD` (3.5 m) in front of the player; `spot = { x, z, rot, ok, reason, def, depositId }`), `prompt() -> { text, ok }`, `confirm()` (builds at the spot; placement ends on success and stays on after a refusal), `active`, `kind`, `rot`, `spot`. Keys (main.js): B opens the build menu or cancels placement, E builds, R turns, Esc cancels; on touch the Build button and the interact button do the same, and a tap walks.

### render/renderer.js
`createRenderer({ canvas, quality, atmosphere }) -> { renderer, scene, camera, sun, setQuality(tier), resize(), render(), followShadow(x, z), stats() }`: WebGL2 renderer (ACES tone mapping, sRGB output), fog, sky dome with the planet, hemisphere and sun lights, a sun shadow that follows the player and snaps to texels, optional bloom on high.

### render/terrainview.js
- `class ChunkManager({ scene, terrain, quality, bus? })`: `update(px, pz)` (wanted set and LOD from each chunk's square distance, hysteresis of 24 m for unloading and 16 m for LOD changes, jobs nearest first, building within `buildMsPerFrame`, a job resumable row by row), `prebuild(px, pz)` (synchronous, for boot and teleports), `groundHeight(x, z)` (exact mesh height inside a loaded chunk, else `terrain.heightAt`), `setQuality(tier)`, `stats() -> { loaded, queued, tris, lod: { [segs]: count }, lastBuildMs }`, `material`, `dispose()`. Emits `chunk:load { cx, cz, segs }` and `chunk:unload { cx, cz }` on the bus.
- Mesh: heights sampled on a `(segs + 3)^2` grid (one ring outside the chunk) so normals match across chunk borders; `(segs + 1)^2` vertices in chunk-local coordinates (mesh at `(cx*64, 0, cz*64)`); vertex colours from `terrain.colorAt`; UVs = world x, z / 8 for a tiling detail texture; skirts 2 + 2 x spacing metres deep along the four edges; 16-bit indices. Cell triangles: with corners a = (i, j), b = (i+1, j), c = (i, j+1), d = (i+1, j+1) (i along x, j along z), triangles (a, c, b) and (b, c, d); `groundHeight` interpolates on those same triangles.
- `class FarTerrain({ scene, terrain, quality })`: one coarse mesh over the bounds plus 192 m (spacing `farSpacing`), 1.5 m lower than the real ground, fragments discarded within `viewDist - 48` of the player (shader uniform), so distant ridges and landmarks have ground under them. `update(px, pz)`, `setQuality(tier)`.
- `class LiquidPlane({ scene, liquid, bounds })`: one translucent plane at the liquid level over the bounds plus 200 m.

### render/scatterview.js
`class ScatterManager({ scene, terrain, collision, quality, seed, assets? })`: one `InstancedMesh` per scatter type (capacity doubles when full; freed slots are swap-removed). `update(px, pz)`: chunks whose square is within `scatterDist` get their placements drawn (decor thinned by `keep`); solid placements of chunks within 112 m get colliders on **every** tier (gameplay must not depend on quality), removed beyond 144 m. Procedural low-poly visuals per type; `assets.scatterVisual(type)` (when it returns a `{ geometry, material }`) replaces one. `setQuality(tier)`, `stats() -> { instances, chunks, colliders }`, `dispose()`.

### render/assets.js
`class AssetRegistry({ paths: { assets3d, data }, slots (assets.json), manifest? })`:
- `init()` loads `paths.assets3d + 'manifest.json'` when no manifest is given.
- `manifest`, `slot(id)`, `slotIds()`.
- `loadGLTF(url)`: cached; `.glb.json` files ({"glb": "<base64>"}) are decoded in memory (artifact hosting).
- `resolveFile(file)`: `"3d:<name>"` -> the 3D build's assets folder (the packager rewrites `.glb` to `.glb.json`); other paths are relative to the world build.
- `instantiate(slotId, { palette, seed }) -> Promise<{ object, fromFile }>`: the slot's GLB fitted to its spec (`fit`: footprint or height; base centre at the origin; shadows on) when `file` is set and `status` is `delivered` or `approved`, else `buildPlaceholder`. A failing file falls back to the placeholder with one warning.
- `scatterVisual(type) -> Promise<{ geometry, material } | null>` (null until a `scatter.<type>` slot has a file).
- `stats()`.

### render/placeholders.js
`buildPlaceholder(slotDef, { palette, seed }) -> THREE.Object3D`: procedural stand-in geometry by `slotDef.placeholder.shape`, sized from `spec`, coloured from the palette `{ primary, secondary, glow }` (linear colours; neutral greys when unowned), merged per material to keep draw calls low. Art direction: dark industrial sci-fi; rusted steel, amber and orange lights, faction banners and glow colours, hazard stripes.

### render/landmarkview.js
- `class LandmarkManager({ scene, terrain, region, prefabs, slots, assets, factions, collision, seed })`: `registerColliders()` (all landmarks, from pure expansion, at boot), `update(px, pz)` (builds the visuals of landmarks within `landmarkDist`, one at a time, asynchronously; hides them beyond), `interactables() -> [...]` (all landmarks' interact points, available before any visual is built), `expansion(id)`, `setQuality(tier)`, `stats()`.
- `class DepositView({ scene, terrain, entities, assets })`: `update(px, pz, now)` (meshes for deposits within 220 m, sized by remaining amount, dimmed when nearly empty), `refresh(id)`.

### render/structureview.js
`class StructureView({ scene, ground, build, factions, resources })`: procedural claim beacons (mast, rotating dish, lamp, banner with the chevron in the allegiance's colours) and extractor rigs (derrick, spinning drill, lamp strip amber while working and pulsing red when full, a hopper that fills in the resource's colour), one shared geometry per kind. `refresh()` after a build or dismantle, `update(dt)` (animation), `setColors()` after an allegiance change, `setGhost(kind, x, z, rot, ok)` (green or red see-through ghost, and the claim radius on the ground for a beacon), `clearGhost()`, `stats()`, `dispose()`. Delivered models replace them through the asset slots `build.beacon` and `build.extractor`.

### render/character.js
`loadCharacter(registry, unitKey = 'hero') -> Promise<CharacterProto>` (a port of the 3D build's `loadCharacterProto`: clip mapping with the manifest's overrides, height from the standing pose, stride from the feet, ground curves). `class Avatar({ proto, height? })`: `root` (a Group whose origin is at the feet), `setLocomotion(speed, dt)` (idle, walk and run cross-faded, played at the stride-matched rate), `playOnce(state) -> seconds` (`'interact'` uses the attack clip, else an emote, else nothing), `busy`, `update(dt)`, `setPosition(x, y, z)`, `setYaw(yaw)`, `dispose()`.

### render/camera.js
`class OrbitCamera({ camera, ground: (x, z) => h, config = CAMERA })`: `yaw`, `pitch`, `dist`; `setFocus(x, y, z, snap?)`, `orbit(dxPixels, dyPixels)`, `zoom(delta)`, `update(dt)` (smoothing; the boom is shortened where ground rises into it, and the camera stays `groundClearance` above the ground), `forward() -> { x, z }` (horizontal unit vector the camera looks along), `right() -> { x, z }`.

### ui/input.js
`class Input({ canvas, win = window })`, polled once a frame:
- `axes() -> { x, z }` (x = strafe right, z = forward; WASD, arrows, or the touch joystick), `walk` (Shift held), `steering` (right button held: the player faces where the camera looks).
- `consumeOrbit() -> { dx, dy }`, `consumeZoom() -> number`, `consumeTaps() -> [{ x, y }]` (clicks without drag and taps, in client pixels), `pressed(code) -> boolean` (since the last `endFrame`; `KeyE`, `KeyM`, `KeyU`, `KeyB`, `KeyR`, `Escape`, `F1`), `endFrame()`, `touch` (true once a touch was seen), `setEnabled(on)`, `dispose()`.
- Mouse: left drag orbits, right drag orbits and steers, both buttons held walk forward, wheel zooms, a click without drag taps. Touch: the left 40 % of the screen is a floating joystick, a drag elsewhere orbits, pinch zooms, a tap taps.

### ui/hud.js
`class HUD({ doc = document, resources, factions, bus? })`: `setInventory(inv)`, `setLocation({ biome, place, dist })`, `setTerritory(control)`, `setCompass(yawDeg, markers)`, `setPrompt(text | null, progress?)`, `toast(text, tone?)` (`info`, `good`, `warn`, `bad`), `showDialog({ title, subtitle, body, actions: [{ label, hint, enabled, danger, onClick }] })` (`body` is plain text, line breaks kept; `danger` styles the button red), `closeDialog()`, `toggleFactions()`, `renderFactions()`, `toggleMap()`, `isModalOpen()`, `setLoading(fraction, text)`, `hideLoading()`, `showError(text)`, `setDebug(text | null)`, `drawMinimap(fn)` / `bigMapCanvas()`, `setBuildMode(on)` (the touch Build button reads Cancel while placing), and callbacks set by main: `onInteract`, `onBuild()` (the Build button, shown on touch screens next to the interact button), `onJoin(id)`, `onLeave()`, `onFound(name)`, `onQuality(tier)`, `onReset()`, `onMapOpen()`, `onMapClose()`.

### ui/mapview.js
`class MapView({ terrain, region, territory, factions })`: `baseImage(size = 256) -> canvas` (biome colours with hillshade, roads, liquid; built once), `territoryImage(n = 64) -> canvas` (cached by `territory.version`), `drawMinimap(ctx, { px, pz, yawDeg, radius, landmarks, discovered, markers })` (north up, player arrow), `drawBigMap(ctx, w, h, { px, pz, yawDeg, landmarks, discovered, showTerritory })`.

## 7. Data formats

All data files carry a `_doc` array and a `version`. `factions.json`, `resources.json` and `regions/frontier.json` describe their own fields in `_doc`.

**prefabs.json**: `{ prefabs: { [prefabId]: { radius, parts, interact, lights } } }`.
- Parts: `{ slot, at: [x, z], rot?, scale?, y? }`; `{ ring: { slot, radius, count, skip?: [indices], rot? } }` (segment i sits at angle `i * 2 PI / count` from local +Z, so index 0 is the front, and faces outward plus `rot`; skipped indices leave gaps such as a gate); `{ row: { slot, from: [x, z], to: [x, z], count } }`; `{ scatter: { slot, count, radius: [min, max], seed? } }` (deterministic per landmark).
- `interact: [{ kind: 'settlement' | 'colony' | 'cache', at: [x, z], r, label }]`; `lights: [{ at: [x, z], y, color ('primary' | 'secondary' | 'glow' | '#hex'), intensity, range }]`.
- Prefab ids used by the Frontier: `colony`, `vanguard_fort`, `forsaken_town`, `ascendancy_spire`, `voidborn_camp`, `covenant_citadel`, `swarm_nest`, `crash_site`, `lander_wreck`, `research_ruin`, `survey_outpost`.

**structures.json**: `{ structures: [{ id, name, short, summary, cost, refund (share of the cost a dismantle returns), radius, maxSlope, clearance, spacing, claim?: { radius, strength }, extract?: { rate (per game minute), cap, snap }, slot }] }`. The numbers are preliminary balance values.

**assets.json**: `{ slots: { [slotId]: { category, status, file, faction?, placeholder: { shape, ... }, spec: { footprint: [w, d], height, tris, textures, notes }, fit, collider, castShadow } } }`. Slot ids are dotted: `colony.reactor`, `vanguard.bunker`, `deposit.ferrite`, `scatter.rock_small`. `status`: `requested` (wanted, placeholder shown) -> `delivered` (file in the repo, in game) -> `approved` (signed off); `placeholder` = no request open yet. `file`: `null`, a path relative to `site/last-light/world/`, or `"3d:<file>"` for the 3D build's assets. `collider`: `box` (footprint), `circle` (radius = half the larger footprint side) or `none`. The asset delivery rules (glTF 2.0, PBR, metres, +Y up, base centre at the origin, front toward +Z, triangle and texture budgets) are in `COLLABORATION.md`.

## 8. Save format (`lastLightWorld_v1`)

```
{ v: 1, savedAt, version, region: 'frontier', seed, time,
  player: { x, y, z, yaw, inv: { ferrite, crystal, salvage, biomass }, stats: { distance, harvested, discoveries } },
  factions: FactionSystem.serialize(),
  sim: WorldSim.serialize(),
  entities: EntityStore.serialize(),
  discovered: [landmarkId] }
```
Settings (quality tier) are kept separately under `lastLightWorld_settings` so a reset keeps them. Format changes bump `SAVE_VERSION` and add a migration; old saves must keep loading.

## 9. Events (EventBus)

| Type | Payload |
|---|---|
| `discover` | `{ id, name, kind }` |
| `rep` | `{ id, delta, value, tier, reason }` |
| `allegiance` | `{ from, to, kind }` |
| `sim` | world sim event (see worldsim) |
| `harvest` | `{ id, resource, amount }` |
| `inventory` | `{ inv }` |
| `toast` | `{ text, tone }` |
| `chunk:load`, `chunk:unload` | `{ cx, cz, segs? }` |
| `save` | `{ ok, reason, bytes }` |
| `build` | `{ id, kind, x, z }` |
| `dismantle` | `{ id, kind, x, z }` |

## 10. Performance budgets

Medium tier on a mid-range PC: 60 fps, at most about 300 draw calls and 600k triangles. Low tier on a mid-range Android phone: 30 fps. `heightAt` averages 3 microseconds or less; chunk building stays inside the tier's per-frame budget (a 64-segment chunk is spread over several frames when needed); no allocation in per-frame hot paths (reuse vectors and arrays).

## 11. Testing

- Unit tests: `node --test tests/world/*.test.mjs` (pure modules: determinism, terrain stamps and budget, scatter, collision, factions, territory, sim, entities, economy, save and migration, interactions, building).
- Browser: headless Chromium through the Playwright library with `--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader`; `?paused` stops the clock and `window.__LLW.step(dt, frames)` advances it. Hooks: `ready`, `error`, `state()`, `step(dt, frames)` (advances, then renders once), `render()`, `teleport(x, z, yaw?)`, `setIntent({ x, z, run })` (world space), `moveTo(x, z)`, `stop()`, `interact()` (presses E; returns the dialog's action labels), `dialogAction(i)`, `closeDialog()`, `setQuality(id)`, `save()`, `reset()`, `simSteps(n)`, `discover(id)`, `give(items)`, `faction.{ join, leave, found, adjust, list }`, `camera(headingDeg, pitchDeg, dist)` (heading 0 = looking north), `groundAt(x, z)`, `points()` (interact points), `build.{ menu, check, place, list, collect, dismantle, openMenu, start, confirm, rotate, cancel, view }`, `deposits(x, z, r)`, `pick(clientX, clientY)` (ground under a screen point), `tap(clientX, clientY)`, `stats()`. `node tests/world/e2e.mjs --out <folder>` drives them end to end.
- No console errors; look at screenshots.

## 12. Extension points

- More regions: another `data/regions/<id>.json` with its own bounds; a world map file will list regions and their offsets, and the chunk keys stay global.
- More biomes: add to `BIOME_IDS`, `biomes.js` and the terrain parameters; old saves are unaffected (terrain is regenerated from the seed).
- Assets: add or update a slot in `assets.json` and drop the GLB in; nothing else changes.
- Workers: `terrain.js` and `scatter.js` are pure and can run in a module Worker that returns typed arrays.
- Combat, squads and vehicles: the 3D prototype's `Unit` and `Vehicle` and the squad-command design (`design/squad-command.md`) come over as entity types with their own views.
