const test = require("node:test");
const assert = require("node:assert");
const { loadCore, loadOp, loadAttachments } = require("./helpers");

const Core = loadCore();
const TYPES = ["Simplex", "Value", "Gradient", "Worley", "Random", "Sine", "Triangle"];
const FN = { "Simplex": "fm_simplex", "Value": "fm_value", "Gradient": "fm_gradient", "Worley": "fm_worley", "Random": "fm_random", "Sine": "fm_sine", "Triangle": "fm_tri" };

function noise()
{
    return loadOp("FieldNoise2DScalar");
}

test("defaults: a float 2D field, Simplex, no time", () =>
{
    const { ports, errors } = noise();
    const f = ports["Field"].value;
    assert.strictEqual(f.kind, "field");
    assert.strictEqual(f.ret, "float");
    assert.strictEqual(f.dim, 2);
    assert.strictEqual(ports["Field Type"].value, "float 2D");
    assert.strictEqual(ports["Type"].value, "Simplex");
    assert.deepStrictEqual(Object.keys(errors), []);
    const out = Core.compile(f);
    assert.match(out.code, /fm_simplex2\(q\)/);
    assert.ok(out.code.indexOf("fm_simplex3(vec3(q") < 0, "time variant is not called");
});

test("every type compiles, with and without time, and calls the right function", () =>
{
    for (const type of TYPES)
        for (const timeOn of [false, true])
        {
            const { ports } = noise();
            ports["Type"].ui(type);
            ports["Time Enabled"].ui(timeOn);

            const f = ports["Field"].value;
            const code = Core.compile(f).code;
            const jitter = type === "Worley" ? ", fm_u1_jitter" : "";
            const expected = timeOn
                ? FN[type] + "3(vec3(q, fm_u1_time)" + jitter + ")"
                : FN[type] + "2(q" + jitter + ")";
            assert.ok(code.indexOf("float n = " + expected + ";") > 0, type + " time=" + timeOn + " expected " + expected);
            assert.strictEqual(code.indexOf("fm_u1_time") > 0, timeOn, type + ": time uniform only when time is enabled");
            assert.strictEqual(code.indexOf("fm_u1_jitter") > 0, type === "Worley", type + ": jitter uniform only for Worley");
        }
});

test("each type brings in exactly its helper chunks (hash first where it needs one)", () =>
{
    const wanted = {
        "Simplex": ["noise_simplex", "noise_shape"], "Value": ["noise_hash", "noise_value", "noise_shape"], "Gradient": ["noise_hash", "noise_gradient", "noise_shape"],
        "Worley": ["noise_hash", "noise_worley", "noise_shape"], "Random": ["noise_hash", "noise_basic", "noise_shape"], "Sine": ["noise_hash", "noise_basic", "noise_shape"], "Triangle": ["noise_hash", "noise_basic", "noise_shape"]
    };
    for (const type of TYPES)
    {
        const { ports } = noise();
        ports["Type"].ui(type);
        const keys = ports["Field"].value.helpers.map((h) => h.key);
        assert.deepStrictEqual(JSON.parse(JSON.stringify(keys)), wanted[type], type);
        for (const h of ports["Field"].value.helpers) assert.ok(h.code.length > 100, h.key + " has code");
    }
});

test("only structure changes make a new field; knobs never do", () =>
{
    const { ports } = noise();
    const first = ports["Field"].value;

    ports["Frequency X"].ui(3);
    ports["Offset X"].ui(2);
    ports["Offset Y"].ui(-1);
    ports["Jitter"].ui(0.2);
    ports["Time"].ui(10);
    assert.strictEqual(ports["Field"].value, first, "same descriptor object");

    ports["Type"].ui("Value");
    const second = ports["Field"].value;
    assert.notStrictEqual(second, first);
    assert.strictEqual(second.id, first.id, "id is stable per op");

    ports["Time Enabled"].ui(true);
    assert.notStrictEqual(ports["Field"].value, second);
});

test("uniform getters follow the ports live", () =>
{
    const { ports } = noise();
    ports["Type"].ui("Worley");
    ports["Time Enabled"].ui(true);
    const f = ports["Field"].value;
    const get = (name) => f.uniforms.find((u) => u.name === name).get();

    ports["Frequency X"].ui(2.5);
    ports["Offset X"].ui(1);
    ports["Offset Y"].ui(4);
    ports["Time"].ui(0.75);
    ports["Jitter"].ui(0.3);

    ports["Frequency Y"].ui(4);
    assert.deepStrictEqual(Array.from(get("frequency")), [2.5, 4], "frequency has separate x and y");
    assert.deepStrictEqual(Array.from(get("offset")), [1, 4]);
    assert.ok(!f.uniforms.some((u) => u.name === "seed"), "no seed any more");
    assert.strictEqual(get("time"), 0.75);
    assert.strictEqual(get("jitter"), 0.3);

    ports["Jitter"].ui(5);
    assert.strictEqual(get("jitter"), 1, "jitter is clamped to 0..1");
    ports["Jitter"].ui(-1);
    assert.strictEqual(get("jitter"), 0);
});

test("UI: jitter greyed out unless Worley, time greyed out unless enabled", () =>
{
    const { ports } = noise();
    assert.strictEqual(ports["Jitter"].uiAttribs.greyout, true);
    assert.strictEqual(ports["Time"].uiAttribs.greyout, true);
    ports["Type"].ui("Worley");
    assert.strictEqual(ports["Jitter"].uiAttribs.greyout, false);
    ports["Time Enabled"].ui(true);
    assert.strictEqual(ports["Time"].uiAttribs.greyout, false);
});

test("unknown type name falls back to Simplex instead of throwing", () =>
{
    const { ports } = noise();
    ports["Type"].ui("Bogus");
    assert.match(Core.compile(ports["Field"].value).code, /fm_simplex2/);
});

test("value shaping: amplitude and centre scale the output, bias is clamped, min and max follow", () =>
{
    const { ports } = noise();
    const f = ports["Field"].value;
    const get = (name) => f.uniforms.find((u) => u.name === name).get();

    assert.strictEqual(get("amplitude"), 1);
    assert.strictEqual(get("center"), 0);
    assert.strictEqual(get("bias"), 0.5);
    assert.strictEqual(ports["Min Value"].value, -1);
    assert.strictEqual(ports["Max Value"].value, 1);

    ports["Amplitude"].ui(2);
    ports["Center"].ui(0.5);
    assert.strictEqual(get("amplitude"), 2);
    assert.strictEqual(get("center"), 0.5);
    assert.strictEqual(ports["Min Value"].value, -1.5);
    assert.strictEqual(ports["Max Value"].value, 2.5);

    ports["Amplitude"].ui(-2);
    assert.strictEqual(ports["Min Value"].value, -1.5, "a negative amplitude flips the noise but not the range");
    assert.strictEqual(ports["Max Value"].value, 2.5);

    ports["Bias"].ui(3);
    assert.strictEqual(get("bias"), 1);
    ports["Bias"].ui(-3);
    assert.strictEqual(get("bias"), -1);

    assert.ok(ports["Amplitude"].group === "Value" && ports["Center"].group === "Value" && ports["Bias"].group === "Value" && ports["Inflection"].group === "Value");
    assert.ok(ports["Frequency X"].group === "Frequency" && ports["Frequency Y"].group === "Frequency");
});

test("inflection is a structure change and only adds its line when used", () =>
{
    const { ports } = noise();
    const none = ports["Field"].value;
    const code = (f) => Core.compile(f).code;
    assert.ok(code(none).indexOf("n = abs(n);") < 0 && code(none).indexOf("n = 1.0 - abs(n);") < 0, "no inflection line for None");

    ports["Inflection"].ui("Ridge");
    const ridge = ports["Field"].value;
    assert.notStrictEqual(ridge, none, "inflection makes a new field");
    assert.ok(code(ridge).indexOf("n = 1.0 - abs(n);") > 0);

    ports["Inflection"].ui("Billow");
    assert.ok(code(ports["Field"].value).indexOf("n = abs(n);") > 0);

    ports["Inflection"].ui("None");
    assert.ok(code(ports["Field"].value).indexOf("n = abs(n);") < 0);
});

test("a missing attachment shows an error and no field instead of failing to load", () =>
{
    const att = Object.assign({}, loadAttachments("FieldNoise2DScalar"));
    delete att.noise_shape_frag;
    const r = loadOp("FieldNoise2DScalar", { "attachments": att });
    assert.match(r.errors["attachments"].text, /noise_shape\.frag/);
    assert.strictEqual(r.ports["Field"].value, null);
});

test("same order of operations as VL.Fuse: position * frequency + offset, bias, inflection, scale and add", () =>
{
    const { ports } = noise();
    ports["Inflection"].ui("Ridge");
    const code = Core.compile(ports["Field"].value).code;
    const at = (t) => code.indexOf(t);
    assert.ok(at("c.p.xy * fm_u1_frequency + fm_u1_offset") > 0, "offset is added after the frequency");
    assert.ok(at("float n = ") < at("fm_bias(abs") && at("fm_bias(abs") < at("n = 1.0 - abs(n);") && at("n = 1.0 - abs(n);") < at("return n * fm_u1_amplitude + fm_u1_center;"));
    assert.ok(code.indexOf("sign(n) * fm_bias(abs(n), fm_u1_bias)") > 0, "bias works on the size, sign is kept");
});

test("min and max value are -1..1 for every type, then follow inflection, amplitude and centre", () =>
{
    const { ports } = noise();
    const range = () => [ports["Min Value"].value, ports["Max Value"].value];

    for (const type of TYPES)
    {
        ports["Type"].ui(type);
        assert.deepStrictEqual(range(), [-1, 1], type + " is -1..1 at amplitude 1, center 0");
    }
    ports["Type"].ui("Simplex");

    ports["Inflection"].ui("Ridge");
    assert.deepStrictEqual(range(), [0, 1], "1 - abs(n) of -1..1 is 0..1, not re-scaled");
    ports["Inflection"].ui("Billow");
    assert.deepStrictEqual(range(), [0, 1]);

    ports["Amplitude"].ui(2);
    ports["Center"].ui(1);
    assert.deepStrictEqual(range(), [1, 3]);

    ports["Type"].ui("Worley");
    ports["Inflection"].ui("None");
    ports["Amplitude"].ui(1);
    ports["Center"].ui(0);
    assert.deepStrictEqual(range(), [-1, 1]);
});

// ---- time loop ----------------------------------------------------------------------

function uniformValue(f, name)
{
    const out = Core.compile(f);
    const u = out.uniforms.filter((x) => x.name.slice(-name.length - 1) === "_" + name)[0];
    return u ? u.get() : undefined;
}

test("time loop is off by default and changes nothing", () =>
{
    const { ports } = noise();
    assert.strictEqual(ports["Time Loop"].value, false);
    assert.strictEqual(ports["Loop Length"].value, 10);
    assert.strictEqual(ports["Loop Evolution Amount"].value, 1);
    assert.strictEqual(ports["Time Loop"].group, "Time");
    ports["Type"].ui("Value");
    ports["Time Enabled"].ui(true);
    const code = Core.compile(ports["Field"].value).code;
    assert.ok(code.indexOf("fm_loopPeriod = fm_u") < 0 && code.indexOf("loopScale") < 0, "no loop code without Time Loop");
    assert.ok(/fm_value3\(vec3\(q, fm_u\d+_time\)\)/.test(code));
});

test("time loop: lattice types wrap the time cell, the period is a whole number of cells, at least 2", () =>
{
    const r = noise();
    const p = r.ports;
    p["Type"].ui("Gradient");
    p["Time Enabled"].ui(true);
    p["Time Loop"].ui(true);
    p["Loop Length"].ui(8);
    p["Loop Evolution Amount"].ui(0.5);
    let f = p["Field"].value;
    const code = Core.compile(f).code;
    assert.ok(/fm_loopPeriod = fm_u\d+_loopPeriod;/.test(code));
    assert.ok(/fm_loopPeriod = 0\.0;/.test(code), "put back after the call");
    assert.ok(/fm_gradient3\(vec3\(q, fm_u\d+_time \* fm_u\d+_loopScale\)\)/.test(code));
    assert.strictEqual(uniformValue(f, "loopPeriod"), 4);
    assert.strictEqual(uniformValue(f, "loopScale"), 0.5, "4 cells in 8 seconds");

    p["Loop Evolution Amount"].ui(0.01);
    assert.strictEqual(uniformValue(f, "loopPeriod"), 2, "never fewer than 2 cells");
    p["Loop Length"].ui(7.5);
    p["Loop Evolution Amount"].ui(1);
    assert.strictEqual(uniformValue(f, "loopPeriod"), 8, "7.5 rounds to 8 cells");
    assert.ok(Math.abs(uniformValue(f, "loopScale") - 8 / 7.5) < 1e-12, "the loop is still exactly 7.5 seconds long");
    assert.deepStrictEqual(Object.keys(r.errors), [], "no error while looping a lattice type");
});

test("time loop: time is reduced to one loop, also for negative time", () =>
{
    const r = noise();
    const p = r.ports;
    p["Type"].ui("Value");
    p["Time Enabled"].ui(true);
    p["Time Loop"].ui(true);
    p["Loop Length"].ui(4);
    const f = p["Field"].value;
    p["Time"].ui(1.5);
    assert.strictEqual(uniformValue(f, "time"), 1.5);
    p["Time"].ui(9.5);
    assert.strictEqual(uniformValue(f, "time"), 1.5);
    p["Time"].ui(-2.5);
    assert.strictEqual(uniformValue(f, "time"), 1.5);
});

test("time loop: sine covers whole periods, triangle needs no hash wrap", () =>
{
    const p = noise().ports;
    p["Type"].ui("Sine");
    p["Time Enabled"].ui(true);
    p["Time Loop"].ui(true);
    p["Loop Length"].ui(4);
    let f = p["Field"].value;
    assert.ok(Math.abs(uniformValue(f, "loopScale") - Math.PI) < 1e-12, "4 periods of pi in 4 seconds");
    assert.ok(Core.compile(f).code.indexOf("fm_loopPeriod = fm_u") < 0);
    p["Type"].ui("Triangle");
    f = p["Field"].value;
    assert.strictEqual(uniformValue(f, "loopScale"), 1);
});

test("time loop: Simplex and Random cannot loop, which is reported", () =>
{
    for (const type of ["Simplex", "Random"])
    {
        const r = noise();
        r.ports["Type"].ui(type);
        r.ports["Time Enabled"].ui(true);
        r.ports["Time Loop"].ui(true);
        assert.strictEqual(r.errors["loopType"].level, 2, type);
        assert.ok(r.errors["loopType"].text.indexOf(type) >= 0);
        assert.strictEqual(r.ports["Field"].value.kind, "field", "still outputs a field");
        r.ports["Time Loop"].ui(false);
        assert.strictEqual(r.errors["loopType"], undefined);
    }
});

test("time loop: ports grey out until they matter", () =>
{
    const r = noise();
    const p = r.ports;
    assert.strictEqual(p["Time Loop"].uiAttribs.greyout, true);
    p["Time Enabled"].ui(true);
    assert.strictEqual(p["Time Loop"].uiAttribs.greyout, false);
    assert.strictEqual(p["Loop Length"].uiAttribs.greyout, true);
    p["Time Loop"].ui(true);
    assert.strictEqual(p["Loop Length"].uiAttribs.greyout, false);
    assert.strictEqual(p["Loop Evolution Amount"].uiAttribs.greyout, false);
});

test("loop progress and loop cycle outputs follow Time", () =>
{
    const r = noise();
    const p = r.ports;
    assert.strictEqual(p["Loop Progress"].value, 0);
    p["Type"].ui("Value");
    p["Time Enabled"].ui(true);
    p["Time Loop"].ui(true);
    p["Loop Length"].ui(4);
    p["Time"].ui(1);
    assert.strictEqual(p["Loop Progress"].value, 0.25);
    p["Time"].ui(3);
    assert.strictEqual(p["Loop Progress"].value, 0.75);
    assert.strictEqual(p["Loop Cycle"].triggered, 0);
    p["Time"].ui(4.5);
    assert.strictEqual(p["Loop Progress"].value, 0.125);
    assert.strictEqual(p["Loop Cycle"].triggered, 1, "fires when the loop starts again");
    p["Time"].ui(6);
    assert.strictEqual(p["Loop Cycle"].triggered, 1, "not again inside the same loop");
    p["Time"].ui(12.25);
    assert.strictEqual(p["Loop Cycle"].triggered, 2);
    p["Time"].ui(10);
    assert.strictEqual(p["Loop Cycle"].triggered, 3, "going backwards over a loop boundary fires too");
    p["Time"].ui(-1);
    assert.strictEqual(p["Loop Progress"].value, 0.75, "negative time wraps");

    p["Loop Length"].ui(2);
    const before = p["Loop Cycle"].triggered;
    p["Loop Length"].ui(8);
    assert.strictEqual(p["Loop Cycle"].triggered, before, "changing the length does not fire");

    p["Time Loop"].ui(false);
    assert.strictEqual(p["Loop Progress"].value, 0, "0 when not looping");
});
