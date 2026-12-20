const test = require("node:test");
const assert = require("node:assert");
const { loadCore, loadOp, makeCglStub, makeSharedPatch, makeParticleChain } = require("./helpers");

const Core = loadCore();

function same(actual, expected)
{
    assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
}

let nextId = 700;
function field(ret, dim, body, uniforms)
{
    return Core.make({ "id": nextId++, "label": "test", "ret": ret, "dim": dim, "body": body, "uniforms": uniforms || [] });
}

function setup(withChain)
{
    const patch = makeSharedPatch();
    const chain = withChain === false ? null : makeParticleChain(patch, 4);
    const stub = makeCglStub();
    const r = loadOp("ApplyVectorFieldToSwarmParticles", { "CGL": stub.CGL, "sharedPatch": patch });
    return { r, stub, log: stub.log, ports: r.ports, chain, cgl: patch.cgl };
}

function render(ports) { ports["Render"].onTriggered(); }

test("defaults and groups", () =>
{
    const { ports } = setup();
    assert.strictEqual(ports["Mode"].value, "Steer");
    same(ports["Mode"].values, ["Force", "Velocity", "Steer"]);
    assert.strictEqual(ports["Strength"].value, 1);
    assert.strictEqual(ports["Blend"].value, 1);
    assert.strictEqual(ports["Max Speed"].value, 0);
    assert.strictEqual(ports["Use Zone Filter"].value, false);
    assert.strictEqual(ports["Use Age Filter"].value, false);
    assert.strictEqual(ports["Mode"].group, "Apply");
    assert.strictEqual(ports["Amount X"].group, "Amount");
    assert.strictEqual(ports["Range"].group, "Zone Filter");
    assert.strictEqual(ports["Min Age"].group, "Age Filter");
});

test("not in a particle chain: error, no pass, Next still fires", () =>
{
    const { r, ports } = setup(false);
    ports["Field"].ui(field("vec3", 3, "return vec3(1.0);"));
    render(ports);
    assert.strictEqual(r.errors["noParticlesim"].level, 2);
    assert.strictEqual(ports["Next"].triggered, 1);
});

test("modifier stage closed: chain order error, no pass", () =>
{
    const { r, ports, chain } = setup();
    chain.stage = false;
    ports["Field"].ui(field("vec3", 3, "return vec3(1.0);"));
    render(ports);
    assert.ok(r.errors["chainOrder"]);
    assert.strictEqual(chain.passes, 0);
    assert.strictEqual(ports["Next"].triggered, 1);
    chain.stage = true;
    render(ports);
    assert.strictEqual(r.errors["chainOrder"], undefined);
    assert.strictEqual(chain.passes, 1);
});

test("no field: hint, no pass; scalar field: error that names the fix", () =>
{
    const { r, ports, chain } = setup();
    render(ports);
    assert.strictEqual(r.errors["field"].level, 1);
    assert.strictEqual(chain.passes, 0);
    assert.strictEqual(ports["Next"].triggered, 1);

    ports["Field"].ui(field("float", 2, "return 1.0;"));
    render(ports);
    assert.strictEqual(r.errors["field"].level, 2);
    assert.ok(/FieldGradient/.test(r.errors["field"].text));
    assert.strictEqual(chain.passes, 0);

    ports["Field"].ui({ "not": "a field" });
    render(ports);
    assert.ok(/not one/.test(r.errors["field"].text));
});

test("a vector field makes one pass over the velocity, position and timing textures", () =>
{
    const { r, ports, chain, cgl, log } = setup();
    ports["Field"].ui(field("vec3", 3, "return vec3(1.0, 2.0, 3.0);"));
    render(ports);
    assert.deepStrictEqual(Object.keys(r.errors), []);
    assert.strictEqual(chain.passes, 1);
    assert.strictEqual(chain.binds, 1);
    assert.strictEqual(cgl.textures[0], "velTex");
    assert.strictEqual(cgl.textures[1], "posTex");
    assert.strictEqual(cgl.textures[2], "timingTex");
    assert.strictEqual(chain.fs.modPassCount, 1);
    assert.strictEqual(ports["Next"].triggered, 1);
    const u = log.shaders[0].uniforms;
    assert.strictEqual(u["time"].value, 2.5);
    assert.strictEqual(u["deltaTime"].value, 0.02);
    assert.strictEqual(u["fmTexSize"].value, 4);
    assert.strictEqual(u["tex"].type, "t");
});

test("vec2, vec3 and vec4 fields are all turned into a vec3", () =>
{
    for (const [ret, expected] of [["vec2", "vec3(fm_f#(c), 0.0)"], ["vec3", "fm_f#(c)"], ["vec4", "fm_f#(c).xyz"]])
    {
        const { ports, log } = setup();
        const f = field(ret, 3, "return " + ret + "(0.5);");
        ports["Field"].ui(f);
        render(ports);
        const m = /vec3 fmFieldVector\(FieldCtx c\)\s*\{\s*return ([^;]*);/.exec(log.shaders[0].frag);
        assert.strictEqual(m[1], expected.replace("#", f.id), ret);
        assert.ok(log.shaders[0].frag.indexOf("/*FIELD_") < 0, "markers replaced");
    }
});

test("ports go to uniforms, mode is an index", () =>
{
    const { ports, log } = setup();
    ports["Field"].ui(field("vec3", 3, "return vec3(1.0);"));
    ports["Mode"].ui("Force");
    ports["Strength"].ui(-2);
    ports["Blend"].ui(0.25);
    ports["Responsiveness"].ui(8);
    ports["Midpoint Sample"].ui(true);
    ports["Max Speed"].ui(3);
    ports["Amount X"].ui(1); ports["Amount Y"].ui(0.5); ports["Amount Z"].ui(0);
    render(ports);
    const u = log.shaders[0].uniforms;
    assert.strictEqual(u["fmMode"].value, 0);
    assert.strictEqual(u["fmStrength"].value, -2);
    assert.strictEqual(u["fmBlend"].value, 0.25);
    assert.strictEqual(u["fmResponse"].value, 8);
    assert.strictEqual(u["fmMidpoint"].value, 1);
    assert.strictEqual(u["fmMaxSpeed"].value, 3);
    same(u["fmAxis"].value, [1, 0.5, 0]);
    ports["Mode"].ui("Velocity"); render(ports);
    assert.strictEqual(u["fmMode"].value, 1);
    ports["Mode"].ui("Steer"); render(ports);
    assert.strictEqual(u["fmMode"].value, 2);
    ports["Blend"].ui(7); ports["Max Speed"].ui(-1); render(ports);
    assert.strictEqual(u["fmBlend"].value, 1, "blend is limited to 0..1");
    assert.strictEqual(u["fmMaxSpeed"].value, 0, "max speed is not negative");
});

test("filters are off by default and set the same uniforms as the SwarmMotion modifiers", () =>
{
    const { ports, log, chain } = setup();
    ports["Field"].ui(field("vec3", 3, "return vec3(1.0);"));
    render(ports);
    const u = log.shaders[0].uniforms;
    assert.strictEqual(u["useZone"].value, 0);
    assert.strictEqual(u["useAge"].value, 0);
    assert.strictEqual(u["range"].value, 0);
    assert.strictEqual(chain.gizmos.length, 0);

    ports["Use Zone Filter"].ui(true);
    ports["Range"].ui(2); ports["Falloff"].ui(0.5);
    ports["Position X"].ui(1); ports["Position Y"].ui(2); ports["Position Z"].ui(3);
    ports["Use Age Filter"].ui(true);
    ports["Min Age"].ui(0.8); ports["Max Age"].ui(0.2);
    render(ports);
    assert.strictEqual(u["useZone"].value, 1);
    assert.strictEqual(u["range"].value, 2);
    assert.strictEqual(u["falloff"].value, 0.5);
    same(u["zonePos"].value, [1, 2, 3]);
    assert.strictEqual(u["ageMin"].value, 0.2, "min and max are put in order");
    assert.strictEqual(u["ageMax"].value, 0.8);
    assert.strictEqual(chain.gizmos.length, 1);
    assert.strictEqual(chain.gizmos[0].inner, 1);
    assert.strictEqual(chain.gizmos[0].outer, 2);
});

test("shader is rebuilt only when the generated code changes; slider uniforms go through getters", () =>
{
    const { ports, log } = setup();
    let amount = 1;
    ports["Field"].ui(field("vec3", 3, "return vec3(@a);", [{ "name": "a", "type": "float", "get": () => amount }]));
    render(ports);
    assert.strictEqual(log.shaders.length, 1);
    const name = Object.keys(log.shaders[0].uniforms).filter((n) => /^fm_u\d+_a$/.test(n))[0];
    assert.strictEqual(log.shaders[0].uniforms[name].value, 1);
    amount = 4;
    render(ports);
    assert.strictEqual(log.shaders.length, 1);
    assert.strictEqual(log.shaders[0].uniforms[name].value, 4);
    ports["Field"].ui(field("vec3", 3, "return vec3(2.0);"));
    render(ports);
    assert.strictEqual(log.shaders.length, 2);
    assert.strictEqual(log.disposedShaders, 1);
});

test("greyout follows the mode", () =>
{
    const { ports } = setup();
    ports["Mode"].ui("Force");
    assert.strictEqual(ports["Responsiveness"].uiAttribs.greyout, true);
    assert.strictEqual(ports["Midpoint Sample"].uiAttribs.greyout, true);
    ports["Mode"].ui("Steer");
    assert.strictEqual(ports["Responsiveness"].uiAttribs.greyout, false);
    assert.strictEqual(ports["Midpoint Sample"].uiAttribs.greyout, false);
    ports["Mode"].ui("Velocity");
    assert.strictEqual(ports["Responsiveness"].uiAttribs.greyout, true);
});

test("shader template: only vel.xyz is written, no reserved words, no uniform keyword", () =>
{
    const { loadAttachments } = require("./helpers");
    const src = loadAttachments("ApplyVectorFieldToSwarmParticles").applyvectorfieldtoswarmparticles_frag;
    const code = src.replace(/\/\/.*$/gm, "");
    assert.ok(!/\bhalf\b/.test(code), "half is a reserved word");
    assert.ok(!/\buniform\b/.test(code), "use UNI");
    assert.ok(!/vel\.a\s*=|vel\s*=\s*vec4/.test(code), "the kill flag in vel.a is passed through");
    assert.ok(/outColor = vel;/.test(code));
});

test("a missing attachment shows an error and still fires Next", () =>
{
    const patch = makeSharedPatch();
    makeParticleChain(patch, 4);
    const stub = makeCglStub();
    const r = loadOp("ApplyVectorFieldToSwarmParticles", { "CGL": stub.CGL, "sharedPatch": patch, "attachments": {} });
    r.ports["Field"].ui(field("vec3", 3, "return vec3(1.0);"));
    r.ports["Render"].onTriggered();
    assert.ok(/applyvectorfieldtoswarmparticles\.frag/.test(r.errors["attachments"].text));
    assert.strictEqual(r.ports["Next"].triggered, 1);
});
