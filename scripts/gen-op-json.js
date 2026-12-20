// Writes the cables op metadata file (<Op>.json) next to each op, derived from the ports the
// op code creates, so the two cannot drift apart. Keeps the existing id, created date and
// changelog of a file that is already there.
//   node scripts/gen-op-json.js
//
// NOTE: when an op is developed in the cables.gl editor, the editor's export is the source of
// truth for this file. Use this script for ops authored here, before they are first loaded
// into the editor.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { loadOp, makeCglStub, opsDir, opLocation } = require("../test/helpers");

const SUMMARIES = {
    "FieldNoise2DScalar": "2D scalar noise field source: simplex, value, gradient, Worley, random, sine or triangle, with optional time. Outputs a field for FieldMotion renderers.",
    "FieldToTexture2D": "Renders a 2D or 3D field to a 2D texture over an X/Y rectangle (a Z slice for 3D fields), with value range and colour mapping. Scalar fields are grey, vector fields map to red, green, blue."
};

SUMMARIES["FieldGradient"] = "Gradient of a scalar field: a vector field pointing uphill (vec2 for a 2D field, vec3 for a 3D field). Finite differences: forward, central or five point stencil.";
SUMMARIES["FieldCurl2D"] = "Curl of a scalar field: a 2D vector field that flows around the hills and valleys (curl noise, divergence free). Finite differences: forward, central or five point stencil.";
SUMMARIES["FieldJoin"] = "Combines two fields value by value: add, subtract, multiply, divide, min, max, smooth min, smooth max, average, difference, mix, power, modulo. A float field joins with a vector field.";
SUMMARIES["FieldRemapValue"] = "Remaps the values of a field: an input range through a curve (linear, smoothstep, smootherstep, ease in, out, in out) into an output range, with optional clamp. Per component for vector fields.";
SUMMARIES["FieldSDFPoints2DScalar"] = "2D scalar field of the distance to the nearest of one or more points (a position or an array of points), for example the mouse. Rectangle position and scale inputs map camera space to the field range. Camera Compensation with a Render trigger finds where the mouse ray through the current camera hits the rectangle, also in 3D.";
SUMMARIES["VizFieldTexture2D"] = "Visualises a field inside the op in the patch editor, like VizTexture does for textures: 0to1, -1to1 or -1to0to1 black to white value ranges, vector fields as RGB, a crosshair with the real field value. The field passes through.";
SUMMARIES["Texture2DToField"] = "Turns a texture into a 2D field: scalar (a channel, max, average or luminance), vec2, vec3 or vec4. Placed with X/Y range, nearest, bilinear or bicubic filtering, and outside the texture it is zero, one, a custom colour, clamped, tiled or mirrored.";
SUMMARIES["ApplyVectorFieldToSwarmParticles"] = "SwarmMotion particle modifier that applies a FieldMotion vector field to the particles, as a force (acceleration), as the velocity, or as a steering target the velocity eases towards. Blend, max speed, per axis amount, midpoint sampling, zone and age filters.";
SUMMARIES["FieldToArrowTexture2D"] = "Renders a vector field to a 2D texture as a grid of arrows pointing the way the field points. Unit or strength scaled arrows, optional colour by vector (red x, blue y), a Z slice for 3D fields.";

const AUTHOR = process.env.FIELDMOTION_AUTHOR || "fieldmotion";

function describePort(p, out)
{
    const g = p.group ? { "group": p.group } : {};
    const k = p.kind;
    if (k === "inTrigger" || k === "outTrigger" || k === "inTriggerButton") return Object.assign({ "type": 1, "name": p.name }, g);
    if (k === "inSwitch") return Object.assign({ "type": 0, "name": p.name + " index", "values": p.values }, g, { "subType": "integer" });
    if (k === "inInt") return Object.assign({ "type": 0, "name": p.name }, g, { "subType": "integer" });
    if (k === "inBool") return Object.assign({ "type": 0, "name": p.name }, g, { "subType": "boolean" });
    if (k === "inFloat" || k === "inFloatSlider") return Object.assign({ "type": 0, "name": p.name }, g, { "subType": "number" });
    if (k === "inArray") return Object.assign({ "type": 3, "name": p.name }, g);
    if (k === "inTexture") return Object.assign({ "type": 2, "name": p.name }, g, { "objType": "texture" });
    if (k === "inObject" || k === "outObject") return Object.assign({ "type": 2, "name": p.name }, g, { "objType": "field" });
    if (k === "outTexture") return Object.assign({ "type": 2, "name": p.name }, g, { "objType": "texture" });
    if (k === "outString") return Object.assign({ "type": 5, "name": p.name }, g);
    if (k === "outBool") return Object.assign({ "type": 0, "name": p.name }, g, { "subType": "boolean" });
    if (k === "outNumber") return Object.assign({ "type": 0, "name": p.name }, g, { "subType": "number" });
    throw new Error("unknown port kind " + k + " for " + p.name);
}

for (const name of Object.keys(SUMMARIES))
{
    const stub = makeCglStub();
    const { ports } = loadOp(name, { "CGL": stub.CGL });
    const portsIn = [];
    const portsOut = [];
    for (const p of Object.values(ports))
        (p.kind.indexOf("in") === 0 ? portsIn : portsOut).push(describePort(p));

    const file = opLocation(name).base + ".json";
    const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    const now = Date.now();

    const json = {
        "id": old ? old.id : crypto.randomUUID(),
        "changelog": old ? old.changelog : [{ "message": "initial version", "type": "new op", "author": AUTHOR, "date": now }],
        "coreLibs": ["cgl"],
        "authorName": old ? old.authorName : AUTHOR,
        "created": old ? old.created : now,
        "layout": { "portsIn": portsIn, "portsOut": portsOut },
        "summary": SUMMARIES[name],
        "docs": { "ports": [] },
        "license": "MIT"
    };
    fs.writeFileSync(file, JSON.stringify(json, null, 4) + "\n");
    console.log("wrote " + path.relative(path.join(opsDir, "..", ".."), file) + " (" + portsIn.length + " in, " + portsOut.length + " out)");
}
