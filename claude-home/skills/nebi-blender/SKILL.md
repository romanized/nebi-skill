---
name: nebi-blender
description: "This Mac's Blender 5.3 setup: which route an agent takes, and the shell-only helper blendtool.py. Use when a sub-agent, lean builder or script with only a shell needs Blender, or for a one-shot job: inspect a .blend or model, render a preview sheet, convert between GLB, glTF, FBX, OBJ, USD, STL and PLY, turn a picture or an AI-generated mesh (fal, Meshy, Tripo, Higgsfield) into a checked, game-ready file, mix it with script-built parts, or turn it into a Roblox FBX or a compressed three.js GLB. Also to install, repair, start or stop the official Blender MCP server or a headless bridge, and to run the blender-* skills on that server. Not for modelling, retopology, UV, material, baking or export technique (blender-core and the blender-* skills), the Roblox text-to-model pipeline (roblox-3d-model), Roblox map layout (roblox-map), or tuning gltf-transform on a finished GLB (threejs-asset-pipeline)."
---

# nebi-blender

Blender 5.3 lives at `/Applications/Blender.app` (`blender` on PATH is the same build). This skill holds only what is specific to this Mac. Technique lives in the blender-* skills from [EL4CTEO/blender-skills](https://github.com/EL4CTEO/blender-skills), installed globally: `blender-core`, `-scene-setup`, `-hardsurface-modeling`, `-geometry-nodes`, `-retopology-uv`, `-pbr-materials`, `-texture-baking`, `-game-optimization`, `-export-pipelines`, `-asset-qa`, `-character-rigging` and `-animation`; `blender-workflow-recipes` is parked in `~/.agents/skills-project-packs/`. Load `blender-core` for any real build and run `blender-asset-qa` before calling geometry done.

## Pick the route

| Situation | Route |
|---|---|
| A one-shot job from any shell: inspect, preview, convert, AI-mesh cleanup, Roblox FBX, web GLB | `python3 ~/.claude/skills/nebi-blender/tools/blendtool.py <command>`. JSON on stdout; exit 0 ok, 1 job failed (with a log tail), 2 bad usage or setup. |
| A blender-* skill script from a shell | `python3 ~/.claude/skills/blender-core/scripts/run_in_blender.py [--blend f.blend] ~/.claude/skills/<skill>/scripts/<x>.py -- <args>`. Prints only the script's JSON. |
| Work in the Blender window Nebi has open | The `blender` MCP server (official Blender Lab). Agents without MCP tools, such as nebi-builder, use `blendtool.py live "code"`, which reaches the same add-on on port 9876. |
| A live scene without the window, kept between steps | `blendtool.py serve` prints a pid and port; then `live --port N` as often as needed; then `stop --pid P`. |
| bpy API or manual lookup without MCP | Grep the official server's bundled docs: `~/.agents/nebi/blender-mcp/mcp/blmcp/data/api/` (one `.rst` per bpy module or type) and `data/manual/`. They are 5.1-era; `blender-core/references/api-changes-5x.md` lists what changed up to 5.3. |

`blendtool.py doctor` checks all of it in one call. Install or repair the MCP side with `blendtool.py setup-mcp` (details in [references/mcp.md](references/mcp.md)).

Headless is the default here: one script per step, no tool call per click. The MCP server is for work in the window Nebi has open.

## From a picture to a file that is good to go

Generate, clean once, look at one sheet. Modelling a prop by hand from a concept picture is the slow way; keep hand-written geometry for modular kits, exact sizes and simple solid shapes.

1. **Picture.** One object, plain background, three-quarter view; for a character four views in a neutral pose.
2. **Generate**, with the final face count in the request. A mesh made low-poly beats a dense one shrunk later, and shrinking 2 million triangles takes about a minute. Check what is newest first (`node ~/.claude/nebi/media-models.mjs 3d`), then price it. State on 2026-12-21, through the fal MCP:

| Job | Model | What we know |
|---|---|---|
| Prop, weapon, hard surface | `tripo3d/p2/image-to-3d`, `quad: true`, `face_limit`, `export_orientation` | Won our gun test: crisp bevels, real holes, separate parts. Leaves open edges where parts meet. Billed per credit, roughly $0.30 to $0.60. |
| Character to rig | `meshy/v7.5/multi-image-to-3d`, remesh on, `topology: quad` | Won our hero test: about 11,000 quads in one closed piece. $0.80. |
| Likeness from four views | `tripo3d/h3.5/multiview-to-3d` | Closest shape, about 2 million triangles, needs retopology before rigging. $0.30 bare, about $0.60 textured. |
| Fine detail to bake from | `hunyuan-3d/v3.6/image-to-3d`, `Geometry` | Sharpest face and fur at 300,000 triangles. Up to $0.80. |
| Not tried by us yet | `meshy/t3-preview/image-to-3d` ($0.80, quads), `bytedance/seed3d/v3` (fal's first pick), `hyper3d/lowpoly/image-to-3d` ($0.40) | Compare on one asset before using it for a batch. |

3. **Clean and export** in one call: `blendtool.py roblox IN OUT.fbx --height H --max-tris N --front +x` or `blendtool.py web IN OUT.glb ...`. Tripo models usually face +X, so pass `--front +x`, or ask for the right side with `export_orientation`. When it shrinks a textured model it also makes a new texture layout and bakes colour, roughness, metal and the original's fine shape onto it, so don't bake again by hand: shrinking on the old layout tears the picture at edges and handles, and Blender's FBX export drops roughness and metal packed the glTF way. The whole call takes about half a minute, and in three.js the result lands where careful hand bakes did (mean difference 1.4 out of 255 over 12 views with close-ups; by hand 1.1 to 1.5). `web` also keeps the normal map near-lossless, because stronger compression shows as blocky glare. Textures come out at 1024 px (`--texture-max 2048` for a hero piece). `--keep-layout` skips the bake, for a hand-made layout or a trim sheet.
4. **Read the sheet (`OUT.fbx.check.png`) and `check`.** The helper reopens the exported file and puts it under the source. `passed: false` names what is wrong. `passed: true` covers size, budget, textures, all four surface channels, outline and origin; whether it faces the right way and looks right is for your eyes. `open_edges` and `pieces` matter when it will be rigged, cut or seen from inside.
5. **Change it** with a script on the clean file (`run change.py --input OUT.glb`), then run step 3 on the result. For something you shape yourself: get the whole thing roughly right first, render, fix what looks worst, at most two rounds, and say what is still weak.

## blender-* skills on the official server

They were written for the community MCP server. On ours:

- `execute_blender_code` has the same name and returns both the `result` dict and anything printed, so their `print(x.run(...))` examples work. The skill scripts sit in `~/.claude/skills/<skill>/scripts`.
- `look` does not exist. Use `get_screenshot_of_area_as_image` or `get_screenshot_of_window_as_image` (window open), `render_thumbnail_to_path`, or headless `blender-asset-qa/scripts/review_shots.py` or `blendtool.py render`.
- `search_assets`, `import_asset` and `generate_3d` do not exist. Generate the file first (the table above), then import it.
- Recipes and blender-core's routing table name pack skills that are not installed (sculpting, clothing, hair and others). Install one from its upstream register entry when a job needs it.

## Commands

| Command | Does |
|---|---|
| `run build.py [--input a.glb ...] [--blend s.blend] [--out o.glb] [--save-blend s.blend] [-- args]` | Runs your bpy script in an empty scene, or after importing the inputs, then exports. Template: [tools/examples/lamp_post.py](tools/examples/lamp_post.py). |
| `inspect FILE [--deep]` | Objects, transforms, evaluated tris, ngons, materials, images, exact world bbox. `--deep` adds non-manifold edges and loose verts. |
| `render IN OUT.png [--views iso,front,left,top] [--engine workbench\|eevee\|cycles]` | Auto-framed preview; several views also make a sheet. Read the PNG to check the work. |
| `convert IN OUT` | Any of glb, gltf, fbx, obj, usd/usda/usdc/usdz, stl, ply, blend in; output format from the extension. |
| `cleanup IN OUT [--weld] [--max-tris N] [--height H] [--front +x] [--origin bottom] [--planar 5] [--smooth-angle 30] [--texture-max 1024] [--keep-layout]` | The fixes an AI mesh needs, in a safe order, then the check above. `--no-check` skips it (`roblox` and `web` too). |
| `roblox IN OUT.fbx [--max-tris 10000] [--height H]` | Roblox MeshPart mesh in studs (below). Also writes .glb or .obj. |
| `web IN OUT.glb [--compress meshopt\|draco\|quantize\|none] [--texture-compress webp\|ktx2\|avif\|auto\|none] [--keep-nodes]` | Clean GLB, then `gltf-transform optimize` and `validate`. Reports sizes and the three.js loader the output needs (threejs-loaders has the loader code). |
| `serve`, `live`, `stop` | The live bridge above. `live` returns whatever dict your code assigns to `result`. |

## Roblox: one unit convention per project

`blendtool.py roblox` treats a Blender unit as a stud (unit system None, `--height` in studs, Forward Z / Up Y FBX, origin at the bottom centre, 10,000 tris per mesh by default, never more than Roblox's 20,000). `blender-export-pipelines --preset roblox` treats it as a metre (a stud is about 0.28 m) and leaves the conversion to the FBX unit scale. Never mix the two in one project. Neither has been checked in a Studio import on this Mac, so compare the first import with a 5-stud R15 character; blendtool output needs World Forward Front and World Up Top in the 3D Importer. Rigs, cages, avatars and SurfaceAppearance: `blender-export-pipelines/references/roblox.md`. Text to MeshPart: roblox-3d-model.

## Safety: save first, work on copies

- Never write over the only copy of a `.blend` or a source model. Outputs go to a new path; the helper refuses to overwrite its input.
- Open downloaded `.blend` files only with factory startup, so their embedded scripts cannot run. `blendtool.py` adds `--factory-startup --disable-autoexec` (`run --prefs` loads Nebi's prefs when a job needs an add-on); `run_in_blender.py` uses factory startup unless you pass `--user-prefs`.
- `live` and `execute_blender_code` run in Nebi's open Blender with no guard: file writes and deletes are not undoable. Save the open file first (`bpy.ops.wm.save_mainfile()`) or work in a copy, and ask before touching a scene you did not create.
- Stop only the PID you started, with `blendtool.py stop --pid`; it refuses anything that is not a headless bridge. Never pkill or killall Blender: Nebi may have the window open.

## Gotchas

- A GLB from an AI generator imports as triangle soup: glTF splits every vertex per corner, so decimating it tears the mesh into confetti. `cleanup` and `roblox` weld on their own whenever they decimate (245,698 verts welded to 40,962 on a Hi3DGen-style test mesh). `auto_retopo.py --method decimate` (blender-retopology-uv) does not: on that mesh it left 9,988 loose pieces at 10,000 tris. Weld first with `cleanup --weld` or `make_lods.py --cleanup`, as recipe 5 in the parked blender-workflow-recipes does.
- Cycles renders on the CPU under factory settings, also with `cycles.device = 'GPU'`: about 30 seconds against 10 on this Mac. `render --engine cycles` and `run` switch the graphics chip on. A script started with plain `blender -b` needs `compute_device_type = 'METAL'`, `get_devices()` and `use = True` on the Metal device, after any `read_factory_settings`.
- Blender's own Python has no PIL. Do image work outside Blender or with `bpy.data.images` and numpy.
- `uvx blender-mcp` installs the community package (telemetry on by default), not the official server. Use `setup-mcp`.
- The background bridge (`-c blender_mcp`) needs the user prefs where the add-on is enabled, so it cannot use `--factory-startup`, and it needs online access on (set by `setup-mcp`, or `--online-mode`).
- SIGINT does not stop a background bridge. `stop` asks the bridge to stop its own loop, so Blender exits cleanly, and only then falls back to SIGTERM.
- Blender 5.3's FBX exporter writes a unit scale of 100 even with unit system None. Geometry stays 1 unit = 1 stud and the round trip in Blender keeps the size.
- gltf-transform `optimize` flattens and joins nodes by default. Pass `--keep-nodes` when the page animates or looks up named parts.
- Agent shells often lack `/usr/local/bin` and `/usr/sbin` on PATH; the helper finds `npx`, `ktx` and `lsof` itself. KTX2 output needs KTX-Software (`ktx`), installed at `/usr/local/bin/ktx`.
