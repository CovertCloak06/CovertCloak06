"""Optimize an incoming character (Meshy output, store assets) for Last Light.

Imports a .glb, .gltf or .fbx, optionally decimates the meshes to a triangle
budget while keeping skinning intact, limits skin weights to 4 per vertex and
normalises them, removes unused data, keeps every animation, and writes a GLB
atomically (temporary file, then os.replace). Prints a JSON report:
triangles, bones, clips with durations, rest-pose bounding-box height.

Usage (Blender 4.2 to 5.x):
  blender -b --factory-startup --python-exit-code 1 \
      --python tools/blender/optimize_glb.py -- \
      --in model.glb --out site/last-light/3d/assets/name.glb \
      [--max-tris 15000] [--report report.json] \
      [--anim walk.glb --anim run.glb ...] [--rename walk=Walking ...] [--in-place] \
      [--max-texture 1024] [--image-format JPEG] [--image-quality 90]

--max-tris 0 (the default) skips decimation. Meshes that carry shape keys
(morph targets) are never decimated, because Blender cannot apply a modifier to
them; the report lists them.

Textures: --max-texture N scales every image whose longer side is over N pixels
down to fit (aspect kept). --image-format JPEG writes every texture as JPEG:
PNG sources and scaled images are encoded at --image-quality (default 90), while
a JPEG source that was not scaled is copied as it is (so --image-quality does not
shrink it). AUTO (the default) keeps each source's PNG or JPEG. Meshy exports
embed three 2048 px maps (about 11 MB of a 14 MB file), so a Meshy character for
the game wants --max-texture 1024 --image-format JPEG (about 3 MB). JPEG applies
to the normal and metallic-roughness maps too, with 4:2:0 chroma: Vara's normal
map is off by about 4.5 degrees on average, which does not show at the game's
camera distances; AUTO keeps those maps lossless at about 5.5 MB per character.
The report lists each output texture's size and bytes (PNG, JPEG and WebP).

Multi-file animations (Meshy and most stores ship one file per clip): each
--anim file is imported, its action is renamed to the file stem (stem_N when a
file holds several), checked against the base rig's bone names, put on the
base armature as a muted NLA track, and the file's own mesh and armature are
deleted. --rename Old=New renames a clip in the output (repeatable; Old is the
action name after the stem rename). --in-place removes the horizontal root
motion of the root bone (the axes of its rest frame that lie closest to the
ground plane), so walk and run cycles loop on the spot.

Exit status: 0 on success, 1 on any error. Pass --python-exit-code 1 too:
without it Blender returns 0 for a script that dies with an uncaught exception.
"""

import argparse
import json
import math
import os
import re
import struct
import sys
import traceback
from collections import Counter

import bpy

REPORT_TAG = "LL_REPORT_JSON "
MAX_INFLUENCES = 4


# ---------------------------------------------------------------- arguments
def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser(prog="optimize_glb.py")
    p.add_argument("--in", dest="inp", required=True, help=".glb, .gltf or .fbx")
    p.add_argument("--out", required=True, help="output .glb")
    p.add_argument("--max-tris", type=int, default=0,
                   help="triangle budget for the whole model; 0 = no decimation")
    p.add_argument("--report", default="", help="optional path for the JSON report")
    p.add_argument("--anim", action="append", default=[],
                   help="extra file holding animation(s) for the same rig; repeatable")
    p.add_argument("--rename", action="append", default=[], metavar="OLD=NEW",
                   help="rename a clip in the output; repeatable")
    p.add_argument("--in-place", action="store_true",
                   help="zero the root bone's horizontal translation in every clip")
    p.add_argument("--max-texture", type=int, default=0,
                   help="downscale textures whose longer side exceeds this many pixels; 0 = keep")
    p.add_argument("--image-format", choices=("AUTO", "JPEG", "WEBP"), default="AUTO",
                   help="texture format: AUTO keeps each source's PNG/JPEG, JPEG converts all, "
                        "WEBP needs EXT_texture_webp in the viewer")
    p.add_argument("--image-quality", type=int, default=90,
                   help="JPEG/WebP quality, 1-100 (default 90)")
    a = p.parse_args(argv)
    if a.max_texture < 0:
        p.error("--max-texture must be 0 or more")
    if not 1 <= a.image_quality <= 100:
        p.error("--image-quality must be between 1 and 100")
    a.renames = {}
    for r in a.rename:
        if "=" not in r or not r.split("=", 1)[0] or not r.split("=", 1)[1]:
            p.error("--rename wants OLD=NEW, got %r" % r)
        old, new = r.split("=", 1)
        a.renames[old] = new
    return a


# ---------------------------------------------------------------- scene
def reset_scene():
    for ob in list(bpy.data.objects):
        bpy.data.objects.remove(ob, do_unlink=True)
    for coll in (bpy.data.meshes, bpy.data.materials, bpy.data.armatures,
                 bpy.data.actions, bpy.data.cameras, bpy.data.lights,
                 bpy.data.images, bpy.data.curves):
        for block in list(coll):
            coll.remove(block)
    for c in list(bpy.data.collections):
        bpy.data.collections.remove(c)


def op_kwargs(op, wanted):
    """Keep only the options this Blender version's operator knows about."""
    props = {p.identifier for p in op.get_rna_type().properties}
    return {k: v for k, v in wanted.items() if k in props}


def gltf_json(path):
    if path.lower().endswith(".glb"):
        return read_glb_json(path)
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


STANDARD_FPS = (24, 25, 30, 48, 50, 60, 90, 120)


def clip_timing(j):
    """Key rates (keys per second, snapped to a standard rate within 3%) and end
    times of every sampler in a parsed glTF. Each sampler with n keys from t0 to
    t1 runs at (n - 1) / (t1 - t0) keys per second; a 2-key constant channel says
    nothing about the rate."""
    acc = j.get("accessors", [])
    rates, ends = [], []
    for a in j.get("animations", []):
        for s in a.get("samplers", []):
            ac = acc[s["input"]]
            mn, mx, n = ac.get("min"), ac.get("max"), ac.get("count", 0)
            if mx and float(mx[0]) > 1e-4:
                ends.append(float(mx[0]))
            if mn and mx and n >= 3 and float(mx[0]) - float(mn[0]) > 1e-4:
                r = (n - 1) / (float(mx[0]) - float(mn[0]))
                near = min(STANDARD_FPS, key=lambda f: abs(f - r))
                rates.append(near if abs(near - r) <= 0.03 * near else int(round(r)))
    return rates, ends


def on_frame_grid(ends, fps):
    return all(abs(t * fps - round(t * fps)) < 0.02 for t in ends)


def choose_fps(rates, ends):
    """Scene frame rate for importing clips with these key rates and end times.

    Blender stores keys on frames and the exporter samples whole frames from 0 to
    int(last frame), so the rate must be at least the fastest key rate (else keys
    are dropped), the keys of the most common key rate should land on whole frames
    (else key poses fall between frames and are cut), and every clip end should
    land on a whole frame (else the loop is cut short and hitches). So the lowest
    standard rate at least as fast as the fastest key rate that is a multiple of
    the most common key rate, with every end on its grid, wins. Meshy keys 55 of
    a clip's 56 channels at 30 Hz and only the hips translation about 48 times a
    second, which gives 60 for any set of Meshy clips (48 would put the 30 Hz keys
    between frames, and a 1.0333 s walk would end at frame 49.6). Failing that,
    the fastest key rate when the ends fall on its grid, else the lowest standard
    rate at least that fast whose grid every end falls on. With no usable key
    rate, the frame grid the clip ends fall on decides.
    """
    if rates:
        rate = max(rates)
        base = Counter(rates).most_common(1)[0][0]
        candidates = [f for f in STANDARD_FPS if f >= 0.97 * rate]
        for fps in candidates:
            if fps % base == 0 and (not ends or on_frame_grid(ends, fps)):
                return fps
        if ends and not on_frame_grid(ends, rate):
            for fps in candidates:
                if on_frame_grid(ends, fps):
                    return fps
        return rate
    if not ends:
        return None
    for fps in (24, 30, 25, 60, 50, 120):
        if on_frame_grid(ends, fps):
            return fps
    return 60


def detect_clip_fps(j):
    return choose_fps(*clip_timing(j))


def set_scene_fps(paths):
    """Set the scene frame rate from the clips of every input file together."""
    rates, ends = [], []
    for p in paths:
        if os.path.splitext(p)[1].lower() in (".glb", ".gltf"):
            r, e = clip_timing(gltf_json(p))
            rates += r
            ends += e
    fps = choose_fps(rates, ends)
    if fps:
        bpy.context.scene.render.fps = fps
        bpy.context.scene.render.fps_base = 1.0
    return fps


def snap_action_ranges(tol=0.05):
    """Give each action whose key range ends within tol of a whole frame a manual
    frame range on those whole frames. Keys imported at t * fps land on float
    frames such as 61.99999 (float32 times), and the exporter samples from
    int(start) to int(end), which would drop the clip's last frame."""
    snapped = []
    for act in bpy.data.actions:
        fs, fe = float(act.frame_range[0]), float(act.frame_range[1])
        rs, re_ = round(fs), round(fe)
        if (fs, fe) == (rs, re_) or abs(fs - rs) > tol or abs(fe - re_) > tol or re_ <= rs:
            continue
        act.use_frame_range = True
        act.frame_start = rs
        act.frame_end = re_
        snapped.append({"action": act.name, "from": [round(fs, 4), round(fe, 4)], "to": [rs, re_]})
    return snapped


def import_model(path):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".glb", ".gltf"):
        # Rest pose = the file's node transforms (not a pose guessed from the
        # inverse bind matrices), and the 'TEMPERANCE' bone heuristic: with
        # these, a glTF -> Blender -> glTF round trip reproduces the source's
        # rest pose and every animated pose (checked in three.js against
        # RobotExpressive, whose meshes are parented to bones). The default
        # 'BLENDER' heuristic misplaced bone-parented meshes, and guessing the
        # bind pose shifted the whole rig.
        bpy.ops.import_scene.gltf(**op_kwargs(bpy.ops.import_scene.gltf, dict(
            filepath=path, guess_original_bind_pose=False, bone_heuristic="TEMPERANCE")))
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=path, use_anim=True)
    else:
        raise ValueError("unsupported input type %r (use .glb, .gltf or .fbx)" % ext)


# ---------------------------------------------------------------- animations
BONE_PATH = re.compile(r'pose\.bones\["((?:[^"\\]|\\.)*)"\]')


def action_fcurves(act):
    """F-curves of an action, for both layered (4.4+) and legacy actions."""
    out = []
    for layer in getattr(act, "layers", []) or []:
        for strip in layer.strips:
            for bag in getattr(strip, "channelbags", []) or []:
                out.extend(bag.fcurves)
    if not out:
        out = list(getattr(act, "fcurves", []) or [])
    return out


def action_bones(act):
    names = set()
    for fc in action_fcurves(act):
        m = BONE_PATH.match(fc.data_path)
        if m:
            names.add(m.group(1).replace('\\"', '"'))
    return names


def assign_to_nla(arm, act):
    """Put an action on a muted NLA track of the armature so exporters that only
    look at NLA strips still find it."""
    ad = arm.animation_data or arm.animation_data_create()
    track = ad.nla_tracks.new()
    track.name = act.name
    start = int(math.floor(act.frame_range[0]))
    strip = track.strips.new(act.name, start, act)
    slots = getattr(act, "slots", None)
    if slots and hasattr(strip, "action_slot") and strip.action_slot is None:
        try:
            strip.action_slot = slots[0]
        except (TypeError, AttributeError, RuntimeError):
            pass
    track.mute = True
    return track


def import_animation_file(path, base_arm, base_bones):
    """Import one animation file, keep its actions (renamed after the file stem)
    on the base armature and delete everything else it brought in."""
    before_obj = set(bpy.data.objects)
    before_act = set(bpy.data.actions)
    import_model(path)
    new_obj = [o for o in bpy.data.objects if o not in before_obj]
    new_act = sorted((a for a in bpy.data.actions if a not in before_act), key=lambda a: a.name)
    if not new_act:
        raise ValueError("%s holds no animation" % path)
    stem = os.path.splitext(os.path.basename(path))[0]
    out = []
    for i, act in enumerate(new_act):
        bones = action_bones(act)
        missing = sorted(bones - base_bones)
        if bones and len(missing) == len(bones):
            raise ValueError("%s: none of its %d animated bones exist in the base rig (e.g. %s)"
                             % (path, len(bones), missing[:3]))
        act.name = stem if len(new_act) == 1 else "%s_%d" % (stem, i + 1)
        act.use_fake_user = True
        assign_to_nla(base_arm, act)
        out.append({"file": os.path.basename(path), "action": act.name,
                    "bones": len(bones), "missing_bones": missing})
    for o in new_obj:
        data = o.data
        bpy.data.objects.remove(o, do_unlink=True)
        if data is not None and data.users == 0:
            for coll in (bpy.data.meshes, bpy.data.armatures):
                if data.name in coll and coll[data.name] == data:
                    coll.remove(data)
                    break
    return out


def make_in_place(arm, acts):
    """Hold the root bone's horizontal translation at its first key in each clip."""
    animated = set()
    for act in acts:
        for fc in action_fcurves(act):
            m = BONE_PATH.match(fc.data_path)
            if m and fc.data_path.endswith(".location"):
                animated.add(m.group(1))
    bones = list(arm.data.bones)
    # the hips/pelvis carries root motion in Mixamo/Meshy rigs; else the topmost moving bone
    named = [b for b in bones if re.search(r"hip|pelvis", b.name, re.I) and b.name in animated]
    moving = sorted((b for b in bones if b.name in animated), key=lambda b: len(b.parent_recursive))
    if not (named or moving):
        return None
    root = (named or moving)[0]
    # the root bone's own rest frame: the axis that points most along world Z
    # (Blender up) is vertical, the other two are horizontal
    R = (arm.matrix_world.to_3x3() @ root.matrix_local.to_3x3())
    up = max(range(3), key=lambda i: abs(R.col[i].normalized().z))
    horiz = [i for i in range(3) if i != up]
    path = 'pose.bones["%s"].location' % root.name.replace('"', '\\"')
    changed = 0
    for act in acts:
        for fc in action_fcurves(act):
            if fc.data_path == path and fc.array_index in horiz and len(fc.keyframe_points):
                v0 = fc.keyframe_points[0].co[1]
                for kp in fc.keyframe_points:
                    kp.co[1] = v0
                    kp.handle_left[1] = v0
                    kp.handle_right[1] = v0
                fc.update()
                changed += 1
    return {"bone": root.name, "zeroed_axes": horiz, "fcurves": changed}


def mesh_tris(me):
    return sum(len(p.vertices) - 2 for p in me.polygons)


def armature_of(ob):
    """Armature that deforms this mesh (modifier or armature parent), or None."""
    for m in ob.modifiers:
        if m.type == "ARMATURE" and m.object is not None:
            return m.object
    if ob.parent is not None and ob.parent.type == "ARMATURE" and ob.parent_type == "ARMATURE":
        return ob.parent
    return None


def ctx(ob):
    return bpy.context.temp_override(object=ob, active_object=ob,
                                     selected_objects=[ob], selected_editable_objects=[ob])


# ---------------------------------------------------------------- decimation
def decimate(meshes, max_tris):
    """Collapse-decimate meshes without shape keys so the total fits max_tris."""
    skipped = [o.name for o in meshes if o.data.shape_keys is not None]
    movable = [o for o in meshes if o.data.shape_keys is None]
    fixed_tris = sum(mesh_tris(o.data) for o in meshes if o.data.shape_keys is not None)
    budget = max_tris - fixed_tris
    if budget <= 0:
        print("optimize_glb: WARNING shape-key meshes alone exceed --max-tris; "
              "decimating the rest to 5%")
        budget = 1
    for _ in range(3):  # collapse is approximate, so tighten up to three times
        cur = sum(mesh_tris(o.data) for o in movable)
        if cur == 0 or cur <= budget:
            break
        ratio = max(budget / cur, 0.05)
        for ob in movable:
            if ob.data.users > 1:
                ob.data = ob.data.copy()
            mod = ob.modifiers.new("LL_Decimate", "DECIMATE")
            mod.decimate_type = "COLLAPSE"
            mod.ratio = ratio
            mod.use_collapse_triangulate = True
            with ctx(ob):
                # First in the stack, so the armature pose is never baked in.
                bpy.ops.object.modifier_move_to_index(modifier=mod.name, index=0)
                bpy.ops.object.modifier_apply(modifier=mod.name)
        if ratio <= 0.05:
            break
    return skipped


# ---------------------------------------------------------------- skin weights
def limit_and_normalize_weights(ob, bone_names, limit=MAX_INFLUENCES):
    """Keep the strongest `limit` bone weights per vertex and make them sum to 1."""
    vgs = ob.vertex_groups
    deform = {vg.index for vg in vgs if vg.name in bone_names}
    if not deform:
        return 0
    trimmed = 0
    for v in ob.data.vertices:
        ws = []
        zero = []
        for g in v.groups:
            if g.group in deform:
                (ws if g.weight > 0.0 else zero).append((g.group, g.weight))
        ws.sort(key=lambda t: -t[1])
        keep, drop = ws[:limit], ws[limit:]
        for gi, _ in drop + zero:
            vgs[gi].remove([v.index])
        if drop:
            trimmed += 1
        total = sum(w for _, w in keep)
        if total > 0.0:
            for gi, w in keep:
                nw = w / total
                if abs(nw - w) > 1e-6:
                    vgs[gi].add([v.index], nw, "REPLACE")
    return trimmed


def remove_empty_vertex_groups(ob):
    used = set()
    for v in ob.data.vertices:
        for g in v.groups:
            if g.weight > 0.0:
                used.add(g.group)
    names = [vg.name for vg in ob.vertex_groups if vg.index not in used]
    for n in names:
        ob.vertex_groups.remove(ob.vertex_groups[n])
    return len(names)


# ---------------------------------------------------------------- textures
def downscale_images(max_side):
    """Scale every image whose longer side is over max_side down to fit it, aspect
    kept. Scaling marks the image dirty, so the exporter re-encodes it from the
    new pixels instead of copying the original embedded bytes."""
    scaled = []
    for img in bpy.data.images:
        w, h = int(img.size[0]), int(img.size[1])
        if w <= 0 or h <= 0 or max(w, h) <= max_side:
            continue
        k = max_side / float(max(w, h))
        nw, nh = max(1, int(round(w * k))), max(1, int(round(h * k)))
        img.scale(nw, nh)
        scaled.append({"image": img.name, "from": [w, h], "to": [nw, nh]})
    return scaled


def image_dims(raw):
    """(width, height) of PNG, baseline/progressive JPEG or WebP bytes, else None."""
    if raw[:8] == b"\x89PNG\r\n\x1a\n" and len(raw) >= 24:
        return list(struct.unpack(">II", raw[16:24]))
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP" and len(raw) >= 30:
        chunk = raw[12:16]
        if chunk == b"VP8X":  # extended: 24-bit canvas width - 1 and height - 1
            return [int.from_bytes(raw[24:27], "little") + 1, int.from_bytes(raw[27:30], "little") + 1]
        if chunk == b"VP8L" and raw[20] == 0x2F:  # lossless: 14-bit width - 1, height - 1
            bits = int.from_bytes(raw[21:25], "little")
            return [(bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1]
        if chunk == b"VP8 " and raw[23:26] == b"\x9d\x01\x2a":  # lossy key frame
            return [int.from_bytes(raw[26:28], "little") & 0x3FFF, int.from_bytes(raw[28:30], "little") & 0x3FFF]
        return None
    if raw[:2] == b"\xff\xd8":
        k = 2
        while k + 9 < len(raw):
            if raw[k] != 0xFF:
                k += 1
                continue
            marker = raw[k + 1]
            if marker == 0xFF:  # fill byte
                k += 1
                continue
            if marker in (0xC0, 0xC1, 0xC2):  # start of frame: height, then width
                h, w = struct.unpack(">HH", raw[k + 5:k + 9])
                return [w, h]
            if marker == 0x01 or 0xD0 <= marker <= 0xD9:  # markers without a length
                k += 2
                continue
            k += 2 + struct.unpack(">H", raw[k + 2:k + 4])[0]
    return None


# ---------------------------------------------------------------- report helpers
def rest_bbox(meshes, armatures):
    saved = {a.name: a.data.pose_position for a in armatures}
    for a in armatures:
        a.data.pose_position = "REST"
    bpy.context.view_layer.update()
    dg = bpy.context.evaluated_depsgraph_get()
    lo = [math.inf] * 3
    hi = [-math.inf] * 3
    for ob in meshes:
        ev = ob.evaluated_get(dg)
        me = ev.to_mesh()
        mw = ev.matrix_world
        for v in me.vertices:
            w = mw @ v.co
            for i in range(3):
                lo[i] = min(lo[i], w[i])
                hi[i] = max(hi[i], w[i])
        ev.to_mesh_clear()
    for a in armatures:
        a.data.pose_position = saved[a.name]
    bpy.context.view_layer.update()
    if lo[0] == math.inf:
        return None
    # Blender is Z-up; report in glTF terms too (Y-up).
    return {"min_blender": [round(x, 4) for x in lo], "max_blender": [round(x, 4) for x in hi],
            "height": round(hi[2] - lo[2], 4), "width_x": round(hi[0] - lo[0], 4),
            "depth": round(hi[1] - lo[1], 4)}


def read_glb(path):
    """(json, binary chunk or b'') of a GLB file."""
    with open(path, "rb") as f:
        data = f.read()
    magic, _version, _length = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF":
        raise ValueError("not a GLB: %s" % path)
    off = 12
    js, binary = None, b""
    while off + 8 <= len(data):
        clen, ctype = struct.unpack_from("<II", data, off)
        if ctype == 0x4E4F534A:  # JSON
            js = json.loads(data[off + 8:off + 8 + clen].decode("utf-8"))
        elif ctype == 0x004E4942:  # BIN
            binary = data[off + 8:off + 8 + clen]
        off += 8 + clen
    if js is None:
        raise ValueError("GLB has no JSON chunk: %s" % path)
    return js, binary


def read_glb_json(path):
    return read_glb(path)[0]


def glb_images(j, binary):
    """Each embedded image: name, mime type, bytes and pixel size."""
    out = []
    views = j.get("bufferViews", [])
    for img in j.get("images", []):
        entry = {"name": img.get("name", ""), "mime": img.get("mimeType", ""), "bytes": None, "size": None}
        if "bufferView" in img and binary:
            bv = views[img["bufferView"]]
            start = bv.get("byteOffset", 0)
            raw = binary[start:start + bv["byteLength"]]
            entry["bytes"] = len(raw)
            entry["size"] = image_dims(raw)
        out.append(entry)
    return out


def glb_summary(path):
    j, binary = read_glb(path)
    acc = j.get("accessors", [])
    tris = 0
    for m in j.get("meshes", []):
        for pr in m.get("primitives", []):
            if pr.get("mode", 4) != 4:
                continue
            n = acc[pr["indices"]]["count"] if "indices" in pr else acc[pr["attributes"]["POSITION"]]["count"]
            tris += n // 3
    joints = set()
    for s in j.get("skins", []):
        joints.update(s.get("joints", []))
    clips = []
    for a in j.get("animations", []):
        dur = 0.0
        for s in a.get("samplers", []):
            mx = acc[s["input"]].get("max")
            if mx:
                dur = max(dur, float(mx[0]))
        clips.append({"name": a.get("name", ""), "duration": round(dur, 4),
                      "channels": len(a.get("channels", []))})
    morphs = []
    for m in j.get("meshes", []):
        names = (m.get("extras") or {}).get("targetNames")
        if names:
            morphs.append({"mesh": m.get("name"), "targets": names})
    return {"triangles": tris, "bones": len(joints), "skins": len(j.get("skins", [])),
            "clips": clips, "materials": [m.get("name") for m in j.get("materials", [])],
            "morph_targets": morphs, "images": glb_images(j, binary), "bytes": os.path.getsize(path)}


# ---------------------------------------------------------------- export
def export_glb(final_path, validate=None, image_format="AUTO", image_quality=90):
    out_dir = os.path.dirname(os.path.abspath(final_path))
    os.makedirs(out_dir, exist_ok=True)
    tmp = os.path.join(out_dir, ".%s.%d.tmp.glb" % (os.path.basename(final_path), os.getpid()))
    wanted = dict(
        filepath=tmp, export_format="GLB", export_yup=True, export_apply=True,
        use_selection=False, export_cameras=False, export_lights=False,
        export_extras=False, export_animations=True, export_animation_mode="ACTIONS",
        export_anim_single_armature=True, export_force_sampling=True,
        export_skins=True, export_influence_nb=MAX_INFLUENCES, export_all_influences=False,
        export_morph=True, export_materials="EXPORT", export_image_format=image_format,
        export_image_quality=image_quality, export_jpeg_quality=image_quality,
        export_texcoords=True, export_normals=True, export_tangents=False,
        export_draco_mesh_compression_enable=False,
    )
    try:
        bpy.ops.export_scene.gltf(**op_kwargs(bpy.ops.export_scene.gltf, wanted))
        if not os.path.exists(tmp):
            raise RuntimeError("glTF exporter wrote no file")
        problems = validate(tmp) if validate else []
        if problems:
            raise RuntimeError("export failed validation, %s left unchanged: %s"
                               % (os.path.basename(final_path), "; ".join(problems)))
        os.replace(tmp, final_path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


# ---------------------------------------------------------------- main
def main():
    args = parse_args()
    inp = os.path.abspath(args.inp)
    out = os.path.abspath(args.out)
    anims = [os.path.abspath(a) for a in args.anim]
    for path in [inp] + anims:
        if not os.path.isfile(path):
            raise FileNotFoundError("input not found: %s" % path)

    reset_scene()
    fps = set_scene_fps([inp] + anims)
    import_model(inp)

    meshes = [o for o in bpy.data.objects if o.type == "MESH"]
    armatures = [o for o in bpy.data.objects if o.type == "ARMATURE"]
    for act in bpy.data.actions:  # never let a purge drop a clip
        act.use_fake_user = True
    merged = []
    if anims:
        if len(armatures) != 1:
            raise ValueError("--anim needs exactly one armature in --in, found %d" % len(armatures))
        base_bones = set(armatures[0].data.bones.keys())
        for path in anims:
            merged += import_animation_file(path, armatures[0], base_bones)
    renamed = {}
    for old, new in args.renames.items():
        act = bpy.data.actions.get(old)
        if act is None:
            raise ValueError("--rename: no clip named %r (clips: %s)"
                             % (old, ", ".join(sorted(a.name for a in bpy.data.actions))))
        act.name = new
        renamed[old] = act.name
        for m in merged:
            if m["action"] == old:
                m["action"] = act.name
    snapped_ranges = snap_action_ranges()
    in_place = make_in_place(armatures[0], list(bpy.data.actions)) if args.in_place and armatures else None
    in_actions = sorted(a.name for a in bpy.data.actions)
    tris_in = sum(mesh_tris(o.data) for o in meshes)

    skipped = []
    if args.max_tris > 0 and tris_in > args.max_tris:
        skipped = decimate(meshes, args.max_tris)

    trimmed = 0
    removed_groups = 0
    for ob in meshes:
        arm = armature_of(ob)
        if arm is not None:
            bones = set(arm.data.bones.keys())
            trimmed += limit_and_normalize_weights(ob, bones)
            removed_groups += remove_empty_vertex_groups(ob)
        if len(ob.material_slots) > 1:
            with ctx(ob):
                bpy.ops.object.material_slot_remove_unused()

    bpy.data.orphans_purge(do_local_ids=True, do_linked_ids=True, do_recursive=True)
    # after the purge, so the copies of the maps that came in with each --anim file are gone
    scaled = downscale_images(args.max_texture) if args.max_texture > 0 else []

    height = rest_bbox(meshes, armatures)

    def validate(tmp):
        s = glb_summary(tmp)
        problems = []
        if s["triangles"] == 0:
            problems.append("no triangles")
        got = {c["name"] for c in s["clips"]}
        lost = [n for n in in_actions if n not in got]
        if lost:
            problems.append("clips missing from the export: %s" % ", ".join(lost))
        if args.max_texture > 0:
            for im in s["images"]:
                if not im["size"]:  # fail closed: an unreadable size could be over the limit
                    problems.append("texture %s (%s): size unreadable, cannot check --max-texture %d"
                                    % (im["name"], im["mime"] or "unknown type", args.max_texture))
                elif max(im["size"]) > args.max_texture:
                    problems.append("texture %s is %dx%d, over --max-texture %d"
                                    % (im["name"], im["size"][0], im["size"][1], args.max_texture))
        return problems

    export_glb(out, validate, args.image_format, args.image_quality)

    summary = glb_summary(out)
    report = {
        "input": inp,
        "output": out,
        "triangles_in": tris_in,
        "triangles": summary["triangles"],
        "max_tris": args.max_tris,
        "decimation_skipped_shape_key_meshes": skipped,
        "vertices_over_4_weights_trimmed": trimmed,
        "empty_vertex_groups_removed": removed_groups,
        "bones": summary["bones"],
        "skins": summary["skins"],
        "clips": summary["clips"],
        "clip_count": len(summary["clips"]),
        "actions_imported": len(in_actions),
        "materials": summary["materials"],
        "morph_targets": summary["morph_targets"],
        "rest_bbox": height,
        "rest_height": height["height"] if height else None,
        "bytes": summary["bytes"],
        "fps": fps,
        "frame_ranges_snapped": snapped_ranges,
        "merged_animations": merged,
        "renamed": renamed,
        "in_place": in_place,
        "textures": summary["images"],
        "textures_scaled": scaled,
        "image_format": args.image_format,
        "image_quality": args.image_quality,
    }
    if len(summary["clips"]) < len(in_actions):
        report["warning"] = "fewer clips exported (%d) than actions imported (%d)" % (
            len(summary["clips"]), len(in_actions))
    text = json.dumps(report, indent=2)
    print(REPORT_TAG + json.dumps(report))
    print(text)
    if args.report:
        with open(args.report, "w") as f:
            f.write(text + "\n")


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except BaseException as e:
        traceback.print_exc()
        print("optimize_glb: FAILED: %s: %s" % (type(e).__name__, e))
        sys.exit(1)
