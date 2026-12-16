"""Preview renders of game GLBs (Cycles, CPU) for checking assets by eye.

Imports each GLB into an empty scene, frames it with a three-quarter view
from the front-right (the game's front is Blender -Y), lights it with a cool
moonlight key and a warm fill over a dark background, and renders a PNG.
Optionally tiles every render into one contact sheet.

  blender -b --factory-startup --python tools/blender/render_previews.py -- \
      --out /tmp/previews [--prefix kit_] [--sheet kit_all.png] \
      [--samples 24] [--size 640x480] [--elev 35] [--azim -40] a.glb b.glb ...

Output names: <out>/<prefix><stem>.png, where a stem like bld_reactor drops
its bld_ prefix (kit_reactor.png).
"""

import argparse
import math
import os
import sys

import bpy
from mathutils import Vector


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser(prog="render_previews.py")
    p.add_argument("glbs", nargs="+")
    p.add_argument("--out", required=True)
    p.add_argument("--prefix", default="kit_")
    p.add_argument("--sheet", default="", help="file name of a contact sheet of all renders")
    p.add_argument("--cols", type=int, default=3)
    p.add_argument("--samples", type=int, default=24)
    p.add_argument("--size", default="640x480")
    p.add_argument("--elev", type=float, default=35.0, help="camera elevation, degrees")
    p.add_argument("--azim", type=float, default=-40.0,
                   help="camera azimuth from +X toward +Y, degrees (-40 = front-right)")
    p.add_argument("--lens", type=float, default=50.0)
    return p.parse_args(argv)


def reset():
    for ob in list(bpy.data.objects):
        bpy.data.objects.remove(ob, do_unlink=True)
    for coll in (bpy.data.meshes, bpy.data.materials, bpy.data.lights, bpy.data.cameras,
                 bpy.data.images, bpy.data.actions, bpy.data.worlds):
        for b in list(coll):
            coll.remove(b)


def setup_render(scene, args):
    w, h = (int(v) for v in args.size.lower().split("x"))
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = args.samples
    scene.cycles.use_denoising = True
    try:
        scene.cycles.denoiser = "OPENIMAGEDENOISE"
    except TypeError:
        pass
    scene.cycles.max_bounces = 6
    scene.render.resolution_x, scene.render.resolution_y = w, h
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = "PNG"
    # AgX keeps hot emissives from clipping; the Punchy look keeps them saturated.
    for vt, look in (("AgX", "AgX - Punchy"), ("Filmic", "Medium High Contrast"), ("Standard", "None")):
        try:
            scene.view_settings.view_transform = vt
            scene.view_settings.look = look
            break
        except TypeError:
            continue
    world = bpy.data.worlds.new("bg")
    scene.world = world
    if hasattr(world, "use_nodes") and not world.use_nodes:
        world.use_nodes = True
    # The camera sees a near-black backdrop; every other ray sees a dim blue-grey
    # sky, which stands in for the game's ambient/hemisphere light.
    nt = world.node_tree
    bg = nt.nodes.get("Background")
    bg.inputs["Color"].default_value = (0.010, 0.013, 0.020, 1.0)
    bg.inputs["Strength"].default_value = 1.0
    amb = nt.nodes.new("ShaderNodeBackground")
    amb.inputs["Color"].default_value = (0.11, 0.12, 0.14, 1.0)
    amb.inputs["Strength"].default_value = 1.0
    mix = nt.nodes.new("ShaderNodeMixShader")
    path = nt.nodes.new("ShaderNodeLightPath")
    out = next(n for n in nt.nodes if n.type == "OUTPUT_WORLD")
    nt.links.new(path.outputs["Is Camera Ray"], mix.inputs["Fac"])
    nt.links.new(amb.outputs["Background"], mix.inputs[1])
    nt.links.new(bg.outputs["Background"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])


def bounds():
    lo = Vector((math.inf,) * 3)
    hi = Vector((-math.inf,) * 3)
    for ob in bpy.data.objects:
        if ob.type != "MESH":
            continue
        for c in ob.bound_box:
            w = ob.matrix_world @ Vector(c)
            lo = Vector(map(min, lo, w))
            hi = Vector(map(max, hi, w))
    return lo, hi


def add_light(name, kind, energy, color, loc, rot=None, size=None):
    ld = bpy.data.lights.new(name, kind)
    ld.energy = energy
    ld.color = color
    if size is not None:
        if kind == "AREA":
            ld.size = size
        else:
            ld.shadow_soft_size = size
    ob = bpy.data.objects.new(name, ld)
    bpy.context.scene.collection.objects.link(ob)
    ob.location = loc
    if rot is not None:
        ob.rotation_euler = rot
    return ob


def aim(ob, target):
    d = Vector(target) - ob.location
    ob.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()


def stage(args):
    lo, hi = bounds()
    center = (lo + hi) / 2
    radius = (hi - lo).length / 2
    cam_d = bpy.data.cameras.new("cam")
    cam_d.lens = args.lens
    cam = bpy.data.objects.new("cam", cam_d)
    bpy.context.scene.collection.objects.link(cam)
    bpy.context.scene.camera = cam
    el, az = math.radians(args.elev), math.radians(args.azim)
    d = Vector((math.cos(el) * math.cos(az), math.cos(el) * math.sin(az), math.sin(el)))
    sensor = cam_d.sensor_width
    w, h = bpy.context.scene.render.resolution_x, bpy.context.scene.render.resolution_y
    fov = 2 * math.atan(sensor / 2 / cam_d.lens) * min(1.0, h / w)
    dist = radius / math.sin(fov / 2) * 0.92
    cam.location = center + d * dist
    aim(cam, center)
    cam_d.clip_end = dist * 4
    # cool moonlight key from the front-left, warm practical fill from the right, cold rim
    key = add_light("moon", "SUN", 3.6, (0.86, 0.90, 1.0), (0, 0, 0), size=0.02)
    key.rotation_euler = (math.radians(50), 0.0, math.radians(-45))
    fill = add_light("warm", "AREA", 800.0 * (radius / 6) ** 2, (1.0, 0.76, 0.52),
                     center + Vector((radius * 1.3, -radius * 0.2, radius * 0.6)), size=radius)
    aim(fill, center)
    rim = add_light("rim", "AREA", 500.0 * (radius / 6) ** 2, (0.55, 0.7, 1.0),
                    center + Vector((-radius * 0.6, radius * 1.4, radius * 0.9)), size=radius)
    aim(rim, center)


def contact_sheet(paths, out_path, cols):
    import numpy as np
    imgs = []
    for p in paths:
        im = bpy.data.images.load(p)
        w, h = im.size
        px = np.array(im.pixels[:], dtype=np.float32).reshape(h, w, 4)
        imgs.append(px)
    h, w = imgs[0].shape[:2]
    rows = (len(imgs) + cols - 1) // cols
    pad = 6
    sheet = np.zeros((rows * h + (rows + 1) * pad, cols * w + (cols + 1) * pad, 4), dtype=np.float32)
    sheet[..., :3] = 0.06
    sheet[..., 3] = 1.0
    for i, px in enumerate(imgs):
        r, c = divmod(i, cols)
        y0 = sheet.shape[0] - (r + 1) * (h + pad)       # Blender images start bottom-left
        x0 = pad + c * (w + pad)
        sheet[y0:y0 + h, x0:x0 + w] = px
    out = bpy.data.images.new("sheet", sheet.shape[1], sheet.shape[0], alpha=True)
    out.pixels = sheet.ravel()
    out.filepath_raw = out_path
    out.file_format = "PNG"
    out.save()


def main():
    args = parse_args()
    os.makedirs(args.out, exist_ok=True)
    written = []
    for glb in args.glbs:
        reset()
        scene = bpy.context.scene
        setup_render(scene, args)
        bpy.ops.import_scene.gltf(filepath=os.path.abspath(glb))
        scene.frame_set(0)
        stage(args)
        stem = os.path.splitext(os.path.basename(glb))[0]
        if stem.startswith("bld_"):
            stem = stem[4:]
        path = os.path.join(os.path.abspath(args.out), "%s%s.png" % (args.prefix, stem))
        scene.render.filepath = path
        bpy.ops.render.render(write_still=True)
        written.append(path)
        print("RENDERED", path)
    if args.sheet:
        sheet = os.path.join(os.path.abspath(args.out), args.sheet)
        contact_sheet(written, sheet, args.cols)
        print("SHEET", sheet)


if __name__ == "__main__":
    main()
