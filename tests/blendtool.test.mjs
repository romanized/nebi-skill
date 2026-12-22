// blendtool.py end to end on a mesh it builds itself. Skipped where Blender is not installed (CI).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TOOL = new URL('../claude-home/skills/nebi-blender/tools/blendtool.py', import.meta.url).pathname;
const skip = existsSync('/Applications/Blender.app') ? false : 'Blender is not installed';
const tool = (...args) => {
  const p = spawnSync('python3', [TOOL, ...args], { encoding: 'utf8', timeout: 120_000 });
  return { code: p.status, ...JSON.parse(p.stdout) };
};

// A dense ball with a nose on its +X side, the way Tripo hands models over.
const BUILD = `
import bpy
bpy.ops.mesh.primitive_uv_sphere_add(segments=128, ring_count=64, radius=1)
bpy.ops.mesh.primitive_cone_add(radius1=0.3, depth=0.8, location=(1.2, 0, 0), rotation=(0, 1.5708, 0))
bpy.context.view_layer.objects.active = bpy.data.objects["Sphere"]
bpy.data.objects["Sphere"].select_set(True)
bpy.ops.object.join()
with open(__import__("sys").argv[1], "w") as f:
    f.write(bpy.context.scene.cycles.device)
`;

test('roblox: shrinks, turns to the front, reopens the export and says it is good to go', { skip }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blendtool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = n => join(dir, n);
  writeFileSync(at('build.py'), BUILD);
  assert.equal(tool('run', at('build.py'), '--out', at('ball.glb'), '--', at('device.txt')).code, 0);
  if (process.arch === 'arm64') assert.equal(readFileSync(at('device.txt'), 'utf8'), 'GPU', 'run turns the graphics chip on');

  const good = tool('roblox', at('ball.glb'), at('ball.fbx'), '--max-tris', '3000', '--height', '4', '--front', '+x');
  assert.equal(good.code, 0, good.error);
  assert.deepEqual(good.check.failed, []);
  assert.equal(good.check.passed, true);
  assert.deepEqual(readdirSync(dir).filter(n => n.startsWith('ball.') && n !== 'ball.glb').sort(), ['ball.fbx', 'ball.fbx.check.png'],
    'the export and its side-by-side sheet, nothing else');
  assert.ok(Object.values(good.check.tris).every(n => n <= 3000));
  // The nose pointed to +X; after the turn it sticks out to the front, so depth beats width.
  const [w, d, h] = good.report.dimensions;
  assert.ok(d > w * 1.1, `depth ${d} should exceed width ${w}`);
  assert.ok(Math.abs(h - 4) < 0.05);

  // Forty triangles cannot keep a ball's outline: the check has to say so.
  const bad = tool('roblox', at('ball.glb'), at('bad.fbx'), '--max-tris', '40');
  assert.equal(bad.check.passed, false);
  assert.deepEqual(bad.check.failed, ['outline matches the source']);

  // The same model for two targets at once: same base name, so the sheets must not collide.
  const both = ['twin.fbx', 'twin.glb'].map(n => new Promise(done => {
    const p = spawn('python3', [TOOL, 'cleanup', at('ball.glb'), at(n), '--max-tris', '3000'], { stdio: 'ignore' });
    p.on('exit', done);
  }));
  assert.deepEqual(await Promise.all(both), [0, 0]);
  assert.ok(existsSync(at('twin.fbx.check.png')) && existsSync(at('twin.glb.check.png')));

  const off = tool('cleanup', at('ball.glb'), at('off.glb'), '--no-check');
  assert.equal(off.check, undefined);
  assert.equal(existsSync(at('off.glb.check.png')), false);
});

// A ball with a picture for colour and one packed glTF picture for roughness and metal, as the generators deliver.
const PAINTED = `
import bpy, numpy as np
bpy.ops.mesh.primitive_uv_sphere_add(segments=128, ring_count=64, radius=1)
o = bpy.context.object
mat = bpy.data.materials.new("M"); mat.use_nodes = True; o.data.materials.append(mat)
nt = mat.node_tree; b = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
def picture(name, rgb, space):
    img = bpy.data.images.new(name, 64, 64); img.colorspace_settings.name = space
    img.pixels.foreach_set(np.tile(np.array([*rgb, 1], dtype=np.float32), 64 * 64)); img.pack()
    n = nt.nodes.new("ShaderNodeTexImage"); n.image = img; return n
nt.links.new(picture("col", (0.8, 0.2, 0.1), "sRGB").outputs["Color"], b.inputs["Base Color"])
split = nt.nodes.new("ShaderNodeSeparateColor")
nt.links.new(picture("orm", (0, 0.3, 0.9), "Non-Color").outputs["Color"], split.inputs["Color"])
nt.links.new(split.outputs["Green"], b.inputs["Roughness"]); nt.links.new(split.outputs["Blue"], b.inputs["Metallic"])
`;
// Reads a delivered file back: which inputs a picture drives, and the average value of each picture.
const READ = `
import bpy, json, sys, numpy as np
out = {}
for m in bpy.data.materials:
    b = next((n for n in (m.node_tree.nodes if m.node_tree else []) if n.type == "BSDF_PRINCIPLED"), None)
    for s in ("Base Color", "Roughness", "Metallic", "Normal"):
        if b and b.inputs[s].is_linked: out[s] = True
for i in bpy.data.images:
    if i.size[0]:
        px = np.empty(len(i.pixels), dtype=np.float32); i.pixels.foreach_get(px); px = px.reshape(-1, 4)
        out.setdefault("pictures", {})[i.name] = [round(float(v), 2) for v in np.median(px[:, :3], axis=0)]
        out.setdefault("spread", {})[i.name] = round(float(np.abs(px[:, 0] - 0.5).mean()), 3)
json.dump(out, open(sys.argv[1], "w"))
`;

test('shrinking a painted model keeps colour, roughness, metal and shape in the FBX', { skip }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blendtool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = n => join(dir, n);
  writeFileSync(at('paint.py'), PAINTED);
  writeFileSync(at('read.py'), READ);
  assert.equal(tool('run', at('paint.py'), '--out', at('ball.glb')).code, 0);

  const made = tool('roblox', at('ball.glb'), at('ball.fbx'), '--max-tris', '3000', '--height', '4', '--texture-max', '256');
  assert.equal(made.code, 0, made.error);
  assert.deepEqual(made.check.failed, []);
  assert.equal(tool('run', at('read.py'), '--input', at('ball.fbx'), '--', at('back.json')).code, 0);
  const back = JSON.parse(readFileSync(at('back.json'), 'utf8'));
  for (const channel of ['Base Color', 'Roughness', 'Metallic', 'Normal']) assert.ok(back[channel], `${channel} is driven by a picture`);
  const picture = end => Object.entries(back.pictures).find(([n]) => n.includes(end))?.[1];
  const near = (end, i, want) => assert.ok(Math.abs(picture(end)[i] - want) < 0.05, `${end} ${picture(end)} should be about ${want}`);
  near('_RGH', 0, 0.3);
  near('_MTL', 0, 0.9);

  // The old way stays available for a layout made by hand: no new pictures.
  const kept = tool('cleanup', at('ball.glb'), at('kept.glb'), '--max-tris', '3000', '--keep-layout', '--no-check');
  assert.equal(kept.code, 0, kept.error);
  assert.equal(tool('run', at('read.py'), '--input', at('kept.glb'), '--', at('kept.json')).code, 0);
  assert.ok(!Object.keys(JSON.parse(readFileSync(at('kept.json'), 'utf8')).pictures).some(n => n.includes('_ALB')));
});

// A box whose file says its sides are round: shape that only the normals carry, as in every generated model.
const BOX = PAINTED.replace('bpy.ops.mesh.primitive_uv_sphere_add(segments=128, ring_count=64, radius=1)', `
bpy.ops.mesh.primitive_cube_add(size=2)
bpy.ops.object.mode_set(mode="EDIT"); bpy.ops.mesh.subdivide(number_cuts=9); bpy.ops.object.mode_set(mode="OBJECT")
bpy.ops.object.shade_smooth()
me = bpy.context.object.data
me.normals_split_custom_set_from_vertices([v.co.normalized()[:] for v in me.vertices])
`);

test('the bake copies the shading the model came with, and web keeps every picture', { skip }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blendtool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = n => join(dir, n);
  writeFileSync(at('box.py'), BOX);
  writeFileSync(at('read.py'), READ);
  assert.equal(tool('run', at('box.py'), '--out', at('box.glb')).code, 0);

  const made = tool('web', at('box.glb'), at('out.glb'), '--max-tris', '800', '--compress', 'none', '--texture-max', '256');
  assert.equal(made.code, 0, made.error);
  assert.deepEqual(made.check.failed, []);
  assert.deepEqual(readdirSync(dir).filter(n => n.startsWith('out.')).sort(), ['out.glb', 'out.glb.check.png', 'out.raw.glb'], 'no half-made files left');
  assert.equal(tool('run', at('read.py'), '--input', at('out.glb'), '--', at('back.json')).code, 0);
  const back = JSON.parse(readFileSync(at('back.json'), 'utf8'));
  for (const channel of ['Base Color', 'Roughness', 'Metallic', 'Normal']) assert.ok(back[channel], `${channel} is driven by a picture`);
  // Welding wipes those normals; baked from the welded box the map would come out almost flat.
  const [, bend] = Object.entries(back.spread).find(([n]) => n.includes('_NOR'));
  assert.ok(bend > 0.1, `the normal map only bends by ${bend}`);
});
