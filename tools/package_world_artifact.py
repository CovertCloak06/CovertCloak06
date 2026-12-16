"""Stage the Last Light open-world build (site/last-light/world/) for publishing as a claude.ai artifact.

Task: let the user play the world build from the Claude app without a local web server.
Artifacts can't serve .glb files and the page can't reach ../3d/, so the 3D build's models
the world uses (the player character and the colony buildings) are copied in as
`assets3d/<name>.glb.json` ({"glb": "<base64>"}), which AssetRegistry.loadGLTF() decodes in
memory. The page gets `window.LL_PATHS` so main.js loads from those folders without probing.
The artifact host adds its own doctype/html/head/body skeleton, so the page keeps only its
title, styles, import map, scripts and body markup.

Usage:
  python3 tools/package_world_artifact.py --out <empty folder outside the repo>

The folder then holds only the artifact's files: index.html (publish it as the page), src/,
data/ and assets3d/. The script prints the `files` map for the publish call as JSON on its
last line.
"""
import argparse
import base64
import json
import os
import re
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "site", "last-light", "world")
SRC3D = os.path.join(ROOT, "site", "last-light", "3d", "assets")
MAX_TEXT_FILE = 16 * 1024 * 1024  # artifact limit per text file; base64 adds a third to each GLB

SEARCH = (
    "A playable open-world sci-fi survival RPG on a dark alien frontier. You explore about "
    "a square kilometre of ash plains, rust dunes, obsidian ridges, crystal fields and blight "
    "marsh, discover crashed ships, ruins, alien strongholds and swarm nests, harvest resources, "
    "trade with rival factions, and choose whether to join one, defect, or found your own."
)
PATHS = '<script>window.LL_PATHS = { data: "./data/", assets3d: "./assets3d/" };</script>\n'


def page(html):
    head = re.search(r"<head>(.*?)</head>", html, re.S).group(1)
    body = re.search(r"<body[^>]*>(.*?)</body>", html, re.S).group(1)
    # The host provides charset and viewport; the tab icon is the artifact's icon.
    head = re.sub(r"\s*<meta charset[^>]*>", "", head)
    head = re.sub(r"\s*<meta name=\"(viewport|theme-color)\"[^>]*>", "", head)
    head = re.sub(r"\s*<link rel=\"icon\"[^>]*>", "", head)
    head = re.sub(r"<title>.*?</title>",
                  '<title>Last Light: The Frontier</title>\n<meta name="claude:search" content="%s">' % SEARCH,
                  head, count=1, flags=re.S)
    # A dusk scene keeps one dark palette whatever the viewer's theme.
    theme = ("<style>\n  :root, :root[data-theme=light], :root[data-theme=dark] "
             "{ color-scheme: dark; }\n</style>\n")
    # LL_PATHS must exist before main.js runs; module scripts run after classic ones.
    return head.strip() + "\n" + theme + PATHS + body.strip() + "\n"


def wrap_glb(name, out_dir):
    if not name.endswith(".glb"):
        sys.exit(f"{name!r} is not a .glb file")
    with open(os.path.join(SRC3D, name), "rb") as f:
        data = f.read()
    if data[:4] != b"glTF":
        sys.exit(f"{name} is not a binary glTF file")
    dest = os.path.join(out_dir, name + ".json")
    with open(dest, "w", encoding="ascii") as f:
        json.dump({"glb": base64.b64encode(data).decode("ascii")}, f)
    size = os.path.getsize(dest)
    if size > MAX_TEXT_FILE:
        sys.exit(f"{name}.json is {size:,} bytes, over the artifact limit of {MAX_TEXT_FILE:,} per text file")
    print(f"{name}: {len(data):,} bytes -> {size:,} bytes", file=sys.stderr)
    return name + ".json"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--unit", default="hero", help="manifest unit used as the player character")
    args = ap.parse_args()
    out = os.path.abspath(args.out)
    if out == ROOT or out.startswith(ROOT + os.sep):
        sys.exit("--out must be outside the repository")
    if os.path.exists(out) and os.listdir(out):
        sys.exit(f"{out} is not empty")
    os.makedirs(out, exist_ok=True)
    files = {}

    with open(os.path.join(SRC, "index.html"), encoding="utf-8") as f:
        html = page(f.read())
    with open(os.path.join(out, "index.html"), "w", encoding="utf-8") as f:
        f.write(html)

    # Code and data, as they are (except the asset references, rewritten below).
    for sub in ("src", "data"):
        for base, _dirs, names in os.walk(os.path.join(SRC, sub)):
            for name in sorted(names):
                if not name.endswith((".js", ".json")):
                    continue
                rel = os.path.relpath(os.path.join(base, name), SRC).replace(os.sep, "/")
                dest = os.path.join(out, rel)
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                shutil.copyfile(os.path.join(base, name), dest)
                files[rel] = dest

    # The world's own asset files (delivered GLBs under world/assets/) are wrapped in place.
    os.makedirs(os.path.join(out, "assets3d"), exist_ok=True)
    with open(os.path.join(SRC, "data", "assets.json"), encoding="utf-8") as f:
        slots_doc = json.load(f)
    used3d = set()
    for sid, slot in slots_doc.get("slots", {}).items():
        file = slot.get("file")
        if not file or slot.get("status") not in ("delivered", "approved"):
            continue
        if file.startswith("3d:"):
            name = file[3:]
            used3d.add(name)
            slot["file"] = "3d:" + name + ".json"
        elif file.endswith(".glb"):
            src = os.path.join(SRC, file)
            if not os.path.exists(src):
                sys.exit(f"slot {sid}: {file} is missing")
            with open(src, "rb") as fh:
                data = fh.read()
            rel = file + ".json"
            dest = os.path.join(out, rel)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "w", encoding="ascii") as fh:
                json.dump({"glb": base64.b64encode(data).decode("ascii")}, fh)
            slot["file"] = rel
            files[rel] = dest
    with open(os.path.join(out, "data", "assets.json"), "w", encoding="utf-8") as f:
        json.dump(slots_doc, f, indent=2)

    # The 3D build's manifest, cut down to the player character, with wrapped file names.
    with open(os.path.join(SRC3D, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    unit = manifest.get("units", {}).get(args.unit)
    if not unit:
        sys.exit(f"manifest has no unit {args.unit!r}")
    char_id = unit.get("character")
    chars = manifest.get("characters", {})
    if char_id not in chars:
        sys.exit(f"unit {args.unit!r} names character {char_id!r}, which the manifest lacks")
    char = dict(chars[char_id])
    used3d.add(char["file"])
    char["file"] = char["file"] + ".json"
    small = {k: v for k, v in manifest.items() if k not in ("characters", "units", "buildings", "vehicles")}
    small["characters"] = {char_id: char}
    small["units"] = {args.unit: unit}
    with open(os.path.join(out, "assets3d", "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(small, f, indent=2)
    files["assets3d/manifest.json"] = os.path.join(out, "assets3d", "manifest.json")
    for name in sorted(used3d):
        files["assets3d/" + wrap_glb(name, os.path.join(out, "assets3d"))] = os.path.join(out, "assets3d", name + ".json")

    total = sum(os.path.getsize(p) for p in files.values()) + os.path.getsize(os.path.join(out, "index.html"))
    print(f"{len(files) + 1} files, {total:,} bytes", file=sys.stderr)
    print(json.dumps(files))


if __name__ == "__main__":
    main()
