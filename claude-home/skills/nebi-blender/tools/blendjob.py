"""Runs INSIDE Blender. blendtool.py starts it as:

    Blender -b [--factory-startup] [--disable-autoexec] [file.blend] --python blendjob.py -- job.json result.json

job.json keys (all optional): inputs, script, script_args, steps, render, export, check, save_blend, report, deep.
result.json gets {"ok": bool, "steps": [...], "warnings": [...], "report": {...}, "export": {...}, "render": {...},
"check": {...}}. Every step carries its own "s" (seconds), so a slow job shows where the time went.

Gotchas, each one measured on Blender 5.3:
- A GLB imports as a triangle soup: glTF stores normals per corner, so every vertex is split. "weld"
  clears custom split normals and merges by distance; decimating before welding under-reduces.
- Blender's front is -Y. Roblox's front (LookVector) is -Z, so the Roblox FBX uses axis_forward='Z',
  axis_up='Y' (Roblox docs: "Z Forward", "Y Up") and the scene Unit System NONE (1 unit = 1 stud).
- Triangle counts come from the evaluated mesh (modifiers applied), the same thing the exporters write.
- Images scaled in memory are packed, otherwise the FBX exporter copies the original file from disk.
- Decimating leaves dents in the shading of flat panels. Smoothing by angle plus face-weighted normals brings
  the picture back closest to the source: 3.5 -> 1.5, 5.4 -> 2.8 and 5.6 -> 3.9 (mean pixel difference out of
  255) on a locker, a monitor and a character; copying the source's normals over scored worse on all three.
- Factory settings render Cycles on the CPU even with cycles.device = "GPU"; use_gpu() picks Metal (3x faster).
"""

import json
import math
import os
import sys
import time
import traceback

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # Blender does not add a --python script's own folder
import surface

IMPORTERS = {
    ".glb": lambda p: bpy.ops.import_scene.gltf(filepath=p),
    ".gltf": lambda p: bpy.ops.import_scene.gltf(filepath=p),
    ".fbx": lambda p: bpy.ops.import_scene.fbx(filepath=p),
    ".obj": lambda p: bpy.ops.wm.obj_import(filepath=p),
    ".usd": lambda p: bpy.ops.wm.usd_import(filepath=p),
    ".usda": lambda p: bpy.ops.wm.usd_import(filepath=p),
    ".usdc": lambda p: bpy.ops.wm.usd_import(filepath=p),
    ".usdz": lambda p: bpy.ops.wm.usd_import(filepath=p),
    ".stl": lambda p: bpy.ops.wm.stl_import(filepath=p),
    ".ply": lambda p: bpy.ops.wm.ply_import(filepath=p),
}

RESULT = {"ok": False, "steps": [], "warnings": []}
BAKED = set()  # objects whose surface was baked from the full mesh
ORIGINALS = {}  # object name -> untouched copies of it, kept out of the scene for the bake
SOURCE_CHANNELS = []  # what the source's images drive, noted before any step can lose one


def warn(msg):
    RESULT["warnings"].append(msg)


def mesh_objects():
    return [o for o in bpy.context.scene.objects if o.type == "MESH"]


def tri_count(obj, depsgraph=None):
    depsgraph = depsgraph or bpy.context.evaluated_depsgraph_get()
    ev = obj.evaluated_get(depsgraph)
    me = ev.to_mesh()
    try:
        me.calc_loop_triangles()
        return len(me.loop_triangles)
    finally:
        ev.to_mesh_clear()


def world_points(objs):
    """World-space vertex positions of the evaluated meshes, as one numpy (N, 3) array."""
    dg = bpy.context.evaluated_depsgraph_get()
    chunks = []
    for o in objs:
        ev = o.evaluated_get(dg)
        me = ev.to_mesh()
        try:
            n = len(me.vertices)
            if n:
                co = np.empty(n * 3, dtype=np.float64)
                me.vertices.foreach_get("co", co)
                m = np.array(o.matrix_world)
                chunks.append(co.reshape(n, 3) @ m[:3, :3].T + m[:3, 3])
        finally:
            ev.to_mesh_clear()
    return np.concatenate(chunks) if chunks else np.empty((0, 3))


def world_bbox(objs):
    """Exact world-space bounds of the evaluated meshes (bound_box corners overestimate rotated objects)."""
    pts = world_points(objs)
    if not len(pts):
        return None, None
    return Vector(pts.min(axis=0).tolist()), Vector(pts.max(axis=0).tolist())


def r3(v):
    return [round(x, 4) for x in v]


def single_user_data(objs):
    for o in objs:
        if o.data is not None and o.data.users > 1:
            o.data = o.data.copy()


# ---------------------------------------------------------------- steps

def _set_aside(o):
    """Keep the object as it came in. Welding wipes the shading it arrived with, and a bake copies that shading."""
    c = o.copy()
    c.data = o.data.copy()
    c.parent = None
    c.matrix_world = o.matrix_world.copy()
    ORIGINALS[o.name] = [c]


def step_weld(args):
    dist = float(args.get("dist", 0.0001))
    before = after = 0
    for o in mesh_objects():
        if args.get("set_aside") and surface.has_images(o):
            _set_aside(o)
        single_user_data([o])
        me = o.data
        if me.has_custom_normals:
            with bpy.context.temp_override(object=o, active_object=o, selected_objects=[o]):
                bpy.ops.mesh.customdata_custom_splitnormals_clear()
        bm = bmesh.new()
        bm.from_mesh(me)
        before += len(bm.verts)
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=dist)
        after += len(bm.verts)
        bm.to_mesh(me)
        bm.free()
    return {"dist": dist, "verts_before": before, "verts_after": after}


def step_remove_loose(args):
    removed = 0
    for o in mesh_objects():
        single_user_data([o])
        bm = bmesh.new()
        bm.from_mesh(o.data)
        loose_e = [e for e in bm.edges if not e.link_faces]
        bmesh.ops.delete(bm, geom=loose_e, context="EDGES")
        loose_v = [v for v in bm.verts if not v.link_edges]
        removed += len(loose_v) + len(loose_e)
        bmesh.ops.delete(bm, geom=loose_v, context="VERTS")
        bm.to_mesh(o.data)
        bm.free()
    return {"removed_elements": removed}


def step_normals(args):
    for o in mesh_objects():
        single_user_data([o])
        bm = bmesh.new()
        bm.from_mesh(o.data)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(o.data)
        bm.free()
    return {"recalculated": len(mesh_objects())}


def step_flatten(args):
    """Clear every parent (keeping the world transform), then drop empties left with no children."""
    for o in list(bpy.context.scene.objects):
        if o.parent is not None:
            mw = o.matrix_world.copy()
            o.parent = None
            o.matrix_world = mw
    dropped = 0
    for o in list(bpy.context.scene.objects):
        if o.type == "EMPTY" and not o.children:
            bpy.data.objects.remove(o, do_unlink=True)
            dropped += 1
    return {"empties_removed": dropped}


def step_apply_transforms(args):
    step_flatten({})
    objs = mesh_objects()
    single_user_data(objs)
    for o in objs:
        o.data.transform(o.matrix_world)
        if o.matrix_world.determinant() < 0:
            o.data.flip_normals()
        o.matrix_world = Matrix.Identity(4)
    return {"applied": len(objs)}


def step_join(args):
    objs = mesh_objects()
    if len(objs) < 2:
        return {"joined": len(objs)}
    active = max(objs, key=lambda o: len(o.data.polygons))
    originals = [c for o in objs for c in ORIGINALS.pop(o.name, [])]
    with bpy.context.temp_override(active_object=active, object=active,
                                   selected_objects=objs, selected_editable_objects=objs):
        bpy.ops.object.join()
    if args.get("name"):
        active.name = args["name"]
    if originals:
        ORIGINALS[active.name] = originals
    return {"joined": len(objs), "name": active.name}


def _apply_modifier_stack(o):
    dg = bpy.context.evaluated_depsgraph_get()
    new = bpy.data.meshes.new_from_object(o.evaluated_get(dg), preserve_all_data_layers=True, depsgraph=dg)
    old = o.data
    o.modifiers.clear()
    o.data = new
    if old.users == 0:
        bpy.data.meshes.remove(old)


MAX_BAKED = 4  # objects; more would each get their own set of images


def step_decimate(args):
    """Shrink each mesh. "transfer" (an image size) also bakes the full mesh's surface onto the small one."""
    max_tris = args.get("max_tris")
    ratio = args.get("ratio")
    bake_px = args.get("transfer")
    textured = [o for o in mesh_objects() if surface.has_images(o)]
    if bake_px and len(textured) > MAX_BAKED:
        warn("%d textured objects: kept their texture layout, so look for tears; --join first to bake one new layout" % len(textured))
        bake_px = None
    out = []
    for o in mesh_objects():
        single_user_data([o])
        before = tri_count(o)
        r = float(ratio) if ratio else (min(1.0, int(max_tris) / before) if before else 1.0)
        if r >= 0.999:
            out.append({"object": o.name, "tris": before, "decimated": False})
            continue
        bakes = bake_px and o in textured
        if bakes and o.name not in ORIGINALS:
            _set_aside(o)
        m = o.modifiers.new("nb_decimate", "DECIMATE")
        m.decimate_type = "COLLAPSE"
        m.ratio = r
        m.use_collapse_triangulate = True
        _apply_modifier_stack(o)
        out.append({"object": o.name, "tris_before": before, "tris_after": tri_count(o), "ratio": round(r, 5)})
        if bakes:
            use_gpu()
            originals = ORIGINALS.pop(o.name)
            for c in originals:
                bpy.context.collection.objects.link(c)
            images = surface.transfer(o, originals, lambda x: _shade(x, "as marked"), int(bake_px))
            for c in originals:
                bpy.data.objects.remove(c)
            if images:
                BAKED.add(o.name)
                out[-1]["surface_baked"] = images
            else:
                warn("%s: its material is not a plain one, so the surface was not baked; look for tears" % o.name)
    return {"objects": out}


def step_planar(args):
    angle = math.radians(float(args.get("angle", 5.0)))
    for o in mesh_objects():
        single_user_data([o])
        m = o.modifiers.new("nb_planar", "DECIMATE")
        m.decimate_type = "DISSOLVE"
        m.angle_limit = angle
        _apply_modifier_stack(o)
    return {"angle_deg": math.degrees(angle), "tris": sum(tri_count(o) for o in mesh_objects())}


def step_triangulate(args):
    for o in mesh_objects():
        single_user_data([o])
        bm = bmesh.new()
        bm.from_mesh(o.data)
        bmesh.ops.triangulate(bm, faces=bm.faces, quad_method="BEAUTY", ngon_method="BEAUTY")
        bm.to_mesh(o.data)
        bm.free()
    return {"tris": sum(tri_count(o) for o in mesh_objects())}


def _shade(o, angle=30.0, weighted=True):
    if angle is None:
        o.data.shade_flat()
        return
    o.data.shade_smooth()
    if angle != "as marked":
        o.data.set_sharp_from_angle(angle=math.radians(float(angle)))
    if weighted:
        m = o.modifiers.new("nb_weighted", "WEIGHTED_NORMAL")
        m.keep_sharp = True
        _apply_modifier_stack(o)


def step_smooth(args):
    """Shade by angle; "weighted" lets big flat faces set the normals, which hides the dents decimation leaves."""
    angle = args.get("angle")
    weighted = bool(args.get("weighted")) and angle is not None
    for o in mesh_objects():
        if o.name in BAKED:  # its normal map was baked for the shading it has
            continue
        single_user_data([o])
        _shade(o, angle, weighted)
    return {"angle_deg": angle, "weighted_normals": weighted, "already_shaded": sorted(BAKED)}


FRONT_TURN = {"-y": 0, "+x": -90, "+y": 180, "-x": 90}  # degrees about Z that bring that side to -Y, Blender's front


def step_face(args):
    turn = Matrix.Rotation(math.radians(FRONT_TURN[args["front"]]), 4, "Z")
    for o in _roots():
        o.matrix_world = turn @ o.matrix_world
    bpy.context.view_layer.update()
    return {"front_was": args["front"], "turned_deg": FRONT_TURN[args["front"]]}


def _roots():
    return [o for o in bpy.context.scene.objects if o.parent is None and o.type in {"MESH", "EMPTY", "ARMATURE"}]


def step_fit(args):
    lo, hi = world_bbox(mesh_objects())
    if lo is None:
        raise RuntimeError("fit: no mesh objects")
    size = hi - lo
    if args.get("height"):
        cur, want, what = size.z, float(args["height"]), "height"
    else:
        cur, want, what = max(size), float(args["longest"]), "longest"
    if cur <= 0:
        raise RuntimeError("fit: model has zero %s" % what)
    s = want / cur
    scale = Matrix.Scale(s, 4)
    for o in _roots():
        o.matrix_world = scale @ o.matrix_world
    bpy.context.view_layer.update()
    lo2, hi2 = world_bbox(mesh_objects())
    return {"what": what, "factor": round(s, 6), "dimensions": r3(hi2 - lo2)}


def step_origin(args):
    mode = args.get("mode", "bottom")
    bpy.context.view_layer.update()
    lo, hi = world_bbox(mesh_objects())
    if lo is None:
        raise RuntimeError("origin: no mesh objects")
    c = (lo + hi) / 2
    target = Vector((c.x, c.y, lo.z)) if mode == "bottom" else c
    shift = Matrix.Translation(-target)
    meshes = mesh_objects()
    if len(meshes) == 1 and meshes[0].parent is None and not meshes[0].children:
        o = meshes[0]
        single_user_data([o])
        # Move the geometry so the object's own origin (the Roblox pivot) sits at the target point.
        local = o.matrix_world.inverted() @ target
        o.data.transform(Matrix.Translation(-local))
        o.matrix_world = shift @ o.matrix_world @ Matrix.Translation(local)
    else:
        for o in _roots():
            o.matrix_world = shift @ o.matrix_world
    bpy.context.view_layer.update()
    lo2, hi2 = world_bbox(mesh_objects())
    return {"mode": mode, "moved_by": r3(-target), "bbox_min": r3(lo2), "bbox_max": r3(hi2)}


def step_texture_max(args):
    size = int(args.get("size", 1024))
    changed = []
    for img in bpy.data.images:
        if img.type != "IMAGE":
            continue
        w, h = img.size
        if max(w, h) > size:
            k = size / max(w, h)
            img.scale(max(1, int(w * k)), max(1, int(h * k)))
            img.pack()
            changed.append({"image": img.name, "from": [w, h], "to": list(img.size)})
    return {"max": size, "resized": changed}


def step_units_studs(args):
    us = bpy.context.scene.unit_settings
    us.system = "NONE"
    us.scale_length = 1.0
    return {"unit_system": "NONE", "note": "1 Blender unit = 1 Roblox stud"}


STEPS = {
    "weld": step_weld, "remove_loose": step_remove_loose, "normals": step_normals,
    "flatten": step_flatten, "apply_transforms": step_apply_transforms, "join": step_join,
    "decimate": step_decimate, "planar": step_planar, "triangulate": step_triangulate,
    "smooth": step_smooth, "fit": step_fit, "origin": step_origin, "texture_max": step_texture_max,
    "units_studs": step_units_studs, "face": step_face,
}


# ---------------------------------------------------------------- report

def build_report(deep=False):
    dg = bpy.context.evaluated_depsgraph_get()
    scene = bpy.context.scene
    objs = []
    total_tris = 0
    for o in scene.objects:
        loc, rot, scale = o.matrix_basis.decompose()  # glTF imports use quaternions; rotation_euler would read 0
        row = {
            "name": o.name, "type": o.type,
            "parent": o.parent.name if o.parent else None,
            "location": r3(loc),
            "rotation_deg": r3(math.degrees(a) for a in rot.to_euler()),
            "scale": r3(scale),
            "dimensions": r3(o.dimensions),
        }
        if o.type == "MESH":
            me = o.data
            tris = tri_count(o, dg)
            total_tris += tris
            lo, hi = world_bbox([o])
            ngons = sum(1 for p in me.polygons if p.loop_total > 4)
            row.update({
                "verts": len(me.vertices), "faces": len(me.polygons), "tris": tris, "ngons": ngons,
                "materials": [m.name if m else None for m in me.materials],
                "uv_layers": [uv.name for uv in me.uv_layers],
                "custom_normals": me.has_custom_normals,
                "modifiers": [m.type for m in o.modifiers],
                "bbox_min": r3(lo), "bbox_max": r3(hi),
                "transform_applied": o.matrix_world == Matrix.Identity(4),
            })
            if deep:
                bm = bmesh.new()
                bm.from_mesh(me)
                row["non_manifold_edges"] = sum(1 for e in bm.edges if not e.is_manifold)
                row["loose_verts"] = sum(1 for v in bm.verts if not v.link_edges)
                bm.free()
        objs.append(row)
    meshes = mesh_objects()
    lo, hi = world_bbox(meshes)
    mats = []
    for m in bpy.data.materials:
        if m.users == 0:
            continue
        imgs = []
        if m.node_tree:
            imgs = sorted({n.image.name for n in m.node_tree.nodes if n.type == "TEX_IMAGE" and n.image})
        mats.append({"name": m.name, "images": imgs})
    images = [{"name": i.name, "size": list(i.size), "packed": bool(i.packed_file),
               "file": i.filepath or None} for i in bpy.data.images if i.type == "IMAGE" and i.users]
    return {
        "file": bpy.data.filepath or None,
        "blender": bpy.app.version_string,
        "unit_system": scene.unit_settings.system,
        "unit_scale": scene.unit_settings.scale_length,
        "objects_total": len(scene.objects),
        "mesh_objects": len(meshes),
        "tris_total": total_tris,
        "bbox_min": r3(lo) if lo else None,
        "bbox_max": r3(hi) if hi else None,
        "dimensions": r3(hi - lo) if lo else None,
        "materials": mats,
        "images": images,
        "actions": [a.name for a in bpy.data.actions],
        "objects": objs,
    }


# ---------------------------------------------------------------- render

VIEW_DIRS = {
    "iso": (1.0, -1.0, 0.8), "front": (0.0, -1.0, 0.0), "back": (0.0, 1.0, 0.0),
    "left": (-1.0, 0.0, 0.0), "right": (1.0, 0.0, 0.0), "top": (0.0, -0.001, 1.0),
}


def use_gpu():
    """Point Cycles at the graphics chip. Factory settings leave it off, and cycles.device alone changes nothing."""
    prefs = bpy.context.preferences.addons["cycles"].preferences
    for kind in ("METAL", "OPTIX", "CUDA", "HIP", "ONEAPI"):
        try:
            prefs.compute_device_type = kind
        except TypeError:  # this build has no such backend
            continue
        prefs.get_devices()
        if any(d.type == kind for d in prefs.devices):
            for d in prefs.devices:
                d.use = d.type == kind
            bpy.context.scene.cycles.device = "GPU"
            return kind
    return None


def render(spec):
    scene = bpy.context.scene
    meshes = [o for o in mesh_objects() if not o.hide_render]
    lo, hi = world_bbox(meshes)
    if lo is None:
        raise RuntimeError("render: nothing to render (no mesh objects)")
    center = (lo + hi) / 2
    radius = max((hi - lo).length / 2, 1e-4)
    size = int(spec.get("size", 1024))
    engine = spec.get("engine", "workbench").lower()
    scene.render.engine = {"workbench": "BLENDER_WORKBENCH", "eevee": "BLENDER_EEVEE", "cycles": "CYCLES"}[engine]
    scene.render.resolution_x = scene.render.resolution_y = size
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.film_transparent = bool(spec.get("transparent"))
    scene.render.image_settings.color_mode = "RGBA" if spec.get("transparent") else "RGB"
    if engine == "workbench":
        sh = scene.display.shading
        sh.light = "STUDIO"
        # TEXTURE mode draws untextured materials grey, so only use it when an image texture exists.
        textured = any(m.node_tree and any(n.type == "TEX_IMAGE" and n.image for n in m.node_tree.nodes)
                       for m in bpy.data.materials if m.users)
        sh.color_type = "TEXTURE" if textured else "MATERIAL"
        # MATERIAL mode draws the viewport colour, which stays grey for script-built node materials:
        # copy the Principled base colour over (only in this throwaway render session).
        for m in bpy.data.materials:
            bsdf = m.node_tree and next((n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if bsdf and not bsdf.inputs["Base Color"].is_linked:
                m.diffuse_color = bsdf.inputs["Base Color"].default_value
        sh.show_cavity = True
        sh.show_shadows = True
    if engine == "cycles":
        scene.cycles.samples = int(spec.get("samples", 64))
        use_gpu()
    if scene.world is None:
        scene.world = bpy.data.worlds.new("nb_world")
    scene.world.color = (0.18, 0.18, 0.2)
    if scene.world.node_tree and "Background" in scene.world.node_tree.nodes:
        scene.world.node_tree.nodes["Background"].inputs[0].default_value = (0.18, 0.18, 0.2, 1)

    if engine != "workbench" and not any(o.type == "LIGHT" for o in scene.objects):
        for name, rot, energy in (("nb_key", (0.9, 0.2, 0.6), 4.0), ("nb_fill", (1.1, 0.0, -2.4), 1.5)):
            ld = bpy.data.lights.new(name, "SUN")
            ld.energy = energy
            lo_ = bpy.data.objects.new(name, ld)
            lo_.rotation_euler = rot
            scene.collection.objects.link(lo_)

    cam_data = bpy.data.cameras.new("nb_cam")
    cam_data.lens = 50
    cam_data.clip_start = radius * 0.01
    cam_data.clip_end = radius * 100
    cam = bpy.data.objects.new("nb_cam", cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam
    tan_half = cam_data.sensor_width / (2 * cam_data.lens)
    pts = world_points(meshes)
    pts = pts[:: max(1, len(pts) // 200000)] - np.array(center)  # framing needs a sample, not every vertex

    views = spec.get("views") or ["iso"]
    out = spec["out"]
    base, ext = os.path.splitext(out)
    files = []
    for v in views:
        d = Vector(VIEW_DIRS[v]).normalized()
        rot = (-d).to_track_quat("-Z", "Y")
        right, up = rot @ Vector((1, 0, 0)), rot @ Vector((0, 1, 0))
        x, y, z = pts @ np.array(right), pts @ np.array(up), pts @ np.array(d)
        extent = np.maximum(np.abs(x), np.abs(y))
        if v == "iso":  # perspective, pulled back just far enough that every vertex is in frame
            cam_data.type = "PERSP"
            dist = float((extent / tan_half + z).max()) * 1.06
        else:  # straight views are orthographic so proportions can be read off the image
            cam_data.type = "ORTHO"
            cam_data.ortho_scale = float(extent.max()) * 2.12
            dist = radius * 3
        cam.location = center + d * dist
        cam.rotation_euler = rot.to_euler()
        path = out if len(views) == 1 else "%s_%s%s" % (base, v, ext or ".png")
        scene.render.filepath = path
        bpy.ops.render.render(write_still=True)
        files.append(path)
    result = {"engine": engine, "size": size, "views": views, "files": files}
    if len(views) > 1 and spec.get("sheet", True):
        result["sheet"] = make_sheet(files, out, size)
    bpy.data.objects.remove(cam, do_unlink=True)
    return result


def make_sheet(files, out, size):
    cols = 2 if len(files) in (2, 4) else 3
    rows = math.ceil(len(files) / cols)
    sheet = np.zeros((rows * size, cols * size, 4), dtype=np.float32)
    for i, f in enumerate(files):
        img = bpy.data.images.load(f)
        px = np.empty(size * size * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
        px = px.reshape(-1, 4)
        px = np.concatenate([px[:, :3] * px[:, 3:] + 0.46 * (1 - px[:, 3:]), np.ones_like(px[:, 3:])], axis=1)  # grey behind
        r, c = rows - 1 - i // cols, i % cols  # Blender pixel rows start at the bottom
        sheet[r * size:(r + 1) * size, c * size:(c + 1) * size] = px.reshape(size, size, 4)
        bpy.data.images.remove(img)
    img = bpy.data.images.new("nb_sheet", cols * size, rows * size, alpha=True)
    img.pixels.foreach_set(sheet.ravel())
    img.filepath_raw = out
    img.file_format = "PNG"
    img.save()
    return out


# ---------------------------------------------------------------- export

def export(spec):
    path = os.path.abspath(spec["path"])
    preset = spec.get("preset", "default")
    ext = os.path.splitext(path)[1].lower()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    animated = bool(bpy.data.actions)
    if ext in (".glb", ".gltf"):
        bpy.ops.export_scene.gltf(
            filepath=path, export_format="GLB" if ext == ".glb" else "GLTF_SEPARATE",
            export_apply=True, export_yup=True, export_animations=animated)
    elif ext == ".fbx":
        surface.split_packed()
        kw = dict(filepath=path, use_mesh_modifiers=True, path_mode="COPY", embed_textures=True,
                  apply_scale_options="FBX_SCALE_UNITS", bake_anim=animated)
        if preset == "roblox":
            kw.update(object_types={"MESH", "ARMATURE", "EMPTY"}, axis_forward="Z", axis_up="Y",
                      mesh_smooth_type="FACE", add_leaf_bones=False, use_triangles=True)
        bpy.ops.export_scene.fbx(**kw)
    elif ext == ".obj":
        kw = dict(filepath=path, apply_modifiers=True, export_materials=True, path_mode="COPY")
        if preset == "roblox":
            kw.update(forward_axis="Z", up_axis="Y", export_triangulated_mesh=True)
        bpy.ops.wm.obj_export(**kw)
    elif ext in (".usd", ".usda", ".usdc", ".usdz"):
        bpy.ops.wm.usd_export(filepath=path, export_materials=True)
    elif ext == ".stl":
        bpy.ops.wm.stl_export(filepath=path, apply_modifiers=True)
    elif ext == ".ply":
        bpy.ops.wm.ply_export(filepath=path, apply_modifiers=True)
    elif ext == ".blend":
        bpy.ops.wm.save_as_mainfile(filepath=path, copy=True)
    else:
        raise RuntimeError("export: unsupported extension %r" % ext)
    if not os.path.isfile(path) or os.path.getsize(path) == 0:
        raise RuntimeError("export: %s was not written" % path)
    return {"path": path, "bytes": os.path.getsize(path), "preset": preset}


# ---------------------------------------------------------------- check: is the exported file good to go?

CHECK_VIEWS = ["iso", "front", "right"]


def _pixels(path):
    img = bpy.data.images.load(path)
    w, h = img.size
    px = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    bpy.data.images.remove(img)
    return px.reshape(h, w, 4)


def _shape_stats(objs):
    """Loose pieces, open edges and empty faces, counted with vertices at the same spot taken as one."""
    pieces = open_edges = flat = 0
    for o in objs:
        bm = bmesh.new()
        bm.from_mesh(o.data)
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-5 * max(o.dimensions[:] + (1e-9,)))
        open_edges += sum(1 for e in bm.edges if len(e.link_faces) == 1)
        flat += sum(1 for f in bm.faces if f.calc_area() < 1e-12)
        seen = set()
        for v in bm.verts:
            if v in seen:
                continue
            pieces += 1
            stack = [v]
            seen.add(v)
            while stack:
                for e in stack.pop().link_edges:
                    for w in e.verts:
                        if w not in seen:
                            seen.add(w)
                            stack.append(w)
        bm.free()
    return {"pieces": pieces, "open_edges": open_edges, "zero_area_faces": flat}


def check_before(spec):
    """Photograph the source after its turn to the front, before anything else touches it."""
    SOURCE_CHANNELS[:] = surface.channels(mesh_objects())
    base = os.path.splitext(spec["sheet"])[0]
    return render({"out": base + "_src.png", "size": spec["size"], "views": CHECK_VIEWS, "transparent": True, "sheet": False})["files"]


def check_after(spec, before):
    """Open the exported file in an empty scene, photograph it the same way and list what an importer would trip on."""
    path, want = spec["path"], spec.get("want", {})
    had_images = any(m.users and m.node_tree and any(n.type == "TEX_IMAGE" and n.image for n in m.node_tree.nodes)
                     for m in bpy.data.materials)
    lo0, hi0 = world_bbox(mesh_objects())
    bpy.ops.wm.read_factory_settings(use_empty=True)
    IMPORTERS[os.path.splitext(path)[1].lower()](path)
    objs = mesh_objects()
    lo, hi = world_bbox(objs)
    size0, size = hi0 - lo0, hi - lo
    tris = {o.name: tri_count(o) for o in objs}
    base = os.path.splitext(spec["sheet"])[0]
    after = render({"out": base + "_out.png", "size": spec["size"], "views": CHECK_VIEWS, "transparent": True, "sheet": False})["files"]
    diffs, overlaps = [], []
    for a, b in zip(before, after):
        pa, pb = _pixels(a), _pixels(b)
        ma, mb = pa[..., 3] > 0.5, pb[..., 3] > 0.5
        both = ma & mb
        diffs.append(float(np.abs(pa - pb)[..., :3].mean(-1)[both].mean() * 255) if both.any() else 255.0)
        overlaps.append(float(both.sum() / max(1, (ma | mb).sum())))
    make_sheet(before + after, spec["sheet"], spec["size"])
    for f in before + after:
        os.remove(f)
    images = [i for i in bpy.data.images if i.type == "IMAGE" and i.users]
    stats = _shape_stats(objs)
    slack = 0.01 * max(size)
    tests = [
        ("size survives the export", (size0 - size).length <= slack, "%s in Blender, %s in the file" % (r3(size0), r3(size))),
        ("textures are in the file", bool(images) or not had_images, "%d image(s)" % len(images)),
        ("colour, roughness, metal and normals survive", set(SOURCE_CHANNELS) <= set(surface.channels(objs)),
         "%s before, %s in the file" % (SOURCE_CHANNELS, surface.channels(objs))),
        ("textured meshes have UVs", not images or all(o.data.uv_layers for o in objs), None),
        ("no zero-area faces", stats["zero_area_faces"] == 0, stats["zero_area_faces"]),
        ("outline matches the source", min(overlaps) >= 0.97, "%.1f%% overlap in the worst view" % (100 * min(overlaps))),
    ]
    if want.get("max_tris"):
        tests.insert(0, ("triangles within budget", max(tris.values()) <= want["max_tris"],
                         "%d of %d" % (max(tris.values()), want["max_tris"])))
    if want.get("height"):
        tests.append(("height as asked", abs(size.z - want["height"]) <= slack, round(size.z, 4)))
    if want.get("bottom"):
        tests.append(("stands on its origin", abs(lo.z) <= slack and abs(lo.x + hi.x) <= 2 * slack and abs(lo.y + hi.y) <= 2 * slack, r3(lo)))
    failed = [t[0] for t in tests if not t[1]]
    return {"passed": not failed, "failed": failed, "sheet": spec["sheet"],
            "sheet_layout": "top row the source, bottom row the exported file; views %s" % ", ".join(CHECK_VIEWS),
            "surface_diff": round(max(diffs), 2), "tris": tris, **stats,
            "tests": [{"test": n, "ok": bool(ok), "value": v} for n, ok, v in tests]}


# ---------------------------------------------------------------- main

def run_script(path, args):
    old_argv = sys.argv
    sys.argv = [path] + list(args)
    try:
        code = compile(open(path, encoding="utf-8").read(), path, "exec")
        exec(code, {"__name__": "__main__", "__file__": path})
    finally:
        sys.argv = old_argv


def main():
    argv = sys.argv[sys.argv.index("--") + 1:]
    job_path, result_path = argv[0], argv[1]
    with open(job_path, encoding="utf-8") as fh:
        job = json.load(fh)
    try:
        if not bpy.data.filepath and job.get("empty", True):
            bpy.ops.wm.read_factory_settings(use_empty=True)
        for p in job.get("inputs", []):
            ext = os.path.splitext(p)[1].lower()
            if ext not in IMPORTERS:
                raise RuntimeError("import: unsupported extension %r (%s)" % (ext, p))
            n = len(bpy.data.objects)
            t = time.time()
            IMPORTERS[ext](os.path.abspath(p))
            RESULT["steps"].append({"op": "import", "file": p, "new_objects": len(bpy.data.objects) - n,
                                    "s": round(time.time() - t, 1)})
        if job.get("script"):
            use_gpu()  # a script that turns on Cycles should not land on the CPU by accident
            run_script(job["script"], job.get("script_args", []))
            RESULT["steps"].append({"op": "script", "file": job["script"]})
        check, before = job.get("check"), None
        for st in job.get("steps", []) + [{"op": None}]:
            st = dict(st)
            op = st.pop("op")
            if check and before is None and op != "face":
                before = check_before(check)
            if op:
                t = time.time()
                RESULT["steps"].append({"op": op, **STEPS[op](st), "s": round(time.time() - t, 1)})
        bpy.context.view_layer.update()
        if job.get("budget"):
            limit = int(job["budget"])
            for o in mesh_objects():
                t = tri_count(o)
                if t > limit:
                    warn("%s has %d tris, over the %d per-mesh budget" % (o.name, t, limit))
        if job.get("report", True):
            RESULT["report"] = build_report(job.get("deep", False))
        if job.get("render"):
            RESULT["render"] = render(job["render"])
        if job.get("export"):
            RESULT["export"] = export(job["export"])
        if job.get("save_blend"):
            bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(job["save_blend"]), copy=True)
            RESULT["saved_blend"] = os.path.abspath(job["save_blend"])
        if check:
            RESULT["check"] = check_after(check, before)
        RESULT["ok"] = True
    except Exception as ex:  # report every failure as JSON, never a bare traceback
        RESULT["error"] = "%s: %s" % (type(ex).__name__, ex)
        RESULT["traceback"] = traceback.format_exc()
    with open(result_path, "w", encoding="utf-8") as fh:
        json.dump(RESULT, fh, indent=1, default=repr)


main()
