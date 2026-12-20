// FieldMotion VizFieldTexture2D Release 1
// VizFieldTexture2D: a field VISUALISER. Like VizTexture, it draws a preview inside the op in
// the patch editor, but for a FIELD: the field is sampled over an X/Y rectangle and shown. The
// field passes straight through, so you can put it in the middle of a chain. Outside the editor
// it does nothing and costs nothing.
//
// Value Range: how a value becomes a brightness
//   0to1 BlackToWhite             0 is black, 1 is white
//   -1to1 BlackToWhite            -1 is black, 0 is grey, 1 is white
//   -1to0to1 WhiteToBlackToWhite  -1 and 1 are white, 0 is black (the size of the value)
//   Custom                        Value Min is black, Value Max is white, in between is grey
//                                 (Value Min bigger than Value Max flips it: white to black)
// Values beyond the range are clamped to black or white. Value Min and Value Max only
// count in Custom, they are greyed out otherwise.
//
// Fields with more than one value are shown as colour, each component mapped the same way:
//   float field   grey
//   vec2 field    red = x, green = y, blue = 0
//   vec3, vec4    red = x, green = y, blue = z (w is ignored)
//
// A NaN or infinite value is magenta.
//
// A 3D field is shown as one slice, picked by Z. Flip Y shows the field upside down.
// By default +y is up in the picture, which is the same as FieldToTexture2D with Flip Y off.
//
// Show Values: puts a crosshair at X, Y (0 to 1 of the picture, from the top left, like
// VizTexture) and writes the real field value there (not the mapped colour) into the op's
// comment. It needs float render targets (EXT_color_buffer_float) and waits for the GPU once
// per frame, so switch it off when you do not need it.
//
// Uses the same trick as VizTexture: draw on the main canvas, copy it into the preview. The
// editor calls op.renderVizLayer and op.onAnimFramePre, which are not a public API.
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

const cgl = op.patch.cgl;

const RANGES = ["0to1 BlackToWhite", "-1to1 BlackToWhite", "-1to0to1 WhiteToBlackToWhite", "Custom"];

const inField = op.inObject("Field", null, "field");
const inRange = op.inSwitch("Value Range", RANGES, "-1to1 BlackToWhite");
const inValMin = op.inFloat("Value Min", 0);
const inValMax = op.inFloat("Value Max", 1);

const inXMin = op.inFloat("X Min", -1);
const inXMax = op.inFloat("X Max", 1);
const inYMin = op.inFloat("Y Min", -1);
const inYMax = op.inFloat("Y Max", 1);
const inZ = op.inFloat("Z", 0);
const inFlipY = op.inBool("Flip Y", false);

const inWidth = op.inInt("Width", 256);
const inHeight = op.inInt("Height", 256);

const inShowValues = op.inBool("Show Values", false);
const inX = op.inFloatSlider("X", 0.5);
const inY = op.inFloatSlider("Y", 0.5);

const outField = op.outObject("Field Out", null, "field");
const outInfo = op.outString("Info");

op.setUiAttrib({ "height": 150, "resizable": true });
op.setPortGroup("Custom Range", [inValMin, inValMax]);
op.setPortGroup("X Range", [inXMin, inXMax]);
op.setPortGroup("Y Range", [inYMin, inYMax]);
op.setPortGroup("Preview Size", [inWidth, inHeight]);
op.setPortGroup("Show Values", [inShowValues, inX, inY]);

inWidth.setUiAttribs({ "min": 1, "max": 4096 });
inHeight.setUiAttribs({ "min": 1, "max": 4096 });

// ---- shader source -----------------------------------------------------------------

// GLSL expression that gives the root field's value as a vec3 (a float is spread over all three)
function toVec3Expr(compiled)
{
    const call = compiled.rootName + "(c)";
    if (compiled.ret === "float") return "vec3(" + call + ")";
    if (compiled.ret === "vec2") return "vec3(" + call + ", 0.0)";
    if (compiled.ret === "vec3") return call;
    return call + ".xyz";
}

// Replacer functions, not strings: the field code must not be scanned for "$&" patterns.
function buildFragmentSource(template, compiled)
{
    const components = Math.min(3, FieldCore.RET_SIZE[compiled.ret]);
    return template
        .replace("FM_FIELD_CODE", function () { return compiled.code; })
        .replace("FM_FIELD_TO_VEC3", function () { return toVec3Expr(compiled); })
        .replace("FM_FIELD_COMPONENTS", function () { return String(components); });
}

// ---- state -------------------------------------------------------------------------

let compiled = null;
let fieldDirty = true;
let fragSource = "";
let shader = null;
let uni = null;
let mesh = null;
let fieldUniforms = [];
let uniformObjects = {};
// A texture in the field (sampler2D, compiled type "t") needs a texture unit. The units after the
// ones this op uses itself are handed out in order when the shader is built.
const FIRST_FIELD_UNIT = 0;
let textureUnit = FIRST_FIELD_UNIT;
let fieldTextures = {};

let sampleFb = null;
let sampleReadFbo = null;
const sampleBuffer = new Float32Array(4);

let layer = null;
let canvas = null;
let ctx = null;
let lastTime = 0;
let colorString = "";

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

    shader = new CGL.Shader(cgl, "vizfieldtexture2d");
    shader.setSource(attachments.vizfieldtexture2d_vert, fragSource);

    uni = {
        "range": new CGL.Uniform(shader, "4f", "fmRange", -1, 1, -1, 1),
        "z": new CGL.Uniform(shader, "f", "fmZ", 0),
        "flipY": new CGL.Uniform(shader, "f", "fmFlipY", 0),
        "valueRange": new CGL.Uniform(shader, "f", "fmValueRange", 1),
        "custom": new CGL.Uniform(shader, "2f", "fmCustom", 0, 1),
        "sampleUV": new CGL.Uniform(shader, "2f", "fmSampleUV", 0.5, 0.5),
        "sampleMode": new CGL.Uniform(shader, "f", "fmSampleMode", 0)
    };

    for (let i = 0; i < compiled.uniforms.length; i++)
    {
        const u = compiled.uniforms[i];
        uniformObjects[u.name] = makeUniform(shader, u.type, u.name, u.count);
    }

    if (!mesh) mesh = CGL.MESHES.getSimpleRect(cgl, "vizfieldtexture2d_rect");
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

    if (!field)
    {
        op.setUiError("field", "Connect a field.", 1);
        return false;
    }
    if (!FieldCore.isField(field))
    {
        op.setUiError("field", "VizFieldTexture2D needs a field, the connected object is not one", 2);
        return false;
    }

    try
    {
        compiled = FieldCore.compile(field, { "uniformKeyword": "UNI" });
    }
    catch (e)
    {
        op.setUiError("field", "Could not compile the field: " + e.message, 2);
        return false;
    }
    op.setUiError("field", null);

    if (typeof attachments.vizfieldtexture2d_frag !== "string" || typeof attachments.vizfieldtexture2d_vert !== "string")
    {
        op.setUiError("attachments", "Missing attachment(s): vizfieldtexture2d.frag and vizfieldtexture2d.vert. Add them to this op and reload the patch.", 2);
        compiled = null;
        return false;
    }
    op.setUiError("attachments", null);

    const source = buildFragmentSource(attachments.vizfieldtexture2d_frag, compiled);
    if (source !== fragSource || !shader)
    {
        fragSource = source;
        buildShader();
    }

    fieldUniforms = [];
    for (let i = 0; i < compiled.uniforms.length; i++)
    {
        const u = compiled.uniforms[i];
        fieldUniforms.push({ "uniform": uniformObjects[u.name], "get": u.get });
    }

    updateUi();
    return true;
}

function updateUi()
{
    if (!CABLES.UI) return;
    inZ.setUiAttribs({ "greyout": !compiled || compiled.dim !== 3 });
    inValMin.setUiAttribs({ "greyout": inRange.get() !== "Custom" });
    inValMax.setUiAttribs({ "greyout": inRange.get() !== "Custom" });
    inX.setUiAttribs({ "greyout": !inShowValues.get() });
    inY.setUiAttribs({ "greyout": !inShowValues.get() });
    op.setUiAttrib({ "extendTitle": compiled ? FieldCore.typeName(inField.get()) : "" });
}

// the field passes through at once, also when nothing is being drawn
inField.onChange = () =>
{
    fieldDirty = true;
    const f = inField.get();
    outField.setRef(FieldCore.isField(f) ? f : null);
};
inShowValues.onChange = updateUi;
inRange.onChange = updateUi;

// ---- raw value at the sample point -------------------------------------------------
// The shader draws the field once more into a 1x1 float texture at the sample position, with no
// colour mapping. That one pixel is read back.

function readSample(u, v)
{
    const gl = cgl.gl;
    if (!gl.getExtension("EXT_color_buffer_float"))
    {
        op.setUiError("sampleFloat", "Show Values needs float render targets (EXT_color_buffer_float), which this device does not have.", 2);
        return null;
    }
    op.setUiError("sampleFloat", null);

    if (!sampleFb)
        sampleFb = new CGL.Framebuffer2(cgl, 1, 1, { "name": "vizfieldtexture2d_sample", "numRenderBuffers": 1, "filter": CGL.Texture.FILTER_NEAREST, "wrap": CGL.Texture.WRAP_CLAMP_TO_EDGE, "pixelFormat": CGL.Texture.PFORMATSTR_RGBA32F });
    if (!sampleReadFbo) sampleReadFbo = gl.createFramebuffer();

    uni.sampleMode.setValue(1);
    uni.sampleUV.setValue([u, v]);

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

    const previous = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    gl.bindFramebuffer(gl.FRAMEBUFFER, sampleReadFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sampleFb.getTextureColorNum(0).tex, 0);
    let ok = false;
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE)
    {
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, sampleBuffer);
        ok = true;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, previous);

    uni.sampleMode.setValue(0);
    return ok ? sampleBuffer : null;
}

// ---- drawing -----------------------------------------------------------------------

function round(v)
{
    return Math.round(v * 1000) / 1000;
}

function valueText(raw)
{
    const size = Math.min(3, FieldCore.RET_SIZE[compiled.ret]);
    const names = ["x", "y", "z"];
    const parts = [];
    for (let i = 0; i < size; i++) parts.push((size > 1 ? names[i] + " " : "") + round(raw[i]));
    return parts.join(", ");
}

// Draws the field into a w x h area of the main canvas, copies it into the preview canvas.
function drawPreview()
{
    const gl = cgl.gl;
    const maxW = cgl.canvas ? cgl.canvas.width : 0;
    const maxH = cgl.canvas ? cgl.canvas.height : 0;
    if (!(maxW > 0 && maxH > 0)) return;

    let w = Math.max(1, Math.min(4096, Math.round(inWidth.get())));
    let h = Math.max(1, Math.min(4096, Math.round(inHeight.get())));
    const shrink = Math.min(1, maxW / w, maxH / h);
    w = Math.max(1, Math.floor(w * shrink));
    h = Math.max(1, Math.floor(h * shrink));

    const rangeIndex = Math.max(0, RANGES.indexOf(inRange.get()));
    uni.range.setValue([inXMin.get(), inXMax.get(), inYMin.get(), inYMax.get()]);
    uni.z.setValue(inZ.get());
    uni.flipY.setValue(inFlipY.get() ? 1 : 0);
    uni.valueRange.setValue(rangeIndex);
    uni.custom.setValue([inValMin.get(), inValMax.get()]);
    uni.sampleMode.setValue(0);

    applyFieldUniforms();

    // the sample point first: it uses its own framebuffer, so it cannot disturb the main canvas
    const px = inX.get();
    const py = inY.get();
    let info = "";
    if (inShowValues.get())
    {
        // the preview x runs left to right and y runs top to bottom, the field image has v up
        const raw = readSample(px, 1 - py);
        if (raw) info = "(" + round(px) + ", " + round(py) + ") " + valueText(raw);
    }
    else op.setUiError("sampleFloat", null);

    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    cgl.pushBlend(false);
    cgl.pushShader(shader);
    bindFieldTextures();
    mesh.render(shader);
    cgl.popShader();
    cgl.popBlend();

    if (!ctx)
    {
        canvas = document.createElement("canvas");
        ctx = canvas.getContext("2d");
    }
    canvas.width = w;
    canvas.height = h;
    ctx.imageSmoothingEnabled = false;
    // the GL canvas has its origin at the bottom left, the 2D canvas at the top left
    ctx.drawImage(cgl.canvas, 0, maxH - h, w, h, 0, 0, w, h);

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    cgl.resetViewPort();

    if (inShowValues.get())
    {
        const x = Math.round(w * px);
        const y = Math.round(h * py);
        for (let ii = 0; ii < 2; ii++)
        {
            ctx.fillStyle = ii === 0 ? "#000" : "#fff";
            ctx.fillRect(x - 1 + ii, y - 10 + ii, 1, 20);
            ctx.fillRect(x - 10 + ii, y - 1 + ii, 20, 1);
        }
    }

    colorString = info;
    outInfo.set(info);
    op.setUiAttrib({ "comment": info });
}

function drawContained(c2d, img, maxWidth, maxHeight, offsetX, offsetY)
{
    const imgRatio = img.width / img.height;
    const maxRatio = maxWidth / maxHeight;
    let drawWidth = maxWidth;
    let drawHeight = maxHeight;
    if (imgRatio > maxRatio) drawHeight = maxWidth / imgRatio;
    else drawWidth = maxHeight * imgRatio;

    const x = offsetX + (maxWidth - drawWidth) / 2;
    const y = offsetY + (maxHeight - drawHeight) / 2;
    c2d.drawImage(img, x, y, drawWidth, drawHeight);
}

// called by the editor to draw the op's preview area
op.renderVizLayer = (c2d, vizLayer) =>
{
    if (!vizLayer) return;
    layer = vizLayer;
    c2d.imageSmoothingEnabled = false;

    if (canvas && canvas.width > 0)
        drawContained(c2d, canvas, layer.width, layer.height, layer.x, layer.y);
    else
    {
        c2d.fillStyle = "#444";
        c2d.fillRect(layer.x, layer.y, layer.width, layer.height);
    }
};

// called by the editor every frame before the patch renders, only while the editor is open
if (CABLES.UI)
    op.onAnimFramePre = () =>
    {
        if (performance.now() - lastTime < 30) return;
        lastTime = performance.now();

        if (!layer) return;
        if (!prepareField()) return;

        drawPreview();
    };

op.onDelete = () =>
{
    if (sampleFb) sampleFb.dispose();
    if (sampleReadFbo && cgl.gl) cgl.gl.deleteFramebuffer(sampleReadFbo);
    disposeShader();
};

updateUi();
