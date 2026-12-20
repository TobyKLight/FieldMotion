const test = require("node:test");
const assert = require("node:assert");
const { loadCore, loadOp } = require("./helpers");

const Core = loadCore();
const FieldDiff = require("vm").runInNewContext(require("fs").readFileSync(require("path").join(__dirname, "..", "lib", "fielddiff.js"), "utf8") + "\n;FieldDiff");

let nextId = 700;
function field(ret, dim, body)
{
    return Core.make({ "id": nextId++, "label": "input", "ret": ret, "dim": dim, "body": body });
}

function gradient(input, settings)
{
    const r = loadOp("FieldGradient");
    for (const k of Object.keys(settings || {})) r.ports[k].ui(settings[k]);
    r.ports["Field"].ui(input);
    return r;
}

function curl(input, settings)
{
    const r = loadOp("FieldCurl2D");
    for (const k of Object.keys(settings || {})) r.ports[k].ui(settings[k]);
    r.ports["Field"].ui(input);
    return r;
}

// number of times the generated function calls its input field
function calls(r, outName, input)
{
    const out = r.ports[outName].value;
    const code = Core.compile(out).code;
    const body = code.slice(code.indexOf("fm_f" + out.id + "(FieldCtx c)"));
    return body.split("fm_f" + input.id + "(").length - 1;
}

// how many samples the generated loop takes (the "n" uniform), the input field is called from one place only
function sampleCountOf(r, outName)
{
    return r.ports[outName].value.uniforms.find((u) => u.name === "n").get();
}

test("gradient: a 2D scalar field gives a vec2 2D field, a 3D one a vec3 3D field", () =>
{
    const g2 = gradient(field("float", 2, "return c.p.x;"));
    assert.strictEqual(Core.typeName(g2.ports["Gradient"].value), "vec2 2D");
    assert.strictEqual(g2.ports["Field Type"].value, "vec2 2D");
    assert.deepStrictEqual(Object.keys(g2.errors), []);

    const g3 = gradient(field("float", 3, "return c.p.z;"));
    assert.strictEqual(Core.typeName(g3.ports["Gradient"].value), "vec3 3D");
});

test("gradient: nothing connected is a hint, a vector or non field is an error, and the output is cleared", () =>
{
    const r = gradient(null);
    assert.strictEqual(r.errors["field"].level, 1);
    assert.strictEqual(r.ports["Gradient"].value, null);

    const v = gradient(field("vec2", 2, "return c.p.xy;"));
    assert.strictEqual(v.errors["field"].level, 2);
    assert.match(v.errors["field"].text, /float/);
    assert.strictEqual(v.ports["Gradient"].value, null);

    const n = gradient({ "hello": 1 });
    assert.match(n.errors["field"].text, /not one/);

    const fixed = gradient(field("vec2", 2, "return c.p.xy;"));
    fixed.ports["Field"].ui(field("float", 2, "return c.p.x;"));
    assert.deepStrictEqual(Object.keys(fixed.errors), [], "error clears when a scalar field is connected");
    assert.ok(fixed.ports["Gradient"].value);
});

test("gradient: the number of samples follows the mode and the dimension, the field code is in the shader once", () =>
{
    const f2 = field("float", 2, "return c.p.x;");
    const f3 = field("float", 3, "return c.p.x;");
    const expected = { "Forward Difference": [3, 4], "Central Difference": [4, 6], "Five Point Stencil": [8, 12] };
    for (const mode of Object.keys(expected))
    {
        const g2 = gradient(f2, { "Mode": mode });
        const g3 = gradient(f3, { "Mode": mode });
        assert.strictEqual(sampleCountOf(g2, "Gradient"), expected[mode][0], mode + " 2D");
        assert.strictEqual(sampleCountOf(g3, "Gradient"), expected[mode][1], mode + " 3D");
        // a loop with a uniform length: one copy of the input's code, however many samples
        assert.strictEqual(calls(g2, "Gradient", f2), 1, mode + " 2D call sites");
        assert.strictEqual(calls(g3, "Gradient", f3), 1, mode + " 3D call sites");
        assert.match(Core.compile(g2.ports["Gradient"].value).code, /for \(int s = 0; float\(s\) < fm_u\d+_n; s\+\+\)/);
    }
});

test("gradient: the stencil weights add up like the textbook formulas", () =>
{
    // along one axis: forward (f1 - f0)/h, central (f1 - f-1)/2h, five point (-f2 + 8 f1 - 8 f-1 + f-2)/12h
    const sum = (mode, axes, axis) => FieldDiff.samples(mode, axes).reduce((acc, e) => acc + e.weight[axis], 0);
    for (const mode of FieldDiff.MODES)
        for (let axis = 0; axis < 3; axis++) assert.ok(Math.abs(sum(mode, 3, axis)) < 1e-12, mode + " weights sum to zero on axis " + axis);
    const first = (mode) => JSON.parse(JSON.stringify(FieldDiff.samples(mode, 1))).map((e) => e.offset[0] + ":" + +e.weight[0].toFixed(6));
    assert.deepStrictEqual(first("Forward Difference"), ["0:-1", "1:1"]);
    assert.deepStrictEqual(first("Central Difference"), ["1:0.5", "-1:-0.5"]);
    assert.deepStrictEqual(first("Five Point Stencil"), ["2:-0.083333", "1:0.666667", "-1:-0.666667", "-2:0.083333"]);
    // first derivative of x on each stencil is exactly 1
    for (const mode of FieldDiff.MODES)
        assert.ok(Math.abs(FieldDiff.samples(mode, 1).reduce((acc, e) => acc + e.weight[0] * e.offset[0], 0) - 1) < 1e-9, mode);
});

test("gradient: the step size is a live uniform, the mode is structure", () =>
{
    const r = gradient(field("float", 2, "return c.p.x;"));
    const first = r.ports["Gradient"].value;
    const h = () => first.uniforms.find((u) => u.name === "h").get();

    assert.strictEqual(h(), 0.001);
    r.ports["Step Size"].ui(0.25);
    assert.strictEqual(h(), 0.25);
    assert.strictEqual(r.ports["Gradient"].value, first, "step size does not make a new field");
    r.ports["Step Size"].ui(0);
    assert.ok(h() > 0, "a zero step is kept away from zero");

    r.ports["Mode"].ui("Five Point Stencil");
    assert.notStrictEqual(r.ports["Gradient"].value, first, "mode makes a new field");
    r.ports["Mode"].ui("nonsense");
    assert.strictEqual(sampleCountOf(r, "Gradient"), 4, "an unknown mode falls back to central difference (4 samples in 2D)");
});

test("gradient: a new input makes a new gradient field with the same id", () =>
{
    const r = gradient(field("float", 2, "return c.p.x;"));
    const first = r.ports["Gradient"].value;
    r.ports["Field"].ui(field("float", 2, "return c.p.y;"));
    const second = r.ports["Gradient"].value;
    assert.notStrictEqual(second, first);
    assert.strictEqual(second.id, first.id);
    assert.notStrictEqual(second.children[0], first.children[0]);
});

test("curl2d: scalar in, vec2 out, same dimension, curl is (d/dy, -d/dx)", () =>
{
    const c2 = curl(field("float", 2, "return c.p.x;"));
    assert.strictEqual(Core.typeName(c2.ports["Curl"].value), "vec2 2D");
    assert.match(Core.compile(c2.ports["Curl"].value).code, /return vec2\(d1, -d0\);/);

    const c3 = curl(field("float", 3, "return c.p.z;"));
    assert.strictEqual(Core.typeName(c3.ports["Curl"].value), "vec2 3D", "a 3D scalar gives a vec2 field that depends on z");

    const input = field("float", 3, "return c.p.x;");
    assert.strictEqual(sampleCountOf(curl(input, { "Mode": "Central Difference" }), "Curl"), 4, "only the x and y axes are sampled");
});

test("curl2d: wrong inputs are reported", () =>
{
    assert.strictEqual(curl(null).errors["field"].level, 1);
    assert.match(curl(field("vec3", 3, "return c.p;")).errors["field"].text, /float/);
});
