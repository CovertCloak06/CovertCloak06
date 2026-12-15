# Claude instructions: Last Light

## Objective

The only active objective in this repository is developing **Last Light**, a dark sci-fi colony survival game. Other projects in this repo are out of scope unless the user explicitly asks for them.

- Prioritize functional deliverables: playable or testable game changes.
- Don't start audits, documentation passes, infrastructure work or speculative future-proofing unless the user asks.
- Add a tool only when a concrete development task needs it, and name that task.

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

- Current build: `site/last-light/index.html`, a single file of vanilla JavaScript and DOM UI with no build step. Saves live in localStorage under `lastLightSave_v2`; migrate old saves whenever the format changes.
- Art direction: dark industrial sci-fi. Rusted steel plating, amber and orange emissive lights, red banners with the colony's chevron emblem, hazard stripes, a cyan-glass greenhouse, and heavily armoured crew.
- 3D build (three.js, the WoW-style direction): `site/last-light/3d/`, ES modules with three.js loaded through an import map, so serve `site/` over HTTP (`python3 -m http.server --directory site`) rather than opening the file. `assets/manifest.json` maps units and buildings to GLBs; a new rigged character goes in by adding it there. Test hooks live on `window.__LL`.
- Playing in the Claude app: the 3D build is published as a private claude.ai artifact. `python3 tools/package_3d_artifact.py --out <empty folder outside the repo>` stages a copy and prints the publish `files` map. Artifacts can't serve `.glb` files, so the script wraps each model as base64 in `<name>.glb.json`, which `main.js` decodes. Republish to the existing artifact's URL so the user's link keeps working.
- Asset pipeline: `tools/blender/build_colony_kit.py` rebuilds the six building GLBs, byte-identical on every run. `tools/blender/optimize_glb.py` prepares a rigged character such as a Meshy export (one `--anim` per animation file) before it goes into `assets/`; for a Meshy character add `--max-texture 1024 --image-format JPEG` (about 3 MB instead of 14 MB). Each character's build command and Meshy task ids are in `assets/CREDITS.md`, and the raw downloads in `assets-src/meshy/` are git-ignored. Pass `--python-exit-code 1` to Blender so failures exit non-zero.

## Engine

three.js in the browser (WebGL), confirmed by the user on 2026-12-15. The import map in `site/last-light/3d/index.html` pins it to `three@0.170.0`; upgrade only on purpose, and read the docs for the pinned version. three.js needs no engine MCP server or editor plugin. The shipped DOM build (`site/last-light/index.html`) predates this decision and uses no engine.

## Testing

Before calling a change done, run it in headless Chromium through the Playwright library: no console errors, and look at a screenshot. For the 3D prototype, launch Chromium with `--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader` so WebGL renders headless; `?paused` plus `__LL.step(dt)` gives deterministic frames.
