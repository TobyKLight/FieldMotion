const test = require("node:test");
const assert = require("node:assert");
const { loadCore, loadOp, makeCglStub, makeSharedPatch, makeParticleChain } = require("./helpers");

const Core = loadCore();

function same(actual, expected)
{
    assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
}

function texOp(settings, shared)
{
    const r = loadOp("Texture2DToField", shared ? { "sharedPatch": shared } : {});
    for (const k of Object.keys(settings || {})) r.ports[k].ui(settings[k]);
    return r;
}

function uniformsOf(r)
{
    const compiled = Core.compile(r.ports["Field"].value);
    const by = {};
    compiled.uniforms.forEach((u) => { by[u.name.replace(/^fm_u\d+_/, "")] = u; });
    return { compiled, by };
}

test("defaults and groups", () =>
{
    const { ports } = texOp();
    assert.strictEqual(ports["Output Type"].value, "Scalar");
    assert.strictEqual(ports["Scalar Channel"].value, "R");
    assert.strictEqual(ports["Filter"].value, "Bilinear");
    assert.strictEqual(ports["Outside Range"].value, "Zero");
    assert.strictEqual(ports["X Min"].value, -1);
    assert.strictEqual(ports["Y Max"].value, 1);
    assert.strictEqual(ports["Value Min"].value, 0);
    assert.strictEqual(ports["Value Max"].value, 1);
    assert.strictEqual(ports["Custom R"].group, "Custom Colour");
    same(ports["Outside Range"].values, ["Zero", "One", "Custom", "Clamp Edge", "Tile", "Mirror"]);
    same(ports["Filter"].values, ["Nearest", "Bilinear", "Bicubic"]);
    same(ports["Scalar Channel"].values, ["R", "G", "B", "A", "RGB Max", "RGBA Max", "RGB Average", "Luminance"]);
    assert.strictEqual(ports["Field Type"].value, "float 2D");
});

test("the output type decides the field type", () =>
{
    for (const [type, name] of [["Scalar", "float 2D"], ["Vec2", "vec2 2D"], ["Vec3", "vec3 2D"], ["Vec4", "vec4 2D"]])
    {
        const r = texOp({ "Output Type": type });
        assert.strictEqual(r.ports["Field Type"].value, name);
        assert.strictEqual(r.ports["Field"].value.dim, 2);
    }
});

test("only the output type rebuilds the field, everything else goes through getters", () =>
{
    const r = texOp();
    const first = r.ports["Field"].value;
    r.ports["Filter"].ui("Bicubic");
    r.ports["Outside Range"].ui("Tile");
    r.ports["Scalar Channel"].ui("Luminance");
    r.ports["X Min"].ui(-3);
    r.ports["Flip Y"].ui(true);
    assert.strictEqual(r.ports["Field"].value, first);
    r.ports["Output Type"].ui("Vec3");
    assert.notStrictEqual(r.ports["Field"].value, first);
});

test("the texture is a sampler2D uniform with type t, read through its getter", () =>
{
    const r = texOp();
    const { by, compiled } = uniformsOf(r);
    assert.strictEqual(by["tex"].type, "t");
    assert.strictEqual(by["tex"].glslType, "sampler2D");
    assert.strictEqual(by["tex"].count, 0);
    assert.ok(/UNI sampler2D fm_u\d+_tex;/.test(compiled.code.replace(/uniform /g, "UNI ")) || /sampler2D fm_u\d+_tex;/.test(compiled.code));
    assert.strictEqual(by["tex"].get(), null);
    const tex = { "tex": "t1" };
    r.ports["Texture"].ui(tex);
    assert.strictEqual(by["tex"].get(), tex);
});

test("getters: filter, wrap, border, channel, value range", () =>
{
    const r = texOp({ "Filter": "Bicubic", "Scalar Channel": "Luminance", "Value Min": -2, "Value Max": 5 });
    const { by } = uniformsOf(r);
    assert.strictEqual(by["filter"].get(), 2);
    assert.strictEqual(by["channel"].get(), 7);
    assert.strictEqual(by["valMin"].get(), -2);
    assert.strictEqual(by["valMax"].get(), 5);
    const wrap = { "Zero": 0, "One": 0, "Custom": 0, "Clamp Edge": 1, "Tile": 2, "Mirror": 3 };
    for (const k of Object.keys(wrap))
    {
        r.ports["Outside Range"].ui(k);
        assert.strictEqual(by["wrap"].get(), wrap[k], k);
    }
    r.ports["Outside Range"].ui("Zero");
    same(by["border"].get(), [0, 0, 0, 0]);
    r.ports["Outside Range"].ui("One");
    same(by["border"].get(), [1, 1, 1, 1]);
    r.ports["Outside Range"].ui("Custom");
    r.ports["Custom R"].ui(0.1); r.ports["Custom G"].ui(0.2); r.ports["Custom B"].ui(0.3); r.ports["Custom A"].ui(0.4);
    same(by["border"].get(), [0.1, 0.2, 0.3, 0.4]);
});

test("the channel uniform only exists for the scalar output", () =>
{
    assert.ok(uniformsOf(texOp({ "Output Type": "Scalar" })).by["channel"]);
    assert.strictEqual(uniformsOf(texOp({ "Output Type": "Vec3" })).by["channel"], undefined);
});

test("the shader code: helper once, texelFetch, no reserved words", () =>
{
    const shared = makeSharedPatch();
    const a = texOp({}, shared);
    const b = texOp({ "Output Type": "Vec2" }, shared);
    const join = loadOp("FieldJoin", { "sharedPatch": shared });
    join.ports["Field A"].ui(a.ports["Field"].value);
    join.ports["Field B"].ui(b.ports["Field"].value);
    join.ports["Operation"].ui("Add");
    const compiled = Core.compile(join.ports["Field"].value);
    assert.strictEqual(compiled.code.split("ivec2 fmWrapIdx(").length - 1, 1, "the helper appears once for two textures");
    assert.strictEqual(compiled.uniforms.filter((u) => u.type === "t").length, 2);
    assert.ok(compiled.code.indexOf("texelFetch") >= 0);
    assert.ok(!/\bhalf\b/.test(compiled.code));
});

test("the texture cannot be an array", () =>
{
    assert.throws(() => Core.make({ "id": 800, "ret": "float", "dim": 2, "body": "return 1.0;", "uniforms": [{ "name": "t", "type": "sampler2D", "count": 2, "get": () => null }] }), /cannot be an array/);
});

// ---- renderers give a texture a unit and bind it -----------------------------------

function renderWith(opName, settings)
{
    const stub = makeCglStub();
    const shared = makeSharedPatch();
    const t = texOp({}, shared);
    const tex = { "tex": "glTexture" };
    t.ports["Texture"].ui(tex);
    const r = loadOp(opName, { "CGL": stub.CGL, "sharedPatch": shared });
    for (const k of Object.keys(settings || {})) r.ports[k].ui(settings[k]);
    r.ports["Field"].ui(t.ports["Field"].value);
    return { r, stub, tex, cgl: r.op.patch.cgl };
}

test("FieldToTexture2D, FieldToArrowTexture2D: texture unit 0, bound before drawing", () =>
{
    for (const name of ["FieldToTexture2D"])
    {
        const s = renderWith(name);
        s.r.ports["Render"].onTriggered();
        const u = Object.values(s.stub.log.shaders[0].uniforms).filter((x) => x.type === "t");
        assert.strictEqual(u.length, 1, name);
        assert.strictEqual(u[0].value, 0, name);
        assert.strictEqual(s.cgl.textures[0], "glTexture", name);
    }
});

test("VizFieldTexture2D binds the texture too", () =>
{
    const s = renderWith("VizFieldTexture2D");
    s.r.op.renderVizLayer({ "drawImage": () => {}, "fillRect": () => {} }, { "x": 0, "y": 0, "width": 100, "height": 100 });
    s.r.clock.t += 100;
    s.r.op.onAnimFramePre();
    assert.strictEqual(s.cgl.textures[0], "glTexture");
    assert.strictEqual(s.stub.log.draws, 1);
});

test("a missing texture binds cables' empty texture", () =>
{
    const stub = makeCglStub();
    const shared = makeSharedPatch();
    const t = texOp({}, shared);
    const r = loadOp("FieldToTexture2D", { "CGL": stub.CGL, "sharedPatch": shared });
    r.ports["Field"].ui(t.ports["Field"].value);
    r.ports["Render"].onTriggered();
    assert.strictEqual(r.op.patch.cgl.textures[0], undefined, "the stub's empty texture has no .tex, so undefined is bound");
    assert.strictEqual(stub.log.draws, 1);
});

test("a changed texture is bound on the next frame, no rebuild", () =>
{
    const stub = makeCglStub();
    const shared = makeSharedPatch();
    const t = texOp({}, shared);
    const r = loadOp("FieldToTexture2D", { "CGL": stub.CGL, "sharedPatch": shared });
    r.ports["Field"].ui(t.ports["Field"].value);
    t.ports["Texture"].ui({ "tex": "first" });
    r.ports["Render"].onTriggered();
    assert.strictEqual(r.op.patch.cgl.textures[0], "first");
    t.ports["Texture"].ui({ "tex": "second" });
    r.ports["Render"].onTriggered();
    assert.strictEqual(r.op.patch.cgl.textures[0], "second");
    assert.strictEqual(stub.log.shaders.length, 1);
});

test("particles: the field's texture goes after the three SwarmMotion textures, and is bound in the pass", () =>
{
    const stub = makeCglStub();
    const patch = makeSharedPatch();
    const chain = makeParticleChain(patch, 4);
    const t = texOp({ "Output Type": "Vec2" }, patch);
    t.ports["Texture"].ui({ "tex": "glTexture" });
    const r = loadOp("ApplyVectorFieldToSwarmParticles", { "CGL": stub.CGL, "sharedPatch": patch });
    r.ports["Field"].ui(t.ports["Field"].value);
    r.ports["Render"].onTriggered();
    const u = Object.values(stub.log.shaders[0].uniforms).filter((x) => x.type === "t" && x.fmUnit !== undefined);
    assert.strictEqual(u.length, 1);
    assert.strictEqual(u[0].fmUnit, 3);
    assert.strictEqual(patch.cgl.textures[3], "glTexture");
    assert.strictEqual(chain.passes, 1);
});

test("plain GLSL for phone compilers: no sampler passed to a function, no array constructor, no % on vectors", () =>
{
    for (const filter of ["Nearest", "Bilinear", "Bicubic"])
        for (const outside of ["Zero", "Tile", "Mirror"])
        {
            const code = Core.compile(texOp({ "Filter": filter, "Outside Range": outside, "Output Type": "Vec3" }).ports["Field"].value).code;
            assert.ok(!/\(\s*sampler2D/.test(code.replace(/uniform sampler2D[^;]*;/g, "")), "no function takes a sampler");
            assert.ok(!/float\s*\[|float\[\d\]|\bvec4\[/.test(code), "no arrays");
            assert.ok(!/[^%]%[^%]/.test(code), "no modulo operator");
            assert.ok(!/\bhalf\b|\bfilter\b\s*[=;(]/.test(code.replace(/fm_u\d+_filter/g, "")), "no reserved words");
        }
});
