// Generates test/out/harness.html: a self-contained WebGL2 page that compiles the REAL
// shaders FieldMotion produces and checks what they draw.
//
// The shaders are captured from the actual ops: the noise op builds the field, the renderer
// op compiles it and hands a fragment shader to a recording CGL stub (see helpers.js).
// The page then wraps that source the way cables does (version line, IN/UNI/outColor
// macros), draws it, reads the pixels back and checks them.
//
//   node test/gen-harness.js     then open test/out/harness.html in a browser
//   window.__report holds the result when window.__done is true.

const fs = require("fs");
const path = require("path");
const { loadCore, loadOp, loadAttachments, makeCglStub, makeSharedPatch, makeParticleChain, root } = require("./helpers");

const Core = loadCore();
const TILE = 160;

let nextId = 500;
function field(ret, dim, body)
{
    return Core.make({ "id": nextId++, "label": "harness", "ret": ret, "dim": dim, "body": body });
}

// Run the renderer op on a field with some port settings and capture what it would give cables
// uniform values as plain JSON, typed arrays (array uniforms) become normal arrays
function plain(v)
{
    return ArrayBuffer.isView(v) ? Array.from(v) : JSON.parse(JSON.stringify(v));
}

function capture(name, theField, settings, extra, opName)
{
    const stub = makeCglStub();
    const r = loadOp(opName || "FieldToTexture2D", { "CGL": stub.CGL });
    // the cases below are written for a 0..4 range, the op's own default is -1..1
    r.ports["X Min"].ui(0); r.ports["X Max"].ui(4); r.ports["Y Min"].ui(0); r.ports["Y Max"].ui(4);
    r.ports["Width"].ui(TILE);
    r.ports["Height"].ui(TILE);
    for (const k of Object.keys(settings || {})) r.ports[k].ui(settings[k]);
    r.ports["Field"].ui(theField);
    if (r.ports["Render"]) r.ports["Render"].onTriggered();
    else
    {
        // a viz op: the editor gives it a preview area, then calls its pre-frame hook
        r.op.renderVizLayer({ "drawImage": () => {}, "fillRect": () => {} }, { "x": 0, "y": 0, "width": 100, "height": 100 });
        r.clock.t += 100;
        r.op.onAnimFramePre();
    }
    if (Object.keys(r.errors).length) throw new Error(name + ": renderer reported " + JSON.stringify(r.errors));

    const shader = stub.log.shaders[stub.log.shaders.length - 1];
    const uniforms = Object.keys(shader.uniforms).map((n) => ({
        "name": n,
        "type": shader.uniforms[n].type,
        "value": plain(shader.uniforms[n].value)
    }));
    return Object.assign({ "name": name, "frag": shader.frag, "vert": shader.vert, "uniforms": uniforms }, extra || {});
}

const cases = [];
const checks = [];

// ---- noise: every type, time off and on, at two times ------------------------------
const NOISE = ["Simplex", "Value", "Gradient", "Worley", "Random", "Sine", "Triangle"];
for (const type of NOISE)
{
    for (const timeOn of [false, true])
    {
        const names = [];
        for (const t of [0.5, 1.25])
        {
            const noise = loadOp("FieldNoise2DScalar");
            noise.ports["Type"].ui(type);
            noise.ports["Time Enabled"].ui(timeOn);
            noise.ports["Time"].ui(t);
            const name = "noise " + type + (timeOn ? " time=" + t : " no time (t=" + t + ")");
            cases.push(capture(name, noise.ports["Field"].value, {}, { "noise": { "type": type, "timeOn": timeOn } }));
            names.push(name);
        }
        checks.push({ "kind": timeOn ? "different" : "identical", "a": names[0], "b": names[1], "min": 0.01 });
    }
}

// ---- noise: time loop. The field at t and t + Loop Length must be the same, t + half must not
for (const type of ["Value", "Gradient", "Worley", "Sine", "Triangle"])
{
    for (const [length, amount] of [[4, 1], [7.5, 0.6]])
    {
        const names = [];
        for (const t of [0.7, 0.7 + length, 0.7 + 3 * length, 0.7 + length / 2])
        {
            const noise = loadOp("FieldNoise2DScalar");
            noise.ports["Type"].ui(type);
            noise.ports["Time Enabled"].ui(true);
            noise.ports["Time Loop"].ui(true);
            noise.ports["Loop Length"].ui(length);
            noise.ports["Loop Evolution Amount"].ui(amount);
            noise.ports["Time"].ui(t);
            const name = "noise loop " + type + " L=" + length + " t=" + t;
            cases.push(capture(name, noise.ports["Field"].value, {}, { "noise": { "type": type, "timeOn": true } }));
            names.push(name);
        }
        checks.push({ "kind": "identical", "a": names[0], "b": names[1] });
        checks.push({ "kind": "identical", "a": names[0], "b": names[2] });
        // Sine and Triangle are periodic themselves: a loop of N whole periods repeats every length / N,
        // so with an even N the half way point is the same picture again. Only the lattice types differ there.
        if (["Sine", "Triangle"].indexOf(type) < 0 || amount === 0.6)
            checks.push({ "kind": "different", "a": names[0], "b": names[3], "min": 0.01 });
    }
}

// ---- noise: frequency and offset really move the pattern ----------------------
{
    const base = loadOp("FieldNoise2DScalar");
    cases.push(capture("noise Simplex base", base.ports["Field"].value));
    const moved = loadOp("FieldNoise2DScalar");
    moved.ports["Offset X"].ui(1.3);
    cases.push(capture("noise Simplex offset", moved.ports["Field"].value));
    const faster = loadOp("FieldNoise2DScalar");
    faster.ports["Frequency X"].ui(3);
    cases.push(capture("noise Simplex freq 3", faster.ports["Field"].value));
    for (const other of ["noise Simplex offset", "noise Simplex freq 3"])
        checks.push({ "kind": "different", "a": "noise Simplex base", "b": other, "min": 0.05 });
}

// ---- noise: value shaping (amplitude, centre, bias, inflection) ----------------------
// "range" is the range the values must stay in, "skipMean" is for shapes that are not centred.
function shaped(name, settings, noiseInfo)
{
    const noise = loadOp("FieldNoise2DScalar");
    for (const k of Object.keys(settings)) noise.ports[k].ui(settings[k]);
    cases.push(capture(name, noise.ports["Field"].value, {}, { "noise": Object.assign({ "type": "Simplex" }, noiseInfo) }));
    return noise;
}
shaped("shape amplitude 0.5 centre 0.5", { "Amplitude": 0.5, "Center": 0.5 }, { "range": [0, 1], "skipMean": true });
shaped("shape ridge", { "Inflection": "Ridge" }, { "range": [0, 1], "skipMean": true });
shaped("shape billow", { "Inflection": "Billow" }, { "range": [0, 1], "skipMean": true });
shaped("shape worley ridge", { "Type": "Worley", "Inflection": "Ridge" }, { "range": [0, 1], "skipMean": true });
shaped("shape bias 0.8", { "Bias": 0.8 }, { "range": [-1, 1], "skipMean": true });
shaped("shape bias -0.8", { "Bias": -0.8 }, { "range": [-1, 1], "skipMean": true });
shaped("shape negative amplitude", { "Amplitude": -1 }, { "range": [-1, 1] });
{
    const m = loadOp("FieldNoise2DScalar");
    m.ports["Amplitude"].ui(0.5); m.ports["Center"].ui(0.5);
    if (m.ports["Min Value"].value !== 0 || m.ports["Max Value"].value !== 1) throw new Error("min and max value outputs are wrong");
}

// fm_bias against the formula, through a tiny field that carries the real shape chunk
const shapeSource = loadAttachments("FieldNoise2DScalar").noise_shape_frag;
function biasField(control)
{
    return Core.make({ "id": nextId++, "label": "bias", "ret": "float", "dim": 2, "helpers": [{ "key": "noise_shape", "code": shapeSource }], "body": "return fm_bias(c.p.x * 0.25, " + control.toFixed(3) + ");" });
}
const BIAS_JS = "function(x, k){ var a = Math.min(0.999, Math.max(0.001, Math.abs(k))); var r = x / ((1 / a - 2) * (1 - x) + 1); return k >= 0 ? r : 1 - r; }";
for (const k of [0.5, 0.8, 0.2, -0.8, 0.95])
    cases.push(capture("bias curve " + k, biasField(k), { "Value Range": "0to1 BlackToWhite" },
        { "expect": "(u, v) => { const g = (" + BIAS_JS + ")(u, " + k + "); return [g, g, g]; }", "tolerance": 3 }));

// ---- sample point: crosshair drawn on the image, raw value from the second pass ----
const CROSS_JS = "(u, v) => { const px = TILE; const d = (a) => Math.abs(a); const dx = d((u - 0.5) * px), dy = d((v - 0.5) * px);" +
    " const arm = (x, y, w) => y <= w && x >= 3 - w && x <= 12 + w;" +
    " const core = arm(dx, dy, 0.75) || arm(dy, dx, 0.75), halo = arm(dx, dy, 1.75) || arm(dy, dx, 1.75);" +
    " const g = u; return core ? [1, 1, 1] : halo ? [0, 0, 0] : [g, g, g]; }";
cases.push(capture("sample crosshair in the middle", field("float", 2, "return c.p.x * 0.25;"),
    { "Value Range": "0to1 BlackToWhite", "Sample Point": true, "Sample U": 0.5, "Sample V": 0.5 }, { "expect": CROSS_JS, "tolerance": 3 }));
cases.push(capture("sample point off draws no crosshair", field("float", 2, "return c.p.x * 0.25;"),
    { "Value Range": "0to1 BlackToWhite", "Sample Point": false }, { "expect": "(u, v) => [u, u, u]", "tolerance": 3 }));
cases.push(capture("sample raw float 2D", field("float", 2, "return c.p.x * 3.0 + c.p.y - 7.5;"),
    { "Sample Point": true, "Sample U": 0.25, "Sample V": 0.75 }, { "sampleRaw": [1 * 3 + 3 - 7.5, 1 * 3 + 3 - 7.5, 1 * 3 + 3 - 7.5] }));
cases.push(capture("sample raw vec3 3D with Z", field("vec3", 3, "return vec3(c.p.x, c.p.y * 2.0, c.p.z - 3.0);"),
    { "Sample Point": true, "Sample U": 0.25, "Sample V": 0.75, "Z": 0.5 }, { "sampleRaw": [1, 6, -2.5] }));
cases.push(capture("sample raw vec2 is red green only", field("vec2", 2, "return vec2(c.p.x, c.p.y);"),
    { "Sample Point": true, "Sample U": 0.5, "Sample V": 0.5 }, { "sampleRaw": [2, 2, 0] }));
cases.push(capture("sample raw follows Flip Y", field("float", 2, "return c.p.y;"),
    { "Sample Point": true, "Sample U": 0.5, "Sample V": 0.25, "Flip Y": true }, { "sampleRaw": [3, 3, 3] }));

// ---- gradient and curl: the real numbers, read back through the sample point -----------
// Step size 0.01, so the three modes differ by their known errors: forward is off by h * f'' / 2.
function diffCase(name, opName, outPort, input, settings, sampleSettings, expected)
{
    const op = loadOp(opName);
    for (const k of Object.keys(settings)) op.ports[k].ui(settings[k]);
    op.ports["Field"].ui(input);
    if (!op.ports[outPort].value) throw new Error(name + ": " + JSON.stringify(op.errors));
    cases.push(capture(name, op.ports[outPort].value, sampleSettings, { "sampleRaw": expected }));
}
const AT_1_3 = { "Sample Point": true, "Sample U": 0.25, "Sample V": 0.75 };   // x = 1, y = 3
const POLY = "return c.p.x * c.p.x + 3.0 * c.p.y;";
diffCase("gradient central, x*x + 3y", "FieldGradient", "Gradient", field("float", 2, POLY), { "Step Size": 0.01 }, AT_1_3, [2, 3, 0]);
diffCase("gradient forward is off by h", "FieldGradient", "Gradient", field("float", 2, POLY), { "Step Size": 0.01, "Mode": "Forward Difference" }, AT_1_3, [2.01, 3, 0]);
diffCase("gradient five point is exact for x^4", "FieldGradient", "Gradient", field("float", 2, "return c.p.x * c.p.x * c.p.x * c.p.x + c.p.y * c.p.y * c.p.y * c.p.y;"), { "Step Size": 0.01, "Mode": "Five Point Stencil" }, AT_1_3, [4, 108, 0]);
diffCase("gradient central is off by h squared for x^4", "FieldGradient", "Gradient", field("float", 2, "return c.p.x * c.p.x * c.p.x * c.p.x;"), { "Step Size": 0.1 }, AT_1_3, [4.04, 0, 0]);
diffCase("gradient 3D x*y*z", "FieldGradient", "Gradient", field("float", 3, "return c.p.x * c.p.y * c.p.z;"), { "Step Size": 0.01 }, Object.assign({ "Z": 0.5 }, AT_1_3), [1.5, 0.5, 3]);
diffCase("curl2d is the gradient turned 90 degrees", "FieldCurl2D", "Curl", field("float", 2, POLY), { "Step Size": 0.01 }, AT_1_3, [3, -2, 0]);
diffCase("curl2d of a 3D scalar uses the z slice", "FieldCurl2D", "Curl", field("float", 3, "return c.p.x * c.p.y * c.p.z;"), { "Step Size": 0.01 }, Object.assign({ "Z": 0.5 }, AT_1_3), [0.5, -1.5, 0]);

// ---- arrows ------------------------------------------------------------------------
// 160 pixel tile, 4 by 4 arrows: centres at 32, 64, 96, 128. Max Arrow Size 0.8 makes the longest
// arrow 25.6 pixels, so the tip is 12.8 from the centre. A probe is [dx, dy, "on" | "off" | [r, g, b]]
// in pixels from the arrow centre at (64, 64), with dy upwards.
function arrow(name, body, settings, probes, ret)
{
    cases.push(capture(name, field(ret || "vec2", 2, body), Object.assign({ "Grid X": 4, "Grid Y": 4 }, settings || {}),
        { "probes": probes.map((p) => ({ "x": 64 + p[0], "y": 64 + p[1], "want": p[2] })) }, "FieldToArrowTexture2D"));
}
arrow("arrow right, unit", "return vec2(3.0, 0.0);", {}, [[0, 0, "on"], [10, 0, "on"], [-10, 0, "on"], [16, 0, "off"], [0, 6, "off"], [3, 4, "on"], [-6, 4, "off"], [16, 16, "off"]]);
arrow("arrow head on: wider than the shaft near the tip", "return vec2(3.0, 0.0);", {}, [[6, 2, "on"]]);
arrow("arrow head off: plain line", "return vec2(3.0, 0.0);", { "Arrow Head": false }, [[6, 2, "off"], [0, 0, "on"], [12, 0, "on"], [-12, 0, "on"], [16, 0, "off"], [0, 6, "off"]]);
arrow("arrow head off, pointing up", "return vec2(0.0, 1.0);", { "Arrow Head": false }, [[0, 12, "on"], [0, -12, "on"], [2, 8, "off"]]);
arrow("arrow head off, scaled by strength", "return vec2(0.5, 0.0);", { "Arrow Head": false, "Scale By Strength": true, "Max Strength": 1 }, [[5, 0, "on"], [10, 0, "off"]]);
arrow("arrow up, unit", "return vec2(0.0, 0.2);", {}, [[0, 10, "on"], [0, -10, "on"], [0, 16, "off"], [10, 0, "off"], [4, 3, "on"], [4, -3, "off"]]);
arrow("arrow diagonal, unit", "return vec2(1.0, 1.0);", {}, [[0, 0, "on"], [7, 7, "on"], [-7, -7, "on"], [7, -7, "off"], [-7, 7, "off"]]);
arrow("arrow short when scaled by strength", "return vec2(0.5, 0.0);", { "Scale By Strength": true, "Max Strength": 1 }, [[3, 0, "on"], [10, 0, "off"]]);
arrow("arrow full length when strength is above max", "return vec2(9.0, 0.0);", { "Scale By Strength": true, "Max Strength": 1 }, [[10, 0, "on"], [16, 0, "off"]]);
arrow("arrow unit ignores strength", "return vec2(0.5, 0.0);", {}, [[10, 0, "on"]]);
arrow("arrow flip Y points down", "return vec2(0.0, 1.0);", { "Flip Y": true }, [[2, -8, "on"], [2, 8, "off"]]);
arrow("arrow follows the image aspect, not the field numbers", "return vec2(1.0, 1.0);", { "Y Max": 8 }, [[9, 4, "on"], [4, 9, "off"]]);
arrow("arrow transparent: arrow is solid, background is clear", "return vec2(3.0, 0.0);", { "Transparent": true }, [[0, 0, "solid"], [10, 0, "solid"], [16, 0, "clear"], [0, 6, "clear"], [16, 16, "clear"], [-64, -64, "clear"]]);
arrow("arrow opaque mode is fully opaque", "return vec2(3.0, 0.0);", {}, [[0, 0, "solid"], [16, 16, "solid"], [-64, -64, "solid"]]);
arrow("arrow transparent keeps the colour", "return vec2(1.0, 0.0);", { "Transparent": true, "Colour By Vector": true }, [[0, 0, [255, 26, 26]]]);
for (const [size, onAt, offAt] of [[3, [135, 80], [150, 80]], [1, null, [135, 80]]])
    cases.push(capture("arrow overlap size " + size, field("vec2", 2, "return distance(c.p.xy, vec2(2.0, 2.0)) < 0.2 ? vec2(1.0, 0.0) : vec2(0.0);"),
        { "Grid X": 3, "Grid Y": 3, "Max Arrow Size": size },
        { "probes": [{ "x": offAt[0], "y": offAt[1], "want": "off" }, { "x": 80, "y": 80, "want": "on" }].concat(onAt ? [{ "x": onAt[0], "y": onAt[1], "want": "on" }, { "x": 25, "y": 80, "want": "on" }, { "x": 130, "y": 100, "want": "off" }] : []) }, "FieldToArrowTexture2D"));
arrow("arrow size 5 overlap draws without errors", "return vec2(1.0, 0.0);", { "Max Arrow Size": 5 }, [[0, 0, "on"]]);
cases.push(capture("arrow sample crosshair over no arrows", field("vec2", 2, "return vec2(0.0);"), { "Grid X": 4, "Grid Y": 4, "Sample Point": true, "Sample U": 0.5, "Sample V": 0.5 },
    { "probes": [{ "x": 86, "y": 80, "want": "on" }, { "x": 86, "y": 74, "want": "off" }, { "x": 40, "y": 40, "want": "off" }] }, "FieldToArrowTexture2D"));
cases.push(capture("arrow sample crosshair is solid when transparent", field("vec2", 2, "return vec2(0.0);"), { "Transparent": true, "Sample Point": true, "Sample U": 0.5, "Sample V": 0.5 },
    { "probes": [{ "x": 86, "y": 80, "want": "solid" }, { "x": 40, "y": 40, "want": "clear" }] }, "FieldToArrowTexture2D"));
cases.push(capture("arrow sample raw vec2", field("vec2", 2, "return c.p.xy * vec2(1.0, -2.0);"), { "Sample Point": true, "Sample U": 0.25, "Sample V": 0.75 }, { "sampleRaw": [1, -6, 0] }, "FieldToArrowTexture2D"));
cases.push(capture("arrow sample raw vec3 with Z", field("vec3", 3, "return vec3(c.p.x, c.p.y, c.p.z * 4.0);"), { "Sample Point": true, "Sample U": 0.25, "Sample V": 0.75, "Z": 0.5 }, { "sampleRaw": [1, 3, 2] }, "FieldToArrowTexture2D"));
arrow("arrow no edge gap: arrows sit on the border", "return vec2(1.0, 0.0);", { "Grid X": 3, "Grid Y": 3, "Gap At Edge": false }, [[-64, -64, "on"], [16, 16, "on"], [-16, -16, "off"]]);
arrow("arrow no edge gap: one arrow is centred", "return vec2(1.0, 0.0);", { "Grid X": 1, "Grid Y": 1, "Gap At Edge": false }, [[16, 16, "on"], [-60, -60, "off"]]);
arrow("arrow zero vector draws nothing", "return vec2(0.0);", {}, [[0, 0, "off"], [10, 0, "off"]]);
arrow("arrow colour red for x", "return vec2(1.0, 0.0);", { "Colour By Vector": true }, [[0, 0, [255, 26, 26]]]);
arrow("arrow colour blue for y", "return vec2(0.0, -1.0);", { "Colour By Vector": true }, [[0, 0, [26, 26, 255]]]);
arrow("arrow colour grey floor for a tiny vector", "return vec2(0.001, 0.0);", { "Colour By Vector": true }, [[0, 0, [26, 26, 26]]]);
arrow("arrow colour half strength", "return vec2(0.5, 0.5);", { "Colour By Vector": true, "Max Strength": 1 }, [[0, 0, [128, 26, 128]]]);
arrow("arrow every grid point has one, borders are empty", "return vec2(1.0, 0.0);", { "Grid X": 4, "Grid Y": 4 },
    [[-32, -32, "on"], [-32, 64, "on"], [64, 64, "on"], [-64, -64, "off"], [-48, -48, "off"], [32, 32, "on"], [-64, 0, "off"]]);
arrow("arrow vec3 field uses xy", "return vec3(1.0, 0.0, 5.0);", {}, [[10, 0, "on"], [0, 10, "off"]], "vec3");
cases.push(capture("arrow 3D field takes the Z slice", Core.make({ "id": nextId++, "label": "z", "ret": "vec3", "dim": 3, "body": "return vec3(c.p.z, 0.0, 0.0);" }),
    { "Grid X": 4, "Grid Y": 4, "Z": 1 }, { "probes": [{ "x": 74, "y": 64, "want": "on" }] }, "FieldToArrowTexture2D"));
cases.push(capture("arrow 3D field at z=0 has zero vectors", Core.make({ "id": nextId++, "label": "z", "ret": "vec3", "dim": 3, "body": "return vec3(c.p.z, 0.0, 0.0);" }),
    { "Grid X": 4, "Grid Y": 4, "Z": 0 }, { "probes": [{ "x": 74, "y": 64, "want": "off" }] }, "FieldToArrowTexture2D"));
{
    // a real chain: noise -> gradient -> arrows, and noise -> curl -> arrows
    const shared = makeSharedPatch();
    const noise = loadOp("FieldNoise2DScalar", { "sharedPatch": shared });
    const grad = loadOp("FieldGradient", { "sharedPatch": shared }); grad.ports["Field"].ui(noise.ports["Field"].value);
    cases.push(capture("arrows of a noise gradient", grad.ports["Gradient"].value, { "Grid X": 12, "Grid Y": 12, "Colour By Vector": true, "Scale By Strength": true, "Max Strength": 2 }, { "arrowsShown": true }, "FieldToArrowTexture2D"));
    // regression: gradient noise overshoots 1 and was clamped flat, which left cells with no arrow
    for (const mode of ["Central Difference", "Forward Difference", "Five Point Stencil"])
    {
        const sh = makeSharedPatch();
        const nz = loadOp("FieldNoise2DScalar", { "sharedPatch": sh });
        nz.ports["Type"].ui("Gradient"); nz.ports["Frequency X"].ui(2); nz.ports["Frequency Y"].ui(2); nz.ports["Time Enabled"].ui(true); nz.ports["Time"].ui(143.97);
        const gr = loadOp("FieldGradient", { "sharedPatch": sh }); gr.ports["Mode"].ui(mode); gr.ports["Field"].ui(nz.ports["Field"].value);
        cases.push(capture("every cell has an arrow, gradient noise " + mode, gr.ports["Gradient"].value, { "Grid X": 24, "Grid Y": 24, "Width": 512, "Height": 512 }, { "everyArrow": 24 }, "FieldToArrowTexture2D"));
    }
    const shared2 = makeSharedPatch();
    const noise2 = loadOp("FieldNoise2DScalar", { "sharedPatch": shared2 });
    const curl = loadOp("FieldCurl2D", { "sharedPatch": shared2 }); curl.ports["Field"].ui(noise2.ports["Field"].value);
    cases.push(capture("arrows of a noise curl", curl.ports["Curl"].value, { "Grid X": 12, "Grid Y": 12, "Colour By Vector": true }, { "arrowsShown": true }, "FieldToArrowTexture2D"));
}

// ---- particles: ApplyVectorFieldToSwarmParticles on a 2x2 particle texture ---------------
// four particles: 0 alive at (1,0,0) at rest, 1 alive at (0,2,0) moving, 2 dead (time left 0),
// 3 alive at the origin. Velocity w is the kill flag and must come through unchanged.
const DT = 0.02;
const PARTICLES = {
    "size": 2,
    "pos": [[1, 0, 0, 1], [0, 2, 0, 1], [1, 0, 0, 1], [0, 0, 0, 1]],
    "vel": [[0, 0, 0, 1], [1, 1, 1, 1], [5, 5, 5, 1], [0.5, 0, 0, 1]],
    "timing": [[1, 2, 0, 0], [0.5, 2, 0, 0], [0, 2, 0, 0], [1, 2, 0, 0]]
};
const SWIRL = "return vec3(c.p.y, -c.p.x, 1.0);";
function swirl(p, z) { return [p[1], -p[0], z === undefined ? 1 : z]; }
function mixv(a, b, k) { return a.map((v, i) => v + (b[i] - v) * k); }
function particleCase(name, settings, body, expectFn, tol)
{
    const patch = makeSharedPatch();
    makeParticleChain(patch, 2);
    const stub = makeCglStub();
    const r = loadOp("ApplyVectorFieldToSwarmParticles", { "CGL": stub.CGL, "sharedPatch": patch });
    for (const k of Object.keys(settings || {})) r.ports[k].ui(settings[k]);
    r.ports["Field"].ui(field("vec3", 3, body));
    r.ports["Render"].onTriggered();
    if (Object.keys(r.errors).length) throw new Error(name + ": " + JSON.stringify(r.errors));
    const shader = stub.log.shaders[stub.log.shaders.length - 1];
    const uniforms = Object.keys(shader.uniforms).map((n) => ({ "name": n, "type": shader.uniforms[n].type, "value": plain(shader.uniforms[n].value) }));
    const expect = PARTICLES.vel.map((v, i) => (expectFn(i, PARTICLES.pos[i], v) || v.slice(0, 3)).concat([v[3]]));
    cases.push({ "name": "particles " + name, "frag": shader.frag, "vert": shader.vert, "uniforms": uniforms, "particles": Object.assign({ "expect": expect, "tolerance": tol || 1e-4 }, PARTICLES) });
}
const ALIVE = [true, true, false, true];
const FREEZE = (settings) => Object.assign({ "Strength": 2 }, settings);
particleCase("force adds field * strength * dt", { "Mode": "Force", "Strength": 2 }, SWIRL,
    (i, p, v) => ALIVE[i] ? v.slice(0, 3).map((x, k) => x + swirl(p)[k] * 2 * DT) : null);
particleCase("velocity sets the velocity", { "Mode": "Velocity", "Strength": 2 }, SWIRL,
    (i, p) => ALIVE[i] ? swirl(p).map((x) => x * 2) : null);
particleCase("steer eases towards the field", { "Mode": "Steer", "Strength": 2, "Responsiveness": 5 }, SWIRL,
    (i, p, v) => ALIVE[i] ? mixv(v.slice(0, 3), swirl(p).map((x) => x * 2), 1 - Math.exp(-5 * DT)) : null);
particleCase("velocity at blend 0.5", { "Mode": "Velocity", "Blend": 0.5 }, SWIRL,
    (i, p, v) => ALIVE[i] ? mixv(v.slice(0, 3), swirl(p), 0.5) : null);
particleCase("velocity at blend 0 changes nothing", { "Mode": "Velocity", "Blend": 0 }, SWIRL, () => null);
particleCase("max speed limits the result", { "Mode": "Velocity", "Strength": 2, "Max Speed": 1 }, SWIRL,
    (i, p) => { if (!ALIVE[i]) return null; const f = swirl(p).map((x) => x * 2); const l = Math.hypot(f[0], f[1], f[2]); return f.map((x) => l > 1 ? x / l : x); });
particleCase("amount z 0 flattens the field", { "Mode": "Velocity", "Amount Z": 0 }, SWIRL,
    (i, p) => ALIVE[i] ? [swirl(p)[0], swirl(p)[1], 0] : null);
particleCase("midpoint reads half a step ahead", { "Mode": "Velocity", "Midpoint Sample": true }, SWIRL,
    (i, p) => { if (!ALIVE[i]) return null; const f = swirl(p); return swirl([p[0] + 0.5 * DT * f[0], p[1] + 0.5 * DT * f[1], p[2] + 0.5 * DT * f[2]]); });
particleCase("age filter skips particles outside the range", { "Mode": "Velocity", "Use Age Filter": true, "Min Age": 0.6, "Max Age": 1 }, SWIRL,
    (i, p) => i === 1 ? swirl(p) : null);   // particle 1 is at age 0.75, particle 0 and 3 at 0.5
particleCase("zone filter fades with distance", { "Mode": "Velocity", "Use Zone Filter": true, "Range": 3, "Falloff": 1 }, SWIRL,
    (i, p, v) =>
    {
        if (!ALIVE[i]) return null;
        const t = Math.min(1, Math.hypot(p[0], p[1], p[2]) / 3);
        const infl = 1 - t * t * (3 - 2 * t);
        return mixv(v.slice(0, 3), swirl(p), infl);
    });
particleCase("the field sees age, id, time and delta time", { "Mode": "Velocity" }, "return vec3(c.age + c.id, c.time, c.dt);",
    (i) => ALIVE[i] ? [(i === 1 ? 0.75 : 0.5) + i, 2.5, DT] : null);
particleCase("the field sees the particle velocity", { "Mode": "Velocity" }, "return c.vel * 2.0;",
    (i, p, v) => ALIVE[i] ? v.slice(0, 3).map((x) => x * 2) : null);

// ---- FieldJoin, FieldRemapValue, FieldSDFPoints2DScalar: numbers read back at x = 1, y = 3 ----
// build(patch) makes the ops in one shared patch and returns the field to read
function valueCase(name, build, expected, tol)
{
    const patch = makeSharedPatch();
    const f = build(patch);
    if (!f) throw new Error(name + ": no field");
    // a scalar field reads back as (v, v, v)
    const want = f.ret === "float" ? [expected[0], expected[0], expected[0]] : expected;
    cases.push(capture(name, f, AT_1_3, { "sampleRaw": want }));
}
function ops(patch, name, settings)
{
    const r = loadOp(name, { "sharedPatch": patch });
    for (const k of Object.keys(settings || {})) r.ports[k].ui(settings[k]);
    return r;
}
// the fields A = 2 (x + 1), B = 3 (y) at the sample point
function joinCase(operation, expected, settings, a, b)
{
    valueCase("join " + operation + (settings ? " " + JSON.stringify(settings) : ""), (patch) =>
    {
        const j = ops(patch, "FieldJoin", Object.assign({ "Operation": operation }, settings || {}));
        j.ports["Field A"].ui(a || field("float", 2, "return c.p.x + 1.0;"));
        j.ports["Field B"].ui(b || field("float", 2, "return c.p.y;"));
        return j.ports["Field"].value;
    }, expected);
}
function smoothMin(a, b, k) { const h = Math.min(1, Math.max(0, 0.5 + 0.5 * (b - a) / k)); return b + (a - b) * h - k * h * (1 - h); }
joinCase("Add", [5, 0, 0]);
joinCase("Subtract", [-1, 0, 0]);
joinCase("Multiply", [6, 0, 0]);
joinCase("Divide", [2 / 3, 0, 0]);
joinCase("Divide", [-2 / 3, 0, 0], null, null, field("float", 2, "return -c.p.y;"));
joinCase("Min", [2, 0, 0]);
joinCase("Max", [3, 0, 0]);
joinCase("Average", [2.5, 0, 0]);
joinCase("Difference", [1, 0, 0]);
joinCase("Mix", [2.25, 0, 0], { "Mix Amount": 0.25 });
joinCase("Power", [8, 0, 0], null, field("float", 2, "return c.p.x + 1.0;"), field("float", 2, "return 3.0;"));
joinCase("Power", [-8, 0, 0], null, field("float", 2, "return -(c.p.x + 1.0);"), field("float", 2, "return 3.0;"));
joinCase("Modulo", [1, 0, 0], null, field("float", 2, "return c.p.y;"), field("float", 2, "return c.p.x + 1.0;"));
joinCase("Modulo", [1, 0, 0], null, field("float", 2, "return -c.p.y;"), field("float", 2, "return c.p.x + 1.0;"));
joinCase("Smooth Min", [smoothMin(2, 2.2, 0.5), 0, 0], { "Smoothness": 0.5 }, field("float", 2, "return c.p.x + 1.0;"), field("float", 2, "return c.p.x + 1.2;"));
joinCase("Smooth Max", [-smoothMin(-2, -2.2, 0.5), 0, 0], { "Smoothness": 0.5 }, field("float", 2, "return c.p.x + 1.0;"), field("float", 2, "return c.p.x + 1.2;"));
joinCase("Smooth Min", [2, 0, 0], { "Smoothness": 0.01 });   // far apart: the plain min
joinCase("Add", [3, 4, 5], null, field("float", 2, "return 2.0;"), field("vec3", 3, "return vec3(1.0, 2.0, 3.0);"));
joinCase("Multiply", [2, 4, 6], null, field("vec3", 3, "return vec3(1.0, 2.0, 3.0);"), field("float", 2, "return 2.0;"));
joinCase("Subtract", [0, 0, 0], null, field("vec2", 2, "return c.p.xy;"), field("vec2", 2, "return vec2(c.p.x, c.p.y);"));

function remapCase(name, settings, expected, input)
{
    valueCase("remap " + name, (patch) =>
    {
        const r = ops(patch, "FieldRemapValue", settings);
        r.ports["Field"].ui(input || field("float", 2, "return c.p.y;"));
        return r.ports["Remapped"].value;
    }, expected);
}
const R04 = { "In Min": 0, "In Max": 4 };
remapCase("linear to 0..10", Object.assign({ "Out Max": 10 }, R04), [7.5, 0, 0]);
remapCase("inverted out range", Object.assign({ "Out Min": 1, "Out Max": 0 }, R04), [0.25, 0, 0]);
remapCase("smoothstep", Object.assign({ "Curve": "Smoothstep" }, R04), [0.84375, 0, 0]);
remapCase("smootherstep", Object.assign({ "Curve": "Smootherstep" }, R04), [0.75 * 0.75 * 0.75 * (0.75 * (0.75 * 6 - 15) + 10), 0, 0]);
remapCase("ease in power 2", Object.assign({ "Curve": "Ease In" }, R04), [0.5625, 0, 0]);
remapCase("ease out power 2", Object.assign({ "Curve": "Ease Out" }, R04), [0.9375, 0, 0]);
remapCase("ease in out power 2, second half", Object.assign({ "Curve": "Ease In Out" }, R04), [0.875, 0, 0]);
remapCase("ease in out power 2, first half", { "In Min": 0, "In Max": 12, "Curve": "Ease In Out" }, [0.5 * Math.pow(2 * 0.25, 2), 0, 0]);
remapCase("ease in power 3", Object.assign({ "Curve": "Ease In", "Power": 3 }, R04), [Math.pow(0.75, 3), 0, 0]);
remapCase("clamp on holds the ends", { "In Min": 0, "In Max": 2, "Out Min": 1, "Out Max": 0 }, [0, 0, 0]);
remapCase("clamp off carries on", { "In Min": 0, "In Max": 2, "Out Min": 1, "Out Max": 0, "Clamp": false }, [-0.5, 0, 0]);
remapCase("clamp below the range", { "In Min": 5, "In Max": 9, "Out Min": 10, "Out Max": 20 }, [10, 0, 0]);
remapCase("in min = in max does not blow up", { "In Min": 3, "In Max": 3 }, [0, 0, 0]);
remapCase("vector, per component", { "In Min": 0, "In Max": 4, "Out Max": 8 }, [2, 6, 0], field("vec2", 2, "return c.p.xy;"));

function pointsCase(name, settings, expected, extra)
{
    valueCase("points " + name, (patch) =>
    {
        const p = ops(patch, "FieldSDFPoints2DScalar", settings);
        return p.ports["Field"].value;
    }, [expected, 0, 0]);
}
pointsCase("one point, distance 2", { "Position X": 1, "Position Y": 1 }, 2);
pointsCase("array: nearest of two", { "Points": [1, 1, 4, 3] }, 2);
pointsCase("array: nearest of three", { "Points": [4, 3, 0, 3, 1, 0] }, 1);
pointsCase("array of 64", { "Points": Array.from({ "length": 128 }, (_, i) => i % 2 ? 3 : (i / 2 === 63 ? 1 : 50 + i)) }, 0);
pointsCase("rectangle centre maps to the middle of the field", { "Rectangle Position X": 10, "Rectangle Position Y": 20, "Rectangle Scale X": 4, "Rectangle Scale Y": 8, "X Min": 0, "X Max": 4, "Y Min": 0, "Y Max": 4, "Position X": 10, "Position Y": 20 }, Math.sqrt(2));
pointsCase("rectangle corner", { "Rectangle Position X": 10, "Rectangle Position Y": 20, "Rectangle Scale X": 4, "Rectangle Scale Y": 8, "X Min": 0, "X Max": 4, "Y Min": 0, "Y Max": 4, "Position X": 12, "Position Y": 24 }, Math.hypot(3, 1));
pointsCase("flip y", { "Rectangle Position X": 10, "Rectangle Position Y": 20, "Rectangle Scale X": 4, "Rectangle Scale Y": 8, "X Min": 0, "X Max": 4, "Y Min": 0, "Y Max": 4, "Position X": 12, "Position Y": 24, "Flip Y": true }, Math.hypot(3, 3));

// the whole picture, not just one pixel: moving the point in x and in y must move the picture (a renderer once showed only one of them)
for (const rname of ["FieldToTexture2D", "FieldToArrowTexture2D"])
{
    const names = {};
    for (const [label, px, py] of [["a", 1, 1], ["x moved", 3, 1], ["y moved", 1, 3]])
    {
        const pts = loadOp("FieldSDFPoints2DScalar");
        pts.ports["Position X"].ui(px); pts.ports["Position Y"].ui(py);
        const f = pts.ports["Field"].value;
        let field2 = f;
        if (rname === "FieldToArrowTexture2D")
        {
            const g = loadOp("FieldGradient", { "sharedPatch": pts.op.patch });
            g.ports["Field"].ui(f);
            field2 = g.ports["Gradient"].value;
        }
        names[label] = "picture " + rname + " points " + label;
        cases.push(capture(names[label], field2, {}, {}, rname));
    }
    checks.push({ "kind": "different", "a": names["a"], "b": names["x moved"], "min": 0.01 });
    checks.push({ "kind": "different", "a": names["a"], "b": names["y moved"], "min": 0.01 });
}

// the hot spot recipe: points -> remap (0..2 in, 1..0 out, smoothstep). Distance 1 gives 0.5.
valueCase("hot spot: points then remap", (patch) =>
{
    const p = ops(patch, "FieldSDFPoints2DScalar", { "Position X": 1, "Position Y": 2 });
    const r = ops(patch, "FieldRemapValue", { "In Min": 0, "In Max": 2, "Out Min": 1, "Out Max": 0, "Curve": "Smoothstep" });
    r.ports["Field"].ui(p.ports["Field"].value);
    return r.ports["Remapped"].value;
}, [0.5, 0, 0]);
// two points joined with Min (union) and then read through the same remap: nearest of the two
valueCase("two point ops joined with Min", (patch) =>
{
    const a = ops(patch, "FieldSDFPoints2DScalar", { "Position X": 1, "Position Y": 1 });
    const b = ops(patch, "FieldSDFPoints2DScalar", { "Position X": 1, "Position Y": 4 });
    const j = ops(patch, "FieldJoin", { "Operation": "Min" });
    j.ports["Field A"].ui(a.ports["Field"].value);
    j.ports["Field B"].ui(b.ports["Field"].value);
    return j.ports["Field"].value;
}, [1, 0, 0]);

// ---- VizFieldTexture2D: the value range mapping, in the real shader ----------------
function viz(name, ret, dim, body, settings, probes)
{
    cases.push(capture("viz " + name, field(ret, dim, body), settings, { "probes": probes.map((p) => ({ "x": p[0], "y": p[1], "want": p[2] })) }, "VizFieldTexture2D"));
}
const MID = [80, 80];
const R01 = { "Value Range": "0to1 BlackToWhite" };
const R11 = { "Value Range": "-1to1 BlackToWhite" };
const RWBW = { "Value Range": "-1to0to1 WhiteToBlackToWhite" };
function custom(min, max) { return { "Value Range": "Custom", "Value Min": min, "Value Max": max }; }
function grey(v) { return [v, v, v]; }
for (const [v, want] of [[0, 0], [0.5, 128], [1, 255]]) viz("0to1 value " + v, "float", 2, "return " + v.toFixed(2) + ";", R01, [[MID[0], MID[1], grey(want)]]);
for (const [v, want] of [[-1, 0], [0, 128], [0.5, 191], [1, 255]]) viz("-1to1 value " + v, "float", 2, "return " + v.toFixed(2) + ";", R11, [[MID[0], MID[1], grey(want)]]);
for (const [v, want] of [[-1, 255], [-0.5, 128], [0, 0], [0.5, 128], [1, 255]]) viz("-1to0to1 value " + v, "float", 2, "return " + v.toFixed(2) + ";", RWBW, [[MID[0], MID[1], grey(want)]]);
viz("vec3 maps to rgb", "vec3", 3, "return vec3(-1.0, 0.0, 1.0);", R11, [[MID[0], MID[1], [0, 128, 255]]]);
viz("vec2 is red and green, blue stays 0", "vec2", 2, "return vec2(1.0, -1.0);", R11, [[MID[0], MID[1], [255, 0, 0]]]);
viz("vec2 in 0to1", "vec2", 2, "return vec2(1.0, 0.5);", R01, [[MID[0], MID[1], [255, 128, 0]]]);
viz("vec4 ignores w", "vec4", 2, "return vec4(1.0, 0.0, 1.0, 0.0);", R01, [[MID[0], MID[1], [255, 0, 255]]]);
viz("vec3 white to black to white", "vec3", 3, "return vec3(-1.0, 0.0, 0.5);", RWBW, [[MID[0], MID[1], [255, 0, 128]]]);
viz("above the range is clamped", "float", 2, "return 2.0;", R01, [[MID[0], MID[1], grey(255)]]);
viz("below the range is clamped", "float", 2, "return -3.0;", R01, [[MID[0], MID[1], grey(0)]]);
viz("nan is magenta", "float", 2, "return (c.p.x - c.p.x) / (c.p.x - c.p.x);", R11, [[MID[0], MID[1], [255, 0, 255]]]);
for (const [v, want] of [[10, 0], [15, 128], [20, 255], [5, 0], [30, 255]]) viz("custom 10..20 value " + v, "float", 2, "return " + v.toFixed(1) + ";", custom(10, 20), [[MID[0], MID[1], grey(want)]]);
viz("custom min above max flips it", "float", 2, "return 0.25;", custom(1, 0), [[MID[0], MID[1], grey(191)]]);
viz("custom with equal min and max does not blow up", "float", 2, "return 3.0;", custom(3, 3), [[MID[0], MID[1], grey(0)]]);
viz("custom on a vector, per channel", "vec3", 3, "return vec3(0.0, 50.0, 100.0);", custom(0, 100), [[MID[0], MID[1], [0, 128, 255]]]);
viz("custom with negative values", "float", 2, "return -3.0;", custom(-5, -1), [[MID[0], MID[1], grey(128)]]);
// +y is up with Flip Y off: the low rows of the image (small pixel y here) are the small field y
viz("y is up", "float", 2, "return c.p.y * 0.25;", R01, [[80, 10, grey(16)], [80, 150, grey(240)]]);
viz("flip y", "float", 2, "return c.p.y * 0.25;", Object.assign({ "Flip Y": true }, R01), [[80, 10, grey(240)], [80, 150, grey(16)]]);
viz("x runs left to right", "float", 2, "return c.p.x * 0.25;", R01, [[10, 80, grey(16)], [150, 80, grey(240)]]);
viz("3d field reads the z slice", "float", 3, "return c.p.z * 0.25;", Object.assign({ "Z": 2 }, R01), [[MID[0], MID[1], grey(128)]]);
cases.push(capture("viz sample raw vec3", field("vec3", 3, "return vec3(c.p.x, c.p.y, 7.0);"), { "Show Values": true, "X": 0.25, "Y": 0.25 }, { "sampleRaw": [1, 3, 7] }, "VizFieldTexture2D"));

// ---- Texture2DToField: a texture inside a field --------------------------------
// A 4 by 4 RGBA texture, texel (i, j) with j = 0 the bottom row: r = i / 3, g = j / 3, b = 0.5, a = (i + j) / 6.
// The viz op draws the field over 0..4, 160 pixels, so one texel is 40 pixels. Probes are [x, y, want].
const TEX4 = { "w": 4, "h": 4, "data": [] };
for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) TEX4.data.push(i / 3, j / 3, 0.5, (i + j) / 6);
const STEP4 = { "w": 4, "h": 4, "data": [] };
for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) STEP4.data.push(i >= 2 ? 1 : 0, 0, 0, 1);

function texField(name, tex, textureSettings, vizSettings, probes, extra)
{
    const shared = makeSharedPatch();
    const t = loadOp("Texture2DToField", { "sharedPatch": shared });
    t.ports["X Min"].ui(0); t.ports["X Max"].ui(4); t.ports["Y Min"].ui(0); t.ports["Y Max"].ui(4);
    t.ports["Texture"].ui({ "tex": "testtexture", "testData": tex });
    for (const k of Object.keys(textureSettings || {})) t.ports[k].ui(textureSettings[k]);
    const c = capture("texture " + name, t.ports["Field"].value, Object.assign({ "Value Range": "0to1 BlackToWhite" }, vizSettings || {}), { "probes": probes.map((p) => ({ "x": p[0], "y": p[1], "want": p[2], "tol": 3 })) }, "VizFieldTexture2D");
    const tu = c.uniforms.filter((u) => u.type === "t")[0];
    if (!tu) throw new Error(name + ": the shader has no texture uniform");
    c.texture = { "name": tu.name, "unit": tu.value, "w": tex.w, "h": tex.h, "data": tex.data };
    cases.push(Object.assign(c, extra || {}));
    return c.name;
}
const NEAREST = { "Filter": "Nearest" };
texField("vec3 nearest", TEX4, Object.assign({ "Output Type": "Vec3" }, NEAREST), {}, [[20, 20, [0, 0, 128]], [60, 100, [85, 170, 128]], [140, 140, [255, 255, 128]]]);
texField("vec2 nearest", TEX4, Object.assign({ "Output Type": "Vec2" }, NEAREST), {}, [[60, 100, [85, 170, 0]]]);
for (const [ch, want] of [["R", 85], ["G", 170], ["B", 128], ["A", 128], ["RGB Max", 170], ["RGBA Max", 170], ["RGB Average", 128], ["Luminance", 149]])
    texField("scalar channel " + ch, TEX4, Object.assign({ "Output Type": "Scalar", "Scalar Channel": ch }, NEAREST), {}, [[60, 100, grey(want)]]);
texField("bilinear between two texels", TEX4, { "Output Type": "Vec3", "Filter": "Bilinear" }, {}, [[30, 20, [22, 1, 128]]]);
texField("bicubic is exact on a ramp", TEX4, { "Output Type": "Vec3", "Filter": "Bicubic" }, {}, [[70, 70, [107, 107, 128]]]);
const stepNames = {};
for (const f of ["Bilinear", "Bicubic"]) stepNames[f] = texField("step texture " + f, STEP4, { "Output Type": "Scalar", "Filter": f, "Outside Range": "Clamp Edge" }, {}, [[10, 80, grey(0)], [150, 80, grey(255)]]);
checks.push({ "kind": "different", "a": stepNames["Bilinear"], "b": stepNames["Bicubic"], "min": 0.005 });
texField("flip y", TEX4, Object.assign({ "Output Type": "Vec3", "Flip Y": true }, NEAREST), {}, [[20, 20, [0, 255, 128]]]);
texField("value min and max", TEX4, Object.assign({ "Output Type": "Vec3", "Value Min": -1, "Value Max": 1 }, NEAREST), {}, [[60, 100, [0, 85, 0]]]);
// the texture covers 1..3 of the 0..4 picture, the probe at (5, 5) is outside
const INNER = { "Output Type": "Vec3", "Filter": "Nearest", "X Min": 1, "X Max": 3, "Y Min": 1, "Y Max": 3 };
texField("outside zero", TEX4, Object.assign({ "Outside Range": "Zero" }, INNER), {}, [[5, 5, [0, 0, 0]], [80, 80, [170, 170, 128]]]);
texField("outside one", TEX4, Object.assign({ "Outside Range": "One" }, INNER), {}, [[5, 5, [255, 255, 255]]]);
texField("outside custom", TEX4, Object.assign({ "Outside Range": "Custom", "Custom R": 0.2, "Custom G": 0.4, "Custom B": 0.6 }, INNER), {}, [[5, 5, [51, 102, 153]]]);
texField("outside clamp edge", TEX4, Object.assign({ "Outside Range": "Clamp Edge" }, INNER), {}, [[5, 5, [0, 0, 128]], [155, 155, [255, 255, 128]]]);
texField("outside tile", TEX4, Object.assign({ "Outside Range": "Tile" }, INNER), {}, [[5, 5, [170, 170, 128]]]);
texField("outside mirror", TEX4, Object.assign({ "Outside Range": "Mirror" }, INNER), {}, [[5, 5, [85, 85, 128]]]);

// ---- mapping: the renderer's colour logic, checked pixel by pixel -------------------
// expect(u, v) gives the expected rgb (0..1) for the pixel centre at (u, v), v = 0 at the bottom
function mapping(name, ret, dim, body, settings, expect)
{
    cases.push(capture(name, field(ret, dim, body), settings, { "expect": expect.toString(), "tolerance": 3 }));
}

mapping("map float 3D slice z=0.75, 0to1", "float", 3, "return c.p.z;",
    { "Value Range": "0to1 BlackToWhite", "Z": 0.75 }, (u, v) => [0.75, 0.75, 0.75]);
mapping("map vec2 -> red green", "vec2", 2, "return c.p.xy * 0.25;",
    { "Value Range": "0to1 BlackToWhite" }, (u, v) => [u, v, 0]);
mapping("map vec3 -> rgb, z slice 0.5", "vec3", 3, "return vec3(c.p.x * 0.25, 1.0 - c.p.y * 0.25, c.p.z);",
    { "Value Range": "0to1 BlackToWhite", "Z": 0.5 }, (u, v) => [u, 1 - v, 0.5]);
mapping("map vec4 -> rgb, alpha ignored", "vec4", 2, "return vec4(c.p.x * 0.25, 0.0, c.p.y * 0.25, 0.7);",
    { "Value Range": "0to1 BlackToWhite" }, (u, v) => [u, 0, v]);
mapping("map -1to1 black to white", "float", 2, "return c.p.x * 0.5 - 1.0;",
    { "Value Range": "-1to1 BlackToWhite" }, (u, v) => [u, u, u]);
mapping("map -1to1 white to black to white", "float", 2, "return c.p.x * 0.5 - 1.0;",
    { "Value Range": "-1to1 WhiteToBlackToWhite" }, (u, v) => { const g = Math.abs(2 * u - 1); return [g, g, g]; });
mapping("map custom: red, green, blue ramp", "float", 2, "return c.p.x * 0.25;",
    {
        "Value Range": "Custom", "Value Min R": 0, "Value Min G": 0, "Value Min B": 0, "Value Max R": 1, "Value Max G": 1, "Value Max B": 1,
        "Colour Min R": 1, "Colour Min G": 0, "Colour Min B": 0, "Colour Center R": 0, "Colour Center G": 1, "Colour Center B": 0,
        "Colour Max R": 0, "Colour Max G": 0, "Colour Max B": 1
    },
    (u, v) => (u < 0.5 ? [1 - 2 * u, 2 * u, 0] : [0, 2 - 2 * u, 2 * u - 1]));
mapping("map custom: different range per channel", "float", 2, "return c.p.x * 0.25;",
    { "Value Range": "Custom", "Value Min R": 0, "Value Min G": 0, "Value Min B": 0, "Value Max R": 1, "Value Max G": 2, "Value Max B": 4 },
    (u, v) => [u, u / 2, u / 4]);
mapping("map flip Y", "float", 2, "return c.p.y * 0.25;",
    { "Value Range": "0to1 BlackToWhite", "Flip Y": true }, (u, v) => [1 - v, 1 - v, 1 - v]);
mapping("map x range -2..2", "float", 2, "return c.p.x * 0.25 + 0.5;",
    { "Value Range": "0to1 BlackToWhite", "X Min": -2, "X Max": 2 }, (u, v) => [u, u, u]);
mapping("map y range 10..20", "float", 2, "return (c.p.y - 10.0) * 0.1;",
    { "Value Range": "0to1 BlackToWhite", "Y Min": 10, "Y Max": 20 }, (u, v) => [v, v, v]);
mapping("map 2D field ignores Z", "float", 2, "return c.p.x * 0.25;",
    { "Value Range": "0to1 BlackToWhite", "Z": 0.9 }, (u, v) => [u, u, u]);
// alpha: expect returns [r, g, b, a]. The canvas keeps what the shader wrote.
mapping("map 0to1 TransparentToWhite", "float", 2, "return c.p.x * 0.25;",
    { "Value Range": "0to1 TransparentToWhite" }, (u, v) => [1, 1, 1, u]);
mapping("map -1to1 TransparentToWhite", "float", 2, "return c.p.x * 0.5 - 1.0;",
    { "Value Range": "-1to1 TransparentToWhite" }, (u, v) => [1, 1, 1, u]);
mapping("map -1to0to1 WhiteToTransparentToWhite", "float", 2, "return c.p.x * 0.5 - 1.0;",
    { "Value Range": "-1to0to1 WhiteToTransparentToWhite" }, (u, v) => [1, 1, 1, Math.abs(2 * u - 1)]);
mapping("map custom alpha ramp with colours", "float", 2, "return c.p.x * 0.25;",
    {
        "Value Range": "Custom", "Value Min R": 0, "Value Min G": 0, "Value Min B": 0, "Value Max R": 1, "Value Max G": 1, "Value Max B": 1,
        "Colour Min R": 1, "Colour Min G": 0, "Colour Min B": 0, "Colour Min A": 0.2,
        "Colour Center R": 0, "Colour Center G": 1, "Colour Center B": 0, "Colour Center A": 1,
        "Colour Max R": 0, "Colour Max G": 0, "Colour Max B": 1, "Colour Max A": 0.4
    },
    (u, v) => (u < 0.5 ? [1 - 2 * u, 2 * u, 0, 0.2 + 1.6 * u] : [0, 2 - 2 * u, 2 * u - 1, 1 - 0.6 * (2 * u - 1)]));
mapping("map alpha: most opaque channel wins", "vec2", 2, "return vec2(c.p.x * 0.25, 0.0);",
    { "Value Range": "0to1 TransparentToWhite" }, (u, v) => [1, 1, 1, Math.max(u, 0)]);

mapping("map zero-width value range does not blow up", "float", 2, "return 0.3;",
    { "Value Range": "Custom", "Value Min R": 1, "Value Max R": 1 }, (u, v) => [0, 0.65, 0.65]);

// ---- hash quality -------------------------------------------------------------------
const hashSource = loadAttachments("FieldNoise2DScalar").noise_hash_frag;

const html = fs.readFileSync(path.join(__dirname, "harness.template.html"), "utf8")
    .replace("/*CASES*/", () => JSON.stringify(cases))
    .replace("/*CHECKS*/", () => JSON.stringify(checks))
    .replace("/*HASH*/", () => JSON.stringify(hashSource))
    .replace("/*TILE*/", () => String(TILE));

const outDir = path.join(__dirname, "out");
fs.mkdirSync(outDir, { "recursive": true });
fs.writeFileSync(path.join(outDir, "harness.html"), html);
console.log("wrote test/out/harness.html with " + cases.length + " cases and " + checks.length + " comparisons");
