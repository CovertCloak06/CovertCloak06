# Claude instructions: Last Light

## Objective

The only active objective in this repository is developing **Last Light**, a persistent, open-world, dark sci-fi survival RPG: colony construction, faction allegiance, squad command, territorial warfare, exploration, vehicles, resource management and, later, planetary travel. Other projects in this repo are out of scope unless the user explicitly asks for them.

- Prioritize functional deliverables: playable or testable game changes. Build vertical slices on an extensible architecture; don't try to build the whole game at once.
- Don't start audits, documentation passes, infrastructure work or speculative future-proofing unless the user asks.
- Add a tool only when a concrete development task needs it, and name that task.

## Roles

ChatGPT owns creative direction, world design, faction design, concept art and asset production. Claude owns technical architecture, programming, implementation, optimisation and testing. The user decides and approves. How the two coordinate (who edits which file, the asset delivery spec, the decisions log, open requests) is in `docs/last-light/COLLABORATION.md`; keep it current when a decision is made or a request is answered. Faction names, lore and landmark layouts in the data files are preliminary until ChatGPT replaces them: don't present Claude's placeholders as final.

## Integrations

**Active: use these for game work.**

- Local filesystem and shell tools.
- GitHub CLI (`gh`) for source control and repository management. In claude.ai cloud sessions GitHub's GraphQL API is refused, so use `gh api` (REST) instead of `gh pr` or `gh issue`.
- Context7 for framework and engine documentation: resolve the library ID, then query with an explicit version.
- Meshy for 3D asset generation, character rigging and animation. Use the hosted MCP server `https://mcp.meshy.ai/mcp` (browser sign-in, no API key).
  - Generating spends credits. Before any generate, remesh, rig or animate call, quote the cost (`get_balance` is free) and get the user's go-ahead.
  - Prefer image-to-3D from the user's approved art over text-to-3D.
  - Download results into the repo straight away, because Meshy's download links expire.
- Blender for 3D asset editing, optimization and export. Use the headless scripts in `tools/blender/` (`blender -b --python <script> -- <args>`) for repeatable steps. The Blender MCP server only works with the desktop app and its add-on running.

**Conditional.**

- Playwright: only while the game renders in a browser, which it does today. Drive it with the Playwright library from scripts; no MCP server is needed.
- Game-engine integrations (engine MCP servers, editor plugins): only after the engine is chosen and recorded under "Engine" below.

**Deferred until the user explicitly asks:** ElevenLabs, Figma, Netlify, Wra1th, and every other agent, plugin, connector or MCP server.

- Don't configure, authenticate, troubleshoot or audit them. If one shows as signed out or broken, ignore it.
- Don't uninstall or remove any existing integration either.
- Don't deploy the site unless the user asks.

## The game

- **Open-world build (current focus):** `site/last-light/world/`. ES modules, three.js through an import map, no build step; serve `site/` over HTTP (`python3 -m http.server --directory site`) and open `/last-light/world/`. The architecture, every module's contract, the data formats and the save format are in `docs/last-light/ARCHITECTURE.md`: read it before changing the build, and update it with any contract change. Pure modules (`src/core`, `src/world`, `src/sim`, `src/save`, `src/game`) never import three.js or touch the DOM. Game data lives in `data/` (factions, resources, the Frontier region, prefabs, asset slots). Saves are in localStorage under `lastLightWorld_v1` (settings under `lastLightWorld_settings`); bump `SAVE_VERSION` and add a migration in `src/save/store.js` whenever the format changes. Test hooks live on `window.__LLW`.
- **Assets for the world build:** every model the world uses is a slot in `data/assets.json` (status `placeholder` -> `requested` -> `delivered` -> `approved`); the game shows procedural placeholder art until a file is delivered. After changing slots, run `python3 tools/asset_board.py` to refresh `docs/last-light/ASSET_BOARD.md`, the request list for ChatGPT.
- **3D colony build (the combat sandbox):** `site/last-light/3d/`, the same stack. `assets/manifest.json` maps units and buildings to GLBs; a new rigged character goes in by adding it there. Test hooks live on `window.__LL`. Its units and combat move into the open world next; the paused squad-command design is in `docs/last-light/design/squad-command.md`.
- **DOM build:** `site/last-light/index.html`, the original single-file colony manager. Saves live in localStorage under `lastLightSave_v2`; migrate old saves whenever the format changes.
- Art direction: dark industrial sci-fi. Rusted steel plating, amber and orange emissive lights, red banners with the colony's chevron emblem, hazard stripes, a cyan-glass greenhouse, and heavily armoured crew. Each faction's style and colours are in `site/last-light/world/data/factions.json`.
- Playing in the Claude app: both 3D builds are published as private claude.ai artifacts. `python3 tools/package_world_artifact.py --out <empty folder outside the repo>` stages the open world, and `python3 tools/package_3d_artifact.py --out <…>` the colony build; each prints the publish `files` map. Artifacts can't serve `.glb` files, so the scripts wrap each model as base64 in `<name>.glb.json`, which the loaders decode. Republish to each artifact's existing URL so the user's links keep working.
- Asset pipeline: `tools/blender/build_colony_kit.py` rebuilds the six building GLBs, byte-identical on every run. `tools/blender/optimize_glb.py` prepares a rigged character such as a Meshy export (one `--anim` per animation file) before it goes into `assets/`; for a Meshy character add `--max-texture 1024 --image-format JPEG` (about 3 MB instead of 14 MB). Each character's build command and Meshy task ids are in `assets/CREDITS.md`, and the raw downloads in `assets-src/meshy/` are git-ignored. Pass `--python-exit-code 1` to Blender so failures exit non-zero.

## Engine

three.js in the browser (WebGL), confirmed by the user on 2026-12-15, and kept for the open-world build on 2026-12-16 (reasons in `docs/last-light/ARCHITECTURE.md` section 1: PC and Android browsers without an install, the working Meshy -> Blender -> GLB pipeline, playable artifacts). The import maps in `site/last-light/3d/index.html` and `site/last-light/world/index.html` pin it to `three@0.170.0`; upgrade only on purpose, and read the docs for the pinned version. three.js needs no engine MCP server or editor plugin. Add libraries such as Rapier (physics) or recast-navigation (pathfinding) only when a feature needs them. The DOM build predates this decision and uses no engine.

## Testing

Before calling a change done, run it in headless Chromium through the Playwright library: no console errors, and look at a screenshot. Launch Chromium with `--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader` so WebGL renders headless; `?paused` plus `__LL.step(dt)` (colony build) or `__LLW.step(dt, frames)` (open world) gives deterministic frames.

For the open world: `node --test tests/world/*.test.mjs` runs the unit tests of the pure modules, and `node tests/world/e2e.mjs --out <folder>` runs the browser checks (it serves `site/` itself and saves screenshots to look at). In a cloud session, pass the session proxy to Chromium (`proxy: { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' }`) so three.js loads from the CDN.
