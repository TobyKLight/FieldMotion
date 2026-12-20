// FieldMotion FieldRemapValue Release 2
// FieldRemapValue: a field MODIFIER that changes the values of a field: take the range In Min
// to In Max, bend it with a curve, and put it into the range Out Min to Out Max. Works on any
// field. Vector fields are remapped per component, the type and size do not change.
//
//   value  ->  t = (value - In Min) / (In Max - In Min)  ->  curve(t)  ->  Out Min + (Out Max - Out Min) * curve
//
// Typical use: turn a distance field into a hot spot. In Min 0, In Max 2 (the radius),
// Out Min 1, Out Max 0, curve Smoothstep: 1 at the point, falling smoothly to 0 at distance 2
// and staying 0 beyond it. Swap Out Min and Out Max to invert.
//
// Curves, each goes from 0 to 1 as t goes from 0 to 1:
//   Linear            t
//   Smoothstep        3t^2 - 2t^3, flat at both ends so the result has no kink where it meets the clamp
//   Smootherstep      6t^5 - 15t^4 + 10t^3, flatter still
//   Ease In           t^Power: slow start
//   Ease Out          1 - (1-t)^Power: slow end
//   Ease In Out       slow start and end
// Power only matters for the three Ease curves, 1 gives a straight line.
//
// Clamp on: t is held to 0..1 first, so values outside the input range become Out Min or Out Max.
// Clamp off: the curve is used for t between 0 and 1, outside that the value carries on in a
// straight line with the same slope as the Linear curve (slope 1 in t), so it keeps going.
// In Min equal to In Max would divide by zero: the range is then treated as 0.000001 wide.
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

const CURVES = ["Linear", "Smoothstep", "Smootherstep", "Ease In", "Ease Out", "Ease In Out"];

const inField = op.inObject("Field", null, "field");
const inInMin = op.inFloat("In Min", 0);
const inInMax = op.inFloat("In Max", 1);
const inCurve = op.inSwitch("Curve", CURVES, "Linear");
const inPower = op.inFloat("Power", 2);
const inOutMin = op.inFloat("Out Min", 0);
const inOutMax = op.inFloat("Out Max", 1);
const inClamp = op.inBool("Clamp", true);

const outField = op.outObject("Remapped", null, "field");
const outFieldType = op.outString("Field Type", "none");

op.setPortGroup("Input Range", [inInMin, inInMax]);
op.setPortGroup("Output Range", [inOutMin, inOutMax]);
// no min on Power: in the cables editor a number port with a min but no max turns to NaN when it is dragged. The getter clamps instead.

const id = FieldCore.nextId(op.patch);

const CURVE_GLSL = {
    "Linear": "T f = tc;",
    "Smoothstep": "T f = tc * tc * (3.0 - 2.0 * tc);",
    "Smootherstep": "T f = tc * tc * tc * (tc * (tc * 6.0 - 15.0) + 10.0);",
    "Ease In": "T f = pow(tc, T(@power));",
    "Ease Out": "T f = 1.0 - pow(1.0 - tc, T(@power));",
    "Ease In Out": "T f = mix(0.5 * pow(2.0 * tc, T(@power)), 1.0 - 0.5 * pow(2.0 * (1.0 - tc), T(@power)), step(T(0.5), tc));"
};

function build()
{
    const input = inField.get();

    if (!input)
    {
        op.setUiError("field", "Connect a field.", 1);
        outField.setRef(null);
        outFieldType.set("none");
        updateUi();
        return;
    }
    if (!FieldCore.isField(input))
    {
        op.setUiError("field", "FieldRemapValue needs a field, the connected object is not one", 2);
        outField.setRef(null);
        outFieldType.set("none");
        updateUi();
        return;
    }
    op.setUiError("field", null);

    const T = input.ret;
    const curve = CURVES.indexOf(inCurve.get()) >= 0 ? inCurve.get() : "Linear";
    const clamp = !!inClamp.get();

    const lines = [
        "float span = @inMax - @inMin;",
        "span = abs(span) < 0.000001 ? 0.000001 : span;",
        T + " t = ($0(c) - @inMin) / span;",
        T + " tc = clamp(t, 0.0, 1.0);",
        CURVE_GLSL[curve].replace(/T/g, T)
    ];
    // outside the range the value carries on with slope 1 in t, when Clamp is off
    lines.push(clamp ? "T r = f;".replace("T", T) : (T + " r = f + (t - tc);"));
    lines.push("return mix(" + T + "(@outMin), " + T + "(@outMax), r);");

    const uniforms = [
        { "name": "inMin", "type": "float", "get": () => { return inInMin.get(); } },
        { "name": "inMax", "type": "float", "get": () => { return inInMax.get(); } },
        { "name": "outMin", "type": "float", "get": () => { return inOutMin.get(); } },
        { "name": "outMax", "type": "float", "get": () => { return inOutMax.get(); } }
    ];
    if (curve.indexOf("Ease") === 0)
        uniforms.push({ "name": "power", "type": "float", "get": () => { const v = Number(inPower.get()); return isFinite(v) ? Math.max(0, v) : 1; } });

    const field = FieldCore.make({
        "id": id,
        "label": "Remap " + curve + (clamp ? "" : " (no clamp)"),
        "ret": T,
        "dim": input.dim,
        "body": lines.join("\n"),
        "uniforms": uniforms,
        "children": [input]
    });

    outField.setRef(field);
    outFieldType.set(FieldCore.typeName(field));
    updateUi();
}

function updateUi()
{
    if (!CABLES.UI) return;
    inPower.setUiAttribs({ "greyout": inCurve.get().indexOf("Ease") !== 0 });
}

// Only the structure triggers a rebuild (field, curve, clamp). Ranges and Power are read
// through the uniform getters.
inField.onChange = build;
inCurve.onChange = build;
inClamp.onChange = build;

build();
