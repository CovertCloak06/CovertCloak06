"""Procedural colony kit for Last Light.

Models the six colony buildings (reactor, greenhouse, habitat, turret,
salvage rig, command tower) to the Blender -> game asset contract and writes
one GLB per building:

  blender -b --factory-startup --python-exit-code 1 \
      --python tools/blender/build_colony_kit.py -- \
      --out site/last-light/3d/assets [--only reactor,turret]

Exit status is 0 only when every building built, exported and passed the
contract checks. Without --python-exit-code 1, Blender itself returns 0 for a
script that died with an uncaught exception; this script also catches its own
errors and calls sys.exit(1), so CI sees the failure either way. A building
that fails is reported and the others still build. Each GLB is exported to a
temporary file, validated, and only then moved over the old one, so a failed
or out-of-contract export never replaces a good asset.

Contract
  * Meters. Blender is Z-up; the glTF exporter writes Y-up: (x, y, z) -> (x, z, -y).
  * Origin = centre of the footprint at ground level. Every building stands on
    an 8 x 8 m deck whose top surface is at 0.4 m and fits inside 8 x 8 m.
  * Root node = an Empty named like the file stem (bld_reactor, ...).
  * Fronts (doors, banners, signs) face Blender -Y, which is +Z in three.js.
  * Named nodes: reactor_core (glowing core mesh); turret_head (yaw pivot,
    barrels along Blender -Y = glTF +Z) with muzzle_L / muzzle_R empties and
    the recoiling barrel_L (+X) / barrel_R (-X) pivots as its children;
    crane_pivot (yaw pivot) with a looping CraneSwing clip; beacon (mesh) and
    radar_pivot (spins about the vertical axis).
  * Signs are real lettering (Blender's built-in font, converted to mesh) in
    emblem_light.
  * Emissive materials are named EMI_amber, EMI_orange, EMI_cyan, EMI_red,
    EMI_green so the game can pulse them. Glass exports with alphaMode BLEND.
  * At most 20k triangles per building. Geometry is joined per material,
    except the named pivots and meshes above.

Runs headless on Blender 4.2 to 5.x. Each GLB is exported to a temporary file
and moved into place with os.replace, so a running game never reads half a file.
"""

import argparse
import json
import math
import os
import random
import struct
import sys
import traceback

import bmesh
import bpy
from mathutils import Euler, Matrix, Quaternion, Vector

DECK = 0.4            # deck top surface height
HALF = 4.0            # half footprint
TRI_BUDGET = 20000
IDS = ("reactor", "greenhouse", "habitat", "turret", "salvage", "command")
TARGET_HEIGHT = {"reactor": 9.0, "command": 12.0, "greenhouse": 5.0,
                 "habitat": 5.0, "salvage": 9.0, "turret": 4.5}
FRONT = (0.0, -1.0)   # buildings face Blender -Y
PI = math.pi
TAU = math.tau


# =============================================================== materials
def srgb(hexstr):
    """'#rrggbb' (sRGB) -> linear RGB tuple for Blender colour sockets."""
    h = hexstr.lstrip("#")

    def lin(v):
        v /= 255.0
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4

    return tuple(lin(int(h[i:i + 2], 16)) for i in (0, 2, 4))


MATERIALS = {
    # name: base colour (sRGB), metallic, roughness, [emission colour, strength], [alpha],
    # [tex: procedural panel/grime texture recipe; the texture carries the colour]
    "steel_dark":    dict(base="#67625b", metal=0.15, rough=0.6,
                          tex=dict(rust="#73401f", rust_amt=0.30, patch=(0.64, 0.80), streak=0.6,
                                   seam=0.5, panel=0.07, grime=0.30)),
    "steel_rust":    dict(base="#68503f", metal=0.0, rough=0.8,
                          tex=dict(rust="#7c3f19", rust_amt=0.45, patch=(0.52, 0.72), streak=0.9,
                                   seam=0.45, panel=0.08, grime=0.34)),
    "plate_red":     dict(base="#82241c", metal=0.1, rough=0.75,
                          tex=dict(rust="#3d3732", rust_amt=0.30, patch=(0.58, 0.76), streak=0.7,
                                   seam=0.35, panel=0.05, grime=0.28)),
    "deck_metal":    dict(base="#5e5a54", metal=0.3, rough=0.7,
                          tex=dict(rust="#5e3f26", rust_amt=0.18, patch=(0.62, 0.80), streak=0.5,
                                   seam=0.45, panel=0.06, grime=0.36)),
    "hazard_yellow": dict(base="#d8a017", metal=0.10, rough=0.60),
    "hazard_black":  dict(base="#161616", metal=0.20, rough=0.70),
    "glass_cyan":    dict(base="#55d8e4", metal=0.00, rough=0.08, alpha=0.30, double=True),
    "plant_green":   dict(base="#3f8a2a", metal=0.00, rough=0.85),
    "emblem_light":  dict(base="#ddd3c2", metal=0.00, rough=0.60),
    "EMI_amber":     dict(base="#ffa030", metal=0.0, rough=0.4, emit="#ff9418", strength=2.2),
    "EMI_orange":    dict(base="#ff7414", metal=0.0, rough=0.4, emit="#ff660e", strength=3.0),
    "EMI_cyan":      dict(base="#30e0ff", metal=0.0, rough=0.3, emit="#20d8ff", strength=2.2),
    "EMI_red":       dict(base="#ff2414", metal=0.0, rough=0.4, emit="#ff1a0a", strength=3.0),
    "EMI_green":     dict(base="#50ff40", metal=0.0, rough=0.4, emit="#40ff30", strength=2.2),
}
TEX_SIZE = 256        # pixels per texture tile
TEX_TILE = 2.0        # meters per tile (box-projected UVs)


def _hex01(hexstr):
    h = hexstr.lstrip("#")
    return [int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]


def _tile_noise(rng, size, nx, ny=None, octaves=4, gain=0.5):
    """Tileable value noise in [0, 1] (rows = y, top first)."""
    import numpy as np
    ny = ny or nx
    acc = np.zeros((size, size), np.float32)
    amp, norm = 1.0, 0.0
    for o in range(octaves):
        gx, gy = nx * 2 ** o, ny * 2 ** o
        grid = rng.random((gy, gx)).astype(np.float32)

        def axis(n):
            c = np.arange(size, dtype=np.float32) * n / size
            i0 = np.floor(c).astype(np.int64) % n
            t = c - np.floor(c)
            return i0, (i0 + 1) % n, t * t * (3 - 2 * t)

        y0, y1, ty = axis(gy)
        x0, x1, tx = axis(gx)
        ty, tx = ty[:, None], tx[None, :]
        top = grid[np.ix_(y0, x0)] * (1 - tx) + grid[np.ix_(y0, x1)] * tx
        bot = grid[np.ix_(y1, x0)] * (1 - tx) + grid[np.ix_(y1, x1)] * tx
        acc += amp * (top * (1 - ty) + bot * ty)
        norm += amp
        amp *= gain
    return acc / norm


def make_texture(name):
    """Panelled, grimy, rust-streaked tile for a material (sRGB, colour baked in)."""
    import numpy as np
    spec = MATERIALS[name]
    t = spec["tex"]
    rng = np.random.default_rng(sum(map(ord, name)) * 104729)
    S = TEX_SIZE
    sm = lambda e0, e1, x: np.clip((x - e0) / (e1 - e0), 0.0, 1.0) ** 2 * (3 - 2 * np.clip((x - e0) / (e1 - e0), 0.0, 1.0))
    y, x = np.mgrid[0:S, 0:S]
    ph, pw = S // 2, S // 2                       # 1 m panels, brick offset rows
    row = y // ph
    xx = (x + (row % 2) * (pw // 2)) % S
    col = xx // pw
    pvar = rng.uniform(-1.0, 1.0, 64)[(row * 8 + col) % 64]
    dy = np.minimum(y % ph, ph - 1 - (y % ph))
    dx = np.minimum(xx % pw, pw - 1 - (xx % pw))
    d = np.minimum(dx, dy).astype(np.float32)
    seam = 1.0 - sm(1.0, 2.6, d)
    lip = sm(2.0, 3.0, d) * (1.0 - sm(3.0, 5.5, d))
    rivet = np.zeros((S, S), np.float32)
    ry = (y % ph).astype(np.float32)
    rx = (xx % pw).astype(np.float32)
    for cy in (6.0, ph - 7.0):
        for k in range(8):
            cx = 8.0 + k * (pw - 16.0) / 7.0
            rivet = np.maximum(rivet, 1.0 - sm(1.0, 2.2, np.hypot(ry - cy, rx - cx)))
    grime = _tile_noise(rng, S, 3, octaves=5)
    fine = _tile_noise(rng, S, 24, octaves=2)
    patches = sm(*t.get("patch", (0.56, 0.74)), _tile_noise(rng, S, 4, octaves=4))
    streak_n = _tile_noise(rng, S, 40, 2, octaves=3)
    below = np.exp(-(y % ph).astype(np.float32) / (0.45 * ph))       # streaks run down from seams
    streaks = sm(0.55, 0.8, streak_n) * below
    base = np.array(_hex01(spec["base"]), np.float32)
    rust = np.array(_hex01(t["rust"]), np.float32)
    shade = 0.80 + t["grime"] * (grime - 0.5) * 1.6 + t["panel"] * pvar + 0.08 * (fine - 0.5)
    col_rgb = base[None, None, :] * shade[..., None]
    rust_w = np.clip(t["rust_amt"] * (patches + t.get("streak", 0.8) * streaks) * (0.7 + 0.6 * fine), 0.0, 0.9)
    col_rgb = col_rgb * (1 - rust_w[..., None]) + rust[None, None, :] * (0.75 + 0.5 * fine[..., None]) * rust_w[..., None]
    col_rgb *= (1.0 - t["seam"] * seam)[..., None]
    col_rgb += (0.10 * lip + 0.12 * rivet)[..., None] * (base[None, None, :] + 0.08)
    col_rgb -= (0.05 * rivet)[..., None]
    img_rgb = np.clip(col_rgb, 0.0, 1.0)
    rgba = np.ones((S, S, 4), np.float32)
    rgba[..., :3] = img_rgb[::-1]                  # Blender pixel rows start at the bottom
    img = bpy.data.images.new("tex_" + name, S, S, alpha=False)
    img.colorspace_settings.name = "sRGB"
    img.pixels.foreach_set(rgba.ravel())
    img.pack()
    return img


def make_material(name):
    spec = MATERIALS[name]
    m = bpy.data.materials.new(name)
    if hasattr(m, "use_nodes") and not m.use_nodes:
        m.use_nodes = True
    nt = m.node_tree
    bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:     # some builds start materials without the default BSDF
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        out = next((n for n in nt.nodes if n.type == "OUTPUT_MATERIAL"), None)
        if out is None:
            out = nt.nodes.new("ShaderNodeOutputMaterial")
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    base = srgb(spec["base"])
    bsdf.inputs["Base Color"].default_value = (*base, 1.0)
    if "tex" in spec:
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = make_texture(name)
        tex.interpolation = "Linear"
        nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Metallic"].default_value = spec["metal"]
    bsdf.inputs["Roughness"].default_value = spec["rough"]
    if "emit" in spec:
        sock = "Emission Color" if "Emission Color" in bsdf.inputs else "Emission"
        bsdf.inputs[sock].default_value = (*srgb(spec["emit"]), 1.0)
        bsdf.inputs["Emission Strength"].default_value = spec["strength"]
    if "alpha" in spec:
        # glTF exporter 4.2+ derives alphaMode from the Alpha socket (constant
        # < 1 -> BLEND); older exporters read blend_method.
        bsdf.inputs["Alpha"].default_value = spec["alpha"]
        if hasattr(m, "surface_render_method"):
            m.surface_render_method = "BLENDED"
        if hasattr(m, "blend_method"):
            try:
                m.blend_method = "BLEND"
            except (TypeError, AttributeError):
                pass
    # Closed solids render single-sided; only glass is double-sided.
    m.use_backface_culling = not spec.get("double", False)
    m.diffuse_color = (*base, spec.get("alpha", 1.0))
    return m


# =============================================================== small math
def V(*a):
    return Vector(a)


def ngon(r, n, rot=0.0, c=(0.0, 0.0)):
    return [(c[0] + r * math.cos(rot + i * TAU / n), c[1] + r * math.sin(rot + i * TAU / n))
            for i in range(n)]


def rect(w, h, c=(0.0, 0.0)):
    x, y = c
    return [(x - w / 2, y - h / 2), (x + w / 2, y - h / 2), (x + w / 2, y + h / 2), (x - w / 2, y + h / 2)]


def chamfer_rect(w, h, ch, c=(0.0, 0.0)):
    x0, y0, x1, y1 = c[0] - w / 2, c[1] - h / 2, c[0] + w / 2, c[1] + h / 2
    return [(x0 + ch, y0), (x1 - ch, y0), (x1, y0 + ch), (x1, y1 - ch),
            (x1 - ch, y1), (x0 + ch, y1), (x0, y1 - ch), (x0, y0 + ch)]


def signed_area(pts):
    return 0.5 * sum(pts[i - 1][0] * pts[i][1] - pts[i][0] * pts[i - 1][1] for i in range(len(pts)))


def clip_x(poly, xmin, xmax):
    """Clip a polygon to the vertical strip xmin <= x <= xmax (Sutherland-Hodgman)."""
    def clip(pts, inside, cross):
        out = []
        for i in range(len(pts)):
            a, b = pts[i - 1], pts[i]
            if inside(b):
                if not inside(a):
                    out.append(cross(a, b))
                out.append(b)
            elif inside(a):
                out.append(cross(a, b))
        return out

    def at_x(x):
        def cross(a, b):
            t = (x - a[0]) / (b[0] - a[0])
            return (x, a[1] + t * (b[1] - a[1]))
        return cross

    poly = clip(poly, lambda p: p[0] >= xmin - 1e-9, at_x(xmin))
    if poly:
        poly = clip(poly, lambda p: p[0] <= xmax + 1e-9, at_x(xmax))
    return poly


def align_z(d):
    """Rotation (4x4) taking +Z onto direction d."""
    d = Vector(d).normalized()
    z = Vector((0.0, 0.0, 1.0))
    dot = d.dot(z)
    if dot > 0.999999:
        return Matrix.Identity(4)
    if dot < -0.999999:
        return Matrix.Rotation(PI, 4, "X")
    return z.rotation_difference(d).to_matrix().to_4x4()


def frame_from_axes(x, y, z, pos):
    M = Matrix.Identity(4)
    for i in range(3):
        M[i][0], M[i][1], M[i][2], M[i][3] = x[i], y[i], z[i], pos[i]
    return M


def wall_frame(pos, facing, spin=0.0):
    """Local XY plane on a vertical surface at pos: X right, Y up, Z = facing (outward)."""
    f = Vector((facing[0], facing[1], 0.0)).normalized()
    up = Vector((0.0, 0.0, 1.0))
    M = frame_from_axes(up.cross(f), up, f, pos)
    if spin:
        M = M @ Matrix.Rotation(spin, 4, "Z")
    return M


def floor_frame(pos, rz=0.0):
    """Local XY plane lying on the floor at pos, Z up; local +Y points to rz + 90 deg."""
    return Matrix.Translation(Vector(pos)) @ Matrix.Rotation(rz, 4, "Z")


def polar(c, r, a, z):
    return Vector((c[0] + r * math.cos(a), c[1] + r * math.sin(a), z))


def dir2(a):
    return (math.cos(a), math.sin(a))


# =============================================================== the kit
class Kit:
    """Geometry for one building, accumulated per (node, material)."""

    def __init__(self, bid):
        self.bid = bid
        self.root = "bld_" + bid
        self.parts = {}
        self.nodes = {"root": {"parent": None, "origin": Vector((0, 0, 0)), "kind": "root"}}
        self.markers = []           # (name, parent node, world location)
        self.rng = random.Random(sum(map(ord, bid)) * 7919)

    # ---- node bookkeeping
    def pivot(self, name, origin, parent="root"):
        self.nodes[name] = {"parent": parent, "origin": Vector(origin), "kind": "empty"}

    def named_mesh(self, name, material, origin, parent="root"):
        self.nodes[name] = {"parent": parent, "origin": Vector(origin), "kind": "mesh",
                            "material": material}

    def marker(self, name, location, parent="root"):
        self.markers.append((name, parent, Vector(location)))

    def bm(self, mat, g="root"):
        node = self.nodes[g]
        if node["kind"] == "mesh" and mat != node["material"]:
            raise ValueError("%s is a single-material node (%s), got %s" % (g, node["material"], mat))
        key = (g, mat)
        if key not in self.parts:
            self.parts[key] = bmesh.new()
        return self.parts[key]

    # ---- primitives (all coordinates in building space)
    def _bevel(self, bm, verts, amount):
        # Ordered de-duplication: a set of BMEdges iterates in memory-address
        # order, which made the bevel output (and the GLB bytes) differ per run.
        edges = list(dict.fromkeys(e for v in verts for e in v.link_edges))
        bmesh.ops.bevel(bm, geom=list(verts) + edges, offset=amount, offset_type="OFFSET",
                        segments=1, profile=0.5, affect="EDGES", clamp_overlap=True)

    def box(self, mat, c, s, rz=0.0, bev=0.0, g="root", rx=0.0, ry=0.0):
        bm = self.bm(mat, g)
        M = (Matrix.Translation(Vector(c)) @ Euler((rx, ry, rz), "XYZ").to_matrix().to_4x4()
             @ Matrix.Diagonal((s[0], s[1], s[2], 1.0)))
        verts = bmesh.ops.create_cube(bm, size=1.0, matrix=M)["verts"]
        if bev > 0:
            self._bevel(bm, verts, min(bev, 0.4 * min(s)))

    def boxp(self, mat, p0, p1, bev=0.0, g="root"):
        """Axis-aligned box between corners p0 and p1."""
        c = [(a + b) / 2 for a, b in zip(p0, p1)]
        s = [abs(b - a) for a, b in zip(p0, p1)]
        self.box(mat, c, s, bev=bev, g=g)

    def boxm(self, mat, M, c, s, bev=0.0, g="root"):
        """Box given in the local frame M (centre c, size s)."""
        bm = self.bm(mat, g)
        T = M @ Matrix.Translation(Vector(c)) @ Matrix.Diagonal((s[0], s[1], s[2], 1.0))
        verts = bmesh.ops.create_cube(bm, size=1.0, matrix=T)["verts"]
        if bev > 0:
            self._bevel(bm, verts, min(bev, 0.4 * min(s)))

    def beam(self, mat, p0, p1, w, h, up=(0, 0, 1), bev=0.0, g="root"):
        """Box running from p0 to p1; w across (horizontal), h along the up reference."""
        p0, p1 = Vector(p0), Vector(p1)
        d = p1 - p0
        L = d.length
        if L < 1e-6:
            return
        y = d.normalized()
        x = y.cross(Vector(up))
        if x.length < 1e-6:
            x = y.cross(Vector((1.0, 0.0, 0.0)))
        x.normalize()
        z = x.cross(y)
        M = frame_from_axes(x, y, z, (p0 + p1) / 2) @ Matrix.Diagonal((w, L, h, 1.0))
        bm = self.bm(mat, g)
        verts = bmesh.ops.create_cube(bm, size=1.0, matrix=M)["verts"]
        if bev > 0:
            self._bevel(bm, verts, min(bev, 0.4 * min(w, h, L)))

    def cyl(self, mat, p0, p1, r, segs=12, r2=None, g="root", caps=True, smooth=None, spin=0.0):
        p0, p1 = Vector(p0), Vector(p1)
        d = p1 - p0
        L = d.length
        if L < 1e-6:
            return
        M = Matrix.Translation((p0 + p1) / 2) @ align_z(d) @ Matrix.Rotation(spin, 4, "Z")
        bm = self.bm(mat, g)
        verts = bmesh.ops.create_cone(bm, cap_ends=caps, cap_tris=False, segments=segs,
                                      radius1=r, radius2=r if r2 is None else r2,
                                      depth=L, matrix=M)["verts"]
        if smooth is None:
            smooth = segs >= 10
        if smooth:
            for f in {f for v in verts for f in v.link_faces}:
                if len(f.verts) == 4:
                    f.smooth = True

    def prism(self, mat, pts, z0, z1, M=None, g="root", bev=0.0):
        """Extrude a 2-D polygon (local XY) from z0 to z1, placed by matrix M."""
        if signed_area(pts) < 0:
            pts = pts[::-1]
        M = M if M is not None else Matrix.Identity(4)
        bm = self.bm(mat, g)
        bot = [bm.verts.new(M @ Vector((x, y, z0))) for x, y in pts]
        top = [bm.verts.new(M @ Vector((x, y, z1))) for x, y in pts]
        bm.faces.new(bot[::-1])
        bm.faces.new(top)
        n = len(pts)
        for i in range(n):
            j = (i + 1) % n
            bm.faces.new((bot[i], bot[j], top[j], top[i]))
        if bev > 0:
            self._bevel(bm, bot + top, bev)

    def loft(self, mat, pts0, z0, pts1, z1, M=None, g="root", caps=(True, True)):
        """Solid between two polygons with the same vertex count (frustums, tapers)."""
        if signed_area(pts0) < 0:
            pts0, pts1 = pts0[::-1], pts1[::-1]
        M = M if M is not None else Matrix.Identity(4)
        bm = self.bm(mat, g)
        bot = [bm.verts.new(M @ Vector((x, y, z0))) for x, y in pts0]
        top = [bm.verts.new(M @ Vector((x, y, z1))) for x, y in pts1]
        if caps[0]:
            bm.faces.new(bot[::-1])
        if caps[1]:
            bm.faces.new(top)
        n = len(pts0)
        for i in range(n):
            j = (i + 1) % n
            bm.faces.new((bot[i], bot[j], top[j], top[i]))

    def tube(self, mat, c, r_in, r_out, z0, z1, segs=16, a0=0.0, a1=None, g="root"):
        """Ring (a1 None) or arc panel between radii r_in and r_out."""
        bm = self.bm(mat, g)
        full = a1 is None
        if full:
            angs = [a0 + i * TAU / segs for i in range(segs)]
        else:
            angs = [a0 + (a1 - a0) * i / segs for i in range(segs + 1)]

        def ring(r, z):
            return [bm.verts.new((c[0] + r * math.cos(a), c[1] + r * math.sin(a), z)) for a in angs]

        ob, ot, ib, it = ring(r_out, z0), ring(r_out, z1), ring(r_in, z0), ring(r_in, z1)
        n = len(angs)
        for i in (range(n) if full else range(n - 1)):
            j = (i + 1) % n
            bm.faces.new((ob[i], ob[j], ot[j], ot[i]))
            bm.faces.new((ib[j], ib[i], it[i], it[j]))
            bm.faces.new((ot[i], ot[j], it[j], it[i]))
            bm.faces.new((ib[i], ib[j], ob[j], ob[i]))
        if not full:
            bm.faces.new((ob[0], ot[0], it[0], ib[0]))
            bm.faces.new((ib[-1], it[-1], ot[-1], ob[-1]))

    def sphere(self, mat, c, r, segs=10, rings=6, scale=(1, 1, 1), g="root"):
        """UV sphere built point by point (same layout as create_uvsphere).
        bmesh.ops.create_uvsphere welds its seam with remove_doubles and keeps
        either of two copies that differ in the last bit, so the GLB bytes
        changed from run to run."""
        M = Matrix.Translation(Vector(c)) @ Matrix.Diagonal((scale[0], scale[1], scale[2], 1.0))
        bm = self.bm(mat, g)
        north = bm.verts.new(M @ Vector((0.0, 0.0, r)))
        south = bm.verts.new(M @ Vector((0.0, 0.0, -r)))
        rows = []
        for a in range(1, rings):
            phi = PI * a / rings
            z, rr = r * math.cos(phi), r * math.sin(phi)
            row = []
            for j in range(segs):
                th = PI / 2 - TAU * j / segs
                row.append(bm.verts.new(M @ Vector((rr * math.cos(th), rr * math.sin(th), z))))
            rows.append(row)
        faces = []
        for j in range(segs):
            j1 = (j + 1) % segs
            faces.append(bm.faces.new((north, rows[0][j1], rows[0][j])))
            for a in range(len(rows) - 1):
                faces.append(bm.faces.new((rows[a][j], rows[a][j1], rows[a + 1][j1], rows[a + 1][j])))
            faces.append(bm.faces.new((rows[-1][j], rows[-1][j1], south)))
        for f in faces:
            f.smooth = True

    def ico(self, mat, c, r, scale=(1, 1, 1), rz=0.0, g="root"):
        M = (Matrix.Translation(Vector(c)) @ Matrix.Rotation(rz, 4, "Z")
             @ Matrix.Diagonal((scale[0], scale[1], scale[2], 1.0)))
        bmesh.ops.create_icosphere(self.bm(mat, g), subdivisions=1, radius=r, matrix=M)

    def poly_wall(self, mat, M, pts, depth, g="root"):
        """Flat plate (polygon in local XY) from local z=0 out to z=depth."""
        self.prism(mat, pts, 0.0, depth, M=M, g=g)


# =============================================================== kit parts
def chevrons(size):
    """The colony emblem: three stacked ^ marks, total height = size (local XY)."""
    a = 0.40 * size     # half width
    b = 0.38 * size     # rise of one chevron
    t = 0.13 * size     # stroke thickness
    pitch = (size - b - t) / 2
    polys = []
    for i in range(3):
        apex = size / 2 - i * pitch
        base = apex - b
        polys.append([(-a, base - t), (0.0, apex - t), (a, base - t), (a, base), (0.0, apex), (-a, base)])
    return polys


def emblem(k, M, size, depth=0.015, g="root"):
    for poly in chevrons(size):
        k.prism("emblem_light", poly, 0.0, depth, M=M, g=g)


def hazard_band(k, M, L, H, depth=0.02, stripe=None, g="root"):
    """Black band with yellow diagonal stripes in local XY (X along, centred)."""
    k.prism("hazard_black", rect(L, H), 0.0, depth, M=M, g=g)
    sw = stripe or H * 0.45
    s = H * 0.9
    x = -L / 2 - s - sw
    while x < L / 2:
        poly = clip_x([(x, -H / 2), (x + sw, -H / 2), (x + sw + s, H / 2), (x + s, H / 2)], -L / 2, L / 2)
        if len(poly) >= 3 and abs(signed_area(poly)) > 1e-5:
            k.prism("hazard_yellow", poly, 0.0, depth + 0.006, M=M, g=g)
        x += 2 * sw


def banner(k, top, facing, w, h, g="root", with_emblem=True, rod=True):
    """Red cloth banner with a torn bottom and the light triple-chevron emblem."""
    M = wall_frame(top, facing)
    n = 4
    tips = [-h, -h * 0.96, -h, -h * 0.94, -h]
    notch = [0.10, 0.16, 0.08, 0.14]
    pts = [(-w / 2, 0.0)]
    for i in range(n + 1):
        pts.append((-w / 2 + w * i / n, tips[i]))
        if i < n:
            pts.append((-w / 2 + w * (i + 0.5) / n, -h + notch[i] * h))
    pts.append((w / 2, 0.0))
    k.prism("plate_red", pts, 0.0, 0.03, M=M, g=g)
    # darker hem along the top
    k.prism("steel_rust", rect(w, 0.12, (0.0, -0.06)), 0.0, 0.04, M=M, g=g)
    if with_emblem:
        size = min(w * 0.62, h * 0.42)
        emblem(k, M @ Matrix.Translation((0.0, -h * 0.42, 0.03)), size, g=g)
    if rod:
        p0 = M @ Vector((-w / 2 - 0.12, 0.03, 0.05))
        p1 = M @ Vector((w / 2 + 0.12, 0.03, 0.05))
        k.cyl("steel_dark", p0, p1, 0.035, segs=6, g=g)
        for p in (p0, p1):
            k.sphere("steel_rust", p, 0.06, segs=6, rings=4, g=g)


def light_bar(k, M, w, h, mat="EMI_amber", depth=0.04, g="root"):
    k.prism(mat, rect(w, h), 0.0, depth, M=M, g=g)


def window(k, M, w, h, frame="steel_rust", pane="EMI_amber", bars=1, g="root"):
    """Lit window on a wall frame M (local origin = window centre on the wall)."""
    t = 0.09
    k.prism(pane, rect(w, h), 0.0, 0.03, M=M, g=g)
    for pts in (rect(w + 2 * t, t, (0, h / 2 + t / 2)), rect(w + 2 * t, t, (0, -h / 2 - t / 2)),
                rect(t, h, (-w / 2 - t / 2, 0)), rect(t, h, (w / 2 + t / 2, 0))):
        k.prism(frame, pts, 0.0, 0.07, M=M, g=g)
    for i in range(bars):
        x = -w / 2 + w * (i + 1) / (bars + 1)
        k.prism("steel_dark", rect(0.05, h, (x, 0)), 0.0, 0.05, M=M, g=g)


def door(k, M, w=1.2, h=2.2, g="root", light="EMI_amber", side="EMI_cyan"):
    """Hatch door; M = wall frame with local origin at the floor centre of the door."""
    t = 0.16
    k.prism("steel_dark", rect(w, h, (0, h / 2)), 0.0, 0.05, M=M, g=g)
    k.prism("hazard_black", rect(0.04, h - 0.1, (0, h / 2)), 0.0, 0.07, M=M, g=g)
    for pts in (rect(t, h + t, (-w / 2 - t / 2, (h + t) / 2)), rect(t, h + t, (w / 2 + t / 2, (h + t) / 2)),
                rect(w + 2 * t, t, (0, h + t / 2))):
        k.prism("steel_rust", pts, 0.0, 0.14, M=M, g=g)
    hazard_band(k, M @ Matrix.Translation((0, 0.18, 0.05)), w - 0.06, 0.26, depth=0.02, g=g)
    if light:
        k.prism(light, rect(w * 0.7, 0.09, (0, h + t + 0.12)), 0.0, 0.06, M=M, g=g)
    if side:
        for sx in (-1, 1):
            k.prism(side, rect(0.07, 0.55, (sx * (w / 2 + t + 0.1), h * 0.55)), 0.0, 0.05, M=M, g=g)


def crate(k, c, s, rz=0.0, mat="steel_dark", band="steel_rust", g="root"):
    k.box(mat, c, s, rz=rz, bev=0.03, g=g)
    R = Matrix.Rotation(rz, 3, "Z")
    for f in (-0.28, 0.28):
        off = R @ Vector((f * s[0], 0.0, 0.0))
        k.box(band, Vector(c) + off, (0.07, s[1] + 0.03, s[2] + 0.03), rz=rz, g=g)


def barrel(k, x, y, r=0.27, h=0.85, mat="steel_rust", z=DECK, g="root"):
    k.cyl(mat, (x, y, z), (x, y, z + h), r, segs=12, g=g)
    for zz in (z + 0.2, z + h - 0.25):
        k.cyl("steel_dark", (x, y, zz), (x, y, zz + 0.05), r * 1.05, segs=12, g=g)


def lamp(k, x, y, h=2.8, face=(0.0, -1.0), g="root"):
    k.box("steel_dark", (x, y, DECK + 0.12), (0.34, 0.34, 0.24), bev=0.03, g=g)
    k.box("steel_dark", (x, y, DECK + h / 2), (0.11, 0.11, h), g=g)
    f = Vector((face[0], face[1], 0.0)).normalized()
    hc = Vector((x, y, DECK + h)) + f * 0.12
    k.box("steel_dark", hc, (0.42, 0.42, 0.24), rz=math.atan2(f.y, f.x), bev=0.03, g=g)
    k.box("EMI_amber", hc + f * 0.2 - Vector((0, 0, 0.02)), (0.34, 0.34, 0.14),
          rz=math.atan2(f.y, f.x) + PI / 2, g=g)


def console(k, x, y, rz=0.0, screen="EMI_amber", g="root"):
    R = Matrix.Rotation(rz, 3, "Z")
    k.box("steel_dark", (x, y, DECK + 0.45), (1.2, 0.6, 0.9), rz=rz, bev=0.03, g=g)
    top = Vector((x, y, DECK + 0.98)) + R @ Vector((0.0, 0.05, 0.0))
    k.box("steel_rust", top, (1.15, 0.55, 0.12), rz=rz, rx=-0.45, g=g)
    k.box(screen, top + R @ Vector((0.0, -0.06, 0.04)), (0.95, 0.38, 0.06), rz=rz, rx=-0.45, g=g)
    k.box("EMI_green", Vector((x, y, DECK + 0.6)) + R @ Vector((0.35, -0.31, 0.0)), (0.12, 0.03, 0.08), rz=rz, g=g)
    k.box("EMI_red", Vector((x, y, DECK + 0.6)) + R @ Vector((0.18, -0.31, 0.0)), (0.08, 0.03, 0.08), rz=rz, g=g)


def railing(k, pts, h=1.0, g="root", mat="hazard_yellow", r=0.032, spacing=1.25):
    pts = [Vector(p) for p in pts]
    up = Vector((0.0, 0.0, h))
    for i in range(len(pts) - 1):
        a, b = pts[i], pts[i + 1]
        n = max(1, round((b - a).length / spacing))
        for j in range(0 if i == 0 else 1, n + 1):
            p = a.lerp(b, j / n)
            k.cyl(mat, p, p + up, r, segs=6, smooth=False, g=g)
        k.cyl(mat, a + up, b + up, r, segs=6, smooth=False, g=g)
        k.cyl(mat, a + up * 0.5, b + up * 0.5, r * 0.8, segs=6, smooth=False, g=g)


def ladder(k, x, y, z0, z1, facing=(0.0, -1.0), w=0.5, g="root", mat="hazard_yellow", ext=0.9):
    f = Vector((facing[0], facing[1], 0.0)).normalized()
    side = Vector((-f.y, f.x, 0.0))
    base = Vector((x, y, 0.0))
    for s in (-1, 1):
        p = base + side * (s * w / 2)
        k.cyl(mat, (p.x, p.y, z0), (p.x, p.y, z1 + ext), 0.03, segs=6, smooth=False, g=g)
    z = z0 + 0.3
    while z < z1 + 0.05:
        a = base + side * (-w / 2)
        b = base + side * (w / 2)
        k.cyl(mat, (a.x, a.y, z), (b.x, b.y, z), 0.022, segs=6, smooth=False, g=g)
        z += 0.3


def stairs(k, x, y_top, z_top, w=1.2, n=3, run=0.32, angle=0.0, g="root", rails=True):
    """Solid stairs whose top edge is at (x, y_top, z_top), descending along -Y
    rotated by angle about Z."""
    R = Matrix.Rotation(angle, 3, "Z")
    origin = Vector((x, y_top, 0.0))
    rise = (z_top - DECK) / n
    for i in range(n):
        y0 = -(n - i) * run
        top = DECK + (i + 1) * rise
        c = origin + R @ Vector((0.0, y0 + run / 2, 0.0))
        k.box("steel_dark", (c.x, c.y, (DECK + top) / 2), (w, run, top - DECK), rz=angle, g=g)
        nose = origin + R @ Vector((0.0, y0 + 0.05, 0.0))
        k.box("hazard_yellow", (nose.x, nose.y, top + 0.004), (w - 0.06, 0.09, 0.012), rz=angle, g=g)
    if rails:
        for s in (-1, 1):
            a = origin + R @ Vector((s * (w / 2 + 0.05), -n * run, 0.0))
            b = origin + R @ Vector((s * (w / 2 + 0.05), 0.0, 0.0))
            railing(k, [(a.x, a.y, DECK + rise), (b.x, b.y, z_top)], h=0.95, spacing=0.8, g=g)


def pipe(k, pts, r, mat="steel_dark", segs=10, flanges=True, g="root"):
    pts = [Vector(p) for p in pts]
    for i in range(len(pts) - 1):
        a, b = pts[i], pts[i + 1]
        d = (b - a).normalized()
        k.cyl(mat, a, b, r, segs=segs, g=g)
        if flanges:
            for p in (a + d * r * 1.2, b - d * r * 1.2):
                k.cyl("steel_rust", p - d * r * 0.25, p + d * r * 0.25, r * 1.3, segs=segs, g=g)
    for p in pts[1:-1]:
        k.sphere(mat, p, r * 1.02, segs=segs, rings=6, g=g)


def _text_bmesh(text, extrude):
    """Lettering in Blender's built-in font as a bmesh (local XY, em size 1, z in +-extrude)."""
    cu = bpy.data.curves.new("ll_text", type="FONT")
    cu.body = text
    cu.size = 1.0
    cu.resolution_u = 2
    cu.extrude = extrude
    ob = bpy.data.objects.new("ll_text", cu)
    bpy.context.scene.collection.objects.link(ob)
    try:
        dg = bpy.context.evaluated_depsgraph_get()
        me = bpy.data.meshes.new_from_object(ob.evaluated_get(dg))
        bm = bmesh.new()
        bm.from_mesh(me)
        bpy.data.meshes.remove(me)
    finally:
        bpy.data.objects.remove(ob, do_unlink=True)
        bpy.data.curves.remove(cu)
    return bm


def sign_text(k, M, text, w, h, mat="emblem_light", depth=0.014, g="root"):
    """Raised lettering centred on the wall frame M (local XY, +Z outward), scaled to fit w x h."""
    src = _text_bmesh(text, depth / 2)
    try:
        xs = [v.co.x for v in src.verts]
        ys = [v.co.y for v in src.verts]
        if not xs:
            raise ValueError("empty text mesh for %r" % text)
        s = min(w / max(1e-6, max(xs) - min(xs)), h / max(1e-6, max(ys) - min(ys)))
        T = (M @ Matrix.Translation((0.0, 0.0, depth / 2)) @ Matrix.Diagonal((s, s, 1.0, 1.0))
             @ Matrix.Translation((-(max(xs) + min(xs)) / 2, -(max(ys) + min(ys)) / 2, 0.0)))
        dst = k.bm(mat, g)
        vmap = {v: dst.verts.new(T @ v.co) for v in src.verts}
        for f in src.faces:
            try:
                dst.faces.new([vmap[v] for v in f.verts])
            except ValueError:      # duplicate face from the font fill
                pass
    finally:
        src.free()


def sign_board(k, M, lines, w, h, frame="steel_rust", panel="hazard_black", pad=0.06):
    """Framed sign on wall frame M: a list of (text, line height, material) stacked top to bottom."""
    k.prism(frame, rect(w + 2 * pad, h + 2 * pad), 0.0, 0.04, M=M)
    k.prism(panel, rect(w, h), 0.0, 0.06, M=M)
    total = sum(lh for _, lh, _ in lines) + 0.35 * sum(lh for _, lh, _ in lines[1:])
    y = total / 2
    for i, (txt, lh, mat) in enumerate(lines):
        if i:
            y -= 0.35 * lh
        sign_text(k, M @ Matrix.Translation((0.0, y - lh / 2, 0.06)), txt, w * 0.9, lh, mat=mat)
        y -= lh


def leaf_cluster(k, c, s, rz=0.0, n=None, mat="plant_green", g="root"):
    """A plant: 5-8 flattened double cones (leaves) fanning up and out from c, about s tall."""
    rng = k.rng
    n = n or rng.randint(5, 8)
    bm = k.bm(mat, g)
    base = Vector(c)
    for i in range(n):
        a = rz + i * TAU / n + rng.uniform(-0.3, 0.3)
        tilt = rng.uniform(0.35, 1.05) if i else 0.12        # first leaf stands up
        L = s * rng.uniform(0.75, 1.1)
        W = L * rng.uniform(0.32, 0.45)
        d = Vector((math.cos(a) * math.sin(tilt), math.sin(a) * math.sin(tilt), math.cos(tilt)))
        side = Vector((-math.sin(a), math.cos(a), 0.0))
        nrm = d.cross(side).normalized()
        b = base + d * (0.04 * s)
        tip = b + d * L
        mid = b + d * (0.42 * L)
        mp, mn = mid + side * (W / 2), mid - side * (W / 2)
        up, dn = mid + nrm * (0.06 * L), mid - nrm * (0.06 * L)
        vb, vt, vp, vn, vu, vd = (bm.verts.new(p) for p in (b, tip, mp, mn, up, dn))
        for tri in ((vb, vp, vu), (vp, vt, vu), (vt, vn, vu), (vn, vb, vu),
                    (vp, vb, vd), (vt, vp, vd), (vn, vt, vd), (vb, vn, vd)):
            bm.faces.new(tri)


def deck(k, emblem_at=None, emblem_size=1.4, skip_dashes=()):
    """The 8 x 8 m deck: top at 0.4 m, amber edge lights, red corner lights."""
    k.box("deck_metal", (0, 0, 0.18), (7.86, 7.86, 0.36), bev=0.03)
    grates = {(1, 0), (2, 0), (0, 2), (3, 1), (1, 3), (2, 2), (3, 3)}
    for i in range(4):
        for j in range(4):
            cx, cy = -3.0 + 2 * i, -3.0 + 2 * j
            if (i, j) in grates:
                k.box("steel_dark", (cx, cy, 0.375), (1.93, 1.93, 0.03))
                for b in range(7):
                    k.box("deck_metal", (cx, cy - 0.81 + b * 0.27, 0.385), (1.9, 0.06, 0.03))
                for sx in (-1, 1):
                    k.box("deck_metal", (cx + sx * 0.93, cy, 0.385), (0.07, 1.93, 0.03))
            else:
                k.box("deck_metal", (cx, cy, 0.38), (1.94, 1.94, 0.04))
    for side in range(4):
        R = Matrix.Rotation(side * PI / 2, 3, "Z")
        rz = side * PI / 2
        for s in range(4):
            cx = -3.0 + 2 * s
            k.box("steel_dark", R @ Vector((cx, -3.9575, 0.19)), (1.86, 0.055, 0.3), rz=rz)
            k.box("EMI_amber", R @ Vector((cx, -3.99, 0.19)), (0.85, 0.02, 0.075), rz=rz)
        if side in skip_dashes:
            continue
        for t in range(-3, 4):
            k.box("hazard_yellow", R @ Vector((t * 0.95, -3.72, 0.405)), (0.45, 0.07, 0.012), rz=rz)
    for sx in (-1, 1):
        for sy in (-1, 1):
            k.box("steel_dark", (sx * 3.72, sy * 3.72, 0.28), (0.56, 0.56, 0.56), bev=0.04)
            k.box("EMI_red", (sx * 3.72, sy * 3.72, 0.6), (0.18, 0.18, 0.09))
    if emblem_at is not None:
        emblem(k, floor_frame((emblem_at[0], emblem_at[1], DECK)), emblem_size, depth=0.008)


# =============================================================== buildings
def build_reactor(k):
    deck(k)
    c = (0.0, 0.35)
    cx, cy = c
    fr = -PI / 2
    # plinth
    k.prism("steel_dark", ngon(2.45, 8, PI / 8, c), DECK, 1.45, bev=0.05)
    k.prism("steel_rust", ngon(2.56, 8, PI / 8, c), 1.45, 1.65, bev=0.03)
    ap = 2.45 * math.cos(PI / 8)
    yF = cy - ap
    sign_board(k, wall_frame((cx, yF, 0.98), FRONT),
               [("REACTOR CORE", 0.12, "emblem_light"), ("R-01", 0.17, "emblem_light")], 1.0, 0.5, pad=0.05)
    for sx in (-1, 1):
        hazard_band(k, wall_frame((cx + sx * 0.76, yF, 0.95), FRONT, spin=PI / 2), 0.9, 0.26)
    for i in range(8):
        a = fr + i * PI / 4
        p = polar(c, 2.56 * math.cos(PI / 8) + 0.01, a, 1.55)
        k.box("EMI_amber", p, (0.03, 0.55, 0.08), rz=a)
    # glowing core behind a grille
    k.named_mesh("reactor_core", "EMI_orange", (cx, cy, 3.1))
    k.cyl("EMI_orange", (cx, cy, 1.65), (cx, cy, 4.55), 1.28, segs=20, g="reactor_core")
    for i in range(16):
        a = i * TAU / 16
        k.box("steel_dark", polar(c, 1.42, a, 3.1), (0.16, 0.075, 2.9), rz=a)
    for z in (2.35, 3.05, 3.75):
        k.tube("steel_dark", c, 1.33, 1.5, z, z + 0.1, segs=18)
    k.tube("steel_rust", c, 1.25, 1.62, 1.65, 1.9, segs=18)
    k.tube("steel_rust", c, 1.25, 1.62, 4.3, 4.55, segs=18)
    for i in range(4):
        a = PI / 4 + i * PI / 2
        k.beam("steel_rust", polar(c, 2.3, a, 1.55), polar(c, 1.75, a, 4.7), 0.5, 0.36, bev=0.04)
        k.beam("steel_dark", polar(c, 2.42, a, 1.6), polar(c, 1.87, a, 4.6), 0.2, 0.1)
    # upper drum
    sp = PI / 16
    k.cyl("steel_dark", (cx, cy, 4.55), (cx, cy, 6.25), 2.05, segs=16, smooth=False, spin=sp)
    k.cyl("steel_rust", (cx, cy, 4.55), (cx, cy, 4.8), 2.18, segs=16, smooth=False, spin=sp)
    k.cyl("steel_rust", (cx, cy, 6.0), (cx, cy, 6.25), 2.15, segs=16, smooth=False, spin=sp)
    for i in range(8):
        a = PI / 8 + i * PI / 4
        k.box("steel_rust", polar(c, 2.06, a, 5.4), (0.08, 0.16, 1.2), rz=a)
    k.tube("plate_red", c, 2.04, 2.1, 4.95, 6.0, segs=6, a0=fr - 0.36, a1=fr + 0.36)
    emblem(k, wall_frame(polar(c, 2.105, fr, 5.55), FRONT), 0.62)
    k.prism("emblem_light", rect(0.9, 0.08, (0, -0.5)), 0.0, 0.015,
            M=wall_frame(polar(c, 2.104, fr, 5.55), FRONT))
    for a in (fr + PI / 2, fr - PI / 2, fr + PI, fr + 3 * PI / 4, fr - 3 * PI / 4):
        k.box("EMI_amber", polar(c, 2.07, a, 5.55), (0.04, 0.5, 0.14), rz=a)
    # tiered top
    k.cyl("steel_dark", (cx, cy, 6.25), (cx, cy, 6.85), 1.8, segs=16, r2=1.55, smooth=False, spin=sp)
    k.cyl("steel_rust", (cx, cy, 6.85), (cx, cy, 7.35), 1.25, segs=16, smooth=False, spin=sp)
    k.cyl("steel_dark", (cx, cy, 7.35), (cx, cy, 7.55), 0.98, segs=16, smooth=False, spin=sp)
    k.cyl("EMI_orange", (cx, cy, 7.55), (cx, cy, 7.6), 0.62, segs=16)
    for i in range(4):
        a = fr + PI / 4 + i * PI / 2
        k.box("EMI_amber", polar(c, 1.255, a, 7.1), (0.03, 0.42, 0.12), rz=a)
        p = polar(c, 1.5, a + PI / 4, 6.85)
        k.cyl("steel_dark", p, p + V(0, 0, 0.25), 0.05, segs=6)
        k.box("EMI_red", p + V(0, 0, 0.3), (0.12, 0.12, 0.1))
    # smokestack
    sx, sy = -2.78, 2.68
    k.boxp("steel_dark", (sx - 0.62, sy - 0.62, DECK), (sx + 0.62, sy + 0.62, 1.9), bev=0.04)
    k.boxp("steel_rust", (sx - 0.66, sy - 0.66, 1.3), (sx + 0.66, sy + 0.66, 1.45))
    k.cyl("steel_dark", (sx, sy, 1.9), (sx, sy, 8.85), 0.34, segs=14)
    for z in (3.0, 4.6, 6.2, 7.8):
        k.cyl("steel_rust", (sx, sy, z), (sx, sy, z + 0.18), 0.39, segs=14)
    k.cyl("steel_rust", (sx, sy, 8.75), (sx, sy, 9.0), 0.43, segs=14)
    k.cyl("hazard_black", (sx, sy, 8.99), (sx, sy, 9.0), 0.3, segs=14)
    k.box("EMI_red", (sx + 0.44, sy, 8.55), (0.1, 0.12, 0.12))
    pipe(k, [polar(c, 1.9, math.atan2(sy - cy, sx - cx), 5.6), (sx + 0.2, sy - 0.2, 5.6)], 0.16)
    ladder(k, sx + 0.38, sy - 0.38, 1.9, 8.5, facing=(0.7, -0.7), w=0.36, ext=0.3)
    # big pipes on the left into a pump house
    for i, z in enumerate((5.25, 4.85)):
        y = cy - 0.55 + i * 0.75
        pipe(k, [(-1.8, y, z), (-3.25, y, z), (-3.25, y, 1.75)], 0.2)
    k.boxp("steel_dark", (-3.85, -0.9, DECK), (-2.6, 1.1, 1.75), bev=0.05)
    k.boxp("steel_rust", (-3.9, -0.95, 1.2), (-2.55, 1.15, 1.32))
    tri = [(-0.32, -0.26), (0.32, -0.26), (0.0, 0.3)]
    Mp = wall_frame((-3.2, -0.9, 1.0), FRONT)
    k.prism("hazard_yellow", tri, 0.0, 0.03, M=Mp)
    k.prism("hazard_black", [(-0.12, -0.15), (0.12, -0.15), (0.0, 0.07)], 0.0, 0.04, M=Mp)
    k.boxp("plate_red", (-3.86, -0.4, 0.55), (-3.84, 0.6, 1.1))
    # service platform with ladder and twin tanks on the right
    x0, x1, y0, y1, zp = 2.45, 3.9, -0.55, 2.45, 4.0
    k.boxp("steel_dark", (x0, y0, zp - 0.15), (x1, y1, zp), bev=0.02)
    for (lx, ly) in ((x0 + 0.1, y0 + 0.1), (x1 - 0.1, y0 + 0.1), (x0 + 0.1, y1 - 0.1), (x1 - 0.1, y1 - 0.1)):
        k.box("steel_dark", (lx, ly, (DECK + zp) / 2), (0.16, 0.16, zp - DECK))
    k.beam("steel_rust", (x1 - 0.1, y0 + 0.1, 0.6), (x1 - 0.1, y1 - 0.1, zp - 0.3), 0.08, 0.1)
    k.beam("steel_rust", (x0 + 0.1, y1 - 0.1, 0.6), (x1 - 0.1, y1 - 0.1, zp - 0.3), 0.08, 0.1)
    railing(k, [(x0 + 0.05, y1 - 0.05, zp), (x1 - 0.05, y1 - 0.05, zp), (x1 - 0.05, y0 + 0.05, zp),
                (x1 - 0.65, y0 + 0.05, zp)])
    railing(k, [(x0 + 0.05, y0 + 0.05, zp), (x0 + 0.65, y0 + 0.05, zp)])
    ladder(k, x1 - 1.0 + 0.32, y0 - 0.05, DECK, zp, facing=(0, -1))
    for (tx, ty, m) in ((2.95, 1.75, "steel_rust"), (3.45, 0.85, "steel_dark")):
        k.cyl(m, (tx, ty, DECK), (tx, ty, 2.5), 0.38, segs=12)
        k.cyl(m, (tx, ty, 2.5), (tx, ty, 2.75), 0.38, r2=0.16, segs=12)
        k.cyl("plate_red", (tx, ty, 1.5), (tx, ty, 1.75), 0.4, segs=12)
    pipe(k, [(2.95, 1.75, 2.75), (2.95, 1.75, 3.2), (1.9, 1.75, 3.2)], 0.09, flanges=False)
    # front props
    console(k, 2.35, -2.75, rz=0.12)
    lamp(k, -3.4, -3.2, h=3.0, face=(0.3, -1))
    crate(k, (-2.95, -2.35, DECK + 0.32), (0.75, 0.7, 0.64), rz=0.15)
    crate(k, (-2.25, -2.75, DECK + 0.25), (0.55, 0.55, 0.5), rz=-0.2, mat="steel_rust", band="steel_dark")
    railing(k, [(-3.65, -3.55, DECK), (-1.55, -3.55, DECK)])
    railing(k, [(1.45, -3.55, DECK), (3.55, -3.55, DECK), (3.55, -1.6, DECK)])
    hazard_band(k, floor_frame((0.0, -2.55, DECK)), 3.2, 0.3, depth=0.008)


def build_command(k):
    deck(k, emblem_at=(0.0, -3.05), emblem_size=1.2)
    c = (0.0, 0.5)
    cx, cy = c
    fr = -PI / 2
    yF = -1.7
    # base block
    k.prism("steel_dark", chamfer_rect(5.2, 4.4, 0.7, (0.0, 0.5)), DECK, 4.4, bev=0.05)
    k.prism("steel_rust", chamfer_rect(5.4, 4.6, 0.75, (0.0, 0.5)), 4.2, 4.45, bev=0.03)
    k.prism("steel_rust", chamfer_rect(5.35, 4.55, 0.74, (0.0, 0.5)), DECK, 0.75)
    for sx in (-1, 1):   # red accent plates on the front chamfers
        p = V(sx * (2.6 - 0.35), yF + 0.35, 2.4)
        k.box("plate_red", p + V(sx * 0.03, -0.03, 0), (0.5, 0.06, 3.0), rz=sx * PI / 4)
    door(k, wall_frame((0.0, yF, DECK + 0.45), FRONT), w=1.5, h=2.25)
    stairs(k, 0.0, yF, DECK + 0.45, w=1.8, n=3, run=0.3)
    # sign plate (right of the door) and side lights
    Ms = wall_frame((1.75, yF, 3.0), FRONT)
    k.prism("steel_rust", rect(1.3, 1.25), 0.0, 0.04, M=Ms)
    k.prism("hazard_black", rect(1.1, 0.75, (0, 0.15)), 0.0, 0.06, M=Ms)
    for txt, y, lh in (("COMMAND", 0.4, 0.16), ("TOWER", 0.17, 0.16), ("C-01", -0.08, 0.18)):
        sign_text(k, Ms @ Matrix.Translation((0.0, y, 0.06)), txt, 0.95, lh)
    hazard_band(k, Ms @ Matrix.Translation((0, -0.45, 0.04)), 1.1, 0.2)
    window(k, wall_frame((-1.75, yF, 3.1), FRONT), 0.9, 0.45, bars=2)
    # side annexes
    k.boxp("steel_dark", (-3.85, -1.2, DECK), (-2.55, 3.3, 3.0), bev=0.05)
    k.boxp("steel_rust", (-3.9, -1.25, 2.85), (-2.5, 3.35, 3.05))
    emblem(k, wall_frame((-3.2, -1.2, 1.75), FRONT), 0.95)
    railing(k, [(-3.8, -1.15, 3.05), (-3.8, 2.2, 3.05)])
    railing(k, [(-3.8, -1.15, 3.05), (-2.6, -1.15, 3.05)])
    k.boxp("steel_dark", (2.55, -0.2, DECK), (3.8, 3.2, 3.3), bev=0.05)
    k.boxp("steel_rust", (2.5, -0.25, 3.15), (3.85, 3.25, 3.35))
    window(k, wall_frame((3.8, 1.4, 2.3), (1, 0)), 1.6, 0.35, bars=3)
    k.boxp("EMI_amber", (2.9, -0.22, 2.2), (3.5, -0.18, 2.32))
    # mid tier (octagon) with pipes
    k.prism("steel_dark", ngon(2.3, 8, PI / 8, c), 4.45, 7.4, bev=0.04)
    for i in range(8):
        a = i * PI / 4 + PI / 8
        p = polar(c, 2.3, a, 5.9)
        k.box("plate_red" if i in (2, 5) else "steel_rust", p, (0.22, 0.22, 2.9), rz=a)
    for i, a in enumerate((fr + PI * 0.75, fr - PI * 0.72)):
        p = polar(c, 2.25, a, 0)
        pipe(k, [(p.x, p.y, 4.45), (p.x, p.y, 7.2)], 0.11, flanges=True)
    # observation deck: flared skirt, lit window band, roof
    k.loft("steel_rust", ngon(2.3, 8, PI / 8, c), 7.4, ngon(2.85, 8, PI / 8, c), 7.85)
    k.prism("steel_dark", ngon(2.72, 8, PI / 8, c), 7.85, 8.85)
    ap = 2.72 * math.cos(PI / 8)
    side = 2 * 2.72 * math.sin(PI / 8)
    for i in range(8):
        a = fr + i * PI / 4
        M = wall_frame(polar(c, ap, a, 8.33), dir2(a))
        k.prism("EMI_amber", rect(side - 0.36, 0.62), 0.0, 0.02, M=M)
        for x in (-side / 2 + 0.1, 0.0, side / 2 - 0.1):
            k.prism("steel_dark", rect(0.1, 0.8, (x, 0)), 0.0, 0.07, M=M)
        k.prism("steel_rust", rect(side, 0.12, (0, 0.42)), 0.0, 0.08, M=M)
        k.prism("steel_rust", rect(side, 0.12, (0, -0.42)), 0.0, 0.08, M=M)
    k.loft("steel_dark", ngon(2.72, 8, PI / 8, c), 8.85, ngon(3.08, 8, PI / 8, c), 9.15)
    k.prism("steel_rust", ngon(3.08, 8, PI / 8, c), 9.15, 9.3)
    rp = ngon(2.98, 8, PI / 8, c)
    railing(k, [(x, y, 9.3) for x, y in rp + rp[:1]], h=0.8, spacing=1.2)
    # top cap and beacon
    k.prism("steel_dark", ngon(1.5, 8, PI / 8, c), 9.3, 10.2, bev=0.03)
    for i in range(4):
        a = fr + i * PI / 2
        k.box("EMI_amber", polar(c, 1.5 * math.cos(PI / 8) + 0.01, a, 9.8), (0.03, 0.6, 0.14), rz=a)
    k.prism("steel_rust", ngon(1.62, 8, PI / 8, c), 10.2, 10.35)
    k.cyl("steel_dark", (cx, cy, 10.35), (cx, cy, 10.6), 0.24, segs=10)
    k.named_mesh("beacon", "EMI_red", (cx, cy, 10.85))
    k.cyl("EMI_red", (cx, cy, 10.6), (cx, cy, 10.95), 0.28, segs=12, g="beacon")
    k.sphere("EMI_red", (cx, cy, 10.95), 0.28, segs=12, rings=6, scale=(1, 1, 0.8), g="beacon")
    for a in (0.0, PI / 2, PI, 1.5 * PI):
        p = polar(c, 0.31, a, 10.6)
        k.cyl("steel_dark", p, p + V(0, 0, 0.5), 0.025, segs=4, smooth=False)
    k.tube("steel_dark", c, 0.27, 0.33, 11.08, 11.14, segs=12)
    for (ox, oy, top) in ((-0.9, 0.9, 11.3), (-0.6, 1.2, 10.9)):
        k.cyl("steel_dark", (cx + ox, cy + oy, 10.35), (cx + ox, cy + oy, top), 0.03, segs=6, smooth=False)
        k.box("EMI_red", (cx + ox, cy + oy, top + 0.04), (0.07, 0.07, 0.08))
    # radar dish on its pivot
    rp0 = (1.95, 2.05, 9.3)
    k.pivot("radar_pivot", rp0)
    g = "radar_pivot"
    k.cyl("steel_dark", rp0, (rp0[0], rp0[1], 10.95), 0.11, segs=8, g=g)
    k.cyl("steel_rust", rp0, (rp0[0], rp0[1], 9.55), 0.22, segs=10, g=g)
    k.box("steel_rust", (rp0[0], rp0[1], 10.95), (0.55, 0.2, 0.16), bev=0.02, g=g)
    tilt = math.radians(35.0)
    dish_c = Vector((rp0[0] + 0.12, rp0[1], 11.25))
    axis = Vector((math.cos(tilt), 0.0, math.sin(tilt)))     # dish faces +X and up
    k.cyl("steel_dark", dish_c - axis * 0.26, dish_c + axis * 0.1, 1.0, r2=0.16, segs=16, g=g, smooth=True)
    rim_p0, rim_p1 = dish_c - axis * 0.29, dish_c - axis * 0.22
    k.cyl("steel_rust", rim_p0, rim_p1, 1.05, segs=16, g=g)
    for i in range(3):          # feed struts and the red feed horn
        a = i * TAU / 3
        e = Vector((-math.sin(tilt) * math.cos(a), math.sin(a), math.cos(tilt) * math.cos(a)))
        k.cyl("steel_dark", dish_c - axis * 0.2 + e * 0.95, dish_c + axis * 0.8, 0.02, segs=4, smooth=False, g=g)
    k.cyl("steel_dark", dish_c, dish_c + axis * 0.8, 0.035, segs=6, smooth=False, g=g)
    k.box("EMI_red", dish_c + axis * 0.84, (0.1, 0.1, 0.1), g=g)
    k.beam("steel_dark", (rp0[0], rp0[1], 10.95), dish_c - axis * 0.2, 0.14, 0.14, g=g)
    # antenna mast on the left annex
    mx, my = -3.2, 2.55
    tri = [polar((mx, my), 0.27, a, 0) for a in (PI / 2, PI / 2 + TAU / 3, PI / 2 + 2 * TAU / 3)]
    for p in tri:
        k.cyl("steel_dark", (p.x, p.y, 3.05), (p.x, p.y, 11.6), 0.055, segs=6, smooth=False)
    z = 3.3
    while z < 11.4:
        for i in range(3):
            a, b = tri[i], tri[(i + 1) % 3]
            k.cyl("steel_rust", (a.x, a.y, z), (b.x, b.y, z + 0.5), 0.032, segs=4, smooth=False)
            k.cyl("steel_rust", (a.x, a.y, z + 0.5), (b.x, b.y, z + 0.5), 0.028, segs=4, smooth=False)
        z += 0.65
    k.prism("steel_rust", ngon(0.5, 6, 0.0, (mx, my)), 7.2, 7.32)
    k.cyl("steel_dark", (mx, my, 11.6), (mx, my, 11.95), 0.03, segs=6, smooth=False)
    k.box("EMI_red", (mx, my, 12.0), (0.09, 0.09, 0.1))
    for (zz, ox) in ((8.1, 0.4), (9.5, -0.4)):
        k.box("steel_dark", (mx + ox, my, zz), (0.2, 0.5, 1.3), bev=0.03)
        k.box("steel_rust", (mx + ox * 0.6, my, zz), (0.3, 0.08, 0.08))
    k.box("EMI_red", (mx, my - 0.25, 7.0), (0.06, 0.06, 0.06))
    # the banner
    banner(k, (0.0, -1.73, 7.25), FRONT, 1.55, 3.85)
    # front props: tanks, console, crates, lamp
    for (tx, ty) in ((3.25, -2.55), (2.6, -3.1)):
        k.cyl("steel_dark", (tx, ty, DECK), (tx, ty, 2.25), 0.42, segs=14)
        k.sphere("steel_dark", (tx, ty, 2.25), 0.42, segs=14, rings=6, scale=(1, 1, 0.55))
        k.cyl("plate_red", (tx, ty, 1.0), (tx, ty, 1.85), 0.44, segs=14)
        emblem(k, wall_frame((tx, ty - 0.445, 1.42), FRONT), 0.5)
    pipe(k, [(3.25, -2.55, 2.45), (3.25, -2.55, 2.75), (3.25, -0.3, 2.75)], 0.08, flanges=False)
    console(k, 1.55, -2.85, rz=-0.1)
    crate(k, (-2.95, -2.55, DECK + 0.36), (0.85, 0.8, 0.72), rz=0.1)
    crate(k, (-2.05, -2.95, DECK + 0.27), (0.6, 0.6, 0.54), rz=-0.25, mat="steel_rust", band="steel_dark")
    crate(k, (-2.95, -2.55, DECK + 0.95), (0.55, 0.55, 0.46), rz=0.3)
    lamp(k, -3.55, -1.75, h=2.6, face=(0.4, -1))
    railing(k, [(3.6, -1.5, DECK), (3.6, 0.2, DECK)])


def build_greenhouse(k):
    deck(k)
    # glass hall along Y; vault profile in (x, z)
    prof = [(-2.4, 0.95), (-2.4, 2.5), (-1.75, 3.75), (-0.65, 4.35), (0.65, 4.35), (1.75, 3.75), (2.4, 2.5),
            (2.4, 0.95)]
    y0, y1 = -1.95, 3.55
    ribs = [y0 + (y1 - y0) * i / 5 for i in range(6)]
    # knee walls (sides, back and front)
    for x in (-2.4, 2.4):
        k.boxp("steel_dark", (x - 0.13, y0, DECK), (x + 0.13, y1, 0.95), bev=0.03)
        k.boxp("steel_rust", (x - 0.15, y0, 0.88), (x + 0.15, y1, 0.98))
    for y in (y0, y1):
        k.boxp("steel_dark", (-2.4, y - 0.13, DECK), (2.4, y + 0.13, 0.95), bev=0.03)
        k.boxp("steel_rust", (-2.42, y - 0.15, 0.88), (2.42, y + 0.15, 0.98))
    # ribs and purlins
    for y in ribs:
        for i in range(len(prof) - 1):
            (xa, za), (xb, zb) = prof[i], prof[i + 1]
            k.beam("steel_dark", (xa, y, za), (xb, y, zb), 0.16, 0.2, up=(0, 1, 0))
    for (x, z) in prof[1:-1]:
        k.beam("steel_dark", (x, y0, z), (x, y1, z), 0.11, 0.11)
    for (x, z) in prof[1:-1]:
        for y in (y0, y1):
            k.sphere("steel_rust", (x, y, z), 0.12, segs=6, rings=4)
    # glass: roof panes between ribs plus both gables (double-sided, alpha blended)
    gb = k.bm("glass_cyan")
    for j in range(5):
        ya, yb = ribs[j], ribs[j + 1]
        for i in range(len(prof) - 1):
            (xa, za), (xb, zb) = prof[i], prof[i + 1]
            vs = [gb.verts.new(p) for p in ((xa, ya, za), (xa, yb, za), (xb, yb, zb), (xb, ya, zb))]
            gb.faces.new(vs)
    for yg in (y1 - 0.02, y0 + 0.02):
        gb.faces.new([gb.verts.new((x, yg, z)) for x, z in prof])
        for x, top in ((-1.2, 3.85), (0.0, 4.3), (1.2, 3.85)):     # gable mullions
            k.box("steel_dark", (x, yg, (0.95 + top) / 2), (0.1, 0.12, top - 0.95))
        k.beam("steel_dark", (-2.4, yg, 2.5), (2.4, yg, 2.5), 0.12, 0.1)
    # grow-light strips under the roof
    for (x, z) in ((-1.15, 4.0), (0.0, 4.25), (1.15, 4.0)):
        k.boxp("EMI_cyan", (x - 0.05, y0 + 0.3, z - 0.08), (x + 0.05, y1 - 0.3, z - 0.04))
    # hydroponic racks: two shelves of leafy plants, green grow strips along the shelf lips
    for x in (-1.3, 1.3):
        for (zt, zp) in ((1.05, 1.08), (2.0, 2.03)):
            k.boxp("steel_dark", (x - 0.45, y0 + 0.4, zt - 0.06), (x + 0.45, y1 - 0.4, zt))
            for sx in (-1, 1):
                k.boxp("EMI_green", (x + sx * 0.45 - 0.02, y0 + 0.45, zt - 0.05),
                       (x + sx * 0.45 + 0.02, y1 - 0.45, zt - 0.01))
            if zt < 1.5:    # grow light under the upper shelf
                k.boxp("EMI_cyan", (x - 0.3, y0 + 0.5, 1.88), (x + 0.3, y1 - 0.5, 1.92))
            n = 7
            for i in range(n):
                y = y0 + 0.75 + i * (y1 - y0 - 1.5) / (n - 1)
                s = 0.42 + 0.14 * k.rng.random()
                leaf_cluster(k, (x - 0.2, y, zp), s, rz=k.rng.random() * TAU)
                leaf_cluster(k, (x + 0.2, y + 0.18, zp), s * 0.85, rz=k.rng.random() * TAU)
        for yy in (y0 + 0.5, (y0 + y1) / 2, y1 - 0.5):
            for sx in (-0.42, 0.42):
                k.box("steel_dark", (x + sx, yy, (DECK + 2.0) / 2), (0.06, 0.06, 2.0 - DECK))
    for i in range(4):   # central tall plants in pots
        y = y0 + 0.9 + i * 1.2
        k.cyl("steel_rust", (0.0, y, DECK), (0.0, y, DECK + 0.45), 0.3, segs=8, smooth=False)
        leaf_cluster(k, (0.0, y, DECK + 0.45), 0.85, rz=i * 1.7, n=8)
        leaf_cluster(k, (0.05, y + 0.05, DECK + 0.95), 0.6, rz=i * 2.3, n=6)
    # low entrance vestibule (3.2 m wide, 3.0 m tall) in front of the glazed gable
    yE = y0 - 1.2
    vprof = [(-1.6, DECK), (-1.6, 2.62), (-1.22, 3.0), (1.22, 3.0), (1.6, 2.62), (1.6, DECK)]
    Me = frame_from_axes(V(1, 0, 0), V(0, 0, 1), V(0, -1, 0), (0, 0, 0))   # local XY = world XZ, +Z = -Y
    k.prism("steel_dark", vprof, -(y0 - 0.05), -yE, M=Me, bev=0.04)
    k.prism("steel_rust", [(x * 1.04, z) for x, z in vprof], -(yE + 0.12), -(yE - 0.02), M=Me)
    k.prism("steel_rust", chamfer_rect(2.75, 1.3, 0.2, (0.0, (y0 + yE) / 2)), 3.0, 3.12, bev=0.02)
    for sx in (-1, 1):     # red side stripes and a cyan marker light
        k.boxp("plate_red", (sx * 1.6 - 0.03, yE + 0.15, 1.35), (sx * 1.6 + 0.03, y0 - 0.15, 1.75))
        k.boxp("EMI_cyan", (sx * 1.6 - 0.035, yE + 0.25, 2.3), (sx * 1.6 + 0.035, yE + 0.55, 2.38))
    door(k, wall_frame((0.0, yE - 0.02, DECK), FRONT), w=1.2, h=2.05, light="EMI_cyan", side="EMI_cyan")
    Mg = wall_frame((-0.95, yE - 0.02, 2.62), FRONT)
    k.prism("EMI_green", [(-0.08, -0.12), (0.0, 0.0), (0.08, -0.12), (0.0, -0.17)], 0.0, 0.03, M=Mg)
    sign_text(k, wall_frame((0.95, yE - 0.02, 2.55), FRONT), "GH-02", 0.42, 0.13)
    # roof sign board on two posts
    ys = (y0 + yE) / 2 - 0.25
    for sx in (-1, 1):
        k.box("steel_dark", (sx * 1.1, ys + 0.05, 3.3), (0.1, 0.1, 0.5))
    sign_board(k, wall_frame((0.0, ys, 3.62), FRONT),
               [("HYDROPONICS", 0.17, "emblem_light"), ("GREENHOUSE", 0.13, "emblem_light")], 2.5, 0.48)
    k.boxp("EMI_green", (-1.25, ys - 0.07, 3.3), (1.25, ys - 0.03, 3.33))
    console(k, 2.35, -2.75, rz=0.0, screen="EMI_green")
    # water tank, pumps and glowing tubes on the left
    tx, ty = -3.25, 1.7
    k.cyl("steel_rust", (tx, ty, DECK), (tx, ty, 2.8), 0.55, segs=14)
    k.sphere("steel_rust", (tx, ty, 2.8), 0.55, segs=14, rings=6, scale=(1, 1, 0.5))
    k.cyl("plate_red", (tx, ty, 1.5), (tx, ty, 2.25), 0.57, segs=14)
    k.prism("emblem_light", [(-0.1, -0.15), (0.1, -0.15), (0.12, 0.0), (0.0, 0.18), (-0.12, 0.0)], 0.0, 0.02,
            M=wall_frame((tx - 0.575, ty, 1.88), (-1, 0)))
    pipe(k, [(tx, ty, 3.05), (tx, ty, 3.4), (-2.3, ty, 3.4)], 0.12)
    pipe(k, [(tx + 0.4, ty - 0.4, 0.9), (-2.55, ty - 0.4, 0.9)], 0.1, flanges=False)
    k.boxp("steel_dark", (-3.8, -1.3, DECK), (-2.75, 0.4, 1.3), bev=0.04)
    for i in range(3):
        y = -1.05 + i * 0.5
        k.cyl("glass_cyan", (-3.05, y, 1.3), (-3.05, y, 2.25), 0.15, segs=10)
        k.cyl("EMI_cyan", (-3.05, y, 1.35), (-3.05, y, 2.15), 0.09, segs=8)
        k.cyl("steel_dark", (-3.05, y, 2.25), (-3.05, y, 2.35), 0.17, segs=10)
    pipe(k, [(-3.05, -0.05, 2.35), (-3.05, -0.05, 2.7), (-2.4, -0.05, 2.7)], 0.08, flanges=False)
    # planters on the right
    for (py, n) in ((-1.4, 4), (0.9, 4)):
        k.boxp("steel_dark", (2.75, py - 1.0, DECK), (3.75, py + 1.0, 0.95), bev=0.04)
        k.boxp("steel_rust", (2.7, py - 1.05, 0.85), (3.8, py + 1.05, 0.95))
        for i in range(n):
            y = py - 0.75 + i * 0.5
            leaf_cluster(k, (3.25 + 0.1 * (i % 2), y, 0.95), 0.45 + 0.06 * (i % 3), rz=i * 1.3)
    k.boxp("hazard_yellow", (2.74, -0.46, 0.55), (2.76, 0.0, 0.75))
    railing(k, [(2.65, -3.6, DECK), (3.65, -3.6, DECK), (3.65, -3.15, DECK)])
    # roof gear: fans and a ridge pipe
    for fy in (1.5, 2.75):
        k.boxp("steel_dark", (-0.62, fy - 0.5, 4.35), (0.62, fy + 0.5, 4.72), bev=0.03)
        k.cyl("hazard_black", (0.0, fy, 4.72), (0.0, fy, 4.74), 0.4, segs=12)
        for b in range(3):
            a = b * TAU / 3
            k.box("steel_rust", (0.18 * math.cos(a), fy + 0.18 * math.sin(a), 4.75), (0.34, 0.1, 0.02), rz=a)
        k.boxp("EMI_cyan", (-0.6, fy - 0.52, 4.45), (0.6, fy - 0.5, 4.55))
    pipe(k, [(0.9, y0 - 0.3, 4.42), (0.9, y1 - 0.2, 4.42), (0.9, y1 + 0.25, 4.0), (0.9, y1 + 0.25, 1.0)], 0.13)
    k.boxp("steel_dark", (0.5, y1 + 0.1, DECK), (1.3, y1 + 0.42, 1.0))
    lamp(k, -3.55, -3.4, h=2.6, face=(0.3, -1))
    crate(k, (-2.55, -2.65, DECK + 0.3), (0.7, 0.6, 0.6), rz=0.2)


def hab_module(k, x0, x1, y0, y1, z0, h, ch=0.38, stripe=True):
    """Container-style habitat module: chamfered box with ribs and a red stripe."""
    w, d = x1 - x0, y1 - y0
    cx = (x0 + x1) / 2
    prof = [(-w / 2 + 0.12, 0.0), (w / 2 - 0.12, 0.0), (w / 2, 0.15), (w / 2, h - ch), (w / 2 - ch, h),
            (-w / 2 + ch, h), (-w / 2, h - ch), (-w / 2, 0.15)]
    M = frame_from_axes(V(1, 0, 0), V(0, 0, 1), V(0, -1, 0), (cx, 0, z0))
    k.prism("steel_dark", prof, -y1, -y0, M=M, bev=0.04)
    big = [(x * 1.0 + (0.05 if x > 0 else -0.05), z + (0.05 if z > h / 2 else -0.03)) for x, z in prof]
    nrib = max(2, int(round(d / 1.2)))
    for i in range(nrib + 1):
        yy = y0 + 0.08 + (d - 0.16) * i / nrib
        k.prism("steel_rust", big, -(yy + 0.07), -(yy - 0.07), M=M)
    if stripe:
        for y in (y0, y1):
            k.boxp("plate_red", (x0 + 0.25, y - 0.04, z0 + h * 0.2), (x1 - 0.25, y + 0.04, z0 + h * 0.36))
    return M


def build_habitat(k):
    deck(k, emblem_at=(-2.35, -2.95), emblem_size=1.1)
    # HAB-01: front, raised on a footing, stairs to its door
    z1 = 0.9
    k.boxp("steel_rust", (-1.0, -2.55, DECK), (2.3, -0.3, z1), bev=0.03)
    hab_module(k, -1.1, 2.4, -2.6, -0.25, z1, 2.35)
    door(k, wall_frame((-0.15, -2.62, z1 + 0.02), FRONT), w=1.0, h=1.85)
    stairs(k, -0.15, -2.62, z1, w=1.25, n=3, run=0.3)
    window(k, wall_frame((1.4, -2.62, z1 + 1.25), FRONT), 1.1, 0.6, bars=1)
    Ml = wall_frame((1.4, -2.645, z1 + 0.66), FRONT)
    sign_text(k, Ml @ Matrix.Translation((-0.2, 0.0, 0.0)), "HAB-01", 0.8, 0.22)
    hazard_band(k, Ml @ Matrix.Translation((0.55, 0.0, 0.0)), 0.35, 0.16)
    k.boxp("EMI_green", (0.55, -2.64, z1 + 1.0), (0.7, -2.6, z1 + 1.2))
    k.boxp("steel_dark", (0.0, -1.95, z1 + 2.35), (1.3, -0.9, z1 + 2.8), bev=0.03)   # AC unit
    k.cyl("hazard_black", (0.65, -1.42, z1 + 2.8), (0.65, -1.42, z1 + 2.83), 0.36, segs=12)
    # HAB-02: back right on a plinth, stairs down at its right end
    z2 = 1.3
    k.boxp("steel_dark", (0.35, 0.55, DECK), (3.75, 3.35, z2), bev=0.04)
    k.boxp("steel_rust", (0.3, 0.5, z2 - 0.12), (3.8, 3.4, z2))
    hab_module(k, 0.5, 3.6, 0.7, 3.25, z2, 2.35)
    door(k, wall_frame((2.95, 0.68, z2), FRONT), w=0.95, h=1.85)
    stairs(k, 2.95, 0.55, z2, w=1.0, n=5, run=0.28)
    window(k, wall_frame((1.45, 0.68, z2 + 1.25), FRONT), 1.0, 0.6, bars=1)
    sign_text(k, wall_frame((1.3, 0.655, z2 + 0.66), FRONT), "HAB-02", 0.85, 0.22)
    window(k, wall_frame((3.62, 1.95, z2 + 1.25), (1, 0)), 0.9, 0.55, bars=0)
    k.boxp("steel_dark", (0.9, 1.4, z2 + 2.35), (2.0, 2.5, z2 + 2.75), bev=0.03)
    k.cyl("hazard_black", (1.45, 1.95, z2 + 2.75), (1.45, 1.95, z2 + 2.78), 0.34, segs=12)
    ax, ay = 3.35, 3.0
    k.cyl("steel_dark", (ax, ay, z2 + 2.35), (ax, ay, 5.05), 0.04, segs=6, smooth=False)
    k.box("EMI_red", (ax, ay, 5.1), (0.1, 0.1, 0.1))
    dc = Vector((ax - 0.1, ay - 0.15, 4.45))
    ax_d = Vector((-0.5, -0.7, 0.5)).normalized()
    k.cyl("steel_rust", dc - ax_d * 0.1, dc + ax_d * 0.1, 0.38, r2=0.08, segs=10)
    # HAB-03: back left, raised on a frame, ladder, banner, chimney
    z3 = 2.05
    xa, xb, ya, yb = -3.55, -0.15, 0.45, 3.35
    for (lx, ly) in ((xa + 0.2, ya + 0.2), (xb - 0.2, ya + 0.2), (xa + 0.2, yb - 0.2), (xb - 0.2, yb - 0.2)):
        k.box("steel_dark", (lx, ly, (DECK + z3) / 2), (0.22, 0.22, z3 - DECK))
    k.boxp("steel_rust", (xa + 0.05, ya + 0.05, z3 - 0.25), (xb - 0.05, yb - 0.05, z3))
    k.beam("steel_dark", (xa + 0.2, ya + 0.2, 0.6), (xb - 0.2, ya + 0.2, z3 - 0.3), 0.1, 0.12)
    k.beam("steel_dark", (xa + 0.2, yb - 0.2, 0.6), (xa + 0.2, ya + 0.2, z3 - 0.3), 0.1, 0.12, up=(1, 0, 0))
    hab_module(k, xa, xb, ya, yb, z3, 2.45)
    window(k, wall_frame((-1.85, ya - 0.02, z3 + 1.3), FRONT), 1.0, 0.65, bars=1)
    window(k, wall_frame((-0.85, ya - 0.02, z3 + 1.3), FRONT), 0.6, 0.65, bars=0)
    sign_text(k, wall_frame((-1.35, ya - 0.045, z3 + 0.69), FRONT), "HAB-03", 0.85, 0.22)
    banner(k, (-2.85, ya - 0.08, z3 + 2.05), FRONT, 1.0, 2.0)
    door(k, wall_frame((xa - 0.02, 1.9, z3), (-1, 0)), w=0.9, h=1.85, side=None)
    ladder(k, xa - 0.12, 1.9, DECK, z3, facing=(-1, 0), w=0.5)
    k.boxp("steel_dark", (xa - 0.4, 1.4, z3 - 0.12), (xa + 0.05, 2.4, z3))
    k.cyl("steel_dark", (-3.0, 2.8, z3 + 2.4), (-3.0, 2.8, 5.25), 0.17, segs=10)
    k.cyl("steel_rust", (-3.0, 2.8, 5.2), (-3.0, 2.8, 5.32), 0.23, segs=10)
    k.boxp("steel_dark", (-2.1, 1.3, z3 + 2.4), (-1.0, 2.4, z3 + 2.8), bev=0.03)
    k.cyl("hazard_black", (-1.55, 1.85, z3 + 2.8), (-1.55, 1.85, z3 + 2.83), 0.36, segs=12)
    # pipe linking HAB-03 and HAB-02
    pipe(k, [(-0.15, 2.2, 3.95), (0.35, 2.2, 3.95), (0.35, 2.2, 4.25), (1.0, 2.2, 4.25), (1.0, 2.2, 3.65)], 0.2)
    # market under HAB-03: red awning, string lights, table, barrels, crates
    k.beam("plate_red", (-3.5, -0.05, 1.86), (-1.2, -0.05, 1.86), 1.05, 0.04, up=(0, 0.3, 1))
    for x in (-3.4, -1.3):
        k.cyl("steel_dark", (x, -0.5, DECK), (x, -0.5, 1.72), 0.045, segs=6, smooth=False)
    for i in range(7):
        x = -3.35 + i * 0.335
        k.box("EMI_amber", (x, -0.6, 1.62 - 0.06 * math.sin(i / 6 * PI)), (0.08, 0.08, 0.1))
    k.beam("steel_dark", (-3.4, -0.6, 1.69), (-1.3, -0.6, 1.69), 0.02, 0.02)
    k.boxp("steel_rust", (-2.9, 0.6, DECK + 0.68), (-1.9, 1.3, DECK + 0.76))
    for (lx, ly) in ((-2.8, 0.7), (-2.0, 0.7), (-2.8, 1.2), (-2.0, 1.2)):
        k.box("steel_dark", (lx, ly, DECK + 0.34), (0.06, 0.06, 0.68))
    crate(k, (-3.25, 1.2, DECK + 0.3), (0.6, 0.6, 0.6), rz=0.1)
    crate(k, (-1.1, 2.6, DECK + 0.32), (0.7, 0.65, 0.64), rz=-0.15, mat="steel_rust", band="steel_dark")
    barrel(k, -3.35, -1.0)
    barrel(k, -3.4, -1.65, mat="plate_red")
    barrel(k, 2.95, -2.95)
    crate(k, (1.95, -3.15, DECK + 0.27), (0.6, 0.55, 0.54), rz=0.25)
    crate(k, (3.25, -1.6, DECK + 0.3), (0.62, 0.62, 0.6), rz=-0.1)
    lamp(k, -3.6, -3.45, h=2.5, face=(0.4, -1))
    # small awning over HAB-02 stairs
    k.beam("plate_red", (2.35, 0.3, 3.5), (3.65, 0.3, 3.5), 0.85, 0.04, up=(0, 0.45, 1))


def build_turret(k):
    deck(k, emblem_at=(0.0, -3.2), emblem_size=0.95)
    # fortified octagonal base (frustum) with armour ribs
    rb, rt, zt = 2.75, 2.0, 1.9
    k.loft("steel_dark", ngon(rb, 8, PI / 8), DECK, ngon(rt, 8, PI / 8), zt)
    k.prism("steel_rust", ngon(rb + 0.05, 8, PI / 8), DECK, 0.55)
    bot, top = ngon(rb, 8, PI / 8), ngon(rt, 8, PI / 8)
    for i in range(8):
        a, b = Vector((*bot[i], DECK + 0.1)), Vector((*top[i], zt - 0.05))
        k.beam("steel_rust" if i % 2 else "plate_red", a, b, 0.34, 0.2, up=(a.x, a.y, 0), bev=0.03)
    # front face plate + hazard bands on the sloped front
    fa, fb = (bot[5], bot[6]), (top[5], top[6])   # face centred at -90 deg
    mid_b = Vector(((fa[0][0] + fa[1][0]) / 2, (fa[0][1] + fa[1][1]) / 2, DECK))
    mid_t = Vector(((fb[0][0] + fb[1][0]) / 2, (fb[0][1] + fb[1][1]) / 2, zt))
    upv = (mid_t - mid_b).normalized()
    xv = Vector((1.0, 0.0, 0.0))
    nv = xv.cross(upv)
    Mfront = frame_from_axes(xv, upv, nv, mid_b.lerp(mid_t, 0.5))
    k.prism("steel_rust", rect(1.3, 0.85), 0.0, 0.05, M=Mfront)
    k.prism("hazard_black", rect(1.05, 0.5, (0, 0.08)), 0.0, 0.07, M=Mfront)
    sign_text(k, Mfront @ Matrix.Translation((0.0, 0.21, 0.07)), "DEFENSE TURRET", 0.92, 0.1)
    sign_text(k, Mfront @ Matrix.Translation((0.0, 0.0, 0.07)), "T-02", 0.6, 0.17)
    hazard_band(k, Mfront @ Matrix.Translation((0, -0.3, 0.05)), 1.05, 0.16)
    for sx in (-1, 1):
        hazard_band(k, Mfront @ Matrix.Translation((sx * 0.85, 0.0, 0.0)) @ Matrix.Rotation(PI / 2, 4, "Z"),
                    0.9, 0.22)
    for i in (1, 3):     # vent grilles on side faces
        a = -PI / 2 + i * PI / 2
        p = polar((0, 0), (rb + rt) / 2 * math.cos(PI / 8) + 0.03, a, (DECK + zt) / 2)
        k.box("hazard_black", p, (0.06, 0.5, 0.35), rz=a, ry=0.0)
    # turret ring with lights
    k.cyl("steel_rust", (0, 0, zt), (0, 0, 2.25), 1.78, segs=24)
    for i in range(8):
        a = i * PI / 4 + PI / 8
        k.box("EMI_amber", polar((0, 0), 1.785, a, 2.08), (0.03, 0.42, 0.1), rz=a)
    # ---- rotating head: yaw pivot on the vertical axis, barrels along -Y
    hz = 2.25
    k.pivot("turret_head", (0.0, 0.0, hz))
    g = "turret_head"
    k.cyl("steel_dark", (0, 0, hz), (0, 0, 2.45), 1.6, segs=24, g=g)
    side = [(-1.35, 2.45), (1.75, 2.45), (1.75, 3.45), (1.45, 3.75), (-0.75, 3.75), (-1.45, 3.25)]
    Mh = frame_from_axes(V(0, 1, 0), V(0, 0, 1), V(1, 0, 0), (0, 0, 0))   # local XY = world YZ
    k.prism("steel_dark", side, -1.3, 1.3, M=Mh, g=g, bev=0.06)
    cheek = [(-1.1, 2.6), (0.9, 2.6), (1.4, 3.05), (1.0, 3.55), (-0.6, 3.55), (-1.25, 3.1)]
    k.prism("plate_red", cheek, 1.3, 1.38, M=Mh, g=g)
    k.prism("steel_rust", cheek, -1.38, -1.3, M=Mh, g=g)
    emblem(k, wall_frame((1.385, 0.1, 3.08), (1, 0)), 0.62, g=g)
    k.box("hazard_black", (-1.39, 0.4, 3.05), (0.02, 0.9, 0.45), g=g)
    k.boxp("EMI_amber", (-1.41, -0.6, 2.85), (-1.38, 0.2, 2.95), g=g)
    k.boxp("EMI_amber", (1.38, 0.8, 2.75), (1.41, 1.4, 2.85), g=g)
    # rear ammo pack and vents
    k.boxp("steel_rust", (-1.0, 1.7, 2.6), (1.0, 2.15, 3.35), g=g, bev=0.04)
    for i in range(3):
        k.boxp("EMI_orange", (-0.7 + i * 0.5, 2.16, 2.8), (-0.4 + i * 0.5, 2.18, 3.15), g=g)
    # mantlet between the guns, with a sensor slit
    k.boxp("steel_rust", (-0.95, -1.75, 2.62), (0.95, -1.3, 3.5), g=g, bev=0.05)
    k.boxp("hazard_black", (-0.6, -1.77, 3.12), (0.6, -1.74, 3.3), g=g)
    k.boxp("EMI_orange", (-0.45, -1.79, 3.18), (0.45, -1.76, 3.24), g=g)
    # twin guns on the head flanks. Each recoils along its own pivot (barrel_L
    # on +X, barrel_R on -X); the muzzle markers stay on the head. Everything
    # stays within 4.0 m of the yaw axis: brake rim (1.63, -3.6) -> 3.95 m.
    bz = 3.35
    for sx, bname, mname in ((1, "barrel_L", "muzzle_L"), (-1, "barrel_R", "muzzle_R")):  # facing -Y, left is +X
        x = sx * 1.42
        # trunnion mount bolted to the cheek (static)
        k.boxp("steel_rust", (min(sx * 1.3, sx * 1.66), -1.3, bz - 0.33),
               (max(sx * 1.3, sx * 1.66), -0.3, bz + 0.33), g=g, bev=0.04)
        k.cyl("steel_dark", (sx * 1.3, -0.8, bz), (sx * 1.7, -0.8, bz), 0.2, segs=12, g=g)
        k.pivot(bname, (x, -0.9, bz), parent=g)
        b = bname
        k.boxp("steel_dark", (x - 0.2, -2.35, bz - 0.2), (x + 0.2, -0.55, bz + 0.2), g=b, bev=0.03)   # shroud
        hazard_band(k, frame_from_axes(V(0, -1, 0), V(1, 0, 0), V(0, 0, 1), (x, -1.65, bz + 0.2)),
                    1.2, 0.34, depth=0.015, g=b)
        for yy in (-1.05, -1.35, -1.65, -1.95):     # cooling slots on the outer side
            k.boxp("hazard_black", (x + sx * 0.2 - 0.012, yy - 0.06, bz - 0.12),
                   (x + sx * 0.2 + 0.012, yy + 0.06, bz + 0.12), g=b)
        k.cyl("steel_dark", (x, -2.35, bz), (x, -3.32, bz), 0.12, segs=12, g=b)
        k.cyl("steel_rust", (x, -2.42, bz), (x, -2.56, bz), 0.16, segs=12, g=b)
        k.cyl("steel_rust", (x, -2.95, bz), (x, -3.03, bz), 0.15, segs=12, g=b)
        k.cyl("steel_dark", (x, -3.32, bz), (x, -3.6, bz), 0.21, segs=12, g=b)     # muzzle brake
        for yy in (-3.4, -3.52):
            k.boxp("EMI_orange", (x - 0.215, yy - 0.025, bz - 0.05), (x + 0.215, yy + 0.025, bz + 0.05), g=b)
        k.cyl("hazard_black", (x, -3.6, bz), (x, -3.61, bz), 0.13, segs=12, g=b)
        k.marker(mname, (x, -3.65, bz), parent=g)
    # sensor head with the glowing eye, antenna with red light
    k.boxp("steel_dark", (-0.45, -0.75, 3.75), (0.45, 0.1, 4.2), g=g, bev=0.04)
    k.cyl("steel_rust", (0, -0.76, 3.97), (0, -0.84, 3.97), 0.2, segs=12, g=g)
    k.cyl("EMI_orange", (0, -0.84, 3.97), (0, -0.87, 3.97), 0.14, segs=12, g=g)
    k.cyl("steel_dark", (-0.95, 1.25, 3.75), (-0.95, 1.25, 4.5), 0.03, segs=6, smooth=False, g=g)
    k.cyl("EMI_red", (-0.95, 1.25, 4.5), (-0.95, 1.25, 4.62), 0.06, segs=8, g=g)
    k.boxp("steel_rust", (0.4, 0.9, 3.75), (1.05, 1.5, 3.95), g=g, bev=0.02)
    # static props (corners and front, clear of the barrel sweep)
    crate(k, (-3.05, -2.9, DECK + 0.33), (0.9, 0.62, 0.66), rz=0.05, mat="steel_rust", band="steel_dark")
    crate(k, (-3.1, -2.1, DECK + 0.28), (0.6, 0.6, 0.56), rz=-0.1)
    crate(k, (-3.05, -2.9, DECK + 0.88), (0.6, 0.5, 0.44), rz=0.15)
    k.boxp("hazard_yellow", (-3.3, -3.215, 0.62), (-2.8, -3.205, 0.82))
    k.boxp("steel_dark", (2.65, -2.55, DECK), (3.45, -1.75, 1.45), bev=0.04)
    k.boxp("EMI_amber", (2.8, -2.57, 1.1), (3.3, -2.55, 1.2))
    k.prism("hazard_yellow", [(-0.15, -0.12), (0.15, -0.12), (0.0, 0.14)], 0.0, 0.02,
            M=wall_frame((3.05, -2.55, 0.75), FRONT))
    pipe(k, [(2.65, -2.1, 0.55), (2.1, -2.1, 0.55), (1.9, -1.5, 0.55)], 0.07, flanges=False)
    crate(k, (3.05, 2.95, DECK + 0.3), (0.7, 0.7, 0.6), rz=0.2)
    crate(k, (2.25, 3.25, DECK + 0.25), (0.55, 0.5, 0.5), rz=-0.3, mat="steel_rust", band="steel_dark")
    for sx in (-1, 1):
        railing(k, [(sx * 3.6, -0.4, DECK), (sx * 3.6, 2.4, DECK)])
        railing(k, [(sx * 2.6, 3.6, DECK), (sx * 3.6, 3.6, DECK)])


def build_salvage(k):
    deck(k)
    # workshop shed with an open bay
    x0, x1, y0, y1, zt = -3.85, 0.55, 0.45, 3.85, 3.55
    t = 0.25
    k.boxp("steel_dark", (x0, y1 - t, DECK), (x1, y1, zt), bev=0.04)                 # back wall
    k.boxp("steel_dark", (x0, y0, DECK), (x0 + t, y1, zt), bev=0.04)                 # left wall
    k.boxp("steel_dark", (x1 - t, y0, DECK), (x1, y1, zt), bev=0.04)                 # right wall
    bay0, bay1 = -2.75, -0.25
    k.boxp("steel_dark", (x0, y0, DECK), (bay0, y0 + t, zt), bev=0.04)               # front pillars
    k.boxp("steel_dark", (bay1, y0, DECK), (x1, y0 + t, zt), bev=0.04)
    k.boxp("steel_dark", (bay0, y0, 2.75), (bay1, y0 + t, zt), bev=0.04)              # header
    roof = chamfer_rect(x1 - x0 + 0.2, y1 - y0 + 0.2, 0.3, ((x0 + x1) / 2, (y0 + y1) / 2))
    k.prism("steel_rust", roof, zt, zt + 0.22, bev=0.03)
    k.boxp("steel_dark", (x0 + 0.3, y0 + 0.3, DECK), (x1 - 0.3, y0 + 0.32, 0.41))
    # bay interior: lights, shelving, welding arm with sparks
    k.boxp("EMI_amber", (bay0 + 0.2, y0 + 0.5, 2.6), (bay1 - 0.2, y0 + 0.7, 2.7))
    k.boxp("EMI_amber", (bay0 + 0.2, y1 - 0.9, 2.9), (bay1 - 0.2, y1 - 0.7, 3.0))
    for i in range(3):
        k.boxp("steel_rust", (x0 + 0.3, y1 - 0.75, 0.9 + i * 0.7), (bay1 - 0.3, y1 - 0.3, 0.98 + i * 0.7))
    for i in range(5):
        k.box("steel_dark", (x0 + 0.6 + i * 0.6, y1 - 0.5, 1.4 + (i % 3) * 0.7), (0.4, 0.35, 0.3),
              rz=0.2 * i)
    arm0 = V(-1.0, 2.6, DECK)
    k.cyl("hazard_yellow", arm0, arm0 + V(0, 0, 0.5), 0.22, segs=10)
    k.beam("hazard_yellow", arm0 + V(0, 0, 0.5), V(-1.2, 1.9, 2.0), 0.2, 0.22)
    k.beam("hazard_yellow", V(-1.2, 1.9, 2.0), V(-1.25, 1.1, 1.35), 0.16, 0.18)
    k.sphere("EMI_orange", (-1.25, 1.02, 1.25), 0.1, segs=6, rings=4)
    # front facade: sign, hazard stripes, banner
    Ms = wall_frame((-1.5, y0, 3.12), FRONT)
    k.prism("steel_rust", rect(2.4, 0.62), 0.0, 0.04, M=Ms)
    k.prism("hazard_black", rect(1.7, 0.44, (-0.3, 0.0)), 0.0, 0.05, M=Ms)
    sign_text(k, Ms @ Matrix.Translation((-0.3, 0.0, 0.05)), "SALVAGE RIG", 1.55, 0.24)
    for i in range(3):     # recycle-style arrows
        a = PI / 2 + i * TAU / 3
        k.prism("emblem_light", [(-0.07, -0.05), (0.07, -0.05), (0.0, 0.09)], 0.0, 0.05,
                M=Ms @ Matrix.Translation((0.8 + 0.12 * math.cos(a), 0.12 * math.sin(a), 0))
                @ Matrix.Rotation(a - PI / 2, 4, "Z"))
    hazard_band(k, wall_frame((-1.5, y0, 2.62), FRONT), 2.5, 0.2)
    banner(k, (-3.3, y0 - 0.02, 2.95), FRONT, 0.85, 1.75)
    # roof: fan unit, stacks, red light
    k.boxp("steel_dark", (-2.9, 1.6, zt + 0.22), (-1.4, 2.8, zt + 0.7), bev=0.04)
    k.cyl("hazard_black", (-2.15, 2.2, zt + 0.7), (-2.15, 2.2, zt + 0.72), 0.45, segs=12)
    k.boxp("EMI_amber", (-2.75, 1.58, zt + 0.35), (-1.55, 1.6, zt + 0.5))
    for (sx, sy, h) in ((-0.6, 3.2, 4.4), (-0.25, 3.2, 4.2)):
        k.cyl("steel_dark", (sx, sy, zt), (sx, sy, h), 0.12, segs=8)
    k.cyl("steel_dark", (0.25, 0.75, zt + 0.22), (0.25, 0.75, 4.45), 0.04, segs=6, smooth=False)
    k.box("EMI_red", (0.25, 0.75, 4.5), (0.12, 0.12, 0.12))
    # tank and pipes on the left
    tx, ty = -3.3, -0.3
    k.cyl("steel_rust", (tx, ty, DECK), (tx, ty, 2.5), 0.48, segs=14)
    k.sphere("steel_rust", (tx, ty, 2.5), 0.48, segs=14, rings=6, scale=(1, 1, 0.5))
    k.cyl("plate_red", (tx, ty, 1.2), (tx, ty, 1.8), 0.5, segs=14)
    pipe(k, [(tx, ty, 2.7), (tx, ty, 3.0), (tx, y0 + 0.1, 3.0)], 0.1)
    pipe(k, [(tx + 0.45, ty, 1.0), (tx + 0.75, ty, 1.0), (tx + 0.75, y0, 1.0)], 0.08, flanges=False)
    # conveyor from the bay to the scrap hopper
    p0, p1 = Vector((-1.5, 1.0, 0.95)), Vector((2.05, -2.2, 1.6))
    d = (p1 - p0)
    dh = Vector((d.x, d.y, 0.0)).normalized()
    side = Vector((-dh.y, dh.x, 0.0))
    k.beam("hazard_black", p0, p1, 0.8, 0.1)
    for s in (-1, 1):
        k.beam("hazard_yellow", p0 + side * s * 0.45 + V(0, 0, 0.06), p1 + side * s * 0.45 + V(0, 0, 0.06),
               0.08, 0.2)
    n = 4
    for i in range(n + 1):
        p = p0.lerp(p1, i / n)
        for s in (-1, 1):
            q = p + side * s * 0.38
            k.box("steel_dark", (q.x, q.y, (DECK + p.z) / 2), (0.1, 0.1, p.z - DECK))
        k.cyl("steel_rust", p - side * 0.45, p + side * 0.45, 0.07, segs=6, smooth=False)
    for i in range(7):
        p = p0.lerp(p1, 0.08 + i * 0.13) + V(0, 0, 0.1)
        k.box("steel_rust" if i % 2 else "steel_dark", p, (0.3 + 0.1 * (i % 3), 0.25, 0.12),
              rz=k.rng.random() * PI)
    # shredder box and hopper
    k.boxp("plate_red", (1.6, -2.0, DECK), (2.6, -1.1, 1.8), bev=0.05)
    k.boxp("hazard_black", (1.7, -2.02, 1.25), (2.5, -2.0, 1.55))
    hx0, hx1, hy0, hy1, hz = 2.1, 3.75, -3.7, -2.2, 1.35
    k.boxp("plate_red", (hx0, hy0, DECK), (hx1, hy0 + 0.1, hz), bev=0.02)
    k.boxp("plate_red", (hx0, hy1 - 0.1, DECK), (hx1, hy1, hz), bev=0.02)
    k.boxp("plate_red", (hx0, hy0, DECK), (hx0 + 0.1, hy1, hz), bev=0.02)
    k.boxp("plate_red", (hx1 - 0.1, hy0, DECK), (hx1, hy1, hz), bev=0.02)
    k.boxp("steel_dark", (hx0 + 0.1, hy0 + 0.1, DECK), (hx1 - 0.1, hy1 - 0.1, 0.95))
    for i in range(10):
        k.box("steel_rust" if i % 3 else "steel_dark",
              (hx0 + 0.35 + (i % 4) * 0.35, hy0 + 0.35 + (i // 4) * 0.4, 1.05 + 0.08 * (i % 2)),
              (0.32, 0.22, 0.2), rz=k.rng.random() * PI, rx=0.3 * k.rng.random())
    k.boxp("hazard_yellow", (hx0, hy0 - 0.01, hz - 0.15), (hx1, hy0, hz))
    # salvage crane on its tower; the arm swings on crane_pivot
    cx, cy = 2.6, 2.3
    k.cyl("steel_dark", (cx, cy, DECK), (cx, cy, 2.4), 0.95, segs=16, smooth=False)
    k.cyl("plate_red", (cx, cy, 1.25), (cx, cy, 1.75), 0.97, segs=16, smooth=False)
    emblem(k, wall_frame((cx, cy - 0.97, 1.5), FRONT), 0.42)
    k.cyl("steel_rust", (cx, cy, 2.25), (cx, cy, 2.4), 1.05, segs=16, smooth=False)
    ladder(k, cx + 0.5, cy - 0.85, DECK, 2.4, facing=(0.5, -0.85), w=0.4)
    rr = ngon(1.0, 10, 0.0, (cx, cy))
    railing(k, [(x, y, 2.4) for x, y in rr[5:] + rr[:1]], h=0.8, spacing=0.9)
    k.pivot("crane_pivot", (cx, cy, 2.4))
    g = "crane_pivot"
    th = math.radians(250.0)
    u = Vector((math.cos(th), math.sin(th), 0.0))
    s = Vector((-u.y, u.x, 0.0))
    P = Vector((cx, cy, 2.4))
    k.cyl("steel_rust", P, P + V(0, 0, 0.25), 0.88, segs=16, g=g)
    cab = P + s * 0.5 + u * 0.05 + V(0, 0, 0.8)
    k.box("steel_dark", cab, (1.0, 0.95, 1.05), rz=th, bev=0.05, g=g)
    k.box("EMI_amber", cab + u * 0.48 + V(0, 0, 0.15), (0.04, 0.7, 0.45), rz=th, g=g)
    k.box("EMI_amber", cab + s * 0.5 + V(0, 0, 0.15), (0.6, 0.04, 0.4), rz=th, g=g)
    k.box("hazard_yellow", cab + V(0, 0, 0.56), (1.02, 0.97, 0.06), rz=th, g=g)
    cw = P - u * 0.9 + V(0, 0, 0.6)
    k.box("steel_dark", cw, (0.7, 0.9, 0.7), rz=th, bev=0.04, g=g)
    hazard_band(k, wall_frame(cw - u * 0.35, (-u.x, -u.y), spin=0.0), 0.85, 0.3, g=g)
    root = P - s * 0.2 + V(0, 0, 0.45)
    knee = P - u * 0.45 - s * 0.2 + V(0, 0, 6.1)
    tip = P + u * 3.0 - s * 0.2 + V(0, 0, 5.75)
    k.beam("hazard_yellow", root, knee, 0.42, 0.46, up=(u.x, u.y, 0), bev=0.05, g=g)
    k.beam("hazard_yellow", knee, tip, 0.34, 0.4, up=(0, 0, 1), bev=0.05, g=g)
    for f in (0.15, 0.5, 0.85):
        q = root.lerp(knee, f)
        k.beam("hazard_black", q - (knee - root).normalized() * 0.12, q + (knee - root).normalized() * 0.12,
               0.44, 0.48, up=(u.x, u.y, 0), g=g)
    k.sphere("steel_dark", knee, 0.3, segs=10, rings=6, g=g)
    k.cyl("steel_dark", knee - s * 0.3, knee + s * 0.3, 0.26, segs=12, g=g)
    k.cyl("steel_dark", tip - s * 0.25, tip + s * 0.25, 0.2, segs=10, g=g)
    hyd0 = P + u * 0.55 - s * 0.2 + V(0, 0, 0.5)
    hyd1 = root.lerp(knee, 0.55) + u * 0.25
    k.cyl("steel_dark", hyd0, hyd0.lerp(hyd1, 0.55), 0.12, segs=8, g=g)
    k.cyl("steel_rust", hyd0.lerp(hyd1, 0.5), hyd1, 0.07, segs=8, g=g)
    k.box("EMI_amber", knee + V(0, 0, 0.33), (0.12, 0.12, 0.08), g=g)
    # hook, chains and the hanging crate
    hook = tip - V(0, 0, 1.2)
    k.cyl("steel_dark", tip, hook, 0.025, segs=6, smooth=False, g=g)
    k.box("steel_dark", hook, (0.25, 0.25, 0.18), bev=0.03, g=g)
    crate_c = hook - V(0, 0, 0.95)
    for dx in (-1, 1):
        for dy in (-1, 1):
            k.cyl("steel_dark", hook, crate_c + V(dx * 0.38, dy * 0.32, 0.4), 0.018, segs=4, smooth=False, g=g)
    k.box("plate_red", crate_c, (0.9, 0.78, 0.8), rz=th, bev=0.04, g=g)
    k.box("hazard_yellow", crate_c - V(0, 0, 0.32), (0.92, 0.8, 0.08), rz=th, g=g)
    emblem(k, wall_frame(crate_c + u * 0.455 + V(0, 0, 0.05), (u.x, u.y)), 0.5, g=g)
    # yard props
    for i in range(4):     # beam pallet
        k.box("steel_dark", (-0.55, -2.55 + (i % 2) * 0.32, DECK + 0.12 + (i // 2) * 0.22), (1.7, 0.26, 0.2),
              rz=0.03 * i)
    k.box("steel_rust", (-0.55, -2.4, DECK + 0.52), (1.7, 0.26, 0.2), rz=-0.05)
    k.box("steel_rust", (-2.7, -2.35, DECK + 0.45), (1.3, 1.05, 0.9), rz=0.15, bev=0.25)    # tarp-covered pile
    k.ico("steel_rust", (-2.7, -2.35, DECK + 0.95), 0.45, scale=(1.3, 1.0, 0.4), rz=0.3)
    crate(k, (-1.7, -3.3, DECK + 0.3), (0.66, 0.6, 0.6), rz=0.1)
    crate(k, (0.75, -3.3, DECK + 0.25), (0.55, 0.5, 0.5), rz=-0.2, mat="steel_rust", band="steel_dark")
    barrel(k, -3.45, -1.3)
    barrel(k, 1.25, -0.45, mat="plate_red")
    lamp(k, -3.6, -3.4, h=2.7, face=(0.4, -1))
    lamp(k, 3.65, -0.6, h=2.7, face=(-0.3, -1))
    railing(k, [(-3.0, -3.65, DECK), (-1.9, -3.65, DECK)])
    railing(k, [(3.65, 0.2, DECK), (3.65, 1.0, DECK)])


BUILDERS = {
    "reactor": build_reactor,
    "greenhouse": build_greenhouse,
    "habitat": build_habitat,
    "turret": build_turret,
    "salvage": build_salvage,
    "command": build_command,
}


# =============================================================== scene + export
def reset_scene():
    for ob in list(bpy.data.objects):
        bpy.data.objects.remove(ob, do_unlink=True)
    for coll in (bpy.data.meshes, bpy.data.materials, bpy.data.actions, bpy.data.cameras,
                 bpy.data.lights, bpy.data.images, bpy.data.curves):
        for block in list(coll):
            coll.remove(block)
    for c in list(bpy.data.collections):
        bpy.data.collections.remove(c)
    scene = bpy.context.scene
    scene.render.fps = 24
    scene.render.fps_base = 1.0
    scene.frame_start = 0
    scene.frame_set(0)


def box_uv(bm, tile):
    """Box-projected UVs: each face maps the two axes across its dominant normal axis,
    with V following world Z on walls so rust streaks run downward."""
    uvl = bm.loops.layers.uv.verify()
    for f in bm.faces:
        n = f.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in f.loops:
            co = loop.vert.co
            if az >= ax and az >= ay:
                u, v = co.x, co.y
            elif ax >= ay:
                u, v = (co.y if n.x > 0 else -co.y), co.z
            else:
                u, v = (-co.x if n.y > 0 else co.x), co.z
            loop[uvl].uv = (u / tile, v / tile)


def canonical_bmesh(src):
    """Copy of src with verts and faces in a position-derived order, each face
    starting at its lowest vertex. bmesh.ops.bevel builds its output from
    pointer-keyed hash tables, so element order (and thus the GLB bytes) would
    otherwise change from run to run although the geometry is the same."""
    def r(c):
        return (round(c.x, 5), round(c.y, 5), round(c.z, 5))

    centre = {f: r(f.calc_center_median()) for f in src.faces}
    verts = sorted(src.verts, key=lambda v: (r(v.co), tuple(sorted(centre[f] for f in v.link_faces))))
    idx = {v: i for i, v in enumerate(verts)}
    dst = bmesh.new()
    new = [dst.verts.new(v.co) for v in verts]
    faces = []
    for f in src.faces:
        vs = [idx[v] for v in f.verts]
        m = vs.index(min(vs))
        faces.append((tuple(vs[m:] + vs[:m]), f.smooth))
    faces.sort()
    for ids, smooth in faces:
        try:
            dst.faces.new([new[i] for i in ids]).smooth = smooth
        except ValueError:      # duplicate face
            pass
    src.free()
    return dst


def make_objects(k):
    scene_coll = bpy.context.scene.collection
    mats = {}

    def mat(name):
        if name not in mats:
            mats[name] = make_material(name)
        return mats[name]

    objs = {}
    root = bpy.data.objects.new(k.root, None)
    root.empty_display_type = "PLAIN_AXES"
    scene_coll.objects.link(root)
    objs["root"] = root

    def world_origin(name):
        return k.nodes[name]["origin"]

    order = ["root"] + [n for n in k.nodes if n != "root"]
    # create node objects (parents first)
    pending = order[1:]
    while pending:
        progressed = False
        for name in list(pending):
            node = k.nodes[name]
            if node["parent"] not in objs:
                continue
            if node["kind"] == "empty":
                ob = bpy.data.objects.new(name, None)
                ob.empty_display_type = "PLAIN_AXES"
            else:
                me = bpy.data.meshes.new(name)
                ob = bpy.data.objects.new(name, me)
            scene_coll.objects.link(ob)
            ob.parent = objs[node["parent"]]
            ob.matrix_parent_inverse = Matrix.Identity(4)
            ob.location = node["origin"] - world_origin(node["parent"])
            objs[name] = ob
            pending.remove(name)
            progressed = True
        if not progressed:
            raise RuntimeError("unresolved node parents: %s" % pending)

    for (g, mname), bm in sorted(k.parts.items()):
        node = k.nodes[g]
        if mname != "glass_cyan":
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
        bm = canonical_bmesh(bm)
        bm.normal_update()
        if "tex" in MATERIALS[mname]:
            box_uv(bm, TEX_TILE)          # in building space, so tiles line up across parts
        off = world_origin(g)
        for v in bm.verts:
            v.co -= off
        if node["kind"] == "mesh":
            ob = objs[g]
            me = ob.data
        else:
            name = ("%s_%s" % (k.bid, mname)) if g == "root" else ("%s_%s" % (g, mname))
            me = bpy.data.meshes.new(name)
            ob = bpy.data.objects.new(name, me)
            scene_coll.objects.link(ob)
            ob.parent = objs[g]
            ob.matrix_parent_inverse = Matrix.Identity(4)
        bm.to_mesh(me)
        bm.free()
        me.materials.append(mat(mname))
        me.update()

    for (name, parent, loc) in k.markers:
        ob = bpy.data.objects.new(name, None)
        ob.empty_display_type = "SINGLE_ARROW"
        ob.empty_display_size = 0.3
        scene_coll.objects.link(ob)
        ob.parent = objs[parent]
        ob.matrix_parent_inverse = Matrix.Identity(4)
        ob.location = loc - world_origin(parent)
        objs[name] = ob
    bpy.context.view_layer.update()
    return objs


def add_crane_swing(ob, seconds=12.0, amplitude_deg=35.0):
    """Looping swing of the crane about its vertical axis; frame 0 = rest pose."""
    fps = bpy.context.scene.render.fps
    n = int(round(seconds * fps))
    ob.rotation_mode = "XYZ"
    for f in range(n + 1):
        ang = math.radians(amplitude_deg) * math.sin(TAU * f / n)
        ob.rotation_euler = (0.0, 0.0, ang)
        ob.keyframe_insert(data_path="rotation_euler", index=2, frame=f)
    act = ob.animation_data.action
    act.name = "CraneSwing"
    act.use_fake_user = True
    for fc in getattr(act, "fcurves", []) or []:
        for kp in fc.keyframe_points:
            kp.interpolation = "LINEAR"
    bpy.context.scene.frame_set(0)
    ob.rotation_euler = (0.0, 0.0, 0.0)


def sweep_bounds(objs, pivot_name, angles_deg):
    """World-space XY bounds of everything under a pivot over a set of yaw angles."""
    piv = objs[pivot_name]
    keep = piv.rotation_euler.copy()
    lo = [math.inf, math.inf]
    hi = [-math.inf, -math.inf]
    kids = [o for o in piv.children_recursive if o.type == "MESH"]
    for a in angles_deg:
        piv.rotation_euler = (0.0, 0.0, math.radians(a))
        bpy.context.view_layer.update()
        for o in kids:
            mw = o.matrix_world
            for v in o.data.vertices:
                w = mw @ v.co
                lo[0], lo[1] = min(lo[0], w.x), min(lo[1], w.y)
                hi[0], hi[1] = max(hi[0], w.x), max(hi[1], w.y)
    piv.rotation_euler = keep
    bpy.context.view_layer.update()
    return lo, hi


def op_kwargs(op, wanted):
    props = {p.identifier for p in op.get_rna_type().properties}
    return {k: v for k, v in wanted.items() if k in props}


def export_glb(final_path, animations, validate=None):
    """Export the scene to a temporary GLB next to final_path, run validate(tmp)
    (which returns a report dict with a 'problems' list) and only move the file
    into place when there are none, so a bad build never replaces a good asset."""
    out_dir = os.path.dirname(os.path.abspath(final_path))
    os.makedirs(out_dir, exist_ok=True)
    tmp = os.path.join(out_dir, ".%s.%d.tmp.glb" % (os.path.basename(final_path), os.getpid()))
    wanted = dict(
        filepath=tmp, export_format="GLB", export_yup=True, export_apply=True,
        use_selection=False, export_cameras=False, export_lights=False, export_extras=False,
        export_materials="EXPORT", export_texcoords=True, export_normals=True,
        export_image_format="JPEG", export_jpeg_quality=85, export_image_quality=85,
        export_tangents=False, export_attributes=False, export_vertex_color="NONE",
        export_animations=animations, export_animation_mode="ACTIONS",
        export_force_sampling=True, export_frame_range=False,
        export_draco_mesh_compression_enable=False,
    )
    try:
        bpy.ops.export_scene.gltf(**op_kwargs(bpy.ops.export_scene.gltf, wanted))
        if not os.path.exists(tmp):
            raise RuntimeError("glTF exporter wrote no file")
        rep = validate(tmp) if validate else {"problems": []}
        if not rep["problems"]:
            os.replace(tmp, final_path)
        else:
            rep["problems"].append("not written: kept the previous %s" % os.path.basename(final_path))
        return rep
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


# =============================================================== validation
def read_glb_json(path):
    with open(path, "rb") as f:
        data = f.read()
    if data[:4] != b"glTF":
        raise ValueError("not a GLB: %s" % path)
    off = 12
    while off < len(data):
        clen, ctype = struct.unpack_from("<II", data, off)
        if ctype == 0x4E4F534A:
            return json.loads(data[off + 8:off + 8 + clen].decode("utf-8"))
        off += 8 + clen
    raise ValueError("no JSON chunk in %s" % path)


def glb_report(path, bid, name=None):
    j = read_glb_json(path)
    nodes, acc = j.get("nodes", []), j.get("accessors", [])
    tris = 0
    for m in j.get("meshes", []):
        for pr in m["primitives"]:
            if pr.get("mode", 4) == 4:
                tris += (acc[pr["indices"]]["count"] if "indices" in pr
                         else acc[pr["attributes"]["POSITION"]]["count"]) // 3

    def local(n):
        t = n.get("translation", [0, 0, 0])
        r = n.get("rotation", [0, 0, 0, 1])
        s = n.get("scale", [1, 1, 1])
        return Matrix.LocRotScale(Vector(t), Quaternion((r[3], r[0], r[1], r[2])), Vector(s))

    lo = [math.inf] * 3
    hi = [-math.inf] * 3

    def walk(i, parent):
        n = nodes[i]
        mw = parent @ local(n)
        if "mesh" in n:
            for pr in j["meshes"][n["mesh"]]["primitives"]:
                a = acc[pr["attributes"]["POSITION"]]
                mn, mx = a["min"], a["max"]
                for cx in (mn[0], mx[0]):
                    for cy in (mn[1], mx[1]):
                        for cz in (mn[2], mx[2]):
                            w = mw @ Vector((cx, cy, cz))
                            for q in range(3):
                                lo[q] = min(lo[q], w[q])
                                hi[q] = max(hi[q], w[q])
        for ch in n.get("children", []):
            walk(ch, mw)

    scene = j["scenes"][j.get("scene", 0)]
    for r in scene["nodes"]:
        walk(r, Matrix.Identity(4))
    names = [n.get("name", "") for n in nodes]
    mats = []
    for m in j.get("materials", []):
        e = m.get("extensions", {}).get("KHR_materials_emissive_strength", {}).get("emissiveStrength")
        mats.append({"name": m.get("name"), "alphaMode": m.get("alphaMode", "OPAQUE"),
                     "doubleSided": m.get("doubleSided", False),
                     "emissive": bool(m.get("emissiveFactor")) or e is not None})
    anims = []
    for a in j.get("animations", []):
        dur = max(acc[s["input"]]["max"][0] for s in a["samplers"])
        anims.append({"name": a.get("name"), "duration": round(dur, 3)})
    roots = [nodes[i].get("name") for i in scene["nodes"]]
    special = [n for n in ("reactor_core", "turret_head", "muzzle_L", "muzzle_R", "barrel_L", "barrel_R",
                           "crane_pivot", "beacon", "radar_pivot") if n in names]
    return {
        "id": bid, "file": name or os.path.basename(path), "bytes": os.path.getsize(path), "triangles": tris,
        "size_m": {"width_x": round(hi[0] - lo[0], 3), "depth_z": round(hi[2] - lo[2], 3),
                   "height_y": round(hi[1] - lo[1], 3)},
        "bbox_min": [round(v, 3) for v in lo], "bbox_max": [round(v, 3) for v in hi],
        "root_nodes": roots, "named_nodes": special, "materials": mats, "animations": anims,
    }


REQUIRED_NODES = {
    "reactor": ["reactor_core"],
    "turret": ["turret_head", "muzzle_L", "muzzle_R", "barrel_L", "barrel_R"],
    "salvage": ["crane_pivot"],
    "command": ["beacon", "radar_pivot"],
}


def check(rep, sweep=None):
    bid = rep["id"]
    problems = []
    if rep["root_nodes"] != ["bld_" + bid]:
        problems.append("root node should be bld_%s, got %s" % (bid, rep["root_nodes"]))
    if rep["triangles"] > TRI_BUDGET:
        problems.append("%d triangles > %d" % (rep["triangles"], TRI_BUDGET))
    lo, hi = rep["bbox_min"], rep["bbox_max"]
    if min(lo[0], lo[2]) < -HALF - 1e-3 or max(hi[0], hi[2]) > HALF + 1e-3:
        problems.append("footprint exceeds 8 x 8 m: %s .. %s" % (lo, hi))
    if abs(lo[1]) > 1e-3:
        problems.append("lowest point is %.3f, not ground level" % lo[1])
    for n in REQUIRED_NODES.get(bid, []):
        if n not in rep["named_nodes"]:
            problems.append("missing node %s" % n)
    for m in rep["materials"]:
        if m["name"] == "glass_cyan" and m["alphaMode"] != "BLEND":
            problems.append("glass_cyan alphaMode is %s" % m["alphaMode"])
        if m["name"].startswith("EMI_") and not m["emissive"]:
            problems.append("%s is not emissive" % m["name"])
    if sweep:
        (slo, shi) = sweep
        if min(slo) < -HALF - 1e-3 or max(shi) > HALF + 1e-3:
            problems.append("moving part leaves the footprint: %s .. %s" % (slo, shi))
    return problems


# =============================================================== main
def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    p = argparse.ArgumentParser(prog="build_colony_kit.py")
    p.add_argument("--out", required=True, help="output directory for bld_<id>.glb")
    p.add_argument("--only", default="", help="comma-separated ids: " + ",".join(IDS))
    return p.parse_args(argv)


def build_one(bid, out):
    reset_scene()
    k = Kit(bid)
    BUILDERS[bid](k)
    objs = make_objects(k)
    sweep = None
    animated = False
    if bid == "salvage":
        add_crane_swing(objs["crane_pivot"])
        animated = True
        sweep = sweep_bounds(objs, "crane_pivot", range(-35, 36, 5))
    elif bid == "turret":
        sweep = sweep_bounds(objs, "turret_head", range(0, 360, 15))
    elif bid == "command":
        sweep = sweep_bounds(objs, "radar_pivot", range(0, 360, 15))
    name = "bld_%s.glb" % bid

    def validate(tmp_path):
        rep = glb_report(tmp_path, bid, name=name)
        if sweep:
            rep["moving_part_xy_bounds"] = [[round(v, 3) for v in sweep[0]], [round(v, 3) for v in sweep[1]]]
        rep["problems"] = check(rep, sweep)
        return rep

    return export_glb(os.path.join(out, name), animated, validate)


def main():
    args = parse_args()
    ids = [s.strip() for s in args.only.split(",") if s.strip()] or list(IDS)
    bad = [i for i in ids if i not in BUILDERS]
    if bad:
        print("build_colony_kit: unknown building id(s): %s (known: %s)" % (", ".join(bad), ", ".join(IDS)))
        sys.exit(2)
    out = os.path.abspath(args.out)
    reports = []
    for bid in ids:
        try:
            rep = build_one(bid, out)
        except Exception as e:            # one broken building must not stop the others
            traceback.print_exc()
            rep = {"id": bid, "file": "bld_%s.glb" % bid, "triangles": None, "size_m": None,
                   "named_nodes": [], "problems": ["build failed: %s: %s" % (type(e).__name__, e)]}
        reports.append(rep)
        print("LL_KIT " + json.dumps(rep))
    print(json.dumps([{k2: r.get(k2) for k2 in ("file", "triangles", "size_m", "named_nodes", "problems")}
                      for r in reports], indent=1))
    if any(r["problems"] for r in reports):
        print("build_colony_kit: problems found (see 'problems' above); failing files were not written")
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except BaseException:
        traceback.print_exc()
        sys.exit(1)
