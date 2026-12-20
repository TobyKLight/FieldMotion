const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { loadOp, makeCglStub, root } = require("./helpers");

// All ops of all teams in ops/teams
function allOps()
{
    const out = [];
    const teams = path.join(root, "ops", "teams");
    for (const team of fs.readdirSync(teams))
        for (const dir of fs.readdirSync(path.join(teams, team)))
            if (fs.existsSync(path.join(teams, team, dir, dir + ".js"))) out.push(dir.replace(/^Ops\.Team\.\w+\./, ""));
    return out;
}

const MathWithSeed = Object.create(Math);
MathWithSeed.randomSeed = 0;
MathWithSeed.seededRandom = () => 0.5;

// The cables editor turns a number port into NaN when it is dragged and has a "min" but no "max"
// (the drag works out the range from both). Found on Smoothness, Power, Step Size and Max Speed.
// A port gets both limits or none, the getters clamp what they need.
test("no number port has a min without a max, or the other way round", () =>
{
    const names = allOps();
    assert.ok(names.length >= 10, "found the ops: " + names.length);
    for (const name of names)
    {
        const stub = makeCglStub();
        const { ports } = loadOp(name, { "CGL": stub.CGL, "Math": MathWithSeed });
        for (const p of Object.values(ports))
        {
            const has = (k) => p.uiAttribs[k] !== undefined && p.uiAttribs[k] !== null;
            assert.strictEqual(has("min"), has("max"), name + " / " + p.name + " has " + (has("min") ? "min" : "max") + " only");
        }
    }
});

test("ports are not given a min or max later either (when the op reacts to a change)", () =>
{
    // the same check after the ports were changed through the editor: every Switch and every number once
    for (const name of allOps())
    {
        const stub = makeCglStub();
        const { ports } = loadOp(name, { "CGL": stub.CGL, "Math": MathWithSeed });
        for (const p of Object.values(ports))
        {
            if (p.kind === "inFloat" && typeof p.value === "number")
                try { p.ui(p.value + 1); } catch (e) { /* ops that need a patch around them may throw here, the point is the attributes */ }
            const has = (k) => p.uiAttribs[k] !== undefined && p.uiAttribs[k] !== null;
            assert.strictEqual(has("min"), has("max"), name + " / " + p.name);
        }
    }
});
