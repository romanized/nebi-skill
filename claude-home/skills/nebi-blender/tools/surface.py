"""surface.py: carry a model's surface (colour, roughness, metal, normals) onto its reduced copy. Used by blendjob.py.

Why: shrinking a mesh keeps its old texture layout, and every collapsed edge that crosses a layout border tears the
picture there (dark slivers round a screen frame or a door handle). A new layout plus a bake from the original has no
such borders. Measured 2026-12-22: four of four agents threw away the shrink-only result over this and baked by hand.
Gotchas: bake from the model as it came in, because welding wipes its shading (mean difference 2.2 against 1.4). The
normal bake also depends on the small mesh's shading: shade before baking and leave its normals alone afterwards. Blender's
FBX exporter reads roughness and metal only from an image plugged straight in, so a packed glTF image is lost unless split.
"""
import math

import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

SOCKETS = ("Base Color", "Roughness", "Metallic", "Normal")


def principled(mat):
    nodes = mat.node_tree.nodes if mat and mat.node_tree else []
    return next((n for n in nodes if n.type == "BSDF_PRINCIPLED"), None)


def has_images(obj):
    return any(m and m.node_tree and any(n.type == "TEX_IMAGE" and n.image for n in m.node_tree.nodes) for m in obj.data.materials)


def channels(objs):
    """Which surface channels an image drives, so a check can tell when one went missing."""
    found = set()
    for o in objs:
        for m in o.data.materials:
            b = principled(m)
            found |= {s for s in SOCKETS if b and b.inputs[s].is_linked}
    return sorted(found)


def _new_layout(obj):
    """Replace the texture layout with a fresh one."""
    me = obj.data
    while me.uv_layers:
        me.uv_layers.remove(me.uv_layers[0])
    me.uv_layers.new(name="UVMap")
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    if me.has_custom_normals:
        bpy.ops.mesh.customdata_custom_splitnormals_clear()
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=0.004, margin_method="FRACTION")
    bpy.ops.uv.select_all(action="SELECT")
    # Hard edges only where the layout is cut: one inside a patch bakes as a dotted line.
    bpy.ops.mesh.mark_sharp(clear=True)
    bpy.ops.uv.seams_from_islands(mark_seams=True, mark_sharp=True)
    # The other two shapes take a minute on 4,000 triangles and fill the page no better (42% each).
    bpy.ops.uv.pack_islands(margin=0.004, margin_method="FRACTION", rotate=True, shape_method="AABB")
    bpy.ops.object.mode_set(mode="OBJECT")


def _gap(obj, sources):
    """The furthest any part of the small mesh sits from the originals: how far the bake has to look."""
    deps = bpy.context.evaluated_depsgraph_get()
    trees = [(BVHTree.FromObject(s, deps), s.matrix_world, s.matrix_world.inverted()) for s in sources]
    points = [obj.matrix_world @ p.center for p in obj.data.polygons] + [obj.matrix_world @ v.co for v in obj.data.vertices]
    worst = 0.0
    for p in points:
        near = [(m @ hit - p).length for tree, m, inv in trees for hit in [tree.find_nearest(inv @ p)[0]] if hit]
        worst = max(worst, min(near, default=0.0))
    return worst


def _show(mat, what):
    """Make a source material glow with one channel, so the bake copies the value and not the light on it."""
    nt, b = mat.node_tree, principled(mat)
    out = next(n for n in nt.nodes if n.type == "OUTPUT_MATERIAL" and n.is_active_output)
    glow = nt.nodes.new("ShaderNodeEmission")
    sock = b.inputs[what]
    if sock.is_linked:
        nt.links.new(sock.links[0].from_socket, glow.inputs["Color"])
    else:
        v = sock.default_value
        glow.inputs["Color"].default_value = tuple(v) if hasattr(v, "__len__") else (v, v, v, 1)
    nt.links.new(glow.outputs[0], out.inputs["Surface"])


def transfer(obj, sources, shade, size=1024):
    """Give obj a new layout, shade it with shade(obj) and bake the surface of the originals onto it. Returns the images made.

    All must sit in the same place. None means a source material is too unusual to bake; obj is then untouched."""
    if not all(principled(m) for s in sources for m in s.data.materials):
        return None
    _new_layout(obj)
    shade(obj)
    sc = bpy.context.scene
    engine, samples = sc.render.engine, sc.cycles.samples
    sc.render.engine, sc.cycles.samples = "CYCLES", 2  # the image is halved afterwards, so more shows no gain
    linked = channels(sources)
    drawn = 2 * size if size <= 1024 else size  # baked double, then halved: clean edges
    slots = [(s.data.materials, i, m) for s in sources for i, m in enumerate(s.data.materials)]
    mat = bpy.data.materials.new(obj.name)
    mat.use_nodes = True
    mat.use_backface_culling = all(m.use_backface_culling for _, _, m in slots)  # one-sided stays one-sided
    nt, bsdf = mat.node_tree, principled(mat)
    obj.data.materials.clear()
    obj.data.materials.append(mat)
    for p in obj.data.polygons:
        p.material_index = 0
    bake = sc.render.bake
    bake.use_selected_to_active, bake.use_clear, bake.margin, bake.margin_type = True, True, max(4, drawn // 128), "EXTEND"
    bake.use_cage = True  # rays from a smooth shell: without it they skip at hard edges, a dotted line along every groove
    # Look only as far as needed: a wide search picks up neighbouring parts (knobs, handles, inner edges).
    size_m = max(obj.dimensions)
    bake.cage_extrusion = min(max(1.5 * _gap(obj, sources), 0.002 * size_m), 0.02 * size_m)
    bake.max_ray_distance = 2.5 * bake.cage_extrusion
    bpy.ops.object.select_all(action="DESELECT")
    for s in sources:
        s.select_set(True)
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    made = {}
    for what, suffix in zip(SOCKETS, ("ALB", "RGH", "MTL", "NOR")):  # Roblox's names for the four maps
        if what in ("Roughness", "Metallic") and what not in linked:  # one number for the whole model: no image needed
            bsdf.inputs[what].default_value = float(np.mean([principled(m).inputs[what].default_value for _, _, m in slots]))
            continue
        img = bpy.data.images.new("%s_%s" % (obj.name, suffix), drawn, drawn, alpha=False)
        img.colorspace_settings.name = "sRGB" if what == "Base Color" else "Non-Color"
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = img
        nt.nodes.active = tex
        if what == "Normal":
            bpy.ops.object.bake(type="NORMAL", normal_space="TANGENT")
            nm = nt.nodes.new("ShaderNodeNormalMap")
            nt.links.new(tex.outputs["Color"], nm.inputs["Color"])
            nt.links.new(nm.outputs[0], bsdf.inputs["Normal"])
        else:
            for materials, i, m in slots:
                materials[i] = m.copy()
                _show(materials[i], what)
            bpy.ops.object.bake(type="EMIT")
            for materials, i, m in slots:
                materials[i] = m
            nt.links.new(tex.outputs["Color"], bsdf.inputs[what])
        if drawn != size:
            img.scale(size, size)
        img.pack()
        made[what] = img.name
    sc.render.engine, sc.cycles.samples = engine, samples
    return made


def split_packed():
    """Plug roughness and metal in as images of their own where one packed image holds both (glTF does this)."""
    split = []
    for mat in bpy.data.materials:
        b = principled(mat)
        for what, suffix in (("Roughness", "RGH"), ("Metallic", "MTL")):
            sock = b.inputs[what] if b else None
            if not (sock and sock.is_linked and sock.links[0].from_node.type == "SEPARATE_COLOR"):
                continue
            sep, out = sock.links[0].from_node, sock.links[0].from_socket
            src = sep.inputs[0].links[0].from_node if sep.inputs[0].is_linked else None
            if not (src and src.type == "TEX_IMAGE" and src.image):
                continue
            w, h = src.image.size
            px = np.empty(w * h * 4, np.float32)
            src.image.pixels.foreach_get(px)
            px = px.reshape(-1, 4)
            px[:, :3] = px[:, ["Red", "Green", "Blue"].index(out.name)][:, None]
            px[:, 3] = 1
            img = bpy.data.images.new("%s_%s" % (mat.name, suffix), w, h, alpha=False)
            img.colorspace_settings.name = "Non-Color"
            img.pixels.foreach_set(px.ravel())
            img.pack()
            tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
            tex.image = img
            mat.node_tree.links.new(tex.outputs["Color"], sock)
            split.append(img.name)
    return split
