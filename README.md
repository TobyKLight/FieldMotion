## Field Motion

*GPU fields for cables.gl: noise, scalar and vector fields as a composable playground*

Use them on cables.gl here [team Field Motion.](https://cables.gl/team/6b25e024a9319033a5e88069)

MIT license

Intended to be compatible with the [Swarm Motion](https://cables.gl/team/swarmmotion) ops by wirmachenbunt

### Three kinds of op

```
Field sources        FieldNoise, FieldSphere, FieldBox, ...      -> field
  └─ Joins/modifiers FieldUnion, FieldBlend, FieldTransform, ... -> field
      └─ Renderers   FieldDisplace, FieldSlice, FieldRaymarch    -> geometry, colour, texture
      └─ Particles   FieldForce, FieldSDFForce, FieldEmitter     -> SwarmMotion chain
```

A field flows between ops as a small immutable descriptor object (GLSL snippet, live uniform getters, child fields) on an Object port. Changing a slider updates a uniform and never recompiles the shader. See the design doc for the full reasoning.

### Ops so far

| Op | Kind | What it does |
|---|---|---|
| `FieldNoise2DScalar` | source | 2D scalar noise: Simplex, Value, Gradient, Worley, Random, Sine, Triangle. Frequency X and Y, offset, jitter (Worley), and an optional **Time** input behind a `Time Enabled` checkbox (the time variant uses 3D noise, which costs more). Every type is -1 to 1 at Amplitude 1 and Center 0 (VL.Fuse returns 0 to 1 for Worley and Random, see `docs/design/differencesFromVL.Fuse.md`). A **Value** group has `Amplitude`, `Center`, `Bias` (Schlick curve, 0.5 leaves it alone) and `Inflection` (None, Ridge, Billow), applied in the same order as VL.Fuse. `Min Value` and `Max Value` outputs give the resulting nominal range. A **Time Loop** checkbox makes the field repeat exactly every `Loop Length` seconds (`Loop Evolution Amount` sets how much changes per second; `Loop Progress` 0 to 1 and a `Loop Cycle` trigger are outputs). Works with Value, Gradient, Worley, Sine and Triangle, not Simplex or Random. |
| `FieldToTexture2D` | renderer | Draws a 2D or 3D field into a 2D texture over an X/Y rectangle at a chosen pixel size. 3D fields take a `Z` slice. Value range `0to1 BlackToWhite`, `-1to1 BlackToWhite`, `-1to1 WhiteToBlackToWhite`, `0to1 TransparentToWhite`, `-1to1 TransparentToWhite`, `-1to0to1 WhiteToTransparentToWhite` or `Custom` (per channel value min/max and a three colour ramp, each colour with an alpha). The output texture has alpha; for a vector field the most opaque channel wins. Scalar fields are grey, vec2 fields map to red and green, vec3 and vec4 to red, green, blue. The X and Y range default to -1..1. `Sample Point` draws a crosshair at a U/V position of the image and outputs the real, unmapped field value there as `Sample R/G/B`. |
| `FieldGradient` | modifier | Gradient of a scalar field: a vector field pointing uphill (vec2 for a 2D field, vec3 for 3D). Numerical, with VL.Fuse's three modes (forward, central, five point stencil) and a step size. |
| `FieldCurl2D` | modifier | Curl of a scalar field: a 2D vector field that flows around hills and valleys (curl noise, no sources or sinks). Same modes and step size as the gradient. A 3D scalar gives a vec2 field that changes with Z. |
| `FieldToArrowTexture2D` | renderer | Draws a vector field as a grid of arrows in a 2D texture. Arrow grid and texture size are separate, `Max Arrow Size` is a multiple of the grid spacing (0 to 5, above 1 the arrows overlap and cost more), arrows are unit length or scaled by strength, and can be coloured by vector (red x, blue y, at least 0.1). `Arrow Head` off draws plain lines. Takes a `Z` slice for 3D fields, a `Transparent` background option, a `Gap At Edge` option (off puts the first and last arrows on the border), and a `Sample Point` crosshair that outputs the real vector there as `Sample R/G/B`. |
| `FieldSDFPoints2DScalar` | source | 2D scalar field: the (unsigned, so not a true SDF: nothing is inside) distance to the nearest of one or more points (`Position X/Y`, or a flat `Points` array of x, y pairs, up to 64). Rectangle position and scale plus the renderer's X/Y range map camera or mouse space onto the field, so a point on your textured rectangle gives the matching field position. `Camera Compensation` plus the `Render` trigger (placed inside the camera and the rectangle's transform) turns the mouse on screen into the spot where the mouse ray hits the rectangle, so it works in a 3D scene (`Hit` says whether it did). Shape it with `FieldRemapValue` for a hot spot. |
| `FieldJoin` | modifier | Combines two fields value by value: Add, Subtract, Multiply, Divide (safe), Min, Max (union and intersection of distance fields), Smooth Min, Smooth Max, Average, Difference, Mix, Power, Modulo. A float field joins with a vector field, a 2D field with a 3D one. |
| `FieldRemapValue` | modifier | Remaps field values: an input range through a curve (Linear, Smoothstep, Smootherstep, Ease In, Ease Out, Ease In Out) into an output range, clamped or not. Per component for vector fields. Output port is `Remapped`. |
| `Texture2DToField` | source | Turns a texture into a 2D field (scalar: `R`, `G`, `B`, `A`, `RGB Max`, `RGBA Max`, `RGB Average` or `Luminance`; or vec2, vec3, vec4). Placed with `X/Y Min/Max` and `Flip Y` (same convention as the renderers, so `FieldToTexture2D` into this op gives the field back), `Value Min/Max` to turn 0..1 colours into e.g. -1..1 vectors, `Nearest`, `Bilinear` or `Bicubic` filtering, and `Outside Range` `Zero`, `One`, `Custom` colour, `Clamp Edge`, `Tile` or `Mirror`. The texture can change every frame without a recompile. |
| `VizFieldTexture2D` | visualiser | Like VizTexture, but for a field: a preview drawn inside the op in the patch editor. Value range `0to1 BlackToWhite`, `-1to1 BlackToWhite`, `-1to0to1 WhiteToBlackToWhite` or `Custom` (`Value Min` black, `Value Max` white); vector fields show as RGB (vec2 is red and green), values beyond the range are clamped. X/Y range, Z slice, Flip Y, and `Show Values` (crosshair plus the real field value in the op comment). The field passes through, so it can sit in the middle of a chain. Does nothing outside the editor. |
| `ApplyVectorFieldToSwarmParticles` | particle modifier | A SwarmMotion modifier that applies a vector field to the particles. `Mode`: **Force** (the vector is an acceleration, particles have inertia), **Velocity** (the vector is the velocity, particles follow the field exactly) or **Steer** (velocity eases towards the vector, `Responsiveness` sets how fast). Also `Strength` (can be negative), `Blend`, `Midpoint Sample`, `Max Speed`, `Amount X/Y/Z`, and SwarmMotion's Zone and Age filters. The field sees the particle's velocity, age, id and time. Put it in the particle chain like any SwarmMotion force. |

Needs a **WebGL2** patch.


### Particles: SwarmMotion compatibility

The particle ops plug into the [SwarmMotion](https://github.com/wirmachenbunt/swarmmotion) particle chain (`ParticleSimulation` then emitters, forces and look ops), so a field can drive forces and emitters where SwarmMotion uses baked textures or hard-coded shapes. SwarmMotion is a separate library, installed alongside this one.

### Repository layout


```
ops/teams/Ops.Team.FieldMotion/<OpName>/
    <OpName>.js        op code
    <OpName>.json      cables op metadata (id, changelog, ports)
    att_*.frag/.vert   shader attachments
examples/              exported .cables example patches
docs/design/           design documents
```

Ops are developed in the cables.gl editor under the `Ops.Team.FieldMotion` namespace and exported into this repository. See [ops/README.md](ops/README.md).

### Developing and testing

```
pnpm test            core and op unit tests, plus a check that every op carries the current core
pnpm run sync        paste lib/fieldcore.js and lib/fielddiff.js into every op, and copy shared GLSL from lib/glsl/ into each op that uses it
pnpm run harness     build test/out/harness.html, then open it in a browser
```

`harness.html` compiles the real shaders in WebGL2, draws every noise type and colour mapping, reads the pixels back and checks them, and runs statistical tests on the noise hash. It shows a contact sheet of the results.

### Documentation

### Thank you

**Huge special thanks** to: 

- **[SwarmMotion](https://github.com/wirmachenbunt/swarmmotion)** by Chris Engler / wirmachenbunt ([docs](https://swarmmotion.wirmachenbunt.de/), MIT). FieldMotion is **based on** its particle architecture and is designed to plug into it. Where code is reused, it is **using code from** SwarmMotion and says so in each file. 
- **[VL.Fuse](https://github.com/TheFuseLab/VL.Fuse)** by the Fuse team (TheFuseLab, MIT). Field Motions whole composable fields concept is based on the VL.Fuse approach, which I think goes back to Kyle Mcleans legndary Instance Noodles and Field Trip packs for vvvv beta. Additionally some code is ported from VL.Fuse.

Full details are in [credits.txt](credits.txt) and [legal.txt](legal.txt).

See also [Differences from VL.Fuse](docs/design/differencesFromVL.Fuse.md)

### Licence

MIT. See [LICENCE](LICENCE).
