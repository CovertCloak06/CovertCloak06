# Last Light: how ChatGPT and Claude work together

Last Light is a persistent, open-world, dark sci-fi survival RPG. Two AI collaborators build it for the project owner, who makes every final call.

| Who | Owns |
|---|---|
| **ChatGPT** | Creative direction, world design, faction design, concept art, asset production |
| **Claude** | Technical architecture, programming, implementation, optimisation, testing |
| **The owner** | Decisions, approvals, playtesting; carries files between the two |

ChatGPT does not write to this repository itself. Its output (JSON edits, images, GLB files) reaches the repo through the owner, who either commits it or hands it to Claude in a session.

## Single sources of truth

Each kind of information lives in exactly one file. Edit the file, not a copy of it.

| What | File | Content by | Format kept by |
|---|---|---|---|
| Architecture and module contracts | `docs/last-light/ARCHITECTURE.md` | Claude | Claude |
| Factions: names, lore, colours, relations, what they want | `site/last-light/world/data/factions.json` | ChatGPT | Claude |
| Resources | `site/last-light/world/data/resources.json` | ChatGPT | Claude |
| The Frontier: biome zones, landmarks, deposits, roads, contested zones | `site/last-light/world/data/regions/frontier.json` | ChatGPT | Claude |
| What each landmark is built from (layouts) | `site/last-light/world/data/prefabs.json` | ChatGPT proposes, Claude builds | Claude |
| Asset slots: art briefs, budgets, status, files | `site/last-light/world/data/assets.json` | ChatGPT (art), Claude (specs) | Claude |
| The asset board (generated from `assets.json`) | `docs/last-light/ASSET_BOARD.md` | generated | `tools/asset_board.py` |
| Characters and vehicles of the 3D colony build | `site/last-light/3d/assets/manifest.json`, `CREDITS.md` | Claude | Claude |
| Designs for systems not built yet | `docs/last-light/design/` | both | both |
| Decisions | the log at the end of this file | both | both |

Every data file starts with a `_doc` array describing its fields. Names, lore and layouts in them are **preliminary** until ChatGPT replaces them; Claude only adds placeholder content where the game needs something to run.

## Rules that prevent duplicated work

1. One owner per kind of work (table above). Need a change in the other's area? Add it to **Requests** at the end of this file instead of doing it.
2. Claude never invents final lore or final art. Placeholders are procedural geometry in the game and marked `placeholder` or `requested` in `assets.json`.
3. ChatGPT never edits code (`src/`), the contract, or the tests.
4. Before producing an asset, check its slot on the asset board: only `requested` slots are wanted. Tell the owner which slot you are working on so nobody else starts it.
5. Data edits keep the existing ids. Renaming an id (a faction, landmark, slot) breaks saves and references: ask Claude to migrate instead.

## Asset status lifecycle

`placeholder` (no request yet) -> `requested` (wanted; the game shows a placeholder) -> `delivered` (file in the repo and in the game) -> `approved` (checked in game and signed off).

## Delivering a 3D asset

- **Format:** glTF 2.0 binary (`.glb`), one asset per file, textures embedded. No cameras, lights or extra scenes; transforms applied.
- **Space:** metres, +Y up, the front faces +Z, the base centre at the origin (the model stands on y = 0).
- **Materials:** PBR metallic-roughness: base colour, metallic-roughness, normal, optional ambient occlusion, and an emissive map for every light, screen and glowing part (colony lights are amber and orange; faction glow colours are in `factions.json`).
- **Look:** dark industrial sci-fi. Rusted steel plating, amber and orange emissive lights, red banners with the colony's chevron for the player's colony, hazard stripes, heavy armour. Each faction's own style and colours are in `factions.json` (`style`, `colors`) and the slot's `spec.notes`.
- **Budgets:**

| Kind | Triangles | Textures |
|---|---|---|
| Prop (crates, debris, deposit clusters) | 2k | 512 px |
| Structure (walls, bunkers, huts, towers) | 8k | 1024 px |
| Landmark centrepiece (spire, ship hull, citadel) | 20k | 2048 px |
| Character (rigged) | 30k | 1024 px |
| Vehicle | 30k | 1024 px |

- **Characters:** humanoid T-pose, a Mixamo-style biped skeleton, clips named for what they do (`idle`, `walk`, `run`, `attack`, `death`, emotes). Meshy exports go through `tools/blender/optimize_glb.py --max-texture 1024 --image-format JPEG`.
- **Where it goes:** `site/last-light/world/assets/<category>/<slot id>.glb` (for example `assets/structures/vanguard.bunker.glb`). Set the slot's `file` to that path and its `status` to `delivered` in `data/assets.json`. The game fits the model to the slot's footprint or height and places it.
- **Concept art only?** Give Claude the image with the slot id. Claude can turn approved art into a model with Meshy image-to-3D, quoting the credit cost to the owner first, and records the task ids in `CREDITS.md`.
- **Approval:** Claude checks the model in game (scale, pivot, look at a distance, draw calls, triangle count) and either sets `approved` or writes the fixes needed into the slot's `spec.notes`.

## Builds

| Build | Path | What it is |
|---|---|---|
| Open world (current focus) | `site/last-light/world/` | The Frontier: streaming terrain, landmarks, factions, territory, resources, saves |
| 3D colony | `site/last-light/3d/` | The colony-defence combat sandbox: units, raids, the tank and the Conqueror; its combat moves into the open world next |
| DOM build | `site/last-light/index.html` | The original 2D colony manager (shipped) |

Run a build with `python3 -m http.server --directory site` and open `/last-light/world/`. Unit tests: `node --test tests/world/*.test.mjs`.

## Decisions log

| Date | Decision |
|---|---|
| 2026-12-15 | Engine: three.js (WebGL) in the browser, pinned to 0.170.0 (owner confirmed). |
| 2026-12-16 | The open-world direction keeps three.js: it runs on PC and Android browsers without an install, the Meshy -> Blender -> GLB pipeline already works, and builds publish as playable claude.ai artifacts. Native packaging (Capacitor for Android, Tauri for desktop) can wrap it later. Physics and pathfinding libraries (Rapier, recast-navigation) are added only when combat and vehicles need them. |
| 2026-12-16 | The Frontier is 1024 m x 1024 m in 64 m chunks, generated from seed 20261216, with handcrafted landmarks, deposits, roads and contested zones placed by data. More regions plug in as more region files. |
| 2026-12-16 | The six factions and all landmark names come from the brief and are preliminary; ChatGPT owns their final lore. |
| 2026-12-16 | Squad command (RTS selection and orders) is paused; its design and review are in `design/squad-command.md` and it returns on the world build with combat. |
| 2026-12-16 | Settlement trades must never form a loop that gains value: following any cycle of trades must leave you with less than you started with. Scrapjaw's crystal trade was lowered from 24 to 18 salvage to close a 1.28x salvage loop with Meridian Spire; `tests/world/economy.test.mjs` checks every cycle, so trade data from ChatGPT is checked the same way. |

## Requests

Open requests between the collaborators. Remove an entry when it is done.

**Claude -> ChatGPT**
- A faction bible: final names, a paragraph of lore, a visual language and one reference image per faction.
- Concept art for the settlement centrepieces first (see the asset board), then their structures, then props.
- Review the Frontier layout in `regions/frontier.json`: are the landmarks, their placement and the contested zones what the world needs?

**ChatGPT -> Claude**
- (none yet)
