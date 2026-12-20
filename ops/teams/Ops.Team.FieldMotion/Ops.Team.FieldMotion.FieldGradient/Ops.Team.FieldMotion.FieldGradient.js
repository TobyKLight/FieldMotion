// FieldMotion FieldGradient Release 2
// FieldGradient: a field MODIFIER. Takes a scalar field and gives its gradient, a vector field
// that points uphill (towards larger values) and is longer where the field changes faster.
//
//   2D scalar field -> vec2 field (d/dx, d/dy)
//   3D scalar field -> vec3 field (d/dx, d/dy, d/dz)
//
// The gradient is worked out numerically, by sampling the input field a little to each side of
// the point (finite differences), exactly like VL.Fuse's FunctionGradient. Mode picks how:
//   Forward Difference   1 + dims extra samples, least accurate
//   Central Difference   2 * dims samples, the default
//   Five Point Stencil   4 * dims samples, smoothest and most expensive
// Step Size is the distance between samples, in field units. Too large blurs fine detail,
// too small runs into float precision, 0.001 suits fields whose features are about 1 unit big.
//
// A distance field's gradient is its surface normal, which is what particle forces want.
// To get a divergence free flow field from a noise, use FieldCurl2D instead.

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

// fielddiff:begin
// FieldMotion difference helpers: finite difference code for the ops that differentiate a field
// (FieldGradient, FieldCurl2D, and later divergence and Laplacian).
//
// Single source of truth. scripts/sync-core.js pastes this file between the
// "fielddiff:begin" and "fielddiff:end" markers in every op that needs it.
// Rules for this file (it ends up inside cables ops): no template literals, no
// console, no module/export statements, ES2015 only.
//
// The three modes follow VL.Fuse's GradientDifferentiationMode. For a step h along one axis:
//   Forward Difference   (f(x+h) - f(x)) / h                                  first order
//   Central Difference   (f(x+h) - f(x-h)) / 2h                               second order
//   Five Point Stencil   (-f(x+2h) + 8f(x+h) - 8f(x-h) + f(x-2h)) / 12h       fourth order

const FieldDiff = (function ()
{
    const MODES = ["Forward Difference", "Central Difference", "Five Point Stencil"];
    const DEFAULT_MODE = "Central Difference";

    // GLSL helper: the same context, moved by d. Add it to the descriptor as helper "field_diff".
    const SHIFT_GLSL = [
        "FieldCtx fm_shift(FieldCtx c, vec3 d)",
        "{",
        "    c.p += d;",
        "    return c;",
        "}"
    ].join("\n");

    function modeOrDefault(name)
    {
        return MODES.indexOf(name) >= 0 ? name : DEFAULT_MODE;
    }

    // How many extra evaluations of the input field one result costs, for the given number of axes
    function sampleCount(mode, axes)
    {
        if (mode === "Forward Difference") return axes + 1;
        if (mode === "Five Point Stencil") return axes * 4;
        return axes * 2;
    }

    // GLSL literal for a number: always has a decimal point
    function num(x)
    {
        const t = String(x);
        return /[.e]/.test(t) ? t : t + ".0";
    }

    // The samples of one result: where to read the input field (in steps h, one number per axis) and how much
    // each counts towards each partial derivative (per axis). The result along axis a is
    // the sum of weight[a] * f(c + offset * h), divided by h.
    function samples(mode, axes)
    {
        const out = [];
        const unit = function (a, k) { const v = [0, 0, 0]; v[a] = k; return v; };
        if (mode === "Forward Difference")
        {
            const w = [0, 0, 0];
            for (let a = 0; a < axes; a++) w[a] = -1;
            out.push({ "offset": [0, 0, 0], "weight": w });
            for (let a = 0; a < axes; a++) out.push({ "offset": unit(a, 1), "weight": unit(a, 1) });
            return out;
        }
        for (let a = 0; a < axes; a++)
        {
            if (mode === "Five Point Stencil")
                [[2, -1 / 12], [1, 8 / 12], [-1, -8 / 12], [-2, 1 / 12]].forEach(function (p) { out.push({ "offset": unit(a, p[0]), "weight": unit(a, p[1]) }); });
            else
                [[1, 0.5], [-1, -0.5]].forEach(function (p) { out.push({ "offset": unit(a, p[0]), "weight": unit(a, p[1]) }); });
        }
        return out;
    }

    // The uniform the body below needs next to "h": how many samples to take.
    function countUniform(mode, axes)
    {
        const n = sampleCount(mode, axes);
        return { "name": "n", "type": "float", "get": function () { return n; } };
    }

    // GLSL statements that declare float d0, d1 ... : the partial derivatives of child 0 along
    // axis 0 (x), 1 (y), 2 (z). The body must declare the uniforms "h" (the step size) and "n" (countUniform).
    //
    // The samples are taken in a LOOP, so the input field's code is in the shader once. A loop whose
    // length is a uniform cannot be unrolled by the shader compiler. Written out one sample after the
    // other (or with a constant length, which the compiler unrolls), every sample is a full copy of the field
    // code: a noise field behind a five point stencil then takes seconds to compile instead of a fraction of one.
    function partialLines(mode, axes)
    {
        const list = samples(mode, axes);
        const vec = function (v) { return "vec3(" + num(v[0]) + ", " + num(v[1]) + ", " + num(v[2]) + ")"; };
        const n = list.length;
        const lines = [
            "float h = @h;",
            "const vec3 offs[" + n + "] = vec3[" + n + "](" + list.map(function (e) { return vec(e.offset); }).join(", ") + ");",
            "const vec3 ws[" + n + "] = vec3[" + n + "](" + list.map(function (e) { return vec(e.weight); }).join(", ") + ");",
            "vec3 d = vec3(0.0);",
            "for (int s = 0; float(s) < @n; s++)",
            "{",
            "    d += ws[s] * $0(fm_shift(c, offs[s] * h));",
            "}",
            "d /= h;"
        ];
        for (let a = 0; a < axes; a++) lines.push("float d" + a + " = d." + "xyz".charAt(a) + ";");
        return lines;
    }

    return {
        "MODES": MODES,
        "DEFAULT_MODE": DEFAULT_MODE,
        "SHIFT_GLSL": SHIFT_GLSL,
        "modeOrDefault": modeOrDefault,
        "sampleCount": sampleCount,
        "samples": samples,
        "countUniform": countUniform,
        "partialLines": partialLines
    };
})();
// fielddiff:end

const inField = op.inObject("Field", null, "field");
const inMode = op.inSwitch("Mode", FieldDiff.MODES, FieldDiff.DEFAULT_MODE);
const inStep = op.inFloat("Step Size", 0.001);

const outGradient = op.outObject("Gradient", null, "field");
const outFieldType = op.outString("Field Type", "none");


const id = FieldCore.nextId(op.patch);

function clear(type)
{
    outGradient.setRef(null);
    outFieldType.set(type);
}

function build()
{
    const input = inField.get();

    if (!input)
    {
        op.setUiError("field", "Connect a scalar field.", 1);
        clear("none");
        return;
    }

    const problem = FieldCore.isField(input) ? FieldCore.check(input, { "ret": ["float"] }) : "needs a field, the connected object is not one";
    if (problem)
    {
        op.setUiError("field", "FieldGradient " + problem, 2);
        clear(FieldCore.typeName(input));
        return;
    }
    op.setUiError("field", null);

    const mode = FieldDiff.modeOrDefault(inMode.get());
    const dim = input.dim;

    const lines = FieldDiff.partialLines(mode, dim);
    lines.push(dim === 2 ? "return vec2(d0, d1);" : "return vec3(d0, d1, d2);");

    const field = FieldCore.make({
        "id": id,
        "label": "Gradient (" + mode + ")",
        "ret": dim === 2 ? "vec2" : "vec3",
        "dim": dim,
        "helpers": [{ "key": "field_diff", "code": FieldDiff.SHIFT_GLSL }],
        "body": lines.join("\n"),
        "uniforms": [
            { "name": "h", "type": "float", "get": () => { const v = Number(inStep.get()); return isFinite(v) ? Math.max(1e-6, v) : 0.001; } },
            FieldDiff.countUniform(mode, dim)
        ],
        "children": [input]
    });

    outGradient.setRef(field);
    outFieldType.set(FieldCore.typeName(field));
}

// Only the structure triggers a rebuild. Step Size is read through the uniform getter.
inField.onChange = build;
inMode.onChange = build;

build();
