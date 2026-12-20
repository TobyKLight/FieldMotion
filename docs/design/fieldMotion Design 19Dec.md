# FieldMotion: design notes (19 Dec 2026)

Status: design only. Nothing in this document has been built or run in cables.gl.
Items marked **(unverified)** come from memory or inference and need checking against the cables source before relying on them.

## 1. Goal

A GPU-computed noise and field system for cables.gl, modelled on vvvv's [VL.Fuse](https://github.com/TheFuseLab/VL.Fuse), with three kinds of op:

- **Field sources** (noise, SDFs). Output is a function that the GPU runs later.
- **Field joins and modifiers** (union, blend, transform, warp...). Input is one or more fields, output is still a field.
- **Field renderers** that query a field to do something: displace a mesh, colour a surface, preview a slice, raymarch, or drive particles.

A second goal: be compatible with the **SwarmMotion** particle ops (MIT licensed), so fields can drive particle forces and emitters. The team namespace would be `Ops.Team.FieldMotion`.

## 2. The datatype that flows between ops

### Recommendation

An **immutable plain-data field descriptor** on an Object port, tagged `objType: "field"` **(unverified: the `objType` argument on `inObject`/`outObject`)**. Renderer ops walk the descriptor tree and compile it into one GLSL shader.

### Why not the options cables already has

| Option | Problem |
|---|---|
| Trigger chain with shader modules (how ShaderEffect ops work) | Linear. Each module injects a block into a fixed point such as `{{MODULE_COLOR}}` or `{{MODULE_VERTEX_POSITION}}`. A union needs two fields as values, so a tree can't be expressed. |
| Texture or 3D texture | Loses the function: fixed resolution, needs a bake pass. Still useful as a `FieldBake` renderer. |
| Raw GLSL string | Can't say which uniforms belong to it, can't deduplicate helper functions, no cheap recompile check. |
| Descriptor object | Covers all of these. Recommended. |

### Proposed shape

```js
{
  kind: "field",
  id: 17,                  // unique per source op instance
  ret: "float",            // float | vec2 | vec3 | vec4
  dim: 3,                  // 2 or 3: a 2D field ignores z
  helpers: [{key: "hash33", code: "vec3 hash33(vec3 p){...}"}],   // deduped by key
  body: "return length(c.p - @center) - @radius;",               // @name = own uniform, $0 $1 = child results
  uniforms: [
    {name: "center", type: "vec3", get: () => [...]},             // live value, read each frame
    {name: "radius", type: "float", get: () => ...}
  ],
  children: [],            // joins and modifiers put input fields here
  sig: "sphere"            // structure signature
}
```

- Source ops have no children.
- Join ops set `children: [a, b]` and a body such as `return min($0, $1);`.
- Only renderers need the compiler (a small shared library). Sources and joins just build data.

### Field context (revised after reading SwarmMotion)

An earlier draft said a field's domain is always a `vec3` position. Change this. The function takes a context struct, for example:

```glsl
struct FieldCtx { vec3 p; vec3 vel; float age; float id; float time; float dt; };
```

SwarmMotion's force shaders already have position, velocity, age (`timing`) and particle id (`texCoord`) in scope, so this costs nothing there. Renderers that have no such data (mesh, preview) fill in defaults. Joins pass the context down unchanged.

### Structure versus values

- **Structure** (code, wiring, types) lives in the descriptor. A source op emits a new descriptor object only when its structure changes. The changed reference makes downstream ops rebuild.
- **Values** are not in the descriptor. Each uniform entry has a `get()` that reads the op's port. The renderer creates the `CGL.Uniform`s and updates them every frame, so dragging a slider never recompiles.
- **Recompile check:** compare the generated GLSL string (or a hash of it). A rewire that yields identical code costs nothing.

### Compiler outline

1. Walk the tree post-order, emitting one GLSL function per node.
2. Prefix names (for example `f17_radius`) to avoid clashes. Cables itself rewrites a `MOD_` prefix to a unique `modNN_` for shader modules, which is documented, but our nodes need their own naming inside one module.
3. Emit each distinct helper once, keyed by `helpers[].key`.
4. Coerce types between children (for example float to vec3 broadcast).
5. End with a single `FIELD(FieldCtx c)` entry point.

### Field-or-constant inputs (second iteration)

vl.fuse lets any parameter be a constant or a field. A cables port can't be both. A source op would have a number port plus an optional field port. If the field port is connected it becomes a child binding.

### Limits

- Return-type checking (`float` vs `vec3`) has to happen at runtime in each op. See "Field types" below.
- Deep trees compile slowly. Uniform counts are capped, especially on mobile.
- WebGL only. There are no compute shaders. Particles use fullscreen texture passes (see section 4).

### Field types (scalar or vector, 2D or 3D)

VL.Fuse constrains fields by type, so a generic op (union) works on all of them while others (curl) accept only some. cables has no generics, so we can't get connect-time checking for free. Options considered:

| Option | Verdict |
|---|---|
| Encode the type in the port's `objType` (`field.float3`, `field.vec3`...) | **(unverified)** If `objType` matching is exact, a generic union would need an "accept any field" input, and its output type would have to change at runtime. I don't know whether the editor re-validates links after a runtime `objType` change. Test before relying on it. |
| One port type `field`, type carried in the descriptor, checked at runtime by each op | **Recommended.** |

**Recommendation: one `field` port type, with `ret` and `dim` in the descriptor, and each op validating its own inputs.**

- Descriptor gets `ret` (`float | vec2 | vec3 | vec4`) and `dim` (`2 | 3`). A 2D field is a function that ignores `z` (it is still called with the full context), so the GLSL stays uniform.
- **Generic ops** (union, blend, math, transform, warp, remap) compute their output type from their inputs: same `ret` and `dim` as the input, with a scalar broadcasting against a vector, and a 2D field promoting to 3D when joined with a 3D one.
- **Constrained ops** declare what they accept, for example `FieldCurl` takes a `vec3` potential in 3D (or a `float` potential in 2D) and `FieldSDFForce` takes a `float` field. They check the input when it changes.
- **Errors appear on the op that is wrong**, via `op.setUiError`, with a message such as "FieldCurl needs a vec3 field, got float". The op outputs nothing (or a safe constant field) until fixed. This is the same pattern SwarmMotion uses for chain-order errors.
- Automatic coercion removes most errors: float broadcasts to vec3, 2D promotes to 3D. Only impossible cases (curl of a scalar in 3D) error.
- The shared check is a few lines, so each op can carry it inline. No shared library is needed for validation.
- To make types visible: show the type in the op title and expose a `Type` string output, so the patch can be debugged. `setUiAttribs({extendTitle})` **(unverified)** may show it on the op.
- The GLSL compiler is the final backstop. A genuine type mismatch fails to compile, and the renderer reports the compiler log.

Keep the descriptor shape compatible with tagging ports by type later, if the `objType` test shows it works.

## 3. How a renderer attaches a field

Documented in the cables "Writing Shaders" page:

- Shaders have injection points: `{{MODULES_HEAD}}` (declarations), `{{MODULE_VERTEX_POSITION}}` (vertex body), `{{MODULE_COLOR}}` (fragment body).
- Modules are attached via `shader.addModule` and get a unique prefix. Uniforms for a module use `new CGL.Uniform(shader, type, mod.prefix + name, port)` **(unverified: exact usage; check an existing ShaderEffect op)**.

So a renderer can either:

- be a **module** that injects `FIELD()` into the head and calls it in the body (works on any material), or
- **own its shader** (fullscreen slice preview, raymarch, particle pass).

## 4. SwarmMotion compatibility

Source read: https://github.com/wirmachenbunt/swarmmotion (shallow clone, last commit 6 Aug 2026).

### How SwarmMotion works (from source)

- `ParticleSimulation` creates `cgl.frameStore.particleSim` every frame and attaches three functions: `beginEmit()`, `beginModify()`, `ensureSimulated()`. They drive a stage machine: emit, then modify, then simulate. A call made too late returns false.
- A force is **one fullscreen pass**. In `PerlinForce`:
  1. `fs.beginModify()`; on false, `setUiError("chainOrder", ...)`.
  2. Bind its own fragment shader; textures `tex` (current velocity), `texPos`, `texTiming` from `fs.modPosTex` and `fs.modTimingTex`.
  3. `fx.bind()` then `fx.finish()` on `cgl.currentTextureEffect`.
  4. Count the pass in `fs.modPassCount`.
- The shader reads `vel`, `pos`, `timing`, tests that the particle is alive, applies the Zone and Age filter, and adds to `vel.xyz`.
- Emitters call `fs.beginEmit()`, write a spawn-position texture through a texture effect, and set `fs.hasEmitterSpawn` and `fs.spawnRate`.
- Zone gizmos are pushed to `fs.modGizmos`.
- Shaders are cached per op type in `op.patch.cablesParticlesShaders`.
- `SDFForce` already defines `float sdf(vec3 p)` and takes the surface normal by central differences (`sdfGrad`). `SDFVolumeEmitter` fills a volume by rejection sampling (random points, keep those with `d < 0`) and coats a surface by gradient projection.

### Verdict

Feasible. A FieldMotion force is the same pattern with a generated `FIELD(ctx)` in the shader. Boilerplate is roughly 100 lines per op, copied from `PerlinForce`.

### Proposed particle ops

| Op | What it does |
|---|---|
| `FieldForce` | Adds a vec3 field to velocity (replaces VectorField and PerlinForce style forces). |
| `FieldSDFForce` | Pulls particles onto the surface of any SDF field: spring and projection modes, side (both/outside/inside), orbital flow, thickness. Replaces the six hard-coded shapes in `SDFForce`. |
| `FieldEmitter` | Spawns inside or on the surface of an SDF field, using the same rejection sampling and projection as `SDFVolumeEmitter`. |
| `FieldTexture3D` (source) | Reads their baked `.bin` SDF volumes so both systems share data. |
| `FieldBake` (renderer) | Writes a field to a 2D or 3D texture. |

### Design takeaways from SwarmMotion

- **Ordered chain with a role per op and a clear error when out of order.** Copy it.
- **Shared Zone and Age filters.** Keep their exact port names and uniform pattern (see `ops/MODIFIER_FILTER_TEMPLATE.md` in the repo) so FieldMotion ops feel native beside theirs. Add an optional **Field mask** input: a float field acting as a 0 to 1 weight on top of the zone.
- **Hot parameters.** Matches our uniform-getter design: no recompile while dragging.
- **Cache by generated GLSL**, not per op type. Each field tree compiles to different code, so their per-op-type cache doesn't apply.
- **Fuse passes.** Their model is one pass per force. At 1M particles that is a cost. With fields, several force fields can be summed first (`FieldAdd`) and applied in one pass. Keep per-op passes in version one for drop-in compatibility, and add a fused path later. `modPassCount` already shows the saving.
- **Gradient cost.** A finite-difference gradient needs about four field evaluations per particle. With an expensive noise field this is significant. Offer an analytic-gradient option where a source can supply one.
- **`sampler3D` works in cables** (they ship `SDFVolumeTest` to prove it), so a 3D-texture source is safe on WebGL2.

### Risks

- **Undocumented API.** `particleSim`, `beginModify`, `modPosTex` and the `mod*` fields are not a documented public API. Isolate all use of them in one small adapter section per op so a rename is a quick fix.
- **Repo may lag the published ops.** The clone's last commit is 6 Aug 2026, while the cables op page shows changelog entries into October 2026. Check against the published versions before copying anything.
- **Fork as fallback.** MIT allows copying `ParticleSimulation` and the core ops into FieldMotion. That removes the dependency but means maintaining the fork.

### Licence

- The cables op pages list SwarmMotion ops as MIT (author `wirmachenbunt`, team Swarm Motion).
- The repo's `LICENCE` is the generic cables-export MIT text (copyright "undefined development"). I found no SwarmMotion-specific copyright line.
- Using their API at runtime copies no code. If we copy shader or op code, keep the MIT notice and credit wirmachenbunt. This is a practical note, not legal advice.

## 5. Proposed op set and naming

Namespace: `Ops.Team.FieldMotion.*` (alternatives considered: `Ops.Gl.Field.*`, `Ops.Gl.GpuField.*`). The data type tag is `"field"` either way.

**Sources**

- `FieldNoise2DScalar`, `FieldNoise2DVector`, `FieldNoise3DScalar`, `FieldNoise3DVector` (simplex, value, gradient, Worley, random, sine, triangle; fbm and curl options to come)
- `FieldSphere`, `FieldBox`, `FieldTorus`, `FieldPlane`, `FieldCapsule` (SDFs)
- `FieldConstant`
- `FieldPosition` (returns `p`, useful as input to modifiers)
- `FieldTexture` (2D or 3D, see also `FieldTexture3D`)

**Joins and modifiers**

- `FieldUnion`, `FieldIntersect`, `FieldSubtract` (each with a smooth option)
- `FieldBlend` (lerp between two fields)
- `FieldMath` (add, multiply, min, max, pow...)
- `FieldTransform` (translate, rotate, scale the sample position)
- `FieldWarp` (distort position using another field)
- `FieldRemap` (range and curve)
- `FieldCurl` (curl of a vec3 potential, via finite differences)

**Renderers**

- `FieldDisplace` (shader module that moves vertices)
- `FieldColor` (shader module that colours a surface)
- `FieldSlice` (fullscreen slice preview, for debugging)
- `FieldRaymarch` (draws an SDF directly)
- `FieldBake` (field to texture)

**Particles**

- `FieldForce`, `FieldSDFForce`, `FieldEmitter` (see section 4)

**Naming rules**

- Prefix every op with `Field`.
- **Say the dimension and the value kind in the name wherever it matters**, because people search the op browser for "scalar" or "vector". Pattern: `Field<Thing><2D|3D><Scalar|Vector>`, e.g. `FieldNoise2DScalar`, `FieldNoise2DVector`, `FieldNoise3DScalar`, `FieldNoise3DVector`. A Vector op always has as many components as its space has dimensions (2D gives vec2, 3D gives vec3), so the number of components is not in the name. Ops where it makes no difference (`FieldUnion`, `FieldMath`) stay without a suffix.
- Name by function, not technique: `FieldUnion`, not `FieldSDFUnion`, since joins also work on non-SDF fields.
- Verb last for renderers, as cables does with `VertexDisplacement`.

## 6. How cables.gl ops and repos fit together

- The SwarmMotion repo is laid out like the cables **standalone op-directory format**: `ops/teams/Ops.Team.SwarmMotion/<OpName>/` containing `<OpName>.js`, `<OpName>.json` (id, changelog, `coreLibs`, port layout) and `att_*.frag/.vert` attachments. It also contains exported `.cables` example patches, the Blender baker, docs and a website.
- I found no CI, sync script or note linking it to the team on cables.gl. It reads as a manual snapshot, exported from cables.gl. This is inference. I did not check the full git history (my clone was shallow).
- The cables docs describe sharing ops as sharing the op directory, which others add under "Op Directories", and say ops created on cables.gl can be downloaded from "My Data".
- I did not verify whether cables.gl can import an op directory back into a team. The team on cables.gl appears to be the source of truth, with git as a publishing copy.

**Suggested workflow for FieldMotion**

- Develop and test in the cables.gl editor, in the `Ops.Team.FieldMotion` namespace.
- Export to a git repo for versioning, README, licence and example patches.
- Because I can't edit ops live on cables.gl, I would deliver ops as op-directory files (`.js`, `.json`, attachments) for pasting into the editor or loading in the standalone.

## 7. Unverified items to check first

- The `objType` argument on `inObject` and `outObject`.
- `port.setRef()` for passing the same object by reference without change-detection copies.
- The exact `shader.addModule` and `CGL.Uniform` prefix usage in existing ShaderEffect ops.
- Whether the SwarmMotion repo matches the currently published ops (repo date vs op changelog dates).
- Whether cables.gl can import an op directory into a team.
- How `objType` matching behaves (exact match, wildcard, runtime changes). This decides whether field types can be checked at connect time.

## 8. Proposed first slice

1. **Field core:** descriptor format, GLSL compiler, context struct (position, velocity, age, id, time, dt).
2. **Sources and joins:** `FieldNoise`, `FieldSphere`, `FieldUnion`.
3. **Renderers:** `FieldSlice` (preview and debugging), `FieldDisplace` (mesh module).
4. **Particles:** `FieldForce`, `FieldSDFForce` (spring and projection), then `FieldEmitter`.
5. **Later:** field inputs on source parameters, fused force pass, analytic gradients, `FieldTexture3D` and `FieldBake`.

## 9. First ops: what was built and what was decided (19 Dec)

Built: `FieldNoise2DScalar` (source), `FieldToTexture2D` (renderer), the shared core in `lib/fieldcore.js`, and a test setup. 31 unit tests pass, and the real shaders were compiled and drawn in WebGL2 in a browser. Nothing has been run inside cables.gl yet.

### Decisions

- **The core is one file, pasted into each op.** `lib/fieldcore.js` is the single source. `scripts/sync-core.js` pastes it between `fieldcore:begin` and `fieldcore:end` markers in every op, so each op stays self-contained for the cables editor. `npm test` fails if an op is out of date. Ids are allocated from a counter on the patch object, so separate copies of the core still hand out unique ids.
- **Descriptor call syntax:** in a body, `$0(c)` calls child 0 with a context. `@name` is the node's own uniform. Compiled names are `fm_f<id>` and `fm_u<id>_<name>`.
- **Every noise type is -1 to 1, and the shaping follows VL.Fuse's order.** Worley F1 is remapped from its 0..1 distance (-1 at a feature point, clamped at +1) and Random from its 0..1 average, so amplitude 1 and center 0 always gives -1 to 1. VL.Fuse leaves both raw, which is the one place we differ on purpose (see `differencesFromVL.Fuse.md`). The order, read from the VL.Fuse patches (`NoiseBaseAnimated` and `NoiseShaper`): `position * frequency + offset`, the basis noise, bias applied to the size of the value (`sign(n) * bias(saturate(abs(n)))`), then inflection (Ridge is `1 - abs(n)`, Billow is `abs(n)`, not re-scaled), then `* amplitude + center`. Offset is added after the frequency, not before. `Min Value` and `Max Value` follow the inflection, amplitude and center.
- **Time is optional.** With `Time Enabled` off the op calls the 2D function. With it on, it calls the 3D function with time as z, which costs more. Time is not scaled by frequency. Triangle noise repeats every 1.0 in time, and sine every pi.
- **The hash is our own and needs WebGL2.** VL.Fuse's noise hash is Dave Hoskins' "Hash without Sine", marked CC BY-SA 4.0 in that file, which doesn't mix with MIT. A first replacement built on Ashima's permutation polynomial looked fine on mean, variance and lag-1 correlation but had strong period-17 correlation (up to 0.67), so it would have shown diagonal streaks. The final hash is Chris Wellons' public-domain `lowbias32` integer hash. It passes: mean 0.50, variance 0.083, every correlation lag tested below 0.02, pair histogram chi-square per degree of freedom close to 1, and about 65,400 distinct values from 65,536 cells, including at coordinates around 100,000. Integer maths needs GLSL ES 3.00, so the patch must be WebGL2, and the renderer reports an error otherwise. Simplex noise keeps Ashima's polynomial because that is part of its algorithm.
- **So the noise matches VL.Fuse in character, not bit for bit.**
- **Renderer colour mapping is one formula.** Per channel, `t = clamp((v - valueMin) / (valueMax - valueMin))`, then a three stop gradient colourMin, colourCenter, colourMax. The three preset ranges only fill in the numbers, which keeps the shader free of branches. A zero-width range is guarded.
- **Image orientation:** v = 0 is the bottom row, matching SwarmMotion's SDFVolumeTest. A `Flip Y` checkbox is there in case cables displays it upside down.

- **Noise ops are named `FieldNoise2DScalar` (built), `FieldNoise2DVector`, `FieldNoise3DScalar`, `FieldNoise3DVector` (not built yet).** See the naming rules in section 5. `FieldNoise2D` was renamed to `FieldNoise2DScalar` before it was ever used in a patch.

### Findings

- **There is no Seed input.** It shifted the sample position by `Seed * (17, -43.7)`, which is the same job as Offset but in huge steps. At a seed near 2000 the offset is about 87,000, where 32 bit floats lose fine detail and GPU `sin` is imprecise, and Sine showed hard edges (found in cables, 19 Dec). VL.Fuse's noise nodes have no seed either, so it was removed before the first upload. Use Offset X/Y for a different patch of the pattern. If many fields need different patterns later, use a `FieldTransform` or an offset modifier.
- The SwarmMotion op metadata shows that Object ports carry an `objType` attribute (for example `texture`). So `objType` exists as a port attribute, which was unverified before. How the editor matches types when connecting is still unknown.
- Enum inputs are `op.inSwitch`, which creates an index port named "<name> index". This is how SwarmMotion's op metadata is laid out, and `scripts/gen-op-json.js` writes the same layout.

### Still unverified (needs a run in cables.gl)

- Whether the texture appears the right way up on a cables rectangle.
- How a GLSL compile error is reported by cables (the op currently only surfaces field and WebGL2 errors).
- `op.inObject(name, value, objType)` third argument, `colorPick` on the first colour port of each triple, and `cgl.glVersion`.
- How `objType` matching behaves when connecting ports.
