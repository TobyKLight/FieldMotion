// 1. Pastes lib/fieldcore.js and lib/fielddiff.js into every op between their <name>:begin / <name>:end markers.
// 2. Copies shared GLSL chunks from lib/glsl/<name>.frag into each op that uses them, as att_<name>.frag.
//    An op uses a chunk when its .js mentions attachments.<name>_frag. Each copy gets a header with the
//    op's own "// FieldMotion <OpName> Release N" line, so the release you bump by hand is stamped on the chunks too.
//   node scripts/sync-core.js           update the ops
//   node scripts/sync-core.js --check   exit 1 if any op is out of date (for CI / tests)

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const BLOCKS = ["fieldcore", "fielddiff"].map(function (name)
{
    return { "begin": "// " + name + ":begin", "end": "// " + name + ":end", "text": fs.readFileSync(path.join(root, "lib", name + ".js"), "utf8").replace(/\r\n/g, "\n").replace(/\s+$/, "") };
});
const checkOnly = process.argv.indexOf("--check") >= 0;

function findOps(dir, out)
{
    for (const e of fs.readdirSync(dir, { "withFileTypes": true }))
    {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) findOps(p, out);
        else if (/^Ops\..*\.js$/.test(e.name)) out.push(p);
    }
    return out;
}

let stale = 0;

function put(file, next, old)
{
    if (next === old) return;
    stale++;
    if (checkOnly) console.log("out of date: " + path.relative(root, file));
    else
    {
        fs.writeFileSync(file, next);
        console.log("updated: " + path.relative(root, file));
    }
}

const chunkDir = path.join(root, "lib", "glsl");
const chunks = {};
for (const f of fs.existsSync(chunkDir) ? fs.readdirSync(chunkDir) : [])
    if (/\.frag$/.test(f)) chunks[f.replace(/\.frag$/, "")] = fs.readFileSync(path.join(chunkDir, f), "utf8").replace(/\r\n/g, "\n").replace(/\s+$/, "");

for (const file of findOps(path.join(root, "ops"), []))
{
    const text = fs.readFileSync(file, "utf8");
    const crlf = text.indexOf("\r\n") >= 0;
    const src = text.replace(/\r\n/g, "\n");
    let next = src;
    for (const block of BLOCKS)
    {
        const a = next.indexOf(block.begin);
        const b = next.indexOf(block.end);
        if (a < 0 && b < 0) continue;
        if (a < 0 || b < a) throw new Error(file + ": " + block.begin + " markers are broken");
        next = next.slice(0, a + block.begin.length) + "\n" + block.text + "\n" + next.slice(b);
    }
    put(file, crlf ? next.replace(/\n/g, "\r\n") : next, text);

    // shared GLSL chunks
    const rel = /^\/\/ FieldMotion \S+ Release \S+/.exec(src);
    const used = {};
    src.replace(/attachments\.([A-Za-z0-9_]+?)_frag\b/g, function (m, n) { used[n] = true; return m; });
    for (const name of Object.keys(used))
    {
        if (!chunks[name]) continue;
        if (!rel) throw new Error(file + ": first line must be '// FieldMotion <OpName> Release N' to use shared chunks");
        const header = rel[0] + "\n// Shared chunk lib/glsl/" + name + ".frag. Edit it there and run pnpm run sync, not here.\n";
        const out = path.join(path.dirname(file), "att_" + name + ".frag");
        const want = header + chunks[name] + "\n";
        const have = fs.existsSync(out) ? fs.readFileSync(out, "utf8").replace(/\r\n/g, "\n") : null;
        put(out, want, have);
    }
}

if (checkOnly && stale) process.exit(1);
if (!stale) console.log("all ops up to date");
