// FieldMotion FieldJoin Release 2
// FieldJoin: a field MODIFIER that combines two fields into one, value by value.
//
// The two inputs can be any field. A float field joins with a vector field (the float is
// spread over every component). Two vector fields must have the same size. A 2D field joins
// with a 3D field, the result is 3D and the 2D one ignores z. The result has the type of
// the bigger input. For vectors everything is done per component.
//
//   Add            a + b
//   Subtract       a - b
//   Multiply       a * b             a mask or weight: multiply by a 0..1 field
//   Divide         a / b             b near zero is held at 0.000001 (keeping its sign), not infinity
//   Min            min(a, b)         for distance fields this is the union (merge shapes)
//   Max            max(a, b)         for distance fields this is the intersection
//   Smooth Min     min with a rounded join, Smoothness is the width of the blend
//   Smooth Max     max with a rounded join
//   Average        (a + b) / 2
//   Difference     |a - b|
//   Mix            a + (b - a) * Mix Amount     a blend from A to B
//   Power          a to the power of b, the sign of a is kept (so a negative a does not give nan)
//   Modulo         a - b * floor(a / b), wraps a into the range 0 to b
//
// Smoothness is only used by Smooth Min and Smooth Max, Mix Amount only by Mix. Moving them
// does not recompile anything. Changing the operation or the inputs does.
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

const OPS = ["Add", "Subtract", "Multiply", "Divide", "Min", "Max", "Smooth Min", "Smooth Max", "Average", "Difference", "Mix", "Power", "Modulo"];

const inA = op.inObject("Field A", null, "field");
const inB = op.inObject("Field B", null, "field");
const inOp = op.inSwitch("Operation", OPS, "Add");
const inSmooth = op.inFloat("Smoothness", 0.2);
const inMix = op.inFloatSlider("Mix Amount", 0.5);

const outField = op.outObject("Field", null, "field");
const outFieldType = op.outString("Field Type", "none");

// no min on Smoothness: in the cables editor a number port with a min but no max turns to NaN when it is dragged. The getter clamps instead.

const id = FieldCore.nextId(op.patch);

// GLSL for each operation. T is the result type, a and b are already converted to T.
// @smooth and @mixAmount are floats (see the uniforms below).
function expressionLines(name, T)
{
    // a denominator that is never zero and keeps its sign
    const safe = "max(abs(b), " + T + "(0.000001)) * (step(" + T + "(0.0), b) * 2.0 - 1.0)";
    switch (name)
    {
    case "Add": return ["return a + b;"];
    case "Subtract": return ["return a - b;"];
    case "Multiply": return ["return a * b;"];
    case "Divide": return [T + " d = " + safe + ";", "return a / d;"];
    case "Min": return ["return min(a, b);"];
    case "Max": return ["return max(a, b);"];
    case "Smooth Min": return ["float k = max(@smooth, 0.000001);", T + " h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);", "return mix(b, a, h) - k * h * (1.0 - h);"];
    case "Smooth Max": return ["float k = max(@smooth, 0.000001);", T + " h = clamp(0.5 - 0.5 * (b - a) / k, 0.0, 1.0);", "return mix(b, a, h) + k * h * (1.0 - h);"];
    case "Average": return ["return (a + b) * 0.5;"];
    case "Difference": return ["return abs(a - b);"];
    case "Mix": return ["return mix(a, b, @mixAmount);"];
    case "Power": return ["return sign(a) * pow(abs(a), b);"];
    case "Modulo": return [T + " d = max(abs(b), " + T + "(0.000001));", "return a - d * floor(a / d);"];
    }
    return ["return a;"];
}

function clear(type)
{
    outField.setRef(null);
    outFieldType.set(type);
}

function build()
{
    const a = inA.get();
    const b = inB.get();

    if (!a || !b)
    {
        op.setUiError("fields", "Connect both fields.", 1);
        clear("none");
        updateUi();
        return;
    }
    if (!FieldCore.isField(a) || !FieldCore.isField(b))
    {
        op.setUiError("fields", "FieldJoin needs two fields, one of the connected objects is not one", 2);
        clear("none");
        updateUi();
        return;
    }

    const kind = FieldCore.unify(a, b);
    if (!kind)
    {
        op.setUiError("fields", "FieldJoin cannot join a " + FieldCore.typeName(a) + " field with a " + FieldCore.typeName(b) + " field (a float field joins with anything, vectors must be the same size)", 2);
        clear("none");
        updateUi();
        return;
    }
    op.setUiError("fields", null);

    const name = OPS.indexOf(inOp.get()) >= 0 ? inOp.get() : "Add";
    const T = kind.ret;

    const lines = [
        T + " a = " + FieldCore.convertExpr("$0(c)", a.ret, T) + ";",
        T + " b = " + FieldCore.convertExpr("$1(c)", b.ret, T) + ";"
    ].concat(expressionLines(name, T));

    const uniforms = [];
    if (name === "Smooth Min" || name === "Smooth Max")
        uniforms.push({ "name": "smooth", "type": "float", "get": () => { const v = Number(inSmooth.get()); return isFinite(v) ? Math.max(0, v) : 0; } });
    if (name === "Mix")
        uniforms.push({ "name": "mixAmount", "type": "float", "get": () => { const v = Number(inMix.get()); return isFinite(v) ? v : 0; } });

    const field = FieldCore.make({
        "id": id,
        "label": "Join " + name,
        "ret": T,
        "dim": kind.dim,
        "body": lines.join("\n"),
        "uniforms": uniforms,
        "children": [a, b]
    });

    outField.setRef(field);
    outFieldType.set(FieldCore.typeName(field));
    updateUi();
}

function updateUi()
{
    if (!CABLES.UI) return;
    const name = inOp.get();
    inSmooth.setUiAttribs({ "greyout": name !== "Smooth Min" && name !== "Smooth Max" });
    inMix.setUiAttribs({ "greyout": name !== "Mix" });
}

// Only the structure triggers a rebuild. Smoothness and Mix Amount go through the uniform getters.
inA.onChange = build;
inB.onChange = build;
inOp.onChange = build;

build();
