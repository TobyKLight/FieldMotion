// FieldMotion FieldNoise2DScalar Release 2
// FieldNoise2DScalar: a 2D scalar noise FIELD SOURCE.
//
// It does not compute anything itself. It outputs a field descriptor (GLSL plus uniform
// getters) that a renderer op, for example FieldToTexture2D, compiles into a shader and
// evaluates on the GPU. Time is optional because the time variant needs 3D noise, which
// costs more.
//
// This is the template for the other FieldMotion noise ops, so it is deliberately plain:
//   1. ports,  2. one table that says which GLSL each type needs,
//   3. build() makes a new descriptor when the STRUCTURE changes (type, time on/off),
//   4. everything else is a uniform getter that is read on the GPU side every frame.
//
// Noise code is based on VL.Fuse "common noise" (MIT, TheFuseLab) with Inigo Quilez value and
// gradient noise (MIT) and Ashima Arts / Stefan Gustavson simplex noise (MIT).
// Thanks to VL.Fuse (https://github.com/TheFuseLab/VL.Fuse). See legal.txt.

// fieldcore:begin
// FieldMotion core: the field descriptor and the GLSL compiler.
//
// Single source of truth. scripts/sync-core.js pastes this file between the
// "fieldcore:begin" and "fieldcore:end" markers in every op that needs it, so each
// op stays self-contained and can be pasted into the cables.gl editor.
// Rules for this file (it ends up inside cables ops): no template literals, no
// console, no module/export statements, ES2015 only.
//
// A FIELD is an immutable descriptor object. It carries GLSL code and uniform
// getters, not values. Renderer ops compile a tree of descriptors into one shader.
//
//   {
//     kind: "field", v: 1,
//     id: 17,                    unique per source op instance (nextId)
//     label: "Noise Simplex",    for GLSL comments and debugging
//     ret: "float",              float | vec2 | vec3 | vec4
//     dim: 2,                    2 or 3. A 2D field ignores c.p.z
//     helpers: [{key, code}],    GLSL helper functions, deduplicated by key
//     body: "...",               GLSL statements, must return a value of type ret
//     uniforms: [{name, type, get, count?}],  type float|vec2|vec3|vec4|sampler2D, get() is read every frame.
//                                with count (1 to 256) the uniform is an ARRAY of that many, and get() returns
//                                a flat Float32Array of count * size numbers.
//                                A sampler2D uniform is a TEXTURE: get() returns a CGL.Texture (or null),
//                                no count. The renderer gives it a texture unit and binds it (compiled
//                                type "t"). Sample it with texelFetch / textureSize in the body.
//     children: [field, ...]     input fields
//   }
//
// Inside body:  c            the FieldCtx argument
//               @name        this node's own uniform called "name"
//               $0, $1 ...   the function of child 0, 1 ..., call it as $0(c)

const FieldCore = (function ()
{
    const VERSION = 1;
    const RET_SIZE = { "float": 1, "vec2": 2, "vec3": 3, "vec4": 4 };
    const UNIFORM_TYPE = { "float": "f", "vec2": "2f", "vec3": "3f", "vec4": "4f", "sampler2D": "t" };

    const CTX_GLSL = [
        "struct FieldCtx",
        "{",
        "    vec3 p;      // sample position (2D fields only use xy)",
        "    vec3 vel;    // particle velocity (zero where there are no particles)",
        "    float age;   // particle lifetime progress 0..1 (zero elsewhere)",
        "    float id;    // particle id (zero elsewhere)",
        "    float time;  // seconds, if the renderer has a clock (zero otherwise)",
        "    float dt;    // delta time (zero elsewhere)",
        "};"
    ].join("\n");

    // GLSL expression that builds a FieldCtx at position p with everything else zero
    const CTX_AT = "FieldCtx(%P%, vec3(0.0), 0.0, 0.0, 0.0, 0.0)";

    function nextId(patch)
    {
        patch.fieldMotionNextId = (patch.fieldMotionNextId || 0) + 1;
        return patch.fieldMotionNextId;
    }

    function isField(f)
    {
        return !!f && typeof f === "object" && f.kind === "field";
    }

    function typeName(f)
    {
        if (!isField(f)) return "none";
        return f.ret + " " + f.dim + "D";
    }

    // Build and validate a descriptor. Throws an Error with a readable message.
    function make(def)
    {
        if (!def || typeof def !== "object") throw new Error("field definition missing");
        if (typeof def.id !== "number") throw new Error("field needs a numeric id (use FieldCore.nextId)");
        if (!RET_SIZE[def.ret]) throw new Error("field ret must be float, vec2, vec3 or vec4, got " + def.ret);
        if (def.dim !== 2 && def.dim !== 3) throw new Error("field dim must be 2 or 3, got " + def.dim);
        if (typeof def.body !== "string" || def.body.indexOf("return") < 0) throw new Error("field body must be a string containing a return statement");

        const children = def.children || [];
        for (let i = 0; i < children.length; i++)
            if (!isField(children[i])) throw new Error("child " + i + " is not a field");

        const uniforms = def.uniforms || [];
        const names = {};
        for (let i = 0; i < uniforms.length; i++)
        {
            const u = uniforms[i];
            if (!/^[A-Za-z_]\w*$/.test(u.name)) throw new Error("bad uniform name " + u.name);
            if (names[u.name]) throw new Error("duplicate uniform " + u.name);
            if (!UNIFORM_TYPE[u.type]) throw new Error("uniform " + u.name + " has bad type " + u.type);
            if (typeof u.get !== "function") throw new Error("uniform " + u.name + " needs a get() function");
            if (u.count !== undefined && !(u.count >= 1 && u.count <= 256 && Math.floor(u.count) === u.count)) throw new Error("uniform " + u.name + " count must be a whole number from 1 to 256");
            if (u.type === "sampler2D" && u.count !== undefined) throw new Error("uniform " + u.name + ": a texture cannot be an array");
            names[u.name] = true;
        }

        const helpers = def.helpers || [];
        for (let i = 0; i < helpers.length; i++)
            if (!helpers[i].key || typeof helpers[i].code !== "string") throw new Error("helper " + i + " needs key and code");

        return Object.freeze({
            "kind": "field",
            "v": VERSION,
            "id": def.id,
            "label": def.label || ("field" + def.id),
            "ret": def.ret,
            "dim": def.dim,
            "helpers": Object.freeze(helpers.slice()),
            "body": def.body,
            "uniforms": Object.freeze(uniforms.slice()),
            "children": Object.freeze(children.slice())
        });
    }

    // Check an input against what an op accepts. Returns null when fine, else a message.
    //   need = { ret: ["float"], dim: [2, 3] }   either key optional
    function check(f, need)
    {
        if (!isField(f)) return "no field connected";
        if (need && need.ret && need.ret.indexOf(f.ret) < 0)
            return "needs a " + need.ret.join(" or ") + " field, got " + typeName(f);
        if (need && need.dim && need.dim.indexOf(f.dim) < 0)
            return "needs a " + need.dim.join(" or ") + "D field, got " + typeName(f);
        return null;
    }

    // Result type of combining two fields in a generic op (union, blend, math ...).
    // A float broadcasts against a vector, a 2D field promotes to 3D.
    // Returns { ret, dim } or null if the two cannot be combined.
    function unify(a, b)
    {
        let ret = null;
        if (a.ret === b.ret) ret = a.ret;
        else if (a.ret === "float") ret = b.ret;
        else if (b.ret === "float") ret = a.ret;
        if (!ret) return null;
        return { "ret": ret, "dim": Math.max(a.dim, b.dim) };
    }

    // GLSL expression converting expr (of type from) to type to. Null if impossible.
    function convertExpr(expr, from, to)
    {
        if (from === to) return expr;
        if (from === "float") return to + "(" + expr + ")";
        return null;
    }

    // GLSL expression for a FieldCtx at the position expression p
    function ctxAt(p)
    {
        return CTX_AT.replace("%P%", p);
    }

    function fnName(node) { return "fm_f" + node.id; }
    function uniformName(node, name) { return "fm_u" + node.id + "_" + name; }

    function indent(text)
    {
        return text.split("\n").map(function (l) { return l.length ? "    " + l : l; }).join("\n");
    }

    // Compile a field tree to GLSL.
    // options.uniformKeyword: "uniform" (default) or cables' "UNI"
    // Returns { code, uniforms: [{name, type, glslType, count, get}], rootName, ret, dim }.
    // count is 0 for a single uniform, else the array length (type then ends in "[]", like "2f[]").
    function compile(root, options)
    {
        if (!isField(root)) throw new Error("compile needs a field");
        const kw = (options && options.uniformKeyword) || "uniform";

        const order = [];
        const seen = {};
        const stack = [];
        (function walk(node)
        {
            if (stack.indexOf(node) >= 0) throw new Error("field tree contains a cycle");
            if (seen[node.id])
            {
                if (seen[node.id] !== node) throw new Error("two different fields share id " + node.id);
                return;
            }
            stack.push(node);
            for (let i = 0; i < node.children.length; i++) walk(node.children[i]);
            stack.pop();
            seen[node.id] = node;
            order.push(node);
        })(root);

        const helperCode = {};
        const helperText = [];
        const uniformDecl = [];
        const uniforms = [];
        const functions = [];

        for (let n = 0; n < order.length; n++)
        {
            const node = order[n];

            for (let i = 0; i < node.helpers.length; i++)
            {
                const h = node.helpers[i];
                if (helperCode[h.key] === undefined)
                {
                    helperCode[h.key] = h.code;
                    helperText.push("// helper: " + h.key + "\n" + h.code);
                }
                else if (helperCode[h.key] !== h.code) throw new Error("helper key " + h.key + " used with different code");
            }

            const own = {};
            for (let i = 0; i < node.uniforms.length; i++)
            {
                const u = node.uniforms[i];
                const glslName = uniformName(node, u.name);
                own[u.name] = glslName;
                uniformDecl.push(kw + " " + u.type + " " + glslName + (u.count ? "[" + u.count + "]" : "") + ";");
                uniforms.push({ "name": glslName, "type": UNIFORM_TYPE[u.type] + (u.count ? "[]" : ""), "glslType": u.type, "count": u.count || 0, "get": u.get });
            }

            const body = node.body
                .replace(/@([A-Za-z_]\w*)/g, function (m, name)
                {
                    if (!own[name]) throw new Error(node.label + ": body uses undeclared uniform @" + name);
                    return own[name];
                })
                .replace(/\$(\d+)/g, function (m, idx)
                {
                    const child = node.children[parseInt(idx, 10)];
                    if (!child) throw new Error(node.label + ": body uses $" + idx + " but there is no such child");
                    return fnName(child);
                });

            functions.push("// " + node.label + " (" + node.ret + " " + node.dim + "D, id " + node.id + ")\n" +
                node.ret + " " + fnName(node) + "(FieldCtx c)\n{\n" + indent(body.replace(/^\n+|\s+$/g, "")) + "\n}");
        }

        const code = [CTX_GLSL]
            .concat(helperText)
            .concat(uniformDecl.length ? ["// uniforms\n" + uniformDecl.join("\n")] : [])
            .concat(functions)
            .join("\n\n") + "\n";

        return {
            "code": code,
            "uniforms": uniforms,
            "rootName": fnName(root),
            "ret": root.ret,
            "dim": root.dim
        };
    }

    return {
        "VERSION": VERSION,
        "RET_SIZE": RET_SIZE,
        "CTX_GLSL": CTX_GLSL,
        "nextId": nextId,
        "isField": isField,
        "typeName": typeName,
        "make": make,
        "check": check,
        "unify": unify,
        "convertExpr": convertExpr,
        "ctxAt": ctxAt,
        "compile": compile
    };
})();
// fieldcore:end

const TYPE_NAMES = ["Simplex", "Value", "Gradient", "Worley", "Random", "Sine", "Triangle"];

// Per type: which attachments to include and which GLSL function to call.
// 2D function is fm_<fn>2(vec2), the time variant is fm_<fn>3(vec3(xy, time)).
// "loop" says how the type can repeat in time: "lattice" noises hash integer cells, so the hash wraps
// the time cell (see fm_loopPeriod in noise_hash.frag). "periodic" ones are sums of periodic functions
// of z, so they only need z to cover a whole number of periods (zUnit is the length of one).
// Simplex and Random have neither, they cannot loop.
const TYPES = {
    "Simplex": { "chunks": ["simplex"], "fn": "fm_simplex" },
    "Value": { "chunks": ["hash", "value"], "fn": "fm_value", "loop": "lattice", "zUnit": 1 },
    "Gradient": { "chunks": ["hash", "gradient"], "fn": "fm_gradient", "loop": "lattice", "zUnit": 1 },
    "Worley": { "chunks": ["hash", "worley"], "fn": "fm_worley", "jitter": true, "loop": "lattice", "zUnit": 1 },
    "Random": { "chunks": ["hash", "basic"], "fn": "fm_random" },
    "Sine": { "chunks": ["hash", "basic"], "fn": "fm_sine", "loop": "periodic", "zUnit": Math.PI },
    "Triangle": { "chunks": ["hash", "basic"], "fn": "fm_tri", "loop": "periodic", "zUnit": 1 }
};

// GLSL source of each chunk, in the order they must be defined (hash first)
const CHUNK_SOURCE = {
    "hash": attachments.noise_hash_frag,
    "value": attachments.noise_value_frag,
    "gradient": attachments.noise_gradient_frag,
    "simplex": attachments.noise_simplex_frag,
    "worley": attachments.noise_worley_frag,
    "basic": attachments.noise_basic_frag,
    "shape": attachments.noise_shape_frag
};

const INFLECTIONS = ["None", "Ridge", "Billow"];

// ---- ports -------------------------------------------------------------------------

const inType = op.inSwitch("Type", TYPE_NAMES, "Simplex");
const inFreqX = op.inFloat("Frequency X", 1);
const inFreqY = op.inFloat("Frequency Y", 1);
const inOffsetX = op.inFloat("Offset X", 0);
const inOffsetY = op.inFloat("Offset Y", 0);
const inJitter = op.inFloatSlider("Jitter", 0.7);
const inAmplitude = op.inFloat("Amplitude", 1);
const inCenter = op.inFloat("Center", 0);
const inBias = op.inFloat("Bias", 0.5);
const inInflection = op.inSwitch("Inflection", INFLECTIONS, "None");
const inTimeEnabled = op.inBool("Time Enabled", false);
const inTime = op.inFloat("Time", 0);
const inTimeLoop = op.inBool("Time Loop", false);
const inLoopLength = op.inFloat("Loop Length", 10);
const inLoopAmount = op.inFloat("Loop Evolution Amount", 1);

const outField = op.outObject("Field", null, "field");
const outFieldType = op.outString("Field Type", "float 2D");
const outMinValue = op.outNumber("Min Value", -1);
const outMaxValue = op.outNumber("Max Value", 1);
const outLoopProgress = op.outNumber("Loop Progress", 0);
const outLoopCycle = op.outTrigger("Loop Cycle");

op.setPortGroup("Frequency", [inFreqX, inFreqY]);
op.setPortGroup("Offset", [inOffsetX, inOffsetY]);
op.setPortGroup("Value", [inAmplitude, inCenter, inBias, inInflection]);
inBias.setUiAttribs({ "min": -1, "max": 1 });
op.setPortGroup("Time", [inTimeEnabled, inTime, inTimeLoop, inLoopLength, inLoopAmount]);
// no min on Loop Length and Loop Evolution Amount: in the cables editor a number port with a min but no max turns to NaN when it is dragged. The getter clamps instead.

const id = FieldCore.nextId(op.patch);
const offsetValue = [0, 0];
const frequencyValue = [1, 1];

// ---- descriptor --------------------------------------------------------------------

// Time loop. With Time Loop on, the field at Time and at Time + Loop Length is exactly the same.
// The time axis of the noise is scaled so that Loop Length covers N units of it, and N is a whole
// number (at least 2), so the end of the loop lands on the start. N = Loop Length * Loop Evolution
// Amount rounded, so the amount is how much changes per second, about one lattice cell per unit
// at 1. The speed is N / Loop Length, which differs a little from the amount when N was rounded.
function loopLength() { return Math.max(0.001, inLoopLength.get()); }
function loopCells() { return Math.max(2, Math.round(loopLength() * Math.max(0, inLoopAmount.get()))); }

// Loop Progress is where Time is within the loop, 0 to 1. Loop Cycle fires when Time moves into a
// different loop (forward or backward). Both follow the Time port, so they update whenever it does.
let lastCycle = null;

function updateLoopOutputs()
{
    const active = !!inTimeEnabled.get() && !!inTimeLoop.get();
    if (!active)
    {
        lastCycle = null;
        if (outLoopProgress.get() !== 0) outLoopProgress.set(0);
        return;
    }
    const len = loopLength();
    const t = inTime.get();
    const cycle = Math.floor(t / len);
    const progress = (t - cycle * len) / len;
    outLoopProgress.set(Math.max(0, Math.min(1, progress)));
    if (lastCycle !== null && cycle !== lastCycle) outLoopCycle.trigger();
    lastCycle = cycle;
}

function build()
{
    const typeName = inType.get() in TYPES ? inType.get() : "Simplex";
    const spec = TYPES[typeName];
    const timeOn = !!inTimeEnabled.get();
    const loopWanted = timeOn && !!inTimeLoop.get();
    const loopOn = loopWanted && !!spec.loop;
    op.setUiError("loopType", loopWanted && !spec.loop ? "Time Loop works with Value, Gradient, Worley, Sine and Triangle. " + typeName + " cannot loop, so this field does not repeat." : null, 2);

    const missing = [];
    const needed = spec.chunks.concat(["shape"]);
    for (let i = 0; i < needed.length; i++)
        if (typeof CHUNK_SOURCE[needed[i]] !== "string") missing.push("noise_" + needed[i] + ".frag");

    if (missing.length)
    {
        op.setUiError("attachments", "Missing attachment(s): " + missing.join(", ") + ". Add them to this op and reload the patch.", 2);
        outField.setRef(null);
        outFieldType.set("");
        return;
    }
    op.setUiError("attachments", null);

    const chunks = spec.chunks.concat(["shape"]);
    const inflection = INFLECTIONS.indexOf(inInflection.get()) >= 0 ? inInflection.get() : "None";

    const helpers = [];
    for (let i = 0; i < chunks.length; i++)
        helpers.push({ "key": "noise_" + chunks[i], "code": CHUNK_SOURCE[chunks[i]] });

    const uniforms = [
        {
            "name": "frequency",
            "type": "vec2",
            "get": () =>
            {
                frequencyValue[0] = inFreqX.get();
                frequencyValue[1] = inFreqY.get();
                return frequencyValue;
            }
        },
        {
            "name": "amplitude",
            "type": "float",
            "get": () => { return inAmplitude.get(); }
        },
        {
            "name": "center",
            "type": "float",
            "get": () => { return inCenter.get(); }
        },
        {
            "name": "bias",
            "type": "float",
            "get": () => { return Math.max(-1, Math.min(1, inBias.get())); }
        },
        {
            "name": "offset",
            "type": "vec2",
            "get": () =>
            {
                offsetValue[0] = inOffsetX.get();
                offsetValue[1] = inOffsetY.get();
                return offsetValue;
            }
        }
    ];

    if (spec.jitter)
        uniforms.push({
            "name": "jitter",
            "type": "float",
            "get": () => { return Math.max(0, Math.min(1, inJitter.get())); }
        });

    if (timeOn)
        uniforms.push({
            "name": "time",
            "type": "float",
            // looping: the field repeats, so Time can be reduced to one loop, which keeps the numbers small
            "get": () =>
            {
                const t = inTime.get();
                if (!loopOn) return t;
                const len = loopLength();
                return ((t % len) + len) % len;
            }
        });

    if (loopOn)
        uniforms.push({
            "name": "loopScale",
            "type": "float",
            "get": () => { return spec.zUnit * loopCells() / loopLength(); }
        }, {
            "name": "loopPeriod",
            "type": "float",
            "get": () => { return spec.loop === "lattice" ? loopCells() : 0; }
        });

    const extra = spec.jitter ? ", @jitter" : "";
    const call = timeOn
        ? spec.fn + "3(vec3(q, " + (loopOn ? "@time * @loopScale" : "@time") + ")" + extra + ")"
        : spec.fn + "2(q" + extra + ")";

    // Same order as VL.Fuse (NoiseBaseAnimated and NoiseShaper): position * frequency + offset,
    // basis noise, bias on the size of the value (sign kept), inflection, then * amplitude + center.
    const lines = [
        "vec2 q = c.p.xy * @frequency + @offset;"
    ];
    if (loopOn && spec.loop === "lattice") lines.push("fm_loopPeriod = @loopPeriod;");
    lines.push("float n = " + call + ";");
    if (loopOn && spec.loop === "lattice") lines.push("fm_loopPeriod = 0.0;");
    lines.push(
        "n = sign(n) * fm_bias(abs(n), @bias);"
    );
    if (inflection === "Ridge") lines.push("n = 1.0 - abs(n);");
    if (inflection === "Billow") lines.push("n = abs(n);");
    lines.push("return n * @amplitude + @center;");
    const body = lines.join("\n");

    const field = FieldCore.make({
        "id": id,
        "label": "Noise " + typeName + (inflection !== "None" ? " " + inflection : "") + (loopOn ? " (time loop)" : timeOn ? " (time)" : ""),
        "ret": "float",
        "dim": 2,
        "helpers": helpers,
        "body": body,
        "uniforms": uniforms
    });

    outField.setRef(field);
    updateLoopOutputs();
    outFieldType.set(FieldCore.typeName(field));
    op.setUiAttrib({ "extendTitle": typeName + (inflection !== "None" ? " " + inflection : "") + (loopOn ? " + time loop" : timeOn ? " + time" : "") });
    updateUi(spec, timeOn);
}

function updateUi(spec, timeOn)
{
    if (!CABLES.UI) return;
    inJitter.setUiAttribs({ "greyout": !spec.jitter });
    inTime.setUiAttribs({ "greyout": !timeOn });
    inTimeLoop.setUiAttribs({ "greyout": !timeOn });
    inLoopLength.setUiAttribs({ "greyout": !timeOn || !inTimeLoop.get() });
    inLoopAmount.setUiAttribs({ "greyout": !timeOn || !inTimeLoop.get() });
}

// Only the structure triggers a rebuild. Frequency, offset, jitter and time are read
// through the uniform getters, so changing them never recompiles a shader.
inType.onChange = () => { build(); updateRange(); };
inTimeEnabled.onChange = build;
inTimeLoop.onChange = build;
inTime.onChange = updateLoopOutputs;
inLoopLength.onChange = () => { lastCycle = null; updateLoopOutputs(); };
inInflection.onChange = () => { build(); updateRange(); };

// Nominal range of the output: -1..1 through bias (which keeps the range), inflection, then
// amplitude and centre.
function updateRange()
{
    // every basis function returns -1..1 here, and bias keeps that range
    let lo = -1;
    let hi = 1;
    const biggest = 1;
    const smallest = 0;

    const inflection = inInflection.get();
    if (inflection === "Ridge") { lo = 1 - biggest; hi = 1 - smallest; }
    if (inflection === "Billow") { lo = smallest; hi = biggest; }

    const a = inAmplitude.get();
    const c = inCenter.get();
    const x = lo * a + c;
    const y = hi * a + c;
    outMinValue.set(Math.min(x, y));
    outMaxValue.set(Math.max(x, y));
}
inAmplitude.onChange = updateRange;
inCenter.onChange = updateRange;
updateRange();

build();
