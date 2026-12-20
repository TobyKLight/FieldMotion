const test = require("node:test");
const assert = require("node:assert");
const { loadCore } = require("./helpers");

const Core = loadCore();

// objects made inside the vm have other prototypes, so compare them as plain JSON
function same(actual, expected)
{
    assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
}

function src(extra)
{
    return Object.assign({ "id": 1, "label": "src", "ret": "float", "dim": 2, "body": "return 1.0;" }, extra || {});
}

test("make: valid descriptor is frozen and filled in", () =>
{
    const f = Core.make(src());
    assert.strictEqual(f.kind, "field");
    assert.strictEqual(f.ret, "float");
    assert.strictEqual(f.dim, 2);
    assert.ok(Object.isFrozen(f));
    same(f.children, []);
    assert.strictEqual(Core.typeName(f), "float 2D");
});

test("make: rejects bad definitions", () =>
{
    assert.throws(() => Core.make(null), /definition/);
    assert.throws(() => Core.make(src({ "id": "x" })), /numeric id/);
    assert.throws(() => Core.make(src({ "ret": "mat4" })), /ret must be/);
    assert.throws(() => Core.make(src({ "dim": 4 })), /dim must be/);
    assert.throws(() => Core.make(src({ "body": "1.0;" })), /return/);
    assert.throws(() => Core.make(src({ "children": [{}] })), /not a field/);
    assert.throws(() => Core.make(src({ "uniforms": [{ "name": "a b", "type": "float", "get": () => 0 }] })), /bad uniform name/);
    assert.throws(() => Core.make(src({ "uniforms": [{ "name": "a", "type": "int", "get": () => 0 }] })), /bad type/);
    assert.throws(() => Core.make(src({ "uniforms": [{ "name": "a", "type": "float" }] })), /get\(\)/);
    assert.throws(() => Core.make(src({ "uniforms": [{ "name": "a", "type": "float", "get": () => 0 }, { "name": "a", "type": "float", "get": () => 0 }] })), /duplicate/);
});

test("nextId: unique per patch, shared across op copies of the core", () =>
{
    const patch = {};
    const other = loadCore();
    assert.strictEqual(Core.nextId(patch), 1);
    assert.strictEqual(other.nextId(patch), 2);
    assert.strictEqual(Core.nextId(patch), 3);
    assert.strictEqual(Core.nextId({}), 1);
});

test("compile: single source with uniform substitution", () =>
{
    const f = Core.make(src({
        "id": 7,
        "body": "return c.p.x * @scale;",
        "uniforms": [{ "name": "scale", "type": "float", "get": () => 2 }]
    }));
    const out = Core.compile(f);
    assert.strictEqual(out.rootName, "fm_f7");
    assert.strictEqual(out.ret, "float");
    assert.strictEqual(out.dim, 2);
    assert.match(out.code, /struct FieldCtx/);
    assert.match(out.code, /uniform float fm_u7_scale;/);
    assert.match(out.code, /float fm_f7\(FieldCtx c\)/);
    assert.match(out.code, /return c\.p\.x \* fm_u7_scale;/);
    assert.doesNotMatch(out.code, /@/);
    same(out.uniforms.map((u) => [u.name, u.type, u.glslType]), [["fm_u7_scale", "f", "float"]]);
    assert.strictEqual(out.uniforms[0].get(), 2);
});

test("compile: uniform keyword is configurable", () =>
{
    const f = Core.make(src({ "id": 2, "uniforms": [{ "name": "v", "type": "vec3", "get": () => [0, 0, 0] }] }));
    assert.match(Core.compile(f, { "uniformKeyword": "UNI" }).code, /UNI vec3 fm_u2_v;/);
    assert.strictEqual(Core.compile(f).uniforms[0].type, "3f");
});

test("compile: children come first, $n resolves, shared child is emitted once", () =>
{
    const a = Core.make(src({ "id": 1, "label": "a", "body": "return 1.0;" }));
    const b = Core.make(src({ "id": 2, "label": "b", "body": "return 2.0;" }));
    const u = Core.make(src({ "id": 3, "label": "union", "body": "return min($0(c), $1(c));", "children": [a, b] }));
    const top = Core.make(src({ "id": 4, "label": "top", "body": "return $0(c) + $1(c);", "children": [u, a] }));
    const out = Core.compile(top);

    const order = ["fm_f1(FieldCtx", "fm_f2(FieldCtx", "fm_f3(FieldCtx", "fm_f4(FieldCtx"].map((s) => out.code.indexOf(s));
    assert.ok(order.every((i) => i > 0), "all functions present");
    same(order.slice().sort((x, y) => x - y), order, "dependency order");
    assert.strictEqual(out.code.split("float fm_f1(FieldCtx").length - 1, 1, "shared child emitted once");
    assert.match(out.code, /return min\(fm_f1\(c\), fm_f2\(c\)\);/);
    assert.match(out.code, /return fm_f3\(c\) \+ fm_f1\(c\);/);
});

test("compile: helpers are deduplicated by key, conflicting code throws", () =>
{
    const h = { "key": "hash", "code": "float h(float x){return x;}" };
    const a = Core.make(src({ "id": 1, "helpers": [h] }));
    const b = Core.make(src({ "id": 2, "helpers": [h], "children": [a], "body": "return $0(c);" }));
    const out = Core.compile(b);
    assert.strictEqual(out.code.split("float h(float x)").length - 1, 1);

    const bad = Core.make(src({ "id": 3, "helpers": [{ "key": "hash", "code": "float h(float x){return 2.0*x;}" }], "children": [a], "body": "return $0(c);" }));
    assert.throws(() => Core.compile(bad), /different code/);
});

test("compile: errors for undeclared uniform, missing child, id clash", () =>
{
    assert.throws(() => Core.compile(Core.make(src({ "body": "return @nope;" }))), /undeclared uniform @nope/);
    assert.throws(() => Core.compile(Core.make(src({ "body": "return $0(c);" }))), /no such child/);

    const a = Core.make(src({ "id": 5 }));
    const b = Core.make(src({ "id": 5, "body": "return 2.0;" }));
    const top = Core.make(src({ "id": 6, "body": "return $0(c) + $1(c);", "children": [a, b] }));
    assert.throws(() => Core.compile(top), /share id 5/);
    assert.throws(() => Core.compile({}), /needs a field/);
});

test("check: type constraints give readable messages", () =>
{
    const f2 = Core.make(src({ "ret": "float", "dim": 2 }));
    const v3 = Core.make(src({ "id": 2, "ret": "vec3", "dim": 3 }));
    assert.strictEqual(Core.check(f2, { "ret": ["float"] }), null);
    assert.strictEqual(Core.check(f2, { "dim": [2, 3] }), null);
    assert.strictEqual(Core.check(f2, { "ret": ["vec3"] }), "needs a vec3 field, got float 2D");
    assert.strictEqual(Core.check(v3, { "ret": ["float", "vec2"] }), "needs a float or vec2 field, got vec3 3D");
    assert.strictEqual(Core.check(f2, { "dim": [3] }), "needs a 3D field, got float 2D");
    assert.strictEqual(Core.check(null, {}), "no field connected");
});

test("unify and convertExpr: broadcast scalars, promote 2D to 3D, refuse mixed vectors", () =>
{
    const f2 = Core.make(src({ "id": 1, "ret": "float", "dim": 2 }));
    const v3 = Core.make(src({ "id": 2, "ret": "vec3", "dim": 3 }));
    const v2 = Core.make(src({ "id": 3, "ret": "vec2", "dim": 2 }));
    same(Core.unify(f2, f2), { "ret": "float", "dim": 2 });
    same(Core.unify(f2, v3), { "ret": "vec3", "dim": 3 });
    same(Core.unify(v3, f2), { "ret": "vec3", "dim": 3 });
    assert.strictEqual(Core.unify(v2, v3), null);

    assert.strictEqual(Core.convertExpr("x", "float", "vec3"), "vec3(x)");
    assert.strictEqual(Core.convertExpr("x", "vec3", "vec3"), "x");
    assert.strictEqual(Core.convertExpr("x", "vec3", "float"), null);
});

test("ctxAt builds a FieldCtx expression", () =>
{
    assert.strictEqual(Core.ctxAt("q"), "FieldCtx(q, vec3(0.0), 0.0, 0.0, 0.0, 0.0)");
});

test("array uniforms: declared with their size, typed as arrays, count is checked", () =>
{
    const f = Core.make({ "id": 61, "ret": "float", "dim": 2, "body": "return @pts[1].x + @w[0];",
        "uniforms": [{ "name": "pts", "type": "vec2", "count": 8, "get": () => new Float32Array(16) }, { "name": "w", "type": "float", "count": 2, "get": () => new Float32Array(2) }, { "name": "k", "type": "float", "get": () => 1 }] });
    const c = Core.compile(f, { "uniformKeyword": "UNI" });
    assert.ok(c.code.indexOf("UNI vec2 fm_u61_pts[8];") >= 0);
    assert.ok(c.code.indexOf("UNI float fm_u61_w[2];") >= 0);
    assert.ok(c.code.indexOf("UNI float fm_u61_k;") >= 0);
    assert.ok(c.code.indexOf("return fm_u61_pts[1].x + fm_u61_w[0];") >= 0);
    same(c.uniforms.map((u) => [u.type, u.count]), [["2f[]", 8], ["f[]", 2], ["f", 0]]);
    for (const bad of [0, 257, 1.5, -1])
        assert.throws(() => Core.make({ "id": 62, "ret": "float", "dim": 2, "body": "return 1.0;", "uniforms": [{ "name": "a", "type": "float", "count": bad, "get": () => 0 }] }), /count/);
});
