// FieldMotion Texture2DToField Release 2
// Texture2DToField: a field SOURCE. It turns a TEXTURE into a 2D field: the field's value at
// a position is the texture's colour at that spot, so an image, a video, a camera picture or the
// output of FieldToTexture2D can be mixed with any other field (FieldJoin, FieldGradient ...).
//
// How a texture is a field: the field is GLSL code, and a texture is a sampler the code reads. The
// op hands the texture to the renderer as a "sampler2D" uniform, and every renderer (FieldToTexture2D,
// FieldToArrowTexture2D, VizFieldTexture2D, ApplyVectorFieldToSwarmParticles) binds it to a texture
// unit before drawing. The texture can change every frame without any recompile, only Output Type
// changes the structure of the field.
//
// Placing the texture in field space (same ports and same convention as the renderers):
//   X Min, X Max, Y Min, Y Max   the field area the whole texture covers
//   Flip Y                       off: the bottom row of the texture is at Y Min, the same way
//                                FieldToTexture2D draws, so FieldToTexture2D -> this op gives the
//                                same field back. Many images need Flip Y on.
//   A texel's centre is at its centre: the texture is sampled with the usual half texel offset.
//
// Output Type   Scalar, Vec2 (red, green), Vec3 (red, green, blue), Vec4 (red, green, blue, alpha)
// Scalar Channel (Scalar only)
//   R, G, B, A       that channel
//   RGB Max          the largest of red, green, blue
//   RGBA Max         the largest of red, green, blue, alpha
//   RGB Average      (red + green + blue) / 3
//   Luminance        0.2126 red + 0.7152 green + 0.0722 blue
// Value Min, Value Max   what texel value 0 and texel value 1 become: field = mix(Min, Max, texel).
//                        For a texture holding a vector as 0..1 colours, -1 and 1 give back -1..1.
//                        The default 0 and 1 changes nothing. Float textures can be outside 0..1.
//
// Filter
//   Nearest    the texel itself, hard pixels
//   Bilinear   blends the four nearest texels (the default)
//   Bicubic    smoother (Catmull-Rom, 16 texels), may overshoot a little at sharp edges
// Done in the shader with texelFetch, so it works for float textures too, filtered or not.
//
// Outside Range: what is there where the position is outside the texture's area.
//   Zero, One      every channel 0, or every channel 1
//   Custom         the Custom Colour (R, G, B, A)
//   Clamp Edge     the edge texels go on forever
//   Tile           the texture repeats
//   Mirror         the texture repeats, every second copy mirrored
// Zero, One and Custom are TEXEL values, Value Min / Max are applied to them as to any texel.
// With a filter on, the edge blends into the Zero, One or Custom colour over half a texel.
//
// No texture connected: the empty texture of cables is used.
// A 3D field context reads only x and y. The result is a 2D field.
//
// Rules for this file (it ends up inside cables ops): no template literals, no
// console, no module/export statements, ES2015 only.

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

const TYPES = ["Scalar", "Vec2", "Vec3", "Vec4"];
const RET = { "Scalar": "float", "Vec2": "vec2", "Vec3": "vec3", "Vec4": "vec4" };
const CHANNELS = ["R", "G", "B", "A", "RGB Max", "RGBA Max", "RGB Average", "Luminance"];
const FILTERS = ["Nearest", "Bilinear", "Bicubic"];
const OUTSIDE = ["Zero", "One", "Custom", "Clamp Edge", "Tile", "Mirror"];

const inTexture = op.inTexture("Texture");
const inType = op.inSwitch("Output Type", TYPES, "Scalar");
const inChannel = op.inSwitch("Scalar Channel", CHANNELS, "R");
const inFilter = op.inSwitch("Filter", FILTERS, "Bilinear");
const inOutside = op.inSwitch("Outside Range", OUTSIDE, "Zero");

const inCustomR = op.inFloatSlider("Custom R", 0);
const inCustomG = op.inFloatSlider("Custom G", 0);
const inCustomB = op.inFloatSlider("Custom B", 0);
const inCustomA = op.inFloatSlider("Custom A", 0);
inCustomR.setUiAttribs({ "colorPick": true });

const inXMin = op.inFloat("X Min", -1);
const inXMax = op.inFloat("X Max", 1);
const inYMin = op.inFloat("Y Min", -1);
const inYMax = op.inFloat("Y Max", 1);
const inFlipY = op.inBool("Flip Y", false);

const inValMin = op.inFloat("Value Min", 0);
const inValMax = op.inFloat("Value Max", 1);

const outField = op.outObject("Field", null, "field");
const outFieldType = op.outString("Field Type", "float 2D");

op.setPortGroup("Custom Colour", [inCustomR, inCustomG, inCustomB, inCustomA]);
op.setPortGroup("Field Range", [inXMin, inXMax, inYMin, inYMax, inFlipY]);
op.setPortGroup("Value Range", [inValMin, inValMax]);

const id = FieldCore.nextId(op.patch);

// Helper GLSL, shared by every use of this op. It is written in the plainest GLSL on purpose: no sampler passed
// to a function, no array constructors, no % on vectors. A phone GPU compiler is much less forgiving than a
// desktop one, and a shader that fails to compile there shows up as a red picture.
// wrap: 0 border colour, 1 clamp to edge, 2 tile, 3 mirror. The taps themselves (texelFetch) are written in the
// field body, see tapCode().
const HELPER = [
    "// texel index that is safe to fetch, for a texel position that may be outside the texture",
    "ivec2 fmWrapIdx(ivec2 i, ivec2 size, float wrap)",
    "{",
    "    if (wrap < 1.5) return clamp(i, ivec2(0), size - ivec2(1));",
    "    vec2 fs = vec2(size);",
    "    vec2 fi = vec2(i);",
    "    if (wrap < 2.5) return ivec2(mod(fi, fs));",
    "    vec2 m = mod(fi, fs * 2.0);",
    "    return ivec2(mix(m, fs * 2.0 - 1.0 - m, step(fs, m)));",
    "}",
    "",
    "// 1.0 when the texel counts, 0.0 when the border colour takes its place (wrap mode 0 and outside the texture)",
    "float fmTexelValid(ivec2 i, ivec2 size, float wrap)",
    "{",
    "    if (wrap > 0.5) return 1.0;",
    "    return (i.x >= 0 && i.y >= 0 && i.x < size.x && i.y < size.y) ? 1.0 : 0.0;",
    "}"
].join("\n");

// One texel read, as GLSL text: the texel at i0 + (dx, dy) into the variable name
function tapCode(name, dx, dy)
{
    return "ivec2 q" + name + " = i0 + ivec2(" + dx + ", " + dy + ");\n" +
        "vec4 " + name + " = mix(@border, texelFetch(@tex, fmWrapIdx(q" + name + ", size, @wrap), 0), fmTexelValid(q" + name + ", size, @wrap));";
}

// The sampling part of the field body: sets vec4 s from uv. Nearest, bilinear or bicubic (Catmull-Rom)
function samplingCode()
{
    const out = [
        "ivec2 size = textureSize(@tex, 0);",
        "vec2 px = uv * vec2(size) - 0.5;",
        "vec2 bs = floor(px);",
        "vec2 fr = px - bs;",
        "ivec2 i0 = ivec2(bs);",
        "vec4 s;",
        "if (@filter < 0.5)",
        "{",
        "    i0 = ivec2(floor(uv * vec2(size)));",
        tapCode("n", 0, 0),
        "    s = n;",
        "}",
        "else if (@filter < 1.5)",
        "{",
        tapCode("a", 0, 0), tapCode("b", 1, 0), tapCode("c0", 0, 1), tapCode("d", 1, 1),
        "    s = mix(mix(a, b, fr.x), mix(c0, d, fr.x), fr.y);",
        "}",
        "else",
        "{",
        "    vec2 f2 = fr * fr;",
        "    vec2 f3 = f2 * fr;",
        "    vec4 wx = vec4(-0.5 * f3.x + f2.x - 0.5 * fr.x, 1.5 * f3.x - 2.5 * f2.x + 1.0, -1.5 * f3.x + 2.0 * f2.x + 0.5 * fr.x, 0.5 * f3.x - 0.5 * f2.x);",
        "    vec4 wy = vec4(-0.5 * f3.y + f2.y - 0.5 * fr.y, 1.5 * f3.y - 2.5 * f2.y + 1.0, -1.5 * f3.y + 2.0 * f2.y + 0.5 * fr.y, 0.5 * f3.y - 0.5 * f2.y);",
        "    s = vec4(0.0);"
    ];
    const comp = ["x", "y", "z", "w"];
    for (let j = 0; j < 4; j++)
        for (let k = 0; k < 4; k++)
        {
            const nm = "t" + j + k;
            out.push(tapCode(nm, k - 1, j - 1));
            out.push("s += wx." + comp[k] + " * wy." + comp[j] + " * " + nm + ";");
        }
    out.push("}");
    return out.join("\n");
}

function build()
{
    const type = TYPES.indexOf(inType.get()) >= 0 ? inType.get() : "Scalar";
    const ret = RET[type];

    let mapping;
    if (type === "Scalar")
        mapping = [
            "float v;",
            "if (@channel < 0.5) v = s.r;",
            "else if (@channel < 1.5) v = s.g;",
            "else if (@channel < 2.5) v = s.b;",
            "else if (@channel < 3.5) v = s.a;",
            "else if (@channel < 4.5) v = max(s.r, max(s.g, s.b));",
            "else if (@channel < 5.5) v = max(max(s.r, s.g), max(s.b, s.a));",
            "else if (@channel < 6.5) v = (s.r + s.g + s.b) / 3.0;",
            "else v = dot(s.rgb, vec3(0.2126, 0.7152, 0.0722));",
            "return mix(@valMin, @valMax, v);"
        ].join("\n");
    else
    {
        const swizzle = { "Vec2": "s.rg", "Vec3": "s.rgb", "Vec4": "s" }[type];
        mapping = "return mix(" + ret + "(@valMin), " + ret + "(@valMax), " + swizzle + ");";
    }

    const body = [
        "vec2 lo = vec2(@xMin, @yMin);",
        "vec2 span = vec2(@xMax, @yMax) - lo;",
        "span = vec2(abs(span.x) < 0.000001 ? 0.000001 : span.x, abs(span.y) < 0.000001 ? 0.000001 : span.y);",
        "vec2 uv = (c.p.xy - lo) / span;",
        "if (@flipY > 0.5) uv.y = 1.0 - uv.y;",
        samplingCode(),
        mapping
    ].join("\n");

    const uniforms = [
        { "name": "tex", "type": "sampler2D", "get": () => { return inTexture.get(); } },
        { "name": "xMin", "type": "float", "get": () => { return inXMin.get(); } },
        { "name": "xMax", "type": "float", "get": () => { return inXMax.get(); } },
        { "name": "yMin", "type": "float", "get": () => { return inYMin.get(); } },
        { "name": "yMax", "type": "float", "get": () => { return inYMax.get(); } },
        { "name": "flipY", "type": "float", "get": () => { return inFlipY.get() ? 1 : 0; } },
        { "name": "filter", "type": "float", "get": () => { return Math.max(0, FILTERS.indexOf(inFilter.get())); } },
        { "name": "wrap", "type": "float", "get": getWrap },
        { "name": "border", "type": "vec4", "get": getBorder },
        { "name": "valMin", "type": "float", "get": () => { return inValMin.get(); } },
        { "name": "valMax", "type": "float", "get": () => { return inValMax.get(); } }
    ];
    if (type === "Scalar")
        uniforms.push({ "name": "channel", "type": "float", "get": () => { return Math.max(0, CHANNELS.indexOf(inChannel.get())); } });

    const field = FieldCore.make({
        "id": id,
        "label": "Texture " + type,
        "ret": ret,
        "dim": 2,
        "helpers": [{ "key": "fmTexWrap", "code": HELPER }],
        "body": body,
        "uniforms": uniforms
    });

    outField.setRef(field);
    outFieldType.set(FieldCore.typeName(field));
    updateUi();
}

// wrap mode for the shader: Zero, One and Custom are all "border colour" (0)
function getWrap()
{
    const o = OUTSIDE.indexOf(inOutside.get());
    return o <= 2 ? 0 : o - 2;
}

function getBorder()
{
    const o = inOutside.get();
    if (o === "One") return [1, 1, 1, 1];
    if (o === "Custom") return [inCustomR.get(), inCustomG.get(), inCustomB.get(), inCustomA.get()];
    return [0, 0, 0, 0];
}

function updateUi()
{
    if (!CABLES.UI) return;
    inChannel.setUiAttribs({ "greyout": inType.get() !== "Scalar" });
    const custom = inOutside.get() === "Custom";
    inCustomR.setUiAttribs({ "greyout": !custom });
    inCustomG.setUiAttribs({ "greyout": !custom });
    inCustomB.setUiAttribs({ "greyout": !custom });
    inCustomA.setUiAttribs({ "greyout": !custom });
}

// Only the output type changes the structure of the field. The texture, the channel, the filter,
// the outside mode and all numbers are read through the uniform getters.
inType.onChange = build;
inOutside.onChange = updateUi;

build();
