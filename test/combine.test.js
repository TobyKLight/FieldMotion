const test = require("node:test");
const assert = require("node:assert");
const { loadCore, loadOp, makeSharedPatch } = require("./helpers");

const Core = loadCore();

function same(actual, expected)
{
    assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
}

let nextId = 800;
function field(ret, dim, body)
{
    return Core.make({ "id": nextId++, "label": "test", "ret": ret, "dim": dim, "body": body });
}

function uniformValue(f, name)
{
    const compiled = Core.compile(f);
    const u = compiled.uniforms.filter((x) => new RegExp("_" + name + "$").test(x.name))[0];
    return u ? u.get() : undefined;
}

// ---- FieldJoin ----------------------------------------------------------------------

const OPS = ["Add", "Subtract", "Multiply", "Divide", "Min", "Max", "Smooth Min", "Smooth Max", "Average", "Difference", "Mix", "Power", "Modulo"];

test("join: needs both fields, says so, outputs nothing", () =>
{
    const { ports, errors } = loadOp("FieldJoin");
    assert.strictEqual(ports["Field"].value, null);
    assert.strictEqual(errors["fields"].level, 1);
    ports["Field A"].ui(field("float", 2, "return 1.0;"));
    assert.strictEqual(ports["Field"].value, null);
    ports["Field B"].ui({ "not": "a field" });
    assert.strictEqual(errors["fields"].level, 2);
    assert.ok(/not one/.test(errors["fields"].text));
});

test("join: result type follows the inputs", () =>
{
    const { ports, errors } = loadOp("FieldJoin");
    ports["Field A"].ui(field("float", 2, "return 1.0;"));
    ports["Field B"].ui(field("float", 3, "return 2.0;"));
    assert.strictEqual(ports["Field Type"].value, "float 3D");
    ports["Field B"].ui(field("vec3", 3, "return vec3(1.0);"));
    assert.strictEqual(ports["Field Type"].value, "vec3 3D", "a float joins with a vector");
    assert.strictEqual(errors["fields"], undefined);
    ports["Field A"].ui(field("vec2", 2, "return vec2(1.0);"));
    assert.strictEqual(ports["Field"].value, null, "vec2 with vec3 does not join");
    assert.ok(/cannot join/.test(errors["fields"].text));
    assert.strictEqual(ports["Field Type"].value, "none");
});

test("join: every operation compiles for float, vec2 and vec3", () =>
{
    for (const [ret, dim] of [["float", 2], ["vec2", 2], ["vec3", 3]])
    {
        const ctor = ret === "float" ? "1.0" : ret + "(1.0)";
        for (const name of OPS)
        {
            const { ports, errors } = loadOp("FieldJoin", { "sharedPatch": makeSharedPatch() });
            ports["Operation"].ui(name);
            ports["Field A"].ui(field(ret, dim, "return " + ctor + ";"));
            ports["Field B"].ui(field(ret, dim, "return " + ctor + ";"));
            assert.deepStrictEqual(Object.keys(errors), [], name + " " + ret);
            const out = ports["Field"].value;
            assert.ok(out, name + " " + ret);
            const code = Core.compile(out).code;
            assert.ok(code.indexOf("@") < 0 && code.indexOf("$") < 0, "no tokens left in " + name);
            assert.strictEqual(out.ret, ret);
        }
    }
});

test("join: smoothness and mix amount go through uniforms, only for the operations that use them", () =>
{
    const { ports } = loadOp("FieldJoin");
    ports["Field A"].ui(field("float", 2, "return 1.0;"));
    ports["Field B"].ui(field("float", 2, "return 2.0;"));
    assert.strictEqual(Core.compile(ports["Field"].value).uniforms.length, 0, "Add has none");

    ports["Operation"].ui("Smooth Min");
    const f1 = ports["Field"].value;
    assert.strictEqual(uniformValue(f1, "smooth"), 0.2);
    ports["Smoothness"].ui(0.7);
    assert.strictEqual(ports["Field"].value, f1, "no rebuild when the slider moves");
    assert.strictEqual(uniformValue(f1, "smooth"), 0.7);
    ports["Smoothness"].ui(-3);
    assert.strictEqual(uniformValue(f1, "smooth"), 0, "not negative");

    ports["Operation"].ui("Mix");
    assert.strictEqual(uniformValue(ports["Field"].value, "mixAmount"), 0.5);
    assert.strictEqual(uniformValue(ports["Field"].value, "smooth"), undefined);
});

test("join: divide and modulo keep the denominator away from zero", () =>
{
    const { ports } = loadOp("FieldJoin");
    ports["Field A"].ui(field("float", 2, "return 1.0;"));
    ports["Field B"].ui(field("float", 2, "return 0.0;"));
    ports["Operation"].ui("Divide");
    assert.ok(/0\.000001/.test(Core.compile(ports["Field"].value).code));
    ports["Operation"].ui("Modulo");
    assert.ok(/0\.000001/.test(Core.compile(ports["Field"].value).code));
});

test("join: greyout follows the operation", () =>
{
    const { ports } = loadOp("FieldJoin");
    ports["Operation"].ui("Add");
    assert.strictEqual(ports["Smoothness"].uiAttribs.greyout, true);
    assert.strictEqual(ports["Mix Amount"].uiAttribs.greyout, true);
    ports["Operation"].ui("Smooth Max");
    assert.strictEqual(ports["Smoothness"].uiAttribs.greyout, false);
    ports["Operation"].ui("Mix");
    assert.strictEqual(ports["Mix Amount"].uiAttribs.greyout, false);
});

// ---- FieldRemapValue ----------------------------------------------------------------

test("remap: no field or a wrong object gives a message and no output", () =>
{
    const { ports, errors } = loadOp("FieldRemapValue");
    assert.strictEqual(errors["field"].level, 1);
    ports["Field"].ui({ "x": 1 });
    assert.strictEqual(errors["field"].level, 2);
    assert.strictEqual(ports["Remapped"].value, null);
});

test("remap: type and size are kept, vectors work", () =>
{
    for (const [ret, dim] of [["float", 2], ["vec2", 2], ["vec3", 3], ["vec4", 3]])
    {
        const { ports, errors } = loadOp("FieldRemapValue", { "sharedPatch": makeSharedPatch() });
        ports["Field"].ui(field(ret, dim, "return " + (ret === "float" ? "1.0" : ret + "(1.0)") + ";"));
        assert.deepStrictEqual(Object.keys(errors), []);
        assert.strictEqual(ports["Field Type"].value, ret + " " + dim + "D");
        assert.ok(Core.compile(ports["Remapped"].value).code.indexOf("@") < 0);
    }
});

test("remap: every curve and clamp setting compiles, curve and clamp rebuild, ranges do not", () =>
{
    const { ports, errors } = loadOp("FieldRemapValue");
    ports["Field"].ui(field("float", 2, "return 1.0;"));
    const first = ports["Remapped"].value;
    for (const curve of ["Linear", "Smoothstep", "Smootherstep", "Ease In", "Ease Out", "Ease In Out"])
        for (const clamp of [true, false])
        {
            ports["Curve"].ui(curve);
            ports["Clamp"].ui(clamp);
            assert.deepStrictEqual(Object.keys(errors), [], curve);
            Core.compile(ports["Remapped"].value);
        }
    ports["Curve"].ui("Ease In");
    const f = ports["Remapped"].value;
    assert.notStrictEqual(f, first);
    ports["In Max"].ui(9); ports["Out Min"].ui(3); ports["Power"].ui(4);
    assert.strictEqual(ports["Remapped"].value, f, "ranges and power do not rebuild");
    assert.strictEqual(uniformValue(f, "inMax"), 9);
    assert.strictEqual(uniformValue(f, "outMin"), 3);
    assert.strictEqual(uniformValue(f, "power"), 4);
    ports["Curve"].ui("Smoothstep");
    assert.strictEqual(uniformValue(ports["Remapped"].value, "power"), undefined, "power only for the ease curves");
    assert.strictEqual(ports["Power"].uiAttribs.greyout, true);
});

test("remap: groups", () =>
{
    const { ports } = loadOp("FieldRemapValue");
    assert.strictEqual(ports["In Min"].group, "Input Range");
    assert.strictEqual(ports["Out Max"].group, "Output Range");
    assert.strictEqual(ports["Clamp"].value, true);
});

// ---- FieldSDFPoints2DScalar ------------------------------------------------------------

function pointsOp(settings)
{
    const r = loadOp("FieldSDFPoints2DScalar");
    for (const k of Object.keys(settings || {})) r.ports[k].ui(settings[k]);
    return r;
}

function pointData(r)
{
    const compiled = Core.compile(r.ports["Field"].value);
    const pts = compiled.uniforms.filter((u) => /_points$/.test(u.name))[0];
    const count = compiled.uniforms.filter((u) => /_count$/.test(u.name))[0];
    const data = pts.get();
    const n = count.get();
    return { "n": n, "points": Array.from(data).slice(0, n * 2), "compiled": compiled, "pts": pts };
}

test("points: a float 2D field with an array uniform of 64 points", () =>
{
    const r = pointsOp();
    assert.strictEqual(r.ports["Field Type"].value, "float 2D");
    const { compiled, pts } = pointData(r);
    assert.ok(/UNI vec2 fm_u\d+_points\[64\];/.test(Core.compile(r.ports["Field"].value, { "uniformKeyword": "UNI" }).code));
    assert.strictEqual(pts.type, "2f[]");
    assert.strictEqual(pts.count, 64);
    assert.strictEqual(Object.prototype.toString.call(pts.get()), "[object Float32Array]");
    assert.strictEqual(pts.get().length, 128);
    assert.ok(compiled.code.indexOf("@") < 0);
});

test("points: defaults change nothing, the point is the field position", () =>
{
    const r = pointsOp({ "Position X": 0.25, "Position Y": -0.5 });
    const d = pointData(r);
    assert.strictEqual(d.n, 1);
    same(d.points, [0.25, -0.5]);
    assert.strictEqual(r.ports["Point Count"].value, 1);
});

test("points: an array is used instead of the single point, flat x y pairs", () =>
{
    const r = pointsOp({ "Position X": 9, "Position Y": 9 });
    r.ports["Points"].ui([0.5, 0.5, -1, 0.25, 0, 0]);
    const d = pointData(r);
    assert.strictEqual(d.n, 3);
    same(d.points, [0.5, 0.5, -1, 0.25, 0, 0]);
    assert.strictEqual(r.ports["Point Count"].value, 3);
    r.ports["Points"].ui(null);
    assert.strictEqual(pointData(r).n, 1, "no array: back to the single point");
    r.ports["Points"].ui([]);
    assert.strictEqual(pointData(r).n, 1, "an empty array too");
});

test("points: more than 64 are cut with a hint", () =>
{
    const r = pointsOp();
    const list = [];
    for (let i = 0; i < 100; i++) list.push(i, -i);
    r.ports["Points"].ui(list);
    const d = pointData(r);
    assert.strictEqual(d.n, 64);
    assert.strictEqual(r.errors["tooMany"].level, 1);
    r.ports["Points"].ui([1, 2]);
    pointData(r);
    assert.strictEqual(r.errors["tooMany"], undefined);
});

test("points: rectangle position and scale and the field range map input space to field space", () =>
{
    // a rectangle centred at (10, 20), 4 wide and 8 tall, showing a field range of 0..4 on both axes
    const r = pointsOp({ "Rectangle Position X": 10, "Rectangle Position Y": 20, "Rectangle Scale X": 4, "Rectangle Scale Y": 8, "X Min": 0, "X Max": 4, "Y Min": 0, "Y Max": 4 });
    r.ports["Points"].ui([10, 20, 12, 24, 8, 16, 11, 22]);
    const d = pointData(r);
    // centre, top right corner, bottom left corner, a point a quarter of the way along x and 3/4 up
    same(d.points, [2, 2, 4, 4, 0, 0, 3, 3]);
    r.ports["Flip Y"].ui(true);
    same(pointData(r).points, [2, 2, 4, 0, 0, 4, 3, 1]);
});

test("points: a zero scale does not divide by zero", () =>
{
    const r = pointsOp({ "Rectangle Scale X": 0, "Rectangle Scale Y": 0, "Position X": 1 });
    const d = pointData(r);
    assert.ok(d.points.every((v) => isFinite(v)));
});

test("points: the field never rebuilds, only the uniforms change", () =>
{
    const r = pointsOp();
    const f = r.ports["Field"].value;
    r.ports["Position X"].ui(3);
    r.ports["Points"].ui([1, 1]);
    r.ports["Flip Y"].ui(true);
    assert.strictEqual(r.ports["Field"].value, f);
});

// ---- FieldSDFPoints2DScalar: camera compensation ----------------------------------------

function ident() { return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); }
function translate(x, y, z) { const m = ident(); m[12] = x; m[13] = y; m[14] = z; return m; }
function rotX90() { const m = ident(); m[5] = 0; m[6] = 1; m[9] = -1; m[10] = 0; return m; }
// perspective, 90 degrees field of view, square screen
function persp(n, f)
{
    const m = new Float32Array(16);
    m[0] = 1; m[5] = 1; m[10] = -(f + n) / (f - n); m[11] = -1; m[14] = -2 * f * n / (f - n);
    return m;
}

function camOp(settings, p, v, m)
{
    const r = pointsOp(Object.assign({ "Camera Compensation": true }, settings || {}));
    const cgl = r.op.patch.cgl;
    cgl.pMatrix = p || ident();
    cgl.vMatrix = v || ident();
    cgl.mMatrix = m || ident();
    r.ports["Render"].onTriggered();
    return r;
}

function near(a, b)
{
    assert.strictEqual(a.length, b.length);
    for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) < 1e-4, a.join() + " vs " + b.join());
}

test("camera: identity matrices, the screen position is the position", () =>
{
    const r = camOp({ "Position X": 0.3, "Position Y": -0.4 });
    near(pointData(r).points, [0.3, -0.4]);
    assert.strictEqual(r.ports["Hit"].value, true);
});

test("camera: the model transform moves the rectangle", () =>
{
    const r = camOp({ "Position X": 0.3, "Position Y": 0 }, null, null, translate(0.5, 0, 0));
    near(pointData(r).points, [-0.2, 0]);
});

test("camera: perspective, a ray from a camera 5 units away", () =>
{
    // camera at z = 5 looking down -z, field of view 90 degrees: screen 0.5 is 2.5 units at the plane
    const r = camOp({ "Position X": 0.5, "Position Y": -0.25 }, persp(0.1, 100), translate(0, 0, -5), null);
    near(pointData(r).points, [2.5, -1.25]);
});

test("camera: the rectangle's position and scale are applied to the hit", () =>
{
    const r = camOp({ "Position X": 0.5, "Position Y": 0, "Rectangle Position X": 2.5, "Rectangle Scale X": 5, "Rectangle Scale Y": 5 }, persp(0.1, 100), translate(0, 0, -5), null);
    // the hit is at x 2.5, the rectangle centre: the middle of the field range
    near(pointData(r).points, [0, 0]);
});

test("camera: Flip Mouse Y", () =>
{
    const r = camOp({ "Position X": 0, "Position Y": 0.5, "Flip Mouse Y": true });
    near(pointData(r).points, [0, -0.5]);
});

test("camera: a plane seen edge on, or behind the camera, gives no point", () =>
{
    const edge = camOp({ "Position X": 0.2, "Position Y": 0 }, persp(0.1, 100), translate(0, 0, -5), rotX90());
    assert.strictEqual(pointData(edge).n, 0);
    assert.strictEqual(edge.ports["Hit"].value, false);
    assert.strictEqual(edge.ports["Point Count"].value, 0);

    const behind = camOp({ "Position X": 0, "Position Y": 0 }, persp(0.1, 100), translate(0, 0, -5), translate(0, 0, 10));
    assert.strictEqual(pointData(behind).n, 0);
    assert.strictEqual(behind.ports["Hit"].value, false);
});

test("camera: moving the mouse after the trigger takes effect on the next trigger", () =>
{
    const r = camOp({ "Position X": 0, "Position Y": 0 }, persp(0.1, 100), translate(0, 0, -5), null);
    near(pointData(r).points, [0, 0]);
    r.ports["Position X"].ui(0.2);
    near(pointData(r).points, [0, 0]);
    r.ports["Render"].onTriggered();
    near(pointData(r).points, [1, 0]);
});

test("camera: Render passes through, with or without compensation", () =>
{
    const r = pointsOp({ "Position X": 0.3 });
    r.ports["Render"].onTriggered();
    assert.strictEqual(r.ports["Next"].triggered, 1);
    near(pointData(r).points, [0.3, 0]);
    r.ports["Camera Compensation"].ui(true);
    r.op.patch.cgl.pMatrix = persp(0.1, 100); r.op.patch.cgl.vMatrix = translate(0, 0, -5); r.op.patch.cgl.mMatrix = ident();
    r.ports["Render"].onTriggered();
    assert.strictEqual(r.ports["Next"].triggered, 2);
});

test("camera: the Points array is not compensated and wins over the mouse", () =>
{
    const r = camOp({ "Position X": 0.5, "Points": [0.1, 0.2] }, persp(0.1, 100), translate(0, 0, -5), null);
    near(pointData(r).points, [0.1, 0.2]);
});

test("camera: a hint when Render is not connected, greyed out Flip Mouse Y when off", () =>
{
    const r = pointsOp();
    assert.strictEqual(r.ports["Flip Mouse Y"].uiAttribs.greyout, true);
    r.ports["Camera Compensation"].ui(true);
    assert.strictEqual(r.ports["Flip Mouse Y"].uiAttribs.greyout, false);
    assert.strictEqual(r.errors["noRender"].level, 1);
    r.op.patch.cgl.pMatrix = ident(); r.op.patch.cgl.vMatrix = ident(); r.op.patch.cgl.mMatrix = ident();
    r.ports["Render"].onTriggered();
    assert.strictEqual(r.errors["noRender"], undefined);
});

test("camera: off by default, and nothing changes then", () =>
{
    const r = pointsOp({ "Position X": 0.3, "Position Y": 0.1 });
    assert.strictEqual(r.ports["Camera Compensation"].value, false);
    near(pointData(r).points, [0.3, 0.1]);
    assert.strictEqual(r.ports["Hit"].value, true);
});
