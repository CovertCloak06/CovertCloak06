"""Split a one-piece vehicle model into a hull and a turning turret.

Meshy returns a tank as a single mesh. The game needs the turret on its own
pivot so it can track targets while the hull drives. This script imports the
model, turns it to the game's facing, cuts it at the turret ring and writes a
GLB with this node tree:

  veh_<stem>                 root Empty: footprint centre at ground level
    <stem>_hull              hull and tracks (mesh)
    turret_head              yaw pivot (Empty) at the turret ring centre
      turret_mesh            the turret and its barrels (mesh)
      muzzle_upper / muzzle_lower    barrel tips (Empties): stacked barrels;
                                     muzzle_left / muzzle_right side by side,
                                     muzzle_0, muzzle_1 ... otherwise

  blender -b --factory-startup --python-exit-code 1 --python tools/blender/split_turret.py -- \
      --in assets-src/meshy/tank/tank_model.glb --out site/last-light/3d/assets/tank.glb \
      --length 4.4 --max-texture 1024 --image-format JPEG [--report r.json] [--check check.png]

How it finds the parts:
  * Forward is the horizontal direction in which the upper half of the model
    reaches furthest past the lower half (the barrels overhang the hull).
    --forward overrides it (+X, -X, +Y or -Y, in Blender axes after import).
  * The model is turned so forward is Blender -Y (+Z in three.js, the game's
    front), centred on the hull's footprint and stood on the ground (z = 0).
  * The turret ring is the horizontal plane, between 30% and 75% of the
    height, that the fewest faces cross: the gap between the hull deck and
    the turret floor. Every face whose centre lies above that plane, inside
    the turret's footprint, goes to the turret.
  * The pivot is the centre of the faces that cross the ring plane (the ring
    wall itself); with none, the centre of the turret's lowest band.
  * Muzzles sit at the front-most point, one on each barrel's axis. The axes
    come from thin slabs cut across the front quarter of the model, where the
    barrel walls form one run of heights (or widths) per barrel.

Meters, Blender Z-up; the glTF exporter writes Y-up: (x, y, z) -> (x, z, -y).
The GLB goes to a temporary file first and is moved into place only after it
exported, so a failed run never replaces a good asset. Exit status is non-zero
on any failure (pass --python-exit-code 1 to Blender as well).
"""

import argparse
import json
import math
import os
import sys

import bmesh
import bpy
from mathutils import Matrix, Vector


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser(prog="split_turret.py")
    p.add_argument("--in", dest="inp", required=True, help="one-piece vehicle .glb/.gltf")
    p.add_argument("--out", required=True, help="output .glb")
    p.add_argument("--forward", default="auto", choices=("auto", "+X", "-X", "+Y", "-Y"),
                   help="direction the barrels point after import (default: detect)")
    p.add_argument("--length", type=float, default=0.0,
                   help="scale so the overall length (barrels included) is this many meters; 0 keeps the size")
    p.add_argument("--ring", type=float, default=-1.0,
                   help="turret ring height as a fraction of the model's height (default: detect)")
    p.add_argument("--max-texture", type=int, default=0, help="scale images down to this many px (0 = keep)")
    p.add_argument("--image-format", choices=("AUTO", "JPEG", "WEBP"), default="AUTO")
    p.add_argument("--image-quality", type=int, default=90)
    p.add_argument("--report", default="", help="optional path for a JSON report")
    p.add_argument("--check", default="", help="optional PNG: renders with the turret at 0 and 60 degrees")
    return p.parse_args(argv)


def op_kwargs(op, wanted):
    """Keep only the options this Blender version's operator knows about."""
    props = {p.identifier for p in op.get_rna_type().properties}
    return {k: v for k, v in wanted.items() if k in props}


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def import_single_mesh(path):
    bpy.ops.import_scene.gltf(filepath=path)
    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    if not meshes:
        raise RuntimeError("no mesh in %s" % path)
    for o in bpy.context.scene.objects:
        o.select_set(False)
    # Bake every object transform into its mesh, then join everything into one.
    for o in meshes:
        o.data.transform(o.matrix_world)
        o.parent = None
        o.matrix_world = Matrix.Identity(4)
    for o in list(bpy.context.scene.objects):
        if o.type != "MESH":
            bpy.data.objects.remove(o, do_unlink=True)
    if len(meshes) > 1:
        for o in meshes:
            o.select_set(True)
        bpy.context.view_layer.objects.active = meshes[0]
        bpy.ops.object.join()
    ob = meshes[0]
    ob.select_set(False)
    return ob


def bbox(points):
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    zs = [p[2] for p in points]
    return (min(xs), min(ys), min(zs)), (max(xs), max(ys), max(zs))


def detect_forward(me):
    """The horizontal direction in which the upper half overhangs the lower half most."""
    zs = sorted(v.co.z for v in me.vertices)
    zmid = zs[len(zs) // 2]
    upper = [v.co for v in me.vertices if v.co.z > zmid]
    lower = [v.co for v in me.vertices if v.co.z <= zmid]
    (ux0, uy0, _), (ux1, uy1, _) = bbox(upper)
    (lx0, ly0, _), (lx1, ly1, _) = bbox(lower)
    over = {"+X": ux1 - lx1, "-X": lx0 - ux0, "+Y": uy1 - ly1, "-Y": ly0 - uy0}
    best = max(over, key=over.get)
    return best, over


# Rotation about Z that takes each forward direction to Blender -Y.
TURN = {"-Y": 0.0, "+X": -math.pi / 2, "-X": math.pi / 2, "+Y": math.pi}


def face_spans(bm):
    """(centre, zmin, zmax) for every face."""
    out = []
    for f in bm.faces:
        zs = [v.co.z for v in f.verts]
        out.append((f.calc_center_median(), min(zs), max(zs)))
    return out


def find_ring(spans, height, fraction):
    """Height of the plane the fewest faces cross, searched over 30%-75% of the height."""
    if fraction >= 0:
        z = fraction * height
        return z, sum(1 for _, a, b in spans if a < z < b), [z, z]
    step = 0.002 * height
    best, band = None, []
    z = 0.30 * height
    while z <= 0.75 * height:
        n = sum(1 for _, a, b in spans if a < z < b)
        if best is None or n < best:
            best, band = n, [z, z]
        elif n == best and abs(z - band[1] - step) < 1e-9:
            band[1] = z
        z += step
    return 0.5 * (band[0] + band[1]), best, band


def split_runs(points, axis, gap):
    """Groups of points along one axis ("x" or "z"), split wherever the sorted
    coordinates leave a gap wider than `gap`."""
    pts = sorted(points, key=lambda v: getattr(v, axis))
    runs = [[pts[0]]]
    for a, b in zip(pts, pts[1:]):
        if getattr(b, axis) - getattr(a, axis) > gap:
            runs.append([])
        runs[-1].append(b)
    return runs


def find_barrels(tv, front, length, height):
    """Barrel axes as (x, z) centres. Thin slabs cut across the barrels over the
    front quarter of the model; in each, the barrel walls give one run of
    coordinates per barrel (split on gaps of 3% of the height). Muzzle brakes
    and clamps break that pattern in a few slabs, so the most common number of
    runs wins, on whichever axis (z: stacked, x: side by side) shows more, and
    the centres are averaged over the slabs that agree."""
    thick, gap = 0.007 * length, 0.03 * height
    slabs = []
    d = 0.0
    while d < 0.25 * length:
        sl = [v for v in tv if front + d <= v.y < front + d + thick]
        if len(sl) >= 6:
            slabs.append(sl)
        d += thick
    if not slabs:
        raise RuntimeError("no barrel geometry found at the front of the turret")
    best = None
    for axis in ("z", "x"):
        counts = {}
        for sl in slabs:
            n = len(split_runs(sl, axis, gap))
            counts[n] = counts.get(n, 0) + 1
        mode = max(counts, key=lambda n: (counts[n], -n))
        if best is None or mode > best[1]:
            best = (axis, mode)
    axis, k = best
    sums = [[0.0, 0.0, 0] for _ in range(k)]
    for sl in slabs:
        runs = split_runs(sl, axis, gap)
        if len(runs) != k:
            continue
        for i, run in enumerate(runs):
            sums[i][0] += sum(v.x for v in run)
            sums[i][1] += sum(v.z for v in run)
            sums[i][2] += len(run)
    return [(sx / n, sz / n) for sx, sz, n in sums if n], axis


def main():
    args = parse_args()
    reset_scene()
    ob = import_single_mesh(args.inp)
    me = ob.data
    report = {"input": os.path.abspath(args.inp), "output": os.path.abspath(args.out)}
    report["triangles"] = sum(len(p.vertices) - 2 for p in me.polygons)

    # 1. Facing: barrels to Blender -Y.
    if args.forward == "auto":
        fwd, over = detect_forward(me)
        report["overhang"] = {k: round(v, 4) for k, v in over.items()}
    else:
        fwd = args.forward
    report["forward_found"] = fwd
    me.transform(Matrix.Rotation(TURN[fwd], 4, "Z"))

    # 2. Scale, then stand on the ground and centre on the hull's footprint.
    (x0, y0, z0), (x1, y1, z1) = bbox([v.co for v in me.vertices])
    if args.length > 0:
        k = args.length / (y1 - y0)
        me.transform(Matrix.Scale(k, 4))
        report["scale"] = round(k, 5)
    (x0, y0, z0), (x1, y1, z1) = bbox([v.co for v in me.vertices])
    height = z1 - z0
    lower = [v.co for v in me.vertices if v.co.z < z0 + 0.45 * height]
    (hx0, hy0, _), (hx1, hy1, _) = bbox(lower)
    shift = Vector((-(hx0 + hx1) / 2, -(hy0 + hy1) / 2, -z0))
    me.transform(Matrix.Translation(shift))
    (x0, y0, z0), (x1, y1, z1) = bbox([v.co for v in me.vertices])
    report["size_m"] = [round(x1 - x0, 4), round(y1 - y0, 4), round(z1 - z0, 4)]
    report["hull_footprint_m"] = [round(hx1 - hx0, 4), round(hy1 - hy0, 4)]

    # 3. Turret ring.
    bm = bmesh.new()
    bm.from_mesh(me)
    bm.faces.ensure_lookup_table()
    spans = face_spans(bm)
    ring_z, crossing, band = find_ring(spans, height, args.ring)
    report["ring_height_m"] = round(ring_z, 4)
    report["ring_fraction"] = round(ring_z / height, 4)
    report["ring_band_m"] = [round(band[0], 4), round(band[1], 4)]
    report["faces_crossing_ring"] = crossing

    # Footprint of the turret: everything just above the ring (barrels included).
    low = [c for c, a, b in spans if ring_z < c.z < ring_z + 0.15 * height]
    if not low:
        raise RuntimeError("nothing above the ring plane: the turret was not found")
    (fx0, fy0, _), (fx1, fy1, _) = bbox(low)
    pad = 0.05 * max(fx1 - fx0, fy1 - fy0)
    fx0, fy0, fx1, fy1 = fx0 - pad, fy0 - pad, fx1 + pad, fy1 + pad
    above = [i for i, (c, a, b) in enumerate(spans) if c.z > ring_z]
    turret = [i for i in above if fx0 <= spans[i][0].x <= fx1 and fy0 <= spans[i][0].y <= fy1]
    report["faces_above_ring_kept_on_hull"] = len(above) - len(turret)
    report["turret_faces"] = len(turret)
    report["hull_faces"] = len(spans) - len(turret)

    # Pivot: the centre of the ring wall, else of the turret's lowest band.
    wall = [c for c, a, b in spans if a < ring_z < b]
    if wall:
        (wx0, wy0, _), (wx1, wy1, _) = bbox(wall)
        report["pivot_from"] = "ring wall (%d faces)" % len(wall)
    else:
        floor = [spans[i][0] for i in turret if spans[i][0].z < ring_z + 0.05 * height]
        floor = [c for c in floor if c.y > fy0 + 0.25 * (fy1 - fy0)]  # leave the barrels out
        (wx0, wy0, _), (wx1, wy1, _) = bbox(floor or [spans[i][0] for i in turret])
        report["pivot_from"] = "turret floor"
    pivot = Vector(((wx0 + wx1) / 2, (wy0 + wy1) / 2, ring_z))
    report["pivot_m"] = [round(c, 4) for c in pivot]

    # 4. Separate the turret into its own mesh: two copies of the model, each with
    # the other part's faces deleted (UVs and materials come along).
    keep = set(turret)
    tur_me = bpy.data.meshes.new("turret_mesh")
    for mat in me.materials:
        tur_me.materials.append(mat)
    for target, drop in ((tur_me, lambda i: i not in keep), (me, lambda i: i in keep)):
        part = bm.copy()
        part.faces.ensure_lookup_table()
        bmesh.ops.delete(part, geom=[f for f in part.faces if drop(f.index)], context="FACES")
        part.to_mesh(target)
        part.free()
    bm.free()
    tur = bpy.data.objects.new("turret_mesh", tur_me)
    bpy.context.scene.collection.objects.link(tur)
    stem = os.path.splitext(os.path.basename(args.out))[0]
    ob.name = ob.data.name = "%s_hull" % stem
    tur.name = tur.data.name = "turret_mesh"

    # 5. Node tree: root -> hull, turret_head -> turret_mesh + muzzles.
    root = bpy.data.objects.new("veh_%s" % stem, None)
    bpy.context.scene.collection.objects.link(root)
    head = bpy.data.objects.new("turret_head", None)
    bpy.context.scene.collection.objects.link(head)
    head.location = pivot
    head.parent = root
    ob.parent = root
    tur.data.transform(Matrix.Translation(-pivot))
    tur.parent = head

    # Muzzles: one per barrel, placed at the front-most point on each barrel's axis.
    tv = [v.co for v in tur.data.vertices]
    front = min(v.y for v in tv)
    centres, axis = find_barrels(tv, front, y1 - y0, height)
    report["barrel_axis"] = axis
    # Highest first; side by side, the tank's left (+X when facing -Y) first.
    centres.sort(key=lambda c: (-c[1], c[0]) if axis == "z" else (-c[0], -c[1]))
    if len(centres) == 2:
        names = ["muzzle_upper", "muzzle_lower"] if axis == "z" else ["muzzle_left", "muzzle_right"]
    else:
        names = ["muzzle_%d" % i for i in range(len(centres))]
    report["muzzles"] = {}
    for name, (cx, cz) in zip(names, centres):
        e = bpy.data.objects.new(name, None)
        bpy.context.scene.collection.objects.link(e)
        e.parent = head
        e.location = Vector((cx, front, cz))
        report["muzzles"][name] = [round(c, 4) for c in e.location]

    tb0, tb1 = bbox([v.co for v in tur.data.vertices])
    report["turret_bbox_local_m"] = [[round(c, 4) for c in tb0], [round(c, 4) for c in tb1]]
    report["turret_reach_m"] = round(max(math.hypot(v.co.x, v.co.y) for v in tur.data.vertices), 4)

    # 6. Textures, then export to a temporary file and move it into place.
    scaled = []
    if args.max_texture > 0:
        for img in bpy.data.images:
            w, h = int(img.size[0]), int(img.size[1])
            if w > 0 and h > 0 and max(w, h) > args.max_texture:
                k = args.max_texture / float(max(w, h))
                img.scale(max(1, round(w * k)), max(1, round(h * k)))
                scaled.append({"image": img.name, "from": [w, h], "to": [int(img.size[0]), int(img.size[1])]})
    report["textures_scaled"] = scaled

    if args.check:
        render_check(head, args.check, height, max(x1 - x0, y1 - y0))

    out_dir = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(out_dir, exist_ok=True)
    tmp = os.path.join(out_dir, ".%s.%d.tmp.glb" % (os.path.basename(args.out), os.getpid()))
    head.rotation_euler = (0, 0, 0)
    wanted = dict(
        filepath=tmp, export_format="GLB", export_yup=True, export_apply=False,
        use_selection=False, export_cameras=False, export_lights=False, export_extras=False,
        export_animations=False, export_skins=False, export_morph=False,
        export_materials="EXPORT", export_image_format=args.image_format,
        export_image_quality=args.image_quality, export_jpeg_quality=args.image_quality,
        export_texcoords=True, export_normals=True, export_tangents=False,
        export_draco_mesh_compression_enable=False,
    )
    try:
        bpy.ops.export_scene.gltf(**op_kwargs(bpy.ops.export_scene.gltf, wanted))
        if not os.path.exists(tmp):
            raise RuntimeError("glTF exporter wrote no file")
        os.replace(tmp, args.out)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    report["bytes"] = os.path.getsize(args.out)

    text = json.dumps(report, indent=2)
    print(text)
    if args.report:
        with open(args.report, "w", encoding="utf-8") as f:
            f.write(text + "\n")


def render_check(head, path, height, length):
    """Two Cycles renders: turret straight, then turned 60 degrees."""
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = 16
    sc.cycles.use_denoising = True
    sc.render.resolution_x, sc.render.resolution_y = 640, 480
    world = bpy.data.worlds.new("check")
    world.use_nodes = True
    world.node_tree.nodes["Background"].inputs[0].default_value = (0.32, 0.33, 0.38, 1)
    sc.world = world
    sun = bpy.data.objects.new("sun", bpy.data.lights.new("sun", "SUN"))
    sun.data.energy = 4.0
    sun.rotation_euler = (math.radians(40), math.radians(10), math.radians(30))
    sc.collection.objects.link(sun)
    cam = bpy.data.objects.new("cam", bpy.data.cameras.new("cam"))
    sc.collection.objects.link(cam)
    sc.camera = cam
    d = 1.7 * length
    cam.location = (d * 0.75, -d * 0.75, d * 0.55)
    direction = Vector((0, 0, height * 0.35)) - cam.location
    cam.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    shots = []
    base, ext = os.path.splitext(path)
    for deg in (0, 60):
        head.rotation_euler = (0, 0, math.radians(deg))
        sc.render.filepath = "%s_%d%s" % (base, deg, ext or ".png")
        bpy.ops.render.render(write_still=True)
        shots.append(sc.render.filepath)
    for o in (sun, cam):
        bpy.data.objects.remove(o, do_unlink=True)
    sc.render.filepath = path
    print("check renders:", shots)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001 - report and exit non-zero
        import traceback
        traceback.print_exc()
        print("split_turret.py failed: %s" % e, file=sys.stderr)
        sys.exit(1)
