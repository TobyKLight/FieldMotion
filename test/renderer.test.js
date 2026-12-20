const test = require("node:test");
const assert = require("node:assert");
const { loadCore, loadOp, makeCglStub } = require("./helpers");

const Core = loadCore();

// objects made inside the vm have other prototypes, so compare them as plain JSON
function same(actual, expected)
{
    assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
}

function setup()
{
    const stub = makeCglStub();
    const r = loadOp("FieldToTexture2D", { "CGL": stub.CGL });
    return { r, stub, log: stub.log, ports: r.ports };
}

// a tiny field made with the same core the ops carry
let nextId = 100;
function field(ret, dim, body, uniforms)
{
    return Core.make({ "id": nextId++, "label": "test", "ret": ret, "dim": dim, "body": body || "return " + (ret === "float" ? "0.5" : ret + "(0.5)") + ";", "uniforms": uniforms || [] });
}

function render(ports)
{
    ports["Render"].onTriggered();
}

test("no field connected: hint, empty texture, Next still fires", () =>
{
    const { r, ports, stub } = setup();
    render(ports);
    assert.strictEqual(r.errors["field"].text, "Connect a field.");
    assert.strictEqual(r.errors["field"].level, 1);
    assert.strictEqual(ports["Texture"].value, stub.emptyTexture);
    assert.strictEqual(ports["Next"].triggered, 1);
    assert.strictEqual(stub.log.draws, 0);
});

test("a field that is not a field gives an error", () =>
{
    const { r, ports } = setup();
    ports["Field"].ui({ "hello": 1 });
    render(ports);
    assert.strictEqual(r.errors["field"].level, 2);
    assert.match(r.errors["field"].text, /not one/);
});

test("noise field: compiles into the fragment shader and draws", () =>
{
    const { r, ports, log } = setup();
    const noise = loadOp("FieldNoise2DScalar");
    ports["Field"].ui(noise.ports["Field"].value);
    render(ports);

    same(Object.keys(r.errors), []);
    assert.strictEqual(log.shaders.length, 1);
    assert.strictEqual(log.draws, 1);

    const frag = log.shaders[0].frag;
    assert.ok(frag.indexOf("FM_FIELD_CODE") < 0 && frag.indexOf("FM_FIELD_TO_VEC3") < 0, "markers replaced");
    assert.match(frag, /struct FieldCtx/);
    assert.match(frag, /UNI vec2 fm_u1_frequency;/);
    assert.match(frag, /return vec3\(fm_f1\(c\)\);/);
    assert.match(frag, /UNI vec4 fmRange;/);
    assert.strictEqual(ports["Field Type"].value, "float 2D");
    assert.strictEqual(ports["Next"].triggered, 1);
    assert.ok(ports["Texture"].value.fb, "texture comes from the framebuffer");
});

test("channel mapping: scalar to grey, vec2 to rg, vec3 and vec4 to rgb", () =>
{
    const expected = { "float": "vec3(fm_f%(c))", "vec2": "vec3(fm_f%(c), 0.0)", "vec3": "fm_f%(c)", "vec4": "fm_f%(c).xyz" };
    for (const ret of ["float", "vec2", "vec3", "vec4"])
    {
        const { ports, log } = setup();
        const f = field(ret, 2);
        ports["Field"].ui(f);
        render(ports);
        const want = "return " + expected[ret].replace("%", f.id) + ";";
        assert.ok(log.shaders[0].frag.indexOf(want) > 0, ret + " expected " + want);
    }
});

test("2D fields grey out Z, 3D fields do not", () =>
{
    const { ports } = setup();
    ports["Field"].ui(field("float", 2));
    render(ports);
    assert.strictEqual(ports["Z"].uiAttribs.greyout, true);

    ports["Field"].ui(field("float", 3));
    render(ports);
    assert.strictEqual(ports["Z"].uiAttribs.greyout, false);
});

test("uniforms: range, size, Z, flip, and field uniforms are pushed every frame", () =>
{
    const { ports, log } = setup();
    let scale = 2;
    const f = field("float", 3, "return c.p.z * @scale;", [{ "name": "scale", "type": "float", "get": () => scale }]);
    const scaleName = "fm_u" + f.id + "_scale";
    ports["Field"].ui(f);
    ports["X Min"].ui(-3);
    ports["X Max"].ui(5);
    ports["Y Min"].ui(1);
    ports["Y Max"].ui(2);
    ports["Z"].ui(0.25);
    ports["Flip Y"].ui(true);
    render(ports);

    const u = log.shaders[0].uniforms;
    same(u["fmRange"].value, [-3, 5, 1, 2]);
    assert.strictEqual(u["fmZ"].value, 0.25);
    assert.strictEqual(u["fmFlipY"].value, 1);
    assert.strictEqual(u[scaleName].value, 2);

    scale = 9;
    ports["Z"].ui(0.5);
    render(ports);
    assert.strictEqual(log.shaders.length, 1, "no new shader for a value change");
    assert.strictEqual(u[scaleName].value, 9);
    assert.strictEqual(u["fmZ"].value, 0.5);
});

test("value range presets fill the same uniforms as custom would", () =>
{
    const { ports, log } = setup();
    ports["Field"].ui(field("float", 2));

    const cases = {
        "0to1 BlackToWhite": { "vmin": [0, 0, 0], "vmax": [1, 1, 1], "cmin": [0, 0, 0], "ccen": [0.5, 0.5, 0.5], "cmax": [1, 1, 1] },
        "-1to1 BlackToWhite": { "vmin": [-1, -1, -1], "vmax": [1, 1, 1], "cmin": [0, 0, 0], "ccen": [0.5, 0.5, 0.5], "cmax": [1, 1, 1] },
        "-1to1 WhiteToBlackToWhite": { "vmin": [-1, -1, -1], "vmax": [1, 1, 1], "cmin": [1, 1, 1], "ccen": [0, 0, 0], "cmax": [1, 1, 1] },
        "0to1 TransparentToWhite": { "vmin": [0, 0, 0], "vmax": [1, 1, 1], "cmin": [1, 1, 1], "ccen": [1, 1, 1], "cmax": [1, 1, 1], "alpha": [0, 0.5, 1] },
        "-1to1 TransparentToWhite": { "vmin": [-1, -1, -1], "vmax": [1, 1, 1], "cmin": [1, 1, 1], "ccen": [1, 1, 1], "cmax": [1, 1, 1], "alpha": [0, 0.5, 1] },
        "-1to0to1 WhiteToTransparentToWhite": { "vmin": [-1, -1, -1], "vmax": [1, 1, 1], "cmin": [1, 1, 1], "ccen": [1, 1, 1], "cmax": [1, 1, 1], "alpha": [1, 0, 1] }
    };
    for (const name of Object.keys(cases))
    {
        ports["Value Range"].ui(name);
        render(ports);
        const u = log.shaders[0].uniforms;
        const c = cases[name];
        same(u["fmValMin"].value, c.vmin, name);
        same(u["fmValMax"].value, c.vmax, name);
        same(u["fmColMin"].value, c.cmin, name);
        same(u["fmColCen"].value, c.ccen, name);
        same(u["fmColMax"].value, c.cmax, name);
        same(u["fmAlpha"].value, c.alpha || [1, 1, 1], name + " alpha");
    }
});

test("custom range reads the ports; presets ignore them", () =>
{
    const { ports, log } = setup();
    ports["Field"].ui(field("float", 2));
    ports["Value Min R"].ui(0.1);
    ports["Value Min G"].ui(0.2);
    ports["Value Min B"].ui(0.3);
    ports["Value Max R"].ui(2);
    ports["Value Max G"].ui(3);
    ports["Value Max B"].ui(4);
    ports["Colour Min R"].ui(0.9);
    ports["Colour Center G"].ui(0.4);
    ports["Colour Max B"].ui(0.6);
    ports["Colour Min A"].ui(0.1);
    ports["Colour Center A"].ui(0.2);
    ports["Colour Max A"].ui(0.3);

    render(ports);
    same(log.shaders[0].uniforms["fmValMin"].value, [-1, -1, -1], "preset still active");

    ports["Value Range"].ui("Custom");
    render(ports);
    const u = log.shaders[0].uniforms;
    same(u["fmValMin"].value, [0.1, 0.2, 0.3]);
    same(u["fmValMax"].value, [2, 3, 4]);
    assert.strictEqual(u["fmColMin"].value[0], 0.9);
    assert.strictEqual(u["fmColCen"].value[1], 0.4);
    assert.strictEqual(u["fmColMax"].value[2], 0.6);
    same(u["fmAlpha"].value, [0.1, 0.2, 0.3], "alpha of the three colours");
    assert.strictEqual(ports["Value Min R"].uiAttribs.greyout, false);
});

test("shader is rebuilt only when the generated code changes", () =>
{
    const { ports, log } = setup();
    const noise = loadOp("FieldNoise2DScalar");

    ports["Field"].ui(noise.ports["Field"].value);
    render(ports);
    render(ports);
    assert.strictEqual(log.shaders.length, 1);

    // a new descriptor object with identical code keeps the shader
    noise.ports["Type"].ui("Simplex");
    ports["Field"].ui(noise.ports["Field"].value);
    render(ports);
    assert.strictEqual(log.shaders.length, 1, "same code, same shader");

    noise.ports["Type"].ui("Value");
    ports["Field"].ui(noise.ports["Field"].value);
    render(ports);
    assert.strictEqual(log.shaders.length, 2, "different code, new shader");
    assert.strictEqual(log.disposedShaders, 1, "old shader disposed");
});

test("framebuffer: size and pixel format, recreated only when they change", () =>
{
    const { ports, log } = setup();
    ports["Field"].ui(field("float", 2));
    ports["Width"].ui(300);
    ports["Height"].ui(200);
    render(ports);
    render(ports);
    assert.strictEqual(log.framebuffers.length, 1);
    same([log.framebuffers[0].w, log.framebuffers[0].h], [300, 200]);
    assert.strictEqual(log.framebuffers[0].options.pixelFormat, undefined);

    ports["Pixel Format"].ui("16 Bit Float");
    render(ports);
    assert.strictEqual(log.framebuffers.length, 2);
    assert.strictEqual(log.framebuffers[1].options.pixelFormat, "RGBA16F");
    assert.strictEqual(log.disposedFramebuffers, 1);

    ports["Pixel Format"].ui("32 Bit Float");
    ports["Width"].ui(100000);
    render(ports);
    assert.strictEqual(log.framebuffers[2].options.pixelFormat, "RGBA32F");
    assert.strictEqual(log.framebuffers[2].w, 8192, "size is clamped");
});

test("a field that cannot compile shows the reason and draws nothing", () =>
{
    const { r, ports, log } = setup();
    ports["Field"].ui(field("float", 2, "return @missing;"));
    render(ports);
    assert.match(r.errors["field"].text, /undeclared uniform @missing/);
    assert.strictEqual(log.draws, 0);
    assert.strictEqual(ports["Next"].triggered, 1);

    // and recovers once a good field arrives
    ports["Field"].ui(field("float", 2));
    render(ports);
    assert.strictEqual(r.errors["field"], undefined);
    assert.strictEqual(log.draws, 1);
});

test("the shader template has no leftover marker text and keeps cables macros", () =>
{
    const { ports, log } = setup();
    ports["Field"].ui(field("vec3", 3));
    render(ports);
    const frag = log.shaders[0].frag;
    assert.match(frag, /IN vec2 texCoord;/);
    assert.match(frag, /outColor = vec4\(rgb, alpha\);/);
    assert.doesNotMatch(frag, /FIELD_CODE|FIELD_TO_VEC3/);
});

test("a WebGL1 patch gets a clear error and nothing is drawn", () =>
{
    const { r, ports, log } = setup();
    r.op.patch.cgl.glVersion = 1;
    ports["Field"].ui(field("float", 2));
    render(ports);
    assert.match(r.errors["webgl2"].text, /WebGL2/);
    assert.strictEqual(log.draws, 0);
    assert.strictEqual(ports["Next"].triggered, 1);

    r.op.patch.cgl.glVersion = 2;
    render(ports);
    assert.strictEqual(r.errors["webgl2"], undefined);
    assert.strictEqual(log.draws, 1);
});

test("defaults: x and y range -1 to 1, size group is called Pixel Size", () =>
{
    const { ports } = setup();
    assert.strictEqual(ports["X Min"].value, -1);
    assert.strictEqual(ports["X Max"].value, 1);
    assert.strictEqual(ports["Y Min"].value, -1);
    assert.strictEqual(ports["Y Max"].value, 1);
    assert.strictEqual(ports["Width"].group, "Pixel Size");
    assert.strictEqual(ports["Height"].group, "Pixel Size");
    assert.strictEqual(ports["Sample U"].group, "Sample Point");
});

test("sample point off: one draw, no read back, outputs stay 0", () =>
{
    const { r, ports, log } = setup();
    ports["Field"].ui(field("float", 2));
    render(ports);
    assert.strictEqual(log.draws, 1);
    same(log.modes, [0]);
    assert.ok(r.gl.calls.indexOf("readPixels") < 0);
    assert.strictEqual(log.shaders[0].uniforms["fmSampleOn"].value, 0);
    assert.strictEqual(ports["Sample R"].value, 0);
});

test("sample point on: raw value pass into a 1x1 float target, read back, crosshair uniforms set", () =>
{
    const { r, ports, log } = setup();
    ports["Field"].ui(field("float", 2));
    ports["Sample Point"].ui(true);
    ports["Sample U"].ui(0.25);
    ports["Sample V"].ui(0.75);
    r.gl.pixel = [0.3, -2, 5, 1];
    render(ports);

    assert.strictEqual(log.draws, 2);
    same(log.modes, [1, 0]);
    assert.strictEqual(log.framebuffers.length, 2);
    assert.strictEqual(log.framebuffers[1].w, 1);
    assert.strictEqual(log.framebuffers[1].h, 1);
    assert.strictEqual(log.framebuffers[1].options.pixelFormat, "RGBA32F");
    assert.ok(r.gl.calls.indexOf("attach:" + log.framebuffers[1].texture.tex) >= 0, "reads the sample target");
    assert.ok(r.gl.calls.indexOf("readPixels") >= 0);
    assert.strictEqual(r.gl.bound, 99, "the framebuffer binding is put back");

    assert.ok(Math.abs(ports["Sample R"].value - 0.3) < 1e-6);
    assert.strictEqual(ports["Sample G"].value, -2);
    assert.strictEqual(ports["Sample B"].value, 5);

    const u = log.shaders[0].uniforms;
    assert.strictEqual(u["fmSampleOn"].value, 1);
    same(u["fmSampleUV"].value, [0.25, 0.75]);
    same(u["fmSize"].value, [512, 512]);
    assert.strictEqual(u["fmSampleMode"].value, 0, "left in the normal mode");
    assert.strictEqual(ports["Texture"].value, log.framebuffers[0].texture, "the output is the main image");
});

test("sample point: the shader has the raw pass and the crosshair, and flips v with Flip Y", () =>
{
    const { ports, log } = setup();
    ports["Field"].ui(field("float", 2));
    render(ports);
    const frag = log.shaders[0].frag;
    assert.match(frag, /if \(fmSampleMode > 0\.5\)/);
    assert.match(frag, /outColor = vec4\(fmFieldValue\(cs\), 1\.0\);/);
    assert.match(frag, /vec3 fmPosition\(vec2 texUV\)[\s\S]*fmFlipY/);
    assert.match(frag, /if \(fmSampleOn > 0\.5\)/);
});

test("sample point without float render targets: error, no read back, image still drawn", () =>
{
    const { r, ports, log } = setup();
    ports["Field"].ui(field("float", 2));
    ports["Sample Point"].ui(true);
    r.gl.extensions = {};
    render(ports);
    assert.strictEqual(r.errors["sampleFloat"].level, 2);
    assert.strictEqual(log.draws, 1);
    assert.ok(r.gl.calls.indexOf("readPixels") < 0);

    r.gl.extensions = { "EXT_color_buffer_float": {} };
    render(ports);
    assert.strictEqual(r.errors["sampleFloat"], undefined, "error clears when float targets are there");
});

test("switching sample point off puts the outputs back to 0", () =>
{
    const { r, ports } = setup();
    ports["Field"].ui(field("float", 2));
    ports["Sample Point"].ui(true);
    r.gl.pixel = [1, 2, 3, 1];
    render(ports);
    assert.strictEqual(ports["Sample B"].value, 3);
    ports["Sample Point"].ui(false);
    render(ports);
    assert.strictEqual(ports["Sample R"].value, 0);
    assert.strictEqual(ports["Sample G"].value, 0);
    assert.strictEqual(ports["Sample B"].value, 0);
});

test("alpha ports sit in the colour groups, default opaque, and follow the Custom greyout", () =>
{
    const { ports } = setup();
    for (const [name, group] of [["Colour Min A", "Colour Min"], ["Colour Center A", "Colour Center"], ["Colour Max A", "Colour Max"]])
    {
        assert.strictEqual(ports[name].group, group);
        assert.strictEqual(ports[name].value, 1);
        assert.strictEqual(ports[name].uiAttribs.greyout, true, name + " greyed out outside Custom");
    }
    ports["Value Range"].ui("Custom");
    assert.strictEqual(ports["Colour Max A"].uiAttribs.greyout, false);
    assert.deepStrictEqual(Array.from(ports["Value Range"].values).slice(0, 7), ["0to1 BlackToWhite", "-1to1 BlackToWhite", "-1to1 WhiteToBlackToWhite", "0to1 TransparentToWhite", "-1to1 TransparentToWhite", "-1to0to1 WhiteToTransparentToWhite", "Custom"]);
});

test("the shader writes alpha from the colour alphas", () =>
{
    const { ports, log } = setup();
    ports["Field"].ui(field("float", 2));
    render(ports);
    const frag = log.shaders[0].frag;
    assert.match(frag, /UNI vec3 fmAlpha;/);
    assert.match(frag, /outColor = vec4\(rgb, alpha\);/);
});
