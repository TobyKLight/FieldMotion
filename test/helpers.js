// Test helpers: load lib/fieldcore.js and cables ops into a Node vm with a stubbed `op`,
// so op logic can be tested without cables.gl.

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");
const opsDir = path.join(root, "ops", "teams", "Ops.Team.FieldMotion");
// ops that extend SwarmMotion itself live in their own team namespace, next to the FieldMotion one
const EXT_OPS = [];
// { team: "FieldMotion", dir: ".../Ops.Team.FieldMotion.FieldJoin", file: ".../Ops.Team.FieldMotion.FieldJoin" } for an op name
function opLocation(opName)
{
    const team = EXT_OPS.indexOf(opName) >= 0 ? "SwarmMotionExt" : "FieldMotion";
    const full = "Ops.Team." + team + "." + opName;
    const dir = path.join(root, "ops", "teams", "Ops.Team." + team, full);
    return { team, full, dir, base: path.join(dir, full) };
}

function loadCore()
{
    const src = fs.readFileSync(path.join(root, "lib", "fieldcore.js"), "utf8");
    return vm.runInNewContext(src + "\n;FieldCore");
}

// att_noise_hash.frag -> noise_hash_frag, the way cables names attachments
function loadAttachments(opName)
{
    const dir = opLocation(opName).dir;
    const out = {};
    for (const f of fs.readdirSync(dir))
    {
        const m = /^att_(.*)\.(\w+)$/.exec(f);
        if (m) out[m[1] + "_" + m[2]] = fs.readFileSync(path.join(dir, f), "utf8");
    }
    return out;
}

// Just enough of a WebGL context for the sample point read back. `pixel` is what readPixels returns.
function makeGlStub()
{
    const gl = {
        "FRAMEBUFFER": 1, "FRAMEBUFFER_BINDING": 2, "COLOR_ATTACHMENT0": 3, "TEXTURE_2D": 4, "FRAMEBUFFER_COMPLETE": 5, "RGBA": 6, "FLOAT": 7,
        "extensions": { "EXT_color_buffer_float": {} },
        "pixel": [0, 0, 0, 1],
        "calls": [],
        "bound": 99,
        "COLOR_BUFFER_BIT": 16384, "DEPTH_BUFFER_BIT": 256,
        "viewport": function (x, y, w, h) { this.calls.push("viewport:" + [x, y, w, h].join(",")); },
        "clearColor": function () {},
        "clear": function () { this.calls.push("clear"); },
        "getExtension": function (n) { return this.extensions[n] || null; },
        "getParameter": function () { return this.bound; },
        "createFramebuffer": function () { this.calls.push("createFramebuffer"); return { "fbo": true }; },
        "deleteFramebuffer": function () { this.calls.push("deleteFramebuffer"); },
        "bindFramebuffer": function (t, f) { this.calls.push("bind"); this.bound = f; },
        "framebufferTexture2D": function (a, b, c, tex) { this.calls.push("attach:" + tex); },
        "checkFramebufferStatus": function () { return 5; },
        "readPixels": function (x, y, w, h, fmt, type, buf) { this.calls.push("readPixels"); for (let i = 0; i < 4; i++) buf[i] = this.pixel[i]; }
    };
    return gl;
}

function makeSharedPatch()
{
    return { "cgl": { "gl": makeGlStub(), "tempData": {}, "pushBlend": function () {}, "popBlend": function () {}, "pushShader": function () {}, "popShader": function () {}, "setTexture": function (unit, tex) { this.textures = this.textures || {}; this.textures[unit] = tex; }, "frameStore": {}, "canvas": { "width": 1024, "height": 768 }, "resetViewPort": function () { this.viewportResets = (this.viewportResets || 0) + 1; } } };
}

function makePort(name, value, kind)
{
    const port = {
        "name": name,
        "kind": kind,
        "value": value,
        "uiAttribs": {},
        "onChange": null,
        "onTriggered": null,
        "triggered": 0,
        "get": function () { return this.value; },
        "set": function (v) { this.value = v; if (this.onChange) this.onChange(); },
        "setRef": function (v) { this.value = v; },
        "setUiAttribs": function (a) { Object.assign(this.uiAttribs, a); },
        "trigger": function () { this.triggered++; },
        // test helper: change a value the way the editor would
        "ui": function (v) { this.value = v; if (this.onChange) this.onChange(); }
    };
    return port;
}

// Load an op. `extra` is merged into the vm globals (for CGL stubs and so on).
function loadOp(opName, extra)
{
    const file = opLocation(opName).base + ".js";
    const src = fs.readFileSync(file, "utf8");

    const ports = {};
    const errors = {};
    // ops in one patch share the patch object, so their field ids do not clash. A test can pass
    // extra.sharedPatch (see makeSharedPatch) to put several ops in one patch.
    const patch = (extra && extra.sharedPatch) || makeSharedPatch();
    const gl = patch.cgl.gl;

    const reg = (kind) => (name, value, extraArg) =>
    {
        const p = makePort(name, value === undefined ? null : value, kind);
        if (kind === "inSwitch") { p.values = value; p.value = extraArg; }
        ports[name] = p;
        return p;
    };

    const op = {
        "patch": patch,
        "inFloat": reg("inFloat"),
        "inInt": reg("inInt"),
        "inBool": reg("inBool"),
        "inFloatSlider": reg("inFloatSlider"),
        "inSwitch": reg("inSwitch"),
        "inArray": reg("inArray"),
        "inObject": reg("inObject"),
        "inTrigger": reg("inTrigger"),
        "inTriggerButton": reg("inTriggerButton"),
        "inTexture": reg("inTexture"),
        "outObject": reg("outObject"),
        "outString": reg("outString"),
        "outNumber": reg("outNumber"),
        "outBool": reg("outBool"),
        "outTrigger": reg("outTrigger"),
        "outTexture": reg("outTexture"),
        "toWorkPortsNeedToBeLinked": function () {},
        "setPortGroup": function (name, list) { list.forEach((p) => { p.group = name; }); },
        "setUiAttrib": function (a) { op.uiAttrib = Object.assign(op.uiAttrib || {}, a); },
        "setUiError": function (id, text, level) { if (text) errors[id] = { text, level }; else delete errors[id]; },
        "onDelete": null
    };

    // a clock the test can move, and 2D canvases that record what is drawn on them (for the viz op)
    const clock = { "t": 1000 };
    const canvases = [];
    const ctx = Object.assign({
        "op": op,
        "attachments": loadAttachments(opName),
        "CABLES": { "UI": true, "Timer": class { play() {} update() {} get() { return 1.5; } } },
        "performance": { "now": () => clock.t },
        "document": { "createElement": () => { const c = { "width": 0, "height": 0, "draws": [], "fills": [] }; c.getContext = () => ({ "imageSmoothingEnabled": true, "fillStyle": "", "drawImage": (...a) => c.draws.push(a), "fillRect": (...a) => c.fills.push(a) }); canvases.push(c); return c; } }
    }, extra || {});

    vm.runInNewContext(src, ctx, { "filename": file });
    return { op, ports, errors, ctx, gl, clock, canvases };
}

// A stand-in for the parts of cables CGL that the renderer ops use. It records what the op
// asks for: shader sources, uniform values, framebuffer sizes and draw calls.
function makeCglStub()
{
    const log = { "shaders": [], "uniforms": [], "framebuffers": [], "draws": 0, "modes": [], "copyTextures": [], "modifiers": [], "meshes": [], "meshDraws": [], "disposedShaders": 0, "disposedFramebuffers": 0 };

    class Shader
    {
        constructor(cgl, name) { this.name = name; this.uniforms = {}; log.shaders.push(this); }
        setSource(vert, frag) { this.vert = vert; this.frag = frag; }
        dispose() { log.disposedShaders++; }
        getDefaultVertexShader() { return "IN vec3 vPosition;\nIN vec2 attrTexCoord;\nOUT vec2 texCoord;\nvoid main()\n{\n    texCoord = attrTexCoord;\n    gl_Position = vec4(vPosition, 1.0);\n}\n"; }
    }

    class Uniform
    {
        constructor(shader, type, name, ...values)
        {
            this.type = type; this.name = name; this.shader = shader;
            this.value = values.length === 1 ? values[0] : values;
            shader.uniforms[name] = this;
            log.uniforms.push(this);
        }
        setValue(v) { this.value = Array.isArray(v) ? v.slice() : v; }
        set(v) { this.setValue(v); }
    }

    class Framebuffer2
    {
        constructor(cgl, w, h, options) { this.w = w; this.h = h; this.options = options; this.texture = { "fb": this, "tex": "gltex" + log.framebuffers.length }; log.framebuffers.push(this); }
        renderStart() {}
        renderEnd() {}
        getTextureColorNum() { return this.texture; }
        dispose() { log.disposedFramebuffers++; }
    }

    // the parts of cables CGL that SwarmMotion style trail ops use: ping pong copy textures and a shader modifier
    class CopyTexture
    {
        constructor(cgl, name, options)
        {
            this.name = name; this.options = options; this.copies = [];
            this.bgShader = { "uniforms": {}, "defines": {}, "pushed": [], "toggleDefine": function (n, on) { this.defines[n] = !!on; }, "pushTexture": function (u, t) { this.pushed.push([u.name, u.value, t]); }, "popTextures": function () {} };
            this.fb = { "getTextureColorNum": (i) => ({ "tex": name + ":" + i }), "getTextureColor": () => ({ "tex": name + ":0" }) };
            log.copyTextures.push(this);
        }
        setSize(w, h) { this.w = w; this.h = h; }
        copy(...textures) { this.copies.push(textures); return this.fb.getTextureColor(); }
        dispose() {}
    }
    class ShaderModifier
    {
        constructor() { this.modules = []; this.uniforms = {}; this.values = {}; this.pushed = {}; this.defines = {}; this.binds = 0; log.modifiers.push(this); }
        addModule(m) { this.modules.push(m); }
        addUniformVert(t, n, v) { this.uniforms[n] = { "stage": "vert", "type": t, "value": v }; }
        addUniformFrag(t, n, v) { this.uniforms[n] = { "stage": "frag", "type": t, "value": v }; }
        toggleDefine(n, on) { this.defines[n] = !!on; }
        bind() { this.binds++; }
        unbind() {}
        pushTexture(n, t) { this.pushed[n] = t; }
        setUniformValue(n, v) { this.values[n] = v; }
    }
    class Mesh { constructor() { log.meshes.push(this); } setGeom() {} dispose() {} render(shader) { log.meshDraws.push(shader); } }
    class Geometry { setPointVertices() {} setTexCoords() {} }
    class Texture { constructor() {} initFromData() {} }

    const emptyTexture = { "empty": true };
    const CGL = {
        "Shader": Shader,
        "Uniform": Uniform,
        "Framebuffer2": Framebuffer2,
        "CopyTexture": CopyTexture,
        "ShaderModifier": ShaderModifier,
        "Mesh": Mesh,
        "Geometry": Geometry,
        "Texture": Object.assign(Texture, { "FILTER_LINEAR": 1, "FILTER_NEAREST": 0, "WRAP_CLAMP_TO_EDGE": 2, "PFORMATSTR_RGBA16F": "RGBA16F", "PFORMATSTR_RGBA32F": "RGBA32F", "getEmptyTexture": () => emptyTexture, "getEmptyTextureFloat": () => emptyTexture }),
        "MESHES": { "getSimpleRect": () => ({ "render": (sh) => { log.draws++; if (sh && sh.uniforms.fmSampleMode) log.modes.push(sh.uniforms.fmSampleMode.value); } }) }
    };
    return { CGL, log, emptyTexture };
}

// Pretends the patch has a SwarmMotion ParticleSimulation running: frameStore.particleSim with the
// modify stage open, and a texture effect that records the pass. Returns what the test needs to look at.
function makeParticleChain(patch, texSize)
{
    const cgl = patch.cgl;
    const chain = { "passes": 0, "binds": 0, "stage": true, "gizmos": [] };
    const fs = {
        "beginModify": function () { return chain.stage; },
        "modTime": 2.5, "modDeltaTime": 0.02, "modTexSize": texSize || 4,
        "modPosTex": { "tex": "posTex" }, "modTimingTex": { "tex": "timingTex" },
        "modGizmos": chain.gizmos, "modPassCount": 0
    };
    cgl.frameStore.particleSim = fs;
    cgl.currentTextureEffect = {
        "getCurrentSourceTexture": function () { return { "tex": "velTex" }; },
        "bind": function () { chain.binds++; },
        "finish": function () { chain.passes++; }
    };
    chain.fs = fs;
    return chain;
}

module.exports = { makeParticleChain, loadCore, loadOp, loadAttachments, makeCglStub, makeSharedPatch, root, opsDir, opLocation };
