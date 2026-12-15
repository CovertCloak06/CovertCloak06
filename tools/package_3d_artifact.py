"""Stage the Last Light 3D build for publishing as a claude.ai artifact.

Task: let the user play the 3D build from the Claude app without a local web
server. Artifacts don't serve .glb files, so each model is wrapped as
`<name>.glb.json` ({"glb": "<base64>"}); main.js's loadGLTF() decodes that in
memory. The artifact host adds its own doctype/html/head/body skeleton, so the
page keeps only its title, styles, import map and body markup.

Usage:
  python3 tools/package_3d_artifact.py --out <empty folder outside the repo>

The folder then holds only the artifact's files: index.html (publish it as the
page), main.js and assets/. The script prints the `files` map for the publish
call as JSON on its last line.
"""
import argparse
import base64
import json
import os
import re
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "site", "last-light", "3d")
MAX_TEXT_FILE = 16 * 1024 * 1024  # artifact limit per text file; base64 adds a third to each GLB

SEARCH = (
    "A playable 3D colony-defense game set at night on a dark alien world. "
    "You guide the hero Vara around an industrial colony of rusted, amber-lit "
    "buildings, upgrade them, and fight off raiders and an alien warlord alongside "
    "a special forces squad, a battle tank and a twin-cannon turret. "
    "It plays like a third-person action RPG with an orbiting camera, in the style "
    "of World of Warcraft."
)


def page(html):
    head = re.search(r"<head>(.*?)</head>", html, re.S).group(1)
    body = re.search(r"<body[^>]*>(.*?)</body>", html, re.S).group(1)
    # The host provides charset and viewport; the tab icon is the artifact's icon.
    head = re.sub(r"\s*<meta charset[^>]*>", "", head)
    head = re.sub(r"\s*<meta name=\"(viewport|theme-color)\"[^>]*>", "", head)
    head = re.sub(r"\s*<link rel=\"icon\"[^>]*>", "", head)
    head = re.sub(r"<title>.*?</title>",
                  '<title>Last Light</title>\n<meta name="claude:search" content="%s">' % SEARCH,
                  head, count=1, flags=re.S)
    # A night scene keeps one dark palette whatever the viewer's theme.
    theme = ("<style>\n  :root, :root[data-theme=light], :root[data-theme=dark] "
             "{ color-scheme: dark; }\n</style>\n")
    return head.strip() + "\n" + theme + body.strip() + "\n"


def wrap(name):
    if not name.endswith(".glb"):
        sys.exit(f"manifest entry {name!r} is not a .glb file")
    return name + ".json"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    out = os.path.abspath(ap.parse_args().out)
    if out == ROOT or out.startswith(ROOT + os.sep):
        sys.exit("--out must be outside the repository")
    if os.path.exists(out) and os.listdir(out):
        sys.exit(f"{out} is not empty")
    os.makedirs(os.path.join(out, "assets"), exist_ok=True)

    with open(os.path.join(SRC, "index.html"), encoding="utf-8") as f:
        html = page(f.read())
    with open(os.path.join(out, "index.html"), "w", encoding="utf-8") as f:
        f.write(html)
    shutil.copyfile(os.path.join(SRC, "main.js"), os.path.join(out, "main.js"))

    with open(os.path.join(SRC, "assets", "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    models = []
    for spec in manifest.get("characters", {}).values():
        models.append(spec["file"])
        spec["file"] = wrap(spec["file"])
    for bid, name in list(manifest.get("buildings", {}).items()):
        models.append(name)
        manifest["buildings"][bid] = wrap(name)
    for spec in manifest.get("vehicles", {}).values():
        models.append(spec["file"])
        spec["file"] = wrap(spec["file"])
    with open(os.path.join(out, "assets", "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    files = {"main.js": os.path.join(out, "main.js"),
             "assets/manifest.json": os.path.join(out, "assets", "manifest.json")}
    for name in sorted(set(models)):
        with open(os.path.join(SRC, "assets", name), "rb") as f:
            data = f.read()
        if data[:4] != b"glTF":
            sys.exit(f"{name} is not a binary glTF file")
        dest = os.path.join(out, "assets", wrap(name))
        with open(dest, "w", encoding="ascii") as f:
            json.dump({"glb": base64.b64encode(data).decode("ascii")}, f)
        if os.path.getsize(dest) > MAX_TEXT_FILE:
            sys.exit(f"{wrap(name)} is {os.path.getsize(dest):,} bytes, over the artifact limit of "
                     f"{MAX_TEXT_FILE:,} per text file: shrink {name} first (optimize_glb.py "
                     "--max-texture 1024 --image-format JPEG keeps a Meshy character near 3 MB)")
        files["assets/" + wrap(name)] = dest
        print(f"{name}: {len(data):,} bytes -> {os.path.getsize(dest):,} bytes", file=sys.stderr)

    print(json.dumps(files))


if __name__ == "__main__":
    main()
