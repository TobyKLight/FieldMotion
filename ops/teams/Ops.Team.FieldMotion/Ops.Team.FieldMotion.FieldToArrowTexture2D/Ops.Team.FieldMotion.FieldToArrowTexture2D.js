// FieldMotion FieldToArrowTexture2D Release 1
// FieldToArrowTexture2D: a field RENDERER for vector fields. Draws a grid of arrows, each one
// pointing the way the field points at the arrow's centre, into a 2D texture that you can show
// on any cables material connected to a rectangle.
//
//   vec2 field          arrows follow (x, y)
//   vec3 / vec4 field   arrows follow (x, y), the rest is ignored
//
// A 3D field is sampled on one slice, picked by "Z". A scalar field cannot be drawn this way,
// connect it to FieldGradient first.
//
// The arrows are on a regular grid, with the same gap between neighbours as between an edge
// arrow and the border of the texture. Each is centred on its grid point and never longer than
// the grid spacing times "Max Arrow Size" (0 to 5). Up to 1 each arrow stays in its own cell,
// above 1 the arrows overlap their neighbours, which costs more because every pixel then reads
// the field for each arrow that reaches it (up to 25 at size 5).
//   Gap At Edge            on: the gap to the border equals the gap between arrows. off: the
//                           first and last arrows sit on the border (half of them is cut off).
//   Scale By Strength off   every arrow has the longest length (unit vectors)
//   Scale By Strength on    length follows the vector length, Max Strength gives the longest
//   Colour By Vector        red for the x part, blue for the y part, each at least 0.1 so that
//                           a zero vector is dark grey. Absolute values, so +x and -x are both red.
//   Sample Point           draws a crosshair at Sample U / V of the image and outputs the real,
//                           unmapped field value there as Sample R, G, B (the vector's x, y, z).
// A vector of length zero has no direction and draws no arrow.
//   Arrow Head             on: a triangle head at the tip. off: plain lines, tail to tip (the
//                           Max Arrow Size length stays the same).
//   Transparent            off: black background. on: the background is see-through (straight
//                           alpha, not premultiplied) and the arrows are opaque, edges are soft.
//
// How it works: the field descriptor tree is compiled to one GLSL function, pasted into a
// fragment shader template (att_fieldtoarrowtexture2d.frag). Every pixel looks up its nearest
// arrow and reads the field once, at that arrow's centre. Changing a slider changes only a
// uniform, so nothing is recompiled.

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

const cgl = op.patch.cgl;

// ---- ports -------------------------------------------------------------------------

const inRender = op.inTrigger("Render");
const inField = op.inObject("Field", null, "field");

const inXMin = op.inFloat("X Min", -1);
const inXMax = op.inFloat("X Max", 1);
const inYMin = op.inFloat("Y Min", -1);
const inYMax = op.inFloat("Y Max", 1);
const inZ = op.inFloat("Z", 0);

const inWidth = op.inInt("Width", 512);
const inHeight = op.inInt("Height", 512);
const inFlipY = op.inBool("Flip Y", false);

const inGridX = op.inInt("Grid X", 16);
const inGridY = op.inInt("Grid Y", 16);
const inGapAtEdge = op.inBool("Gap At Edge", true);
const inArrowSize = op.inFloatSlider("Max Arrow Size", 0.8);
const inScale = op.inBool("Scale By Strength", false);
const inMaxStrength = op.inFloat("Max Strength", 1);
const inColour = op.inBool("Colour By Vector", false);
const inHead = op.inBool("Arrow Head", true);
const inTransparent = op.inBool("Transparent", false);

const inSample = op.inBool("Sample Point", false);
const inSampleU = op.inFloatSlider("Sample U", 0.5);
const inSampleV = op.inFloatSlider("Sample V", 0.5);

const outNext = op.outTrigger("Next");
const outTex = op.outTexture("Texture");
const outFieldType = op.outString("Field Type", "none");
const outSampleR = op.outNumber("Sample R", 0);
const outSampleG = op.outNumber("Sample G", 0);
const outSampleB = op.outNumber("Sample B", 0);

op.setPortGroup("X Range", [inXMin, inXMax]);
op.setPortGroup("Y Range", [inYMin, inYMax]);
op.setPortGroup("Pixel Size", [inWidth, inHeight]);
op.setPortGroup("Arrow Grid", [inGridX, inGridY, inGapAtEdge]);
op.setPortGroup("Arrows", [inArrowSize, inScale, inMaxStrength, inColour, inHead, inTransparent]);
op.setPortGroup("Sample Point", [inSample, inSampleU, inSampleV]);

inWidth.setUiAttribs({ "min": 1, "max": 8192 });
inHeight.setUiAttribs({ "min": 1, "max": 8192 });
inGridX.setUiAttribs({ "min": 1, "max": 1024 });
inGridY.setUiAttribs({ "min": 1, "max": 1024 });
inArrowSize.setUiAttribs({ "min": 0, "max": 5 });

// ---- shader source -----------------------------------------------------------------

// GLSL expression that gives the root field's x and y as a vec2
function toVec2Expr(compiled)
{
    const call = compiled.rootName + "(c)";
    return compiled.ret === "vec2" ? call : call + ".xy";
}

// GLSL expression that gives the root field's value as a vec3, for the sample point
function toVec3Expr(compiled)
{
    const call = compiled.rootName + "(c)";
    if (compiled.ret === "vec2") return "vec3(" + call + ", 0.0)";
    if (compiled.ret === "vec3") return call;
    return call + ".xyz";
}

// Replacer functions, not strings: the field code must not be scanned for "$&" patterns.
function buildFragmentSource(template, compiled)
{
    return template
        .replace("FM_FIELD_CODE", function () { return compiled.code; })
        .replace("FM_FIELD_TO_VEC2", function () { return toVec2Expr(compiled); })
        .replace("FM_FIELD_TO_VEC3", function () { return toVec3Expr(compiled); });
}

// ---- state -------------------------------------------------------------------------

let fieldDirty = true;
let compiled = null;
let fragSource = "";
let shader = null;
let mesh = null;
let fb = null;
let fbKey = "";
let fbWidth = 1;
let fbHeight = 1;
let sampleFb = null;
let sampleReadFbo = null;
const sampleBuffer = new Float32Array(4);
let uni = null;
let fieldUniforms = [];
let uniformObjects = {};
// A texture in the field (sampler2D, compiled type "t") needs a texture unit. The units after the
// ones this op uses itself are handed out in order when the shader is built.
const FIRST_FIELD_UNIT = 0;
let textureUnit = FIRST_FIELD_UNIT;
let fieldTextures = {};
let shownField = null;

// count > 0 is an array uniform (type like "2f[]"), which starts as a zeroed Float32Array
function makeUniform(sh, type, name, count)
{
    if (type === "t")
    {
        const texUniform = new CGL.Uniform(sh, "t", name, textureUnit);
        texUniform.fmUnit = textureUnit;
        textureUnit++;
        return texUniform;
    }
    if (count) return new CGL.Uniform(sh, type, name, new Float32Array(count * parseInt(type, 10)));
    if (type === "f") return new CGL.Uniform(sh, "f", name, 0);
    if (type === "2f") return new CGL.Uniform(sh, "2f", name, 0, 0);
    if (type === "3f") return new CGL.Uniform(sh, "3f", name, 0, 0, 0);
    return new CGL.Uniform(sh, "4f", name, 0, 0, 0, 0);
}

function disposeShader()
{
    if (shader) shader.dispose();
    shader = null;
    uni = null;
    fieldUniforms = [];
    uniformObjects = {};
    textureUnit = FIRST_FIELD_UNIT;
    fieldTextures = {};
}

// Sets the field's uniforms from their getters. Textures are only remembered here, bindFieldTextures binds them.
function applyFieldUniforms()
{
    for (let i = 0; i < fieldUniforms.length; i++)
    {
        const f = fieldUniforms[i];
        if (f.uniform.fmUnit !== undefined) fieldTextures[f.uniform.fmUnit] = f.get();
        else f.uniform.setValue(f.get());
    }
}

// Binds the field's textures to their units, right before drawing. A missing texture is an empty one.
function bindFieldTextures()
{
    for (const unit in fieldTextures)
    {
        const t = fieldTextures[unit];
        cgl.setTexture(parseInt(unit, 10), t && t.tex ? t.tex : CGL.Texture.getEmptyTexture(cgl).tex);
    }
}

function buildShader()
{
    disposeShader();

    shader = new CGL.Shader(cgl, "fieldtoarrowtexture2d");
    shader.setSource(attachments.fieldtoarrowtexture2d_vert, fragSource);

    uni = {
        "range": new CGL.Uniform(shader, "4f", "fmRange", -1, 1, -1, 1),
        "z": new CGL.Uniform(shader, "f", "fmZ", 0),
        "flipY": new CGL.Uniform(shader, "f", "fmFlipY", 0),
        "size": new CGL.Uniform(shader, "2f", "fmSize", 1, 1),
        "grid": new CGL.Uniform(shader, "2f", "fmGrid", 16, 16),
        "gapAtEdge": new CGL.Uniform(shader, "f", "fmGapAtEdge", 1),
        "arrowSize": new CGL.Uniform(shader, "f", "fmArrowSize", 0.8),
        "scale": new CGL.Uniform(shader, "f", "fmScaleByStrength", 0),
        "maxStrength": new CGL.Uniform(shader, "f", "fmMaxStrength", 1),
        "colour": new CGL.Uniform(shader, "f", "fmColourByVector", 0),
        "head": new CGL.Uniform(shader, "f", "fmArrowHead", 1),
        "transparent": new CGL.Uniform(shader, "f", "fmTransparent", 0),
        "sampleOn": new CGL.Uniform(shader, "f", "fmSampleOn", 0),
        "sampleUV": new CGL.Uniform(shader, "2f", "fmSampleUV", 0.5, 0.5),
        "sampleMode": new CGL.Uniform(shader, "f", "fmSampleMode", 0)
    };

    for (let i = 0; i < compiled.uniforms.length; i++)
    {
        const u = compiled.uniforms[i];
        uniformObjects[u.name] = makeUniform(shader, u.type, u.name, u.count);
    }

    if (!mesh) mesh = CGL.MESHES.getSimpleRect(cgl, "fieldtoarrowtexture2d_rect");
}

// The noise hash uses 32 bit integers, which need GLSL ES 3.00, so the patch must be WebGL2.
function isWebGL2()
{
    if (cgl.glVersion !== undefined) return cgl.glVersion >= 2;
    return typeof WebGL2RenderingContext === "undefined" || !cgl.gl || cgl.gl instanceof WebGL2RenderingContext;
}

// Look at the connected field. Returns true if there is something to draw.
function prepareField()
{
    if (!isWebGL2())
    {
        op.setUiError("webgl2", "FieldMotion needs a WebGL2 patch (see the patch settings).", 2);
        return false;
    }
    op.setUiError("webgl2", null);

    if (!fieldDirty) return !!compiled;
    fieldDirty = false;

    const field = inField.get();
    compiled = null;
    shownField = field;

    if (!field)
    {
        outFieldType.set("none");
        op.setUiError("field", "Connect a vector field.", 1);
        updateUi();
        return false;
    }

    const problem = FieldCore.isField(field) ? FieldCore.check(field, { "ret": ["vec2", "vec3", "vec4"], "dim": [2, 3] }) : "needs a field, the connected object is not one";
    if (problem)
    {
        outFieldType.set(FieldCore.typeName(field));
        op.setUiError("field", "FieldToArrowTexture2D " + problem + (field.ret === "float" ? " (FieldGradient makes a vector field from a scalar one)" : ""), 2);
        updateUi();
        return false;
    }

    try
    {
        compiled = FieldCore.compile(field, { "uniformKeyword": "UNI" });
    }
    catch (e)
    {
        op.setUiError("field", "Could not compile the field: " + e.message, 2);
        outFieldType.set(FieldCore.typeName(field));
        updateUi();
        return false;
    }

    op.setUiError("field", null);
    outFieldType.set(FieldCore.typeName(field));

    if (typeof attachments.fieldtoarrowtexture2d_frag !== "string" || typeof attachments.fieldtoarrowtexture2d_vert !== "string")
    {
        op.setUiError("attachments", "Missing attachment(s): fieldtoarrowtexture2d.frag and fieldtoarrowtexture2d.vert. Add them to this op and reload the patch.", 2);
        return false;
    }
    op.setUiError("attachments", null);

    const source = buildFragmentSource(attachments.fieldtoarrowtexture2d_frag, compiled);
    if (source !== fragSource || !shader)
    {
        fragSource = source;
        buildShader();
    }

    // Same generated code means same uniform names and types, so the shader and its uniform
    // objects are kept. Only the getters are replaced, they may belong to new descriptors.
    fieldUniforms = [];
    for (let i = 0; i < compiled.uniforms.length; i++)
    {
        const u = compiled.uniforms[i];
        fieldUniforms.push({ "uniform": uniformObjects[u.name], "get": u.get });
    }

    updateUi();
    return true;
}

function ensureFramebuffer()
{
    const w = Math.max(1, Math.min(8192, Math.round(inWidth.get())));
    const h = Math.max(1, Math.min(8192, Math.round(inHeight.get())));
    const key = w + "x" + h;
    if (fb && key === fbKey) return;

    if (fb) fb.dispose();

    fb = new CGL.Framebuffer2(cgl, w, h, { "name": "fieldtoarrowtexture2d", "numRenderBuffers": 1, "filter": CGL.Texture.FILTER_LINEAR, "wrap": CGL.Texture.WRAP_CLAMP_TO_EDGE });
    fbKey = key;
    fbWidth = w;
    fbHeight = h;
}

function updateUi()
{
    if (!CABLES.UI) return;

    const is3D = !!compiled && compiled.dim === 3;
    inZ.setUiAttribs({ "greyout": !is3D });
    inMaxStrength.setUiAttribs({ "greyout": !inScale.get() && !inColour.get() });
    inSampleU.setUiAttribs({ "greyout": !inSample.get() });
    inSampleV.setUiAttribs({ "greyout": !inSample.get() });

    op.setUiAttrib({ "extendTitle": compiled ? FieldCore.typeName(shownField) : "" });
}

inField.onChange = () => { fieldDirty = true; };
inScale.onChange = updateUi;
inColour.onChange = updateUi;
inSample.onChange = updateUi;

// ---- sample point ------------------------------------------------------------------
// The shader can draw the field a second time into a 1x1 float texture, with the position set
// to the sample point and nothing else drawn. That one pixel is read back, so the numbers are
// the real field value. The read back waits for the GPU, so it only runs while Sample Point
// is on.

function ensureSampleBuffers()
{
    if (!sampleFb)
        sampleFb = new CGL.Framebuffer2(cgl, 1, 1, { "name": "fieldtoarrowtexture2d_sample", "numRenderBuffers": 1, "filter": CGL.Texture.FILTER_NEAREST, "wrap": CGL.Texture.WRAP_CLAMP_TO_EDGE, "pixelFormat": CGL.Texture.PFORMATSTR_RGBA32F });
    if (!sampleReadFbo) sampleReadFbo = cgl.gl.createFramebuffer();
}

function drawSample()
{
    if (!cgl.gl.getExtension("EXT_color_buffer_float"))
    {
        op.setUiError("sampleFloat", "Sample Point needs float render targets (EXT_color_buffer_float), which this device does not have.", 2);
        return;
    }
    op.setUiError("sampleFloat", null);

    ensureSampleBuffers();
    uni.sampleMode.setValue(1);

    cgl.tempData.renderOffscreen = true;
    cgl.pushBlend(false);
    sampleFb.renderStart();
    cgl.pushShader(shader);
    bindFieldTextures();
    mesh.render(shader);
    cgl.popShader();
    sampleFb.renderEnd();
    cgl.popBlend();
    cgl.tempData.renderOffscreen = false;

    const gl = cgl.gl;
    const previous = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    gl.bindFramebuffer(gl.FRAMEBUFFER, sampleReadFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sampleFb.getTextureColorNum(0).tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE)
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, sampleBuffer);
    gl.bindFramebuffer(gl.FRAMEBUFFER, previous);

    outSampleR.set(sampleBuffer[0]);
    outSampleG.set(sampleBuffer[1]);
    outSampleB.set(sampleBuffer[2]);
    uni.sampleMode.setValue(0);
}

function clearSample()
{
    op.setUiError("sampleFloat", null);
    if (outSampleR.get() !== 0) outSampleR.set(0);
    if (outSampleG.get() !== 0) outSampleG.set(0);
    if (outSampleB.get() !== 0) outSampleB.set(0);
}

inRender.onTriggered = () =>
{
    if (!prepareField())
    {
        outTex.setRef(CGL.Texture.getEmptyTexture(cgl));
        outNext.trigger();
        return;
    }

    ensureFramebuffer();

    uni.range.setValue([inXMin.get(), inXMax.get(), inYMin.get(), inYMax.get()]);
    uni.z.setValue(inZ.get());
    uni.flipY.setValue(inFlipY.get() ? 1 : 0);
    uni.size.setValue([fbWidth, fbHeight]);
    uni.gapAtEdge.setValue(inGapAtEdge.get() ? 1 : 0);
    uni.grid.setValue([Math.max(1, Math.round(inGridX.get())), Math.max(1, Math.round(inGridY.get()))]);
    uni.arrowSize.setValue(Math.max(0, Math.min(5, inArrowSize.get())));
    uni.scale.setValue(inScale.get() ? 1 : 0);
    uni.maxStrength.setValue(inMaxStrength.get());
    uni.colour.setValue(inColour.get() ? 1 : 0);
    uni.head.setValue(inHead.get() ? 1 : 0);
    uni.transparent.setValue(inTransparent.get() ? 1 : 0);
    uni.sampleMode.setValue(0);
    const sampling = !!inSample.get();
    uni.sampleOn.setValue(sampling ? 1 : 0);
    uni.sampleUV.setValue([inSampleU.get(), inSampleV.get()]);

    applyFieldUniforms();

    if (sampling) drawSample();
    else clearSample();

    cgl.tempData.renderOffscreen = true;
    cgl.pushBlend(false);
    fb.renderStart();

    cgl.pushShader(shader);
    bindFieldTextures();
    mesh.render(shader);
    cgl.popShader();

    fb.renderEnd();
    cgl.popBlend();
    cgl.tempData.renderOffscreen = false;

    outTex.setRef(fb.getTextureColorNum(0));
    outNext.trigger();
};

op.onDelete = () =>
{
    if (fb) fb.dispose();
    if (sampleFb) sampleFb.dispose();
    if (sampleReadFbo && cgl.gl) cgl.gl.deleteFramebuffer(sampleReadFbo);
    disposeShader();
};

updateUi();
