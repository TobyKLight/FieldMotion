const test = require("node:test");
const assert = require("node:assert");
const { loadCore, loadOp, makeCglStub } = require("./helpers");

const Core = loadCore();

function same(actual, expected)
{
    assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
}

function setup()
{
    const stub = makeCglStub();
    const r = loadOp("FieldToArrowTexture2D", { "CGL": stub.CGL });
    return { r, stub, log: stub.log, ports: r.ports };
}

let nextId = 900;
function field(ret, dim, body, uniforms)
{
    return Core.make({ "id": nextId++, "label": "test", "ret": ret, "dim": dim, "body": body, "uniforms": uniforms || [] });
}

function render(ports)
{
    ports["Render"].onTriggered();
}

test("defaults: range -1 to 1, 16 by 16 arrows, unit arrows, no colour", () =>
{
    const { ports } = setup();
    assert.strictEqual(ports["X Min"].value, -1);
    assert.strictEqual(ports["X Max"].value, 1);
    assert.strictEqual(ports["Y Min"].value, -1);
    assert.strictEqual(ports["Y Max"].value, 1);
    assert.strictEqual(ports["Grid X"].value, 16);
    assert.strictEqual(ports["Grid Y"].value, 16);
    assert.strictEqual(ports["Scale By Strength"].value, false);
    assert.strictEqual(ports["Colour By Vector"].value, false);
    assert.strictEqual(ports["Transparent"].value, false);
    assert.strictEqual(ports["Arrow Head"].value, true);
    assert.strictEqual(ports["Arrow Head"].group, "Arrows");
    assert.strictEqual(ports["Gap At Edge"].value, true);
    assert.strictEqual(ports["Width"].group, "Pixel Size");
    assert.strictEqual(ports["Grid X"].group, "Arrow Grid");
    assert.strictEqual(ports["Max Arrow Size"].group, "Arrows");
});

test("no field: hint, empty texture, Next still fires", () =>
{
    const { r, ports, stub } = setup();
    render(ports);
    assert.strictEqual(r.errors["field"].level, 1);
    assert.strictEqual(ports["Texture"].value, stub.emptyTexture);
    assert.strictEqual(ports["Next"].triggered, 1);
    assert.strictEqual(stub.log.draws, 0);
});

test("a scalar field is refused and the error points at FieldGradient", () =>
{
    const { r, ports, log } = setup();
    ports["Field"].ui(field("float", 2, "return c.p.x;"));
    render(ports);
    assert.strictEqual(r.errors["field"].level, 2);
    assert.match(r.errors["field"].text, /vec2 or vec3 or vec4/);
    assert.match(r.errors["field"].text, /FieldGradient/);
    assert.strictEqual(log.draws, 0);
    assert.strictEqual(ports["Next"].triggered, 1);
});

test("an object that is not a field is refused", () =>
{
    const { r, ports } = setup();
    ports["Field"].ui({ "hello": 1 });
    render(ports);
    assert.match(r.errors["field"].text, /not one/);
});

test("vec2, vec3 and vec4 fields all draw, and use x and y only", () =>
{
    for (const [ret, tail] of [["vec2", ""], ["vec3", ".xy"], ["vec4", ".xy"]])
    {
        const { r, ports, log } = setup();
        ports["Field"].ui(field(ret, 2, "return " + ret + "(0.5);"));
        render(ports);
        assert.deepStrictEqual(Object.keys(r.errors), [], ret);
        assert.strictEqual(log.draws, 1, ret);
        const frag = log.shaders[0].frag;
        assert.ok(frag.indexOf("FM_FIELD_CODE") < 0 && frag.indexOf("FM_FIELD_TO_VEC2") < 0, "markers replaced");
        assert.ok(frag.indexOf("return fm_f900(c)" + tail + ";") >= 0 || frag.indexOf("(c)" + tail + ";") >= 0, ret + " expression");
        assert.strictEqual(ports["Field Type"].value, ret + " 2D");
    }
});

test("uniforms follow the ports and the grid is whole numbers", () =>
{
    const { ports, log } = setup();
    ports["Field"].ui(field("vec2", 2, "return vec2(1.0, 0.0);"));
    ports["Width"].ui(300);
    ports["Height"].ui(200);
    ports["Grid X"].ui(5.4);
    ports["Grid Y"].ui(0);
    ports["Max Arrow Size"].ui(2);
    ports["Scale By Strength"].ui(true);
    ports["Max Strength"].ui(3);
    ports["Colour By Vector"].ui(true);
    ports["Transparent"].ui(true);
    ports["Flip Y"].ui(true);
    ports["Z"].ui(0.25);
    render(ports);

    const u = log.shaders[0].uniforms;
    same(u["fmSize"].value, [300, 200]);
    same(u["fmGrid"].value, [5, 1]);
    assert.strictEqual(u["fmArrowSize"].value, 2, "sizes above 1 are allowed, the arrows overlap");
    ports["Max Arrow Size"].ui(9);
    render(ports);
    assert.strictEqual(u["fmArrowSize"].value, 5, "arrow size is limited to 0..5");
    assert.strictEqual(u["fmScaleByStrength"].value, 1);
    assert.strictEqual(u["fmMaxStrength"].value, 3);
    assert.strictEqual(u["fmColourByVector"].value, 1);
    assert.strictEqual(u["fmTransparent"].value, 1);
    assert.strictEqual(u["fmArrowHead"].value, 1, "the head is on by default");
    ports["Arrow Head"].ui(false);
    render(ports);
    assert.strictEqual(u["fmArrowHead"].value, 0);
    ports["Arrow Head"].ui(true);
    render(ports);
    assert.strictEqual(u["fmGapAtEdge"].value, 1);
    ports["Gap At Edge"].ui(false);
    render(ports);
    assert.strictEqual(u["fmGapAtEdge"].value, 0);
    assert.strictEqual(u["fmFlipY"].value, 1);
    assert.strictEqual(u["fmZ"].value, 0.25);
    same(u["fmRange"].value, [-1, 1, -1, 1]);
});

test("the shader is only rebuilt when the generated code changes", () =>
{
    const { ports, log } = setup();
    const f = field("vec2", 2, "return vec2(@a, 0.0);", [{ "name": "a", "type": "float", "get": () => 1 }]);
    ports["Field"].ui(f);
    render(ports);
    render(ports);
    assert.strictEqual(log.shaders.length, 1);
    ports["Grid X"].ui(8);
    render(ports);
    assert.strictEqual(log.shaders.length, 1, "port changes are uniforms");
});

test("the framebuffer is 8 bit and only recreated when the size changes", () =>
{
    const { ports, log } = setup();
    ports["Field"].ui(field("vec2", 2, "return vec2(1.0, 0.0);"));
    render(ports);
    render(ports);
    assert.strictEqual(log.framebuffers.length, 1);
    assert.strictEqual(log.framebuffers[0].options.pixelFormat, undefined);
    ports["Width"].ui(256);
    render(ports);
    assert.strictEqual(log.framebuffers.length, 2);
    assert.strictEqual(log.disposedFramebuffers, 1);
});

test("a gradient of a scalar field can be drawn", () =>
{
    const { ports, log, r } = setup();
    const grad = loadOp("FieldGradient");
    grad.ports["Field"].ui(field("float", 2, "return c.p.x * c.p.y;"));
    ports["Field"].ui(grad.ports["Gradient"].value);
    render(ports);
    assert.deepStrictEqual(Object.keys(r.errors), []);
    assert.strictEqual(log.draws, 1);
    assert.match(log.shaders[0].frag, /fm_shift/);
});

test("sample point off: one draw, no read back, outputs stay 0", () =>
{
    const { r, ports, log } = setup();
    ports["Field"].ui(field("vec2", 2, "return vec2(1.0, 0.0);"));
    render(ports);
    assert.strictEqual(log.draws, 1);
    assert.ok(r.gl.calls.indexOf("readPixels") < 0);
    assert.strictEqual(log.shaders[0].uniforms["fmSampleOn"].value, 0);
    assert.strictEqual(ports["Sample R"].value, 0);
});

test("sample point on: raw value pass into a 1x1 float target, read back, crosshair uniforms set", () =>
{
    const { r, ports, log } = setup();
    ports["Field"].ui(field("vec2", 2, "return vec2(1.0, 0.0);"));
    ports["Sample Point"].ui(true);
    ports["Sample U"].ui(0.25);
    ports["Sample V"].ui(0.75);
    r.gl.pixel = [0.3, -2, 5, 1];
    render(ports);

    assert.strictEqual(log.draws, 2);
    same(log.modes, [1, 0]);
    assert.strictEqual(log.framebuffers[1].w, 1);
    assert.strictEqual(log.framebuffers[1].options.pixelFormat, "RGBA32F");
    assert.ok(r.gl.calls.indexOf("attach:" + log.framebuffers[1].texture.tex) >= 0);
    assert.strictEqual(r.gl.bound, 99, "the framebuffer binding is put back");
    assert.ok(Math.abs(ports["Sample R"].value - 0.3) < 1e-6);
    assert.strictEqual(ports["Sample G"].value, -2);
    assert.strictEqual(ports["Sample B"].value, 5);

    const u = log.shaders[0].uniforms;
    assert.strictEqual(u["fmSampleOn"].value, 1);
    same(u["fmSampleUV"].value, [0.25, 0.75]);
    assert.strictEqual(u["fmSampleMode"].value, 0, "left in the normal mode");
    assert.strictEqual(ports["Texture"].value, log.framebuffers[0].texture);
});

test("sample point: the value expression follows the field type", () =>
{
    for (const [ret, wrap] of [["vec2", (n) => "vec3(" + n + "(c), 0.0)"], ["vec3", (n) => n + "(c)"], ["vec4", (n) => n + "(c).xyz"]])
    {
        const { ports, log } = setup();
        const f = field(ret, 2, "return " + ret + "(0.5);");
        ports["Field"].ui(f);
        render(ports);
        const frag = log.shaders[0].frag;
        assert.ok(frag.indexOf("FM_FIELD_TO_VEC3") < 0, "marker replaced");
        const m = /vec3 fmFieldValue\(FieldCtx c\)\s*\{\s*return ([^;]*);/.exec(frag);
        assert.strictEqual(m[1], wrap("fm_f" + f.id), ret);
    }
});

test("sample point without float render targets: error, no read back, image still drawn", () =>
{
    const { r, ports, log } = setup();
    ports["Field"].ui(field("vec2", 2, "return vec2(1.0, 0.0);"));
    ports["Sample Point"].ui(true);
    r.gl.extensions = {};
    render(ports);
    assert.strictEqual(r.errors["sampleFloat"].level, 2);
    assert.strictEqual(log.draws, 1);
    r.gl.extensions = { "EXT_color_buffer_float": {} };
    render(ports);
    assert.strictEqual(r.errors["sampleFloat"], undefined);
});

test("switching sample point off puts the outputs back to 0", () =>
{
    const { r, ports } = setup();
    ports["Field"].ui(field("vec2", 2, "return vec2(1.0, 0.0);"));
    ports["Sample Point"].ui(true);
    r.gl.pixel = [1, 2, 3, 1];
    render(ports);
    assert.strictEqual(ports["Sample B"].value, 3);
    ports["Sample Point"].ui(false);
    render(ports);
    assert.strictEqual(ports["Sample R"].value + ports["Sample G"].value + ports["Sample B"].value, 0);
});

test("a missing attachment shows an error and still fires Next", () =>
{
    const stub = makeCglStub();
    const r = loadOp("FieldToArrowTexture2D", { "CGL": stub.CGL, "attachments": {} });
    r.ports["Field"].ui(field("vec2", 2, "return vec2(1.0, 0.0);"));
    r.ports["Render"].onTriggered();
    assert.match(r.errors["attachments"].text, /fieldtoarrowtexture2d\.frag/);
    assert.strictEqual(stub.log.draws, 0);
    assert.strictEqual(r.ports["Next"].triggered, 1);
});

test("a WebGL1 patch gets a clear error and nothing is drawn", () =>
{
    const stub = makeCglStub();
    const r = loadOp("FieldToArrowTexture2D", { "CGL": stub.CGL });
    r.op.patch.cgl.glVersion = 1;
    r.ports["Field"].ui(field("vec2", 2, "return vec2(1.0, 0.0);"));
    r.ports["Render"].onTriggered();
    assert.match(r.errors["webgl2"].text, /WebGL2/);
    assert.strictEqual(stub.log.draws, 0);
});

test("the shader template has no leftover marker text and no reserved words", () =>
{
    const { ports, log } = setup();
    ports["Field"].ui(field("vec2", 2, "return vec2(1.0, 0.0);"));
    render(ports);
    const code = log.shaders[0].frag.replace(/\/\/.*$/gm, "");
    assert.ok(!/\bhalf\b/.test(code), "half is reserved in GLSL ES 3.00");
    assert.ok(!/\buniform\b/.test(code), "uniform is written UNI for cables");
});
