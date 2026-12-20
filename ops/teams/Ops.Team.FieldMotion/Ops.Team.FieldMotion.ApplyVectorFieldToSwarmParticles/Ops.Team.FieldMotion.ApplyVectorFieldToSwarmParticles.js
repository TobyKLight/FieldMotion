// FieldMotion ApplyVectorFieldToSwarmParticles Release 2
// ApplyVectorFieldToSwarmParticles: a SwarmMotion particle MODIFIER that applies a FieldMotion
// vector field to the particles. Put it in the particle chain after the emitters, like the
// other forces, and connect a field to "Field".
//
//   vec2 field          x and y push the particle, z is 0
//   vec3 / vec4 field   x, y and z push the particle (a vec4's w is ignored)
//
// A scalar field cannot push anything, connect it to FieldGradient or FieldCurl2D first.
// The field is read at the particle's position. A 2D field only looks at x and y.
// The field also sees the particle's velocity, age (0 to 1), id and the time, so one field
// can behave differently for every particle.
//
// Mode: how the vector acts on the particle
//   Force      the vector is an acceleration:  vel += field * Strength * dt.
//              Particles have inertia, they speed up and swing past. Add drag (the
//              SwarmMotion AirResistance op) or Max Speed, or they gain energy forever.
//   Velocity   the vector is the velocity:     vel = field * Strength.
//              Particles follow the field exactly, no inertia. Use a divergence free field
//              (FieldCurl2D of noise) and they stay evenly spread, like smoke.
//   Steer      velocity eases towards the vector:  vel = mix(vel, field * Strength, k)
//              with k = 1 - exp(-Responsiveness * dt). High responsiveness acts like Velocity,
//              low acts like Force with drag. A good default to play with.
//
//   Blend             0 to 1, overall weight of the effect
//   Midpoint Sample   Velocity and Steer read the field half a step ahead, which follows curved
//                     flow more closely. Costs a second field read per particle.
//   Max Speed         limits the particle speed after the field is applied, 0 = no limit
//   Amount X, Y, Z   scale the vector per axis (0 on Z keeps particles in a plane)
//   Zone Filter, Age Filter   the same ports as the SwarmMotion modifiers
//
// How it works with SwarmMotion: one fullscreen pass over the velocity texture, the same pattern
// as SwarmMotion's PerlinForce. Only vel.xyz changes. The simulation moves the particles
// afterwards. The SwarmMotion calls (cgl.frameStore.particleSim and the mod* fields) are not a
// documented API, they are all in inRender.onTriggered and getShader so a change is easy to follow.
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

// ---- ports -------------------------------------------------------------------------

const MODES = ["Force", "Velocity", "Steer"];

const inRender = op.inTrigger("Render");
const inField = op.inObject("Field", null, "field");

const inMode = op.inSwitch("Mode", MODES, "Steer");
const inStrength = op.inFloat("Strength", 1);
const inBlend = op.inFloatSlider("Blend", 1);
const inResponse = op.inFloat("Responsiveness", 5);
const inMidpoint = op.inBool("Midpoint Sample", false);
const inMaxSpeed = op.inFloat("Max Speed", 0);

const inAmountX = op.inFloat("Amount X", 1);
const inAmountY = op.inFloat("Amount Y", 1);
const inAmountZ = op.inFloat("Amount Z", 1);

const inUseZone = op.inBool("Use Zone Filter", false);
const inRange = op.inFloat("Range", 0);
const inFalloff = op.inFloatSlider("Falloff", 0.5);
const inPosX = op.inFloat("Position X", 0);
const inPosY = op.inFloat("Position Y", 0);
const inPosZ = op.inFloat("Position Z", 0);

const inUseAge = op.inBool("Use Age Filter", false);
const inAgeMin = op.inFloatSlider("Min Age", 0.0);
const inAgeMax = op.inFloatSlider("Max Age", 1.0);

const outNext = op.outTrigger("Next");

op.setPortGroup("Apply", [inMode, inStrength, inBlend, inResponse, inMidpoint, inMaxSpeed]);
op.setPortGroup("Amount", [inAmountX, inAmountY, inAmountZ]);
op.setPortGroup("Zone Filter", [inUseZone, inRange, inFalloff]);
op.setPortGroup("Position", [inPosX, inPosY, inPosZ]);
op.setPortGroup("Age Filter", [inUseAge, inAgeMin, inAgeMax]);
op.toWorkPortsNeedToBeLinked(inRender);

inBlend.setUiAttribs({ "min": 0, "max": 1 });
// no min on Max Speed: in the cables editor a number port with a min but no max turns to NaN when it is dragged. The getter clamps instead.
inFalloff.setUiAttribs({ "min": 0, "max": 1 });
inAgeMin.setUiAttribs({ "min": 0, "max": 1 });
inAgeMax.setUiAttribs({ "min": 0, "max": 1 });

// ---- shader source -----------------------------------------------------------------

// GLSL expression that gives the root field's value as a vec3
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
        .replace("FM_FIELD_TO_VEC3", function () { return toVec3Expr(compiled); });
}

// ---- state -------------------------------------------------------------------------

let compiled = null;
let fieldDirty = true;
let fragSource = "";
let shader = null;
let uni = null;
let fieldUniforms = [];
let uniformObjects = {};
// A texture in the field (sampler2D, compiled type "t") needs a texture unit. The units after the
// ones this op uses itself are handed out in order when the shader is built.
const FIRST_FIELD_UNIT = 3;
let textureUnit = FIRST_FIELD_UNIT;
let fieldTextures = {};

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

    shader = new CGL.Shader(cgl, "applyvectorfieldtoswarmparticles");
    shader.setSource(shader.getDefaultVertexShader(), fragSource);

    new CGL.Uniform(shader, "t", "tex", 0);
    new CGL.Uniform(shader, "t", "texPos", 1);
    new CGL.Uniform(shader, "t", "texTiming", 2);

    uni = {
        "time": new CGL.Uniform(shader, "f", "time", 0),
        "deltaTime": new CGL.Uniform(shader, "f", "deltaTime", 0.016),
        "texSize": new CGL.Uniform(shader, "f", "fmTexSize", 1),
        "mode": new CGL.Uniform(shader, "f", "fmMode", 2),
        "strength": new CGL.Uniform(shader, "f", "fmStrength", 1),
        "blend": new CGL.Uniform(shader, "f", "fmBlend", 1),
        "response": new CGL.Uniform(shader, "f", "fmResponse", 5),
        "midpoint": new CGL.Uniform(shader, "f", "fmMidpoint", 0),
        "maxSpeed": new CGL.Uniform(shader, "f", "fmMaxSpeed", 0),
        "axis": new CGL.Uniform(shader, "3f", "fmAxis", 1, 1, 1),
        "zonePos": new CGL.Uniform(shader, "3f", "zonePos", 0, 0, 0),
        "useZone": new CGL.Uniform(shader, "f", "useZone", 0),
        "useAge": new CGL.Uniform(shader, "f", "useAge", 0),
        "range": new CGL.Uniform(shader, "f", "range", 0),
        "falloff": new CGL.Uniform(shader, "f", "falloff", 0.5),
        "ageMin": new CGL.Uniform(shader, "f", "ageMin", 0),
        "ageMax": new CGL.Uniform(shader, "f", "ageMax", 1)
    };

    for (let i = 0; i < compiled.uniforms.length; i++)
    {
        const u = compiled.uniforms[i];
        uniformObjects[u.name] = makeUniform(shader, u.type, u.name, u.count);
    }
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
        op.setUiError("field", "Connect a vector field.", 1);
        updateUi();
        return false;
    }

    const problem = FieldCore.isField(field) ? FieldCore.check(field, { "ret": ["vec2", "vec3", "vec4"], "dim": [2, 3] }) : "needs a field, the connected object is not one";
    if (problem)
    {
        op.setUiError("field", "ApplyVectorFieldToSwarmParticles " + problem + (field.ret === "float" ? " (FieldGradient or FieldCurl2D make a vector field from a scalar one)" : ""), 2);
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
        updateUi();
        return false;
    }

    op.setUiError("field", null);

    if (typeof attachments.applyvectorfieldtoswarmparticles_frag !== "string")
    {
        op.setUiError("attachments", "Missing attachment: applyvectorfieldtoswarmparticles.frag. Add it to this op and reload the patch.", 2);
        compiled = null;
        return false;
    }
    op.setUiError("attachments", null);

    const source = buildFragmentSource(attachments.applyvectorfieldtoswarmparticles_frag, compiled);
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

function getValidTex(candidate)
{
    if (candidate && candidate.tex) return candidate;
    return CGL.Texture.getEmptyTexture(cgl);
}

function updateUi()
{
    if (!CABLES.UI) return;

    const mode = inMode.get();
    inResponse.setUiAttribs({ "greyout": mode !== "Steer" });
    inMidpoint.setUiAttribs({ "greyout": mode === "Force" });

    const useZone = !!inUseZone.get();
    const useAge = !!inUseAge.get();
    inRange.setUiAttribs({ "greyout": !useZone });
    inFalloff.setUiAttribs({ "greyout": !useZone });
    inPosX.setUiAttribs({ "greyout": !useZone });
    inPosY.setUiAttribs({ "greyout": !useZone });
    inPosZ.setUiAttribs({ "greyout": !useZone });
    inAgeMin.setUiAttribs({ "greyout": !useAge });
    inAgeMax.setUiAttribs({ "greyout": !useAge });

    op.setUiAttrib({ "extendTitle": "" });
}

inField.onChange = () => { fieldDirty = true; };
inMode.onChange = updateUi;
inUseZone.onChange = updateUi;
inUseAge.onChange = updateUi;

// ---- the particle pass -------------------------------------------------------------

inRender.onTriggered = () =>
{
    const fs = cgl.frameStore.particleSim;

    if (!fs || !fs.beginModify)
    {
        op.setUiError("noParticlesim", "ApplyVectorFieldToSwarmParticles must be connected to the ParticleSimulation particle chain.", 2);
        outNext.trigger();
        return;
    }
    op.setUiError("noParticlesim", null);

    if (!fs.beginModify())
    {
        op.setUiError("chainOrder", "Modifiers must come after emitters and before drawing ops in the particle chain.", 2);
        outNext.trigger();
        return;
    }
    op.setUiError("chainOrder", null);

    const useZone = !!inUseZone.get();
    const useAge = !!inUseAge.get();
    const zoneRange = useZone ? Math.max(0, inRange.get()) : 0;
    const zoneFalloff = useZone ? Math.max(0, Math.min(1, inFalloff.get())) : 0;
    const ageMin = useAge ? Math.max(0, Math.min(1, inAgeMin.get())) : 0;
    const ageMax = useAge ? Math.max(0, Math.min(1, inAgeMax.get())) : 1;
    const ageLo = useAge ? Math.min(ageMin, ageMax) : 0;
    const ageHi = useAge ? Math.max(ageMin, ageMax) : 1;

    if (useZone && fs.modGizmos && zoneRange > 0)
    {
        fs.modGizmos.push({
            "op": op,
            "posX": inPosX,
            "posY": inPosY,
            "posZ": inPosZ,
            "pos": [inPosX.get(), inPosY.get(), inPosZ.get()],
            "inner": zoneRange * (1.0 - zoneFalloff),
            "outer": zoneRange
        });
    }

    const fx = cgl.currentTextureEffect;

    if (!fx || !prepareField())
    {
        outNext.trigger();
        return;
    }

    const modeIndex = Math.max(0, MODES.indexOf(inMode.get()));

    uni.time.setValue(fs.modTime || 0);
    uni.deltaTime.setValue(Math.max(0.00001, fs.modDeltaTime || 0.016));
    uni.texSize.setValue(Math.max(1, fs.modTexSize || 1));
    uni.mode.setValue(modeIndex);
    uni.strength.setValue(inStrength.get());
    uni.blend.setValue(Math.max(0, Math.min(1, inBlend.get())));
    uni.response.setValue(Math.max(0, inResponse.get()));
    uni.midpoint.setValue(inMidpoint.get() ? 1 : 0);
    uni.maxSpeed.setValue(Math.max(0, inMaxSpeed.get()));
    uni.axis.setValue([inAmountX.get(), inAmountY.get(), inAmountZ.get()]);
    uni.zonePos.setValue([inPosX.get(), inPosY.get(), inPosZ.get()]);
    uni.useZone.setValue(useZone ? 1 : 0);
    uni.useAge.setValue(useAge ? 1 : 0);
    uni.range.setValue(zoneRange);
    uni.falloff.setValue(zoneFalloff);
    uni.ageMin.setValue(ageLo);
    uni.ageMax.setValue(ageHi);

    applyFieldUniforms();

    const sourceTex = fx.getCurrentSourceTexture();
    const posTex = getValidTex(fs.modPosTex);
    const timingTex = getValidTex(fs.modTimingTex);

    if (!sourceTex || !sourceTex.tex || !posTex.tex || !timingTex.tex)
    {
        outNext.trigger();
        return;
    }

    cgl.pushShader(shader);
    fx.bind();
    cgl.setTexture(0, sourceTex.tex);
    cgl.setTexture(1, posTex.tex);
    cgl.setTexture(2, timingTex.tex);
    bindFieldTextures();
    fx.finish();
    cgl.popShader();

    fs.modPassCount = (fs.modPassCount || 0) + 1;

    outNext.trigger();
};

op.onDelete = () =>
{
    disposeShader();
};

updateUi();
