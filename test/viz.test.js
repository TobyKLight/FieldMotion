const test = require("node:test");
const assert = require("node:assert");
const { loadCore, loadOp, makeCglStub } = require("./helpers");

const Core = loadCore();

function same(actual, expected)
{
    assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
}

let nextId = 950;
function field(ret, dim, body)
{
    return Core.make({ "id": nextId++, "label": "test", "ret": ret, "dim": dim, "body": body });
}

function setup(extra)
{
    const stub = makeCglStub();
    const r = loadOp("VizFieldTexture2D", Object.assign({ "CGL": stub.CGL }, extra || {}));
    const layer = { "x": 0, "y": 0, "width": 200, "height": 100 };
    const ctx2d = { "draws": [], "fills": [], "drawImage": (...a) => ctx2d.draws.push(a), "fillRect": (...a) => ctx2d.fills.push(a) };
    return { r, stub, log: stub.log, ports: r.ports, layer, ctx2d, gl: r.gl, cgl: r.op.patch.cgl };
}

// one editor frame: the editor first gives the op its preview area, then calls the pre-frame hook
function frame(s)
{
    s.r.op.renderVizLayer(s.ctx2d, s.layer);
    s.r.clock.t += 100;
    s.r.op.onAnimFramePre();
    s.ctx2d.draws.length = 0;
    s.r.op.renderVizLayer(s.ctx2d, s.layer);   // the editor draws the preview after the frame
}

test("defaults and groups", () =>
{
    const { ports } = setup();
    assert.strictEqual(ports["Value Range"].value, "-1to1 BlackToWhite");
    assert.strictEqual(ports["Value Min"].value, 0);
    assert.strictEqual(ports["Value Max"].value, 1);
    assert.strictEqual(ports["Visualize outside 0-1"], undefined, "that option is gone");
    assert.strictEqual(ports["Value Min"].group, "Custom Range");
    assert.strictEqual(ports["X Min"].value, -1);
    assert.strictEqual(ports["Y Max"].value, 1);
    assert.strictEqual(ports["Width"].value, 256);
    assert.strictEqual(ports["Show Values"].value, false);
    assert.strictEqual(ports["Width"].group, "Preview Size");
    same(ports["Value Range"].values, ["0to1 BlackToWhite", "-1to1 BlackToWhite", "-1to0to1 WhiteToBlackToWhite", "Custom"]);
});

test("the field passes through, with or without a preview", () =>
{
    const s = setup();
    const f = field("vec2", 2, "return vec2(1.0);");
    s.ports["Field"].ui(f);
    assert.strictEqual(s.ports["Field Out"].value, f);
    s.ports["Field"].ui({ "not": "a field" });
    assert.strictEqual(s.ports["Field Out"].value, null);
    s.ports["Field"].ui(null);
    assert.strictEqual(s.ports["Field Out"].value, null);
});

test("nothing is drawn before the editor gave the op a preview area, or without a field", () =>
{
    const s = setup();
    s.ports["Field"].ui(field("float", 2, "return 1.0;"));
    s.r.clock.t += 100;
    s.r.op.onAnimFramePre();
    assert.strictEqual(s.log.draws, 0);

    const t = setup();
    frame(t);
    assert.strictEqual(t.log.draws, 0);
    t.ports["Field"].ui(null);
    t.r.clock.t += 100;
    t.r.op.onAnimFramePre();
    assert.strictEqual(t.r.errors["field"].level, 1);
});

test("a frame draws into the main canvas, copies it to the preview and puts the viewport back", () =>
{
    const s = setup();
    s.ports["Field"].ui(field("float", 2, "return c.p.x;"));
    s.ports["Width"].ui(300);
    s.ports["Height"].ui(200);
    frame(s);

    assert.strictEqual(s.log.draws, 1);
    assert.ok(s.gl.calls.indexOf("viewport:0,0,300,200") >= 0);
    assert.strictEqual(s.cgl.viewportResets, 1);
    // the GL canvas is 1024 x 768 with its origin at the bottom: the area is the bottom 200 rows
    const canvas = s.r.canvases[0];
    same(canvas.draws[0].slice(1), [0, 768 - 200, 300, 200, 0, 0, 300, 200]);
    assert.strictEqual(canvas.width, 300);
    assert.strictEqual(canvas.height, 200);
    assert.strictEqual(s.gl.calls.filter((c) => c === "clear").length, 2, "cleared before and after");

    // the editor's own draw call puts the preview into the op, kept in proportion (300 x 200 in 200 x 100)
    assert.strictEqual(s.ctx2d.draws.length, 1);
    const d = s.ctx2d.draws[0];
    assert.strictEqual(d[0], canvas);
    assert.ok(Math.abs(d[3] / d[4] - 1.5) < 1e-9);
});

test("a preview bigger than the main canvas is scaled down in proportion", () =>
{
    const s = setup();
    s.ports["Field"].ui(field("float", 2, "return c.p.x;"));
    s.ports["Width"].ui(2048);
    s.ports["Height"].ui(1024);
    frame(s);
    assert.ok(s.gl.calls.indexOf("viewport:0,0,1024,512") >= 0);
});

test("frames come at most every 30 ms", () =>
{
    const s = setup();
    s.ports["Field"].ui(field("float", 2, "return c.p.x;"));
    frame(s);
    s.r.op.onAnimFramePre();
    assert.strictEqual(s.log.draws, 1);
    s.r.clock.t += 40;
    s.r.op.onAnimFramePre();
    assert.strictEqual(s.log.draws, 2);
});

test("ports go to uniforms: range, z, flip, value range, custom min and max", () =>
{
    const s = setup();
    s.ports["Field"].ui(field("float", 3, "return c.p.z;"));
    s.ports["X Min"].ui(0); s.ports["X Max"].ui(4); s.ports["Y Min"].ui(-2); s.ports["Y Max"].ui(2);
    s.ports["Z"].ui(1.5);
    s.ports["Flip Y"].ui(true);
    s.ports["Value Range"].ui("-1to0to1 WhiteToBlackToWhite");
    frame(s);
    const u = s.log.shaders[0].uniforms;
    same(u["fmRange"].value, [0, 4, -2, 2]);
    assert.strictEqual(u["fmZ"].value, 1.5);
    assert.strictEqual(u["fmFlipY"].value, 1);
    assert.strictEqual(u["fmValueRange"].value, 2);
    s.ports["Value Range"].ui("0to1 BlackToWhite");
    s.r.clock.t += 100;
    s.r.op.onAnimFramePre();
    assert.strictEqual(u["fmValueRange"].value, 0);
    s.ports["Value Range"].ui("Custom");
    s.ports["Value Min"].ui(-5);
    s.ports["Value Max"].ui(20);
    s.r.clock.t += 100;
    s.r.op.onAnimFramePre();
    assert.strictEqual(u["fmValueRange"].value, 3);
    same(u["fmCustom"].value, [-5, 20]);
    assert.strictEqual(s.log.shaders.length, 1, "no rebuild for settings");
});

test("Value Min and Max are greyed out unless the range is Custom", () =>
{
    const s = setup();
    assert.strictEqual(s.ports["Value Min"].uiAttribs.greyout, true);
    s.ports["Value Range"].ui("Custom");
    assert.strictEqual(s.ports["Value Min"].uiAttribs.greyout, false);
    assert.strictEqual(s.ports["Value Max"].uiAttribs.greyout, false);
    s.ports["Value Range"].ui("-1to1 BlackToWhite");
    assert.strictEqual(s.ports["Value Max"].uiAttribs.greyout, true);
});

test("the shader knows how many components the field has", () =>
{
    for (const [ret, n] of [["float", 1], ["vec2", 2], ["vec3", 3], ["vec4", 3]])
    {
        const s = setup();
        s.ports["Field"].ui(field(ret, 2, "return " + (ret === "float" ? "1.0" : ret + "(1.0)") + ";"));
        frame(s);
        const frag = s.log.shaders[0].frag;
        assert.ok(frag.indexOf("const int components = " + n + ";") >= 0, ret);
        assert.ok(frag.indexOf("/*FIELD_") < 0);
    }
});

test("Show Values: crosshair, a second draw of the raw value, the number in the comment", () =>
{
    const s = setup();
    s.ports["Field"].ui(field("vec3", 3, "return vec3(0.3, -2.0, 5.0);"));
    s.ports["Show Values"].ui(true);
    s.ports["X"].ui(0.25);
    s.ports["Y"].ui(0.75);
    s.gl.pixel = [0.3, -2, 5, 1];
    frame(s);

    same(s.log.modes, [1, 0]);
    const u = s.log.shaders[0].uniforms;
    // preview y runs from the top, the field image has v up: 0.75 from the top is v 0.25
    same(u["fmSampleUV"].value, [0.25, 0.25]);
    assert.strictEqual(s.r.op.uiAttrib.comment, "(0.25, 0.75) x 0.3, y -2, z 5");
    assert.strictEqual(s.ports["Info"].value, "(0.25, 0.75) x 0.3, y -2, z 5");
    assert.strictEqual(s.gl.bound, 99, "the framebuffer binding is put back");
    // the crosshair is drawn on the preview canvas, centred on 64, 192 of 256 x 256
    assert.ok(s.r.canvases[0].fills.some((f) => f[0] === 63 && f[2] === 1 && f[3] === 20));
    assert.strictEqual(u["fmSampleMode"].value, 0);
});

test("Show Values off: one draw, no read back, no comment", () =>
{
    const s = setup();
    s.ports["Field"].ui(field("float", 2, "return 1.0;"));
    frame(s);
    assert.strictEqual(s.log.draws, 1);
    assert.ok(s.gl.calls.indexOf("readPixels") < 0);
    assert.strictEqual(s.r.canvases[0].fills.length, 0, "no crosshair");
});

test("Show Values without float targets: error, picture still drawn", () =>
{
    const s = setup();
    s.ports["Field"].ui(field("float", 2, "return 1.0;"));
    s.ports["Show Values"].ui(true);
    s.gl.extensions = {};
    frame(s);
    assert.strictEqual(s.r.errors["sampleFloat"].level, 2);
    assert.strictEqual(s.log.draws, 1);
    s.gl.extensions = { "EXT_color_buffer_float": {} };
    s.r.clock.t += 100;
    s.r.op.onAnimFramePre();
    assert.strictEqual(s.r.errors["sampleFloat"], undefined);
});

test("messages: no field, not a field, missing attachment", () =>
{
    const s = setup();
    frame(s);
    assert.strictEqual(s.r.errors["field"].level, 1);
    s.ports["Field"].ui({ "x": 1 });
    s.r.clock.t += 100;
    frame(s);
    assert.ok(/not one/.test(s.r.errors["field"].text));
    assert.strictEqual(s.log.draws, 0);

    const t = setup({ "attachments": {} });
    t.ports["Field"].ui(field("float", 2, "return 1.0;"));
    frame(t);
    assert.ok(/vizfieldtexture2d\.frag/.test(t.r.errors["attachments"].text));
    assert.strictEqual(t.log.draws, 0);
});

test("the shader template has no reserved words and no uniform keyword", () =>
{
    const { loadAttachments } = require("./helpers");
    const code = loadAttachments("VizFieldTexture2D").vizfieldtexture2d_frag.replace(/\/\/.*$/gm, "");
    assert.ok(!/\bhalf\b/.test(code));
    assert.ok(!/\buniform\b/.test(code));
});

test("greyout: Z follows the field, X and Y follow Show Values", () =>
{
    const s = setup();
    s.ports["Field"].ui(field("float", 2, "return 1.0;"));
    frame(s);
    assert.strictEqual(s.ports["Z"].uiAttribs.greyout, true);
    assert.strictEqual(s.ports["X"].uiAttribs.greyout, true);
    s.ports["Show Values"].ui(true);
    assert.strictEqual(s.ports["X"].uiAttribs.greyout, false);
    s.ports["Field"].ui(field("float", 3, "return 1.0;"));
    s.r.clock.t += 100;
    frame(s);
    assert.strictEqual(s.ports["Z"].uiAttribs.greyout, false);
});
