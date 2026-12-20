// When cables exports a patch it minifies the attachments: comments are removed and white space is
// squeezed. A shader template that uses a comment as a marker (a "slot" comment) loses it, and the
// exported page draws red stripes while the editor looks fine. These tests run every renderer op
// with comment-stripped attachments, the way the export gives them, and check that the field code
// still gets into the shader.
const test = require("node:test");
const assert = require("node:assert");
const { loadCore, loadOp, loadAttachments, makeCglStub, makeSharedPatch, makeParticleChain } = require("./helpers");

const Core = loadCore();

// roughly what the cables export does to a shader
function minify(src)
{
    return src
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/[^\n]*/g, "")
        .replace(/[ \t]+/g, " ")
        .replace(/\n\s*\n+/g, "\n");
}

function minifiedAttachments(opName)
{
    const att = loadAttachments(opName);
    const out = {};
    for (const k of Object.keys(att)) out[k] = /_frag$|_vert$/.test(k) ? minify(att[k]) : att[k];
    return out;
}

let nextId = 3000;
function field(ret, dim)
{
    return Core.make({ "id": nextId++, "label": "export test", "ret": ret, "dim": dim, "body": "return " + ret + "(0.25);" });
}

function check(frag, f)
{
    assert.ok(frag.indexOf("fm_f" + f.id) >= 0, "the field function is in the shader");
    assert.ok(!/\)\s*\{\s*return\s*;/.test(frag), "no function that returns nothing");
    assert.ok(frag.indexOf("FM_FIELD") < 0, "no marker left over");
    assert.ok(/struct FieldCtx/.test(frag), "the field code (with FieldCtx) is in the shader");
}

for (const [opName, ret] of [["FieldToTexture2D", "float"], ["FieldToArrowTexture2D", "vec2"]])
{
    test(opName + ": the shader still gets the field code from minified attachments", () =>
    {
        const stub = makeCglStub();
        const r = loadOp(opName, { "CGL": stub.CGL, "attachments": minifiedAttachments(opName) });
        const f = field(ret, 2);
        r.ports["Field"].ui(f);
        r.ports["Render"].onTriggered();
        assert.deepStrictEqual(Object.keys(r.errors), []);
        assert.ok(stub.log.shaders.length > 0, "a shader was built");
        check(stub.log.shaders[stub.log.shaders.length - 1].frag, f);
    });
}

test("ApplyVectorFieldToSwarmParticles: the shader still gets the field code from minified attachments", () =>
{
    const patch = makeSharedPatch();
    makeParticleChain(patch, 4);
    const stub = makeCglStub();
    const r = loadOp("ApplyVectorFieldToSwarmParticles", { "CGL": stub.CGL, "sharedPatch": patch, "attachments": minifiedAttachments("ApplyVectorFieldToSwarmParticles") });
    const f = field("vec3", 3);
    r.ports["Field"].ui(f);
    r.ports["Render"].onTriggered();
    assert.deepStrictEqual(Object.keys(r.errors), []);
    check(stub.log.shaders[stub.log.shaders.length - 1].frag, f);
});

test("noise chunks still work minified: every type compiles into a field with the same code shape", () =>
{
    for (const type of ["Simplex", "Value", "Gradient", "Worley", "Random", "Sine", "Triangle"])
    {
        const r = loadOp("FieldNoise2DScalar", { "attachments": minifiedAttachments("FieldNoise2DScalar") });
        r.ports["Type"].ui(type);
        assert.deepStrictEqual(Object.keys(r.errors), [], type);
        const code = Core.compile(r.ports["Field"].value).code;
        assert.ok(/fm_f\d+/.test(code), type);
    }
});
