// FieldMotion FieldSDFPoints2DScalar Release 1
// FieldSDFPoints2DScalar: a field SOURCE. A scalar 2D field that is the DISTANCE to the nearest
// of one or more points: 0 at a point, growing the further away you are. Shape it with
// FieldRemapValue (for a hot spot around the mouse: In 0 to radius, Out 1 to 0, Smoothstep).
//
// NOT a true SDF. A signed distance field has an inside, where it is negative. This one is only
// the distance to a shape with no size, so it never goes below 0 (it is an unsigned distance).
// It is an exact distance, so SDF style operations work on it: subtract a radius with FieldJoin
// (Subtract) to get the SDF of discs, smooth min to merge blobs, FieldGradient for the direction
// away from the nearest point. The name only says it is a distance field.
//
// Points, either:
//   Position X, Y   one point, for example the mouse
//   Points          an array of points, flat x0, y0, x1, y1 ... (up to 64). When this array
//                   is connected and holds at least one point it is used instead of Position.
//                   Points beyond 64 are ignored. With no points at all the distance is 1000000.
//
// The points are in INPUT space, for example the mouse in -1..1, or world / camera space.
// They are turned into FIELD space, the space the renderer draws, with a rectangle:
//
//   Rectangle Position X, Y   where the centre of the rectangle is, in input space
//   Rectangle Scale X, Y      how wide and tall the rectangle is, in input space
//   X Min, X Max, Y Min, Y Max   the X and Y range of the renderer (FieldToTexture2D etc.)
//   Flip Y                    the same setting as the renderer's Flip Y
//
// Use it like this: if the field texture is shown on a rectangle in your scene, put that
// rectangle's position and size into Rectangle Position / Scale, and the renderer's range into
// X Min ... Y Max. A point at a spot on the rectangle in your scene then comes out as the
// field position at the same spot of the texture. The defaults (position 0, scale 2, range
// -1..1) change nothing: the point is the field position itself.
//
//   u = (x - Rectangle Position X) / Rectangle Scale X + 0.5      (v the same with y, then 1 - v with Flip Y)
//   field x = X Min + u * (X Max - X Min)       field y = Y Min + v * (Y Max - Y Min)
//
// The result is a 2D field, the distance is measured in field units (x and y only).
//
// Camera Compensation (works for a rectangle anywhere in a 3D scene):
//   Position X, Y is then the mouse on the SCREEN, in -1..1 (x to the right, y up; tick Flip Mouse Y
//   if your mouse op counts y downwards). Put this op into the render chain with Render, INSIDE
//   the camera and the transform of the rectangle (the same place the rectangle is drawn), and
//   the op finds where a ray from the camera through the mouse hits the rectangle's plane. That
//   spot, in the rectangle's own space (its plane is z = 0 there), is the input space point:
//   Rectangle Position / Scale then describe the rectangle in its own space, as above (with a
//   unit Rectangle op: position 0, scale 1). Hit says whether the ray reached the plane. Without
//   a hit (the plane is edge on or behind the camera) there is no point, so the distance is
//   1000000 everywhere. The plane is infinite: a mouse outside the rectangle still gives a
//   position, outside the texture. Only Position X, Y is compensated; Points are left alone.
//   Render passes through to Next, with or without compensation.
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

const MAX_POINTS = 64;

const inRender = op.inTrigger("Render");
const inX = op.inFloat("Position X", 0);
const inY = op.inFloat("Position Y", 0);
const inPoints = op.inArray("Points");
const inCamera = op.inBool("Camera Compensation", false);
const inFlipMouseY = op.inBool("Flip Mouse Y", false);

const inRectX = op.inFloat("Rectangle Position X", 0);
const inRectY = op.inFloat("Rectangle Position Y", 0);
const inScaleX = op.inFloat("Rectangle Scale X", 2);
const inScaleY = op.inFloat("Rectangle Scale Y", 2);

const inXMin = op.inFloat("X Min", -1);
const inXMax = op.inFloat("X Max", 1);
const inYMin = op.inFloat("Y Min", -1);
const inYMax = op.inFloat("Y Max", 1);
const inFlipY = op.inBool("Flip Y", false);

const outNext = op.outTrigger("Next");
const outField = op.outObject("Field", null, "field");
const outFieldType = op.outString("Field Type", "float 2D");
const outCount = op.outNumber("Point Count", 1);
const outHit = op.outBool("Hit", true);

op.setPortGroup("Point", [inX, inY, inCamera, inFlipMouseY]);
op.setPortGroup("Rectangle", [inRectX, inRectY, inScaleX, inScaleY]);
op.setPortGroup("Field Range", [inXMin, inXMax, inYMin, inYMax, inFlipY]);

const cgl = op.patch.cgl;
const id = FieldCore.nextId(op.patch);
const pointData = new Float32Array(MAX_POINTS * 2);
let activeCount = 1;
let tooManyShown = false;

// ---- camera compensation -----------------------------------------------------------
// Matrices are 4x4, column major like WebGL (the cgl.pMatrix, vMatrix, mMatrix layout).

function mulMat(a, b)
{
    const o = new Float64Array(16);
    for (let c = 0; c < 4; c++)
        for (let r = 0; r < 4; r++)
        {
            let sum = 0;
            for (let k = 0; k < 4; k++) sum += a[k * 4 + r] * b[c * 4 + k];
            o[c * 4 + r] = sum;
        }
    return o;
}

// Returns the inverse, or null if the matrix cannot be inverted.
function invertMat(m)
{
    const inv = new Float64Array(16);
    inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
    inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
    inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
    inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
    inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
    inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
    inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
    inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
    inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
    inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
    inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
    inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
    inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
    inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
    inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
    inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
    const det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
    if (!isFinite(det) || Math.abs(det) < 1e-30) return null;
    for (let i = 0; i < 16; i++) inv[i] /= det;
    return inv;
}

function transformPoint(m, x, y, z)
{
    const w = m[3] * x + m[7] * y + m[11] * z + m[15];
    return [(m[0] * x + m[4] * y + m[8] * z + m[12]) / w, (m[1] * x + m[5] * y + m[9] * z + m[13]) / w, (m[2] * x + m[6] * y + m[10] * z + m[14]) / w];
}

let everTriggered = false;
let camHit = false;
let camX = 0;
let camY = 0;

// The mouse (screen, -1..1) as a ray through the current camera, cut with the z = 0 plane of
// the current model space. Sets camHit, camX, camY.
function updateCamera()
{
    camHit = false;
    if (!cgl.pMatrix || !cgl.vMatrix || !cgl.mMatrix) return;

    const mvp = mulMat(cgl.pMatrix, mulMat(cgl.vMatrix, cgl.mMatrix));
    const inv = invertMat(mvp);
    if (!inv) return;

    const sx = Number(inX.get()) || 0;
    const sy = (Number(inY.get()) || 0) * (inFlipMouseY.get() ? -1 : 1);
    const near = transformPoint(inv, sx, sy, -1);
    const far = transformPoint(inv, sx, sy, 1);
    const dz = far[2] - near[2];
    if (!isFinite(dz) || Math.abs(dz) < 1e-12) return;

    const t = -near[2] / dz;
    if (!(t >= 0)) return;
    camX = near[0] + t * (far[0] - near[0]);
    camY = near[1] + t * (far[1] - near[1]);
    camHit = isFinite(camX) && isFinite(camY);
}

function updateUi()
{
    inFlipMouseY.setUiAttribs({ "greyout": !inCamera.get() });
    op.setUiError("noRender", inCamera.get() && !everTriggered ? "Camera Compensation needs Render connected, inside the camera and the transform of the rectangle." : null, 1);
}

inCamera.onChange = updateUi;

inRender.onTriggered = () =>
{
    everTriggered = true;
    if (inCamera.get())
    {
        updateCamera();
        updateUi();
    }
    outNext.trigger();
};

// input space -> field space for one point
function toFieldX(x)
{
    const scale = inScaleX.get() || 0.000001;
    const u = (x - inRectX.get()) / scale + 0.5;
    return inXMin.get() + u * (inXMax.get() - inXMin.get());
}

function toFieldY(y)
{
    const scale = inScaleY.get() || 0.000001;
    let v = (y - inRectY.get()) / scale + 0.5;
    if (inFlipY.get()) v = 1 - v;
    return inYMin.get() + v * (inYMax.get() - inYMin.get());
}

function showTooMany(on)
{
    if (on === tooManyShown) return;
    tooManyShown = on;
    op.setUiError("tooMany", on ? "Only the first " + MAX_POINTS + " points are used." : null, 1);
}

// Fills pointData with the points in field space, returns how many there are. Runs every frame
// (it is a uniform getter), the work is small: at most 64 points.
function updatePoints()
{
    const list = inPoints.get();
    let n = 0;

    if (list && list.length >= 2)
    {
        n = Math.min(MAX_POINTS, Math.floor(list.length / 2));
        for (let i = 0; i < n; i++)
        {
            pointData[i * 2] = toFieldX(Number(list[i * 2]) || 0);
            pointData[i * 2 + 1] = toFieldY(Number(list[i * 2 + 1]) || 0);
        }
        showTooMany(list.length / 2 > MAX_POINTS);
    }
    else if (inCamera.get())
    {
        showTooMany(false);
        if (camHit)
        {
            pointData[0] = toFieldX(camX);
            pointData[1] = toFieldY(camY);
            n = 1;
        }
    }
    else
    {
        pointData[0] = toFieldX(Number(inX.get()) || 0);
        pointData[1] = toFieldY(Number(inY.get()) || 0);
        n = 1;
        showTooMany(false);
    }

    const hit = !inCamera.get() || n > 0;
    if (outHit.get() !== hit) outHit.set(hit);

    if (n !== activeCount)
    {
        activeCount = n;
        outCount.set(n);
    }
    return n;
}

const field = FieldCore.make({
    "id": id,
    "label": "Distance to points",
    "ret": "float",
    "dim": 2,
    "body": [
        "vec2 p = c.p.xy;",
        "float best = 1000000.0 * 1000000.0;",
        "for (int i = 0; i < " + MAX_POINTS + "; i++)",
        "{",
        "    if (float(i) >= @count) break;",
        "    vec2 d = p - @points[i];",
        "    best = min(best, dot(d, d));",
        "}",
        "return min(sqrt(best), 1000000.0);"
    ].join("\n"),
    "uniforms": [
        { "name": "points", "type": "vec2", "count": MAX_POINTS, "get": () => { updatePoints(); return pointData; } },
        { "name": "count", "type": "float", "get": () => { return activeCount; } }
    ]
});

outField.setRef(field);
outFieldType.set(FieldCore.typeName(field));
updatePoints();
updateUi();
