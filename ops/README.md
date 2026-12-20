# ops

Op source in the cables.gl standalone op-directory format, the same layout SwarmMotion uses.

```
ops/teams/Ops.Team.FieldMotion/<OpName>/
    <OpName>.js            op code
    <OpName>.json          op metadata: id, changelog, coreLibs, port layout
    att_*.frag / att_*.vert   shader attachments
```

## Workflow

- Ops are developed and tested in the cables.gl editor, in the `Ops.Team.FieldMotion` namespace.
- This folder is a versioned copy, exported from the editor. The team on cables.gl is the source of truth.
- Keep names consistent: every op is prefixed `Field`. Name by function, not technique (`FieldUnion`, not `FieldSDFUnion`).

## Conventions

- A field travels on an Object port tagged `field`. See the design doc for the descriptor format.
- Particle modifiers reuse SwarmMotion's filter ports exactly: `Use Zone Filter`, `Range`, `Falloff`, `Position X/Y/Z`, `Use Age Filter`, `Min Age`, `Max Age`.
- Any file that adapts SwarmMotion code gets a header naming the original op (see `legal.txt`).

## Scripts

- `pnpm run sync` pastes `lib/fieldcore.js` into every op between the `fieldcore:begin` and `fieldcore:end` markers. `lib/fielddiff.js` (the finite difference code for FieldGradient and FieldCurl2D) is pasted the same way between `fielddiff:begin` and `fielddiff:end`. Edit them in `lib/`, never inside an op.
- Shared GLSL lives in `lib/glsl/<name>.frag`. If an op's `.js` uses `attachments.<name>_frag`, `pnpm run sync` copies the chunk into the op as `att_<name>.frag`, with a header carrying the op's own `// FieldMotion <OpName> Release N`. Edit the chunk in `lib/glsl/`, never the copy. After bumping an op's release number, run `pnpm run sync` so its chunk copies pick up the new number (`pnpm test` fails if they are stale). In cables, add each `att_*.frag` as an attachment of the op as usual.
- `pnpm run json` writes each op's `.json` from the ports its code creates. If an op was developed in the cables.gl editor, the editor's export is the source of truth for that file instead.
- `pnpm test` runs the unit tests. `pnpm run harness` builds the WebGL2 test page, see the main README.
