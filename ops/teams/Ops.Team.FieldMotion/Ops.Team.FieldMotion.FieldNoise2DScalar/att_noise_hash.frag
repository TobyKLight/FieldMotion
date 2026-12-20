// FieldMotion FieldNoise2DScalar Release 2
// Shared chunk lib/glsl/noise_hash.frag. Edit it there and run pnpm run sync, not here.
// FieldMotion noise hash. Needs WebGL2 (GLSL ES 3.00): it uses 32 bit integers.
//
// Integer hash "lowbias32" by Chris Wellons (Hash Prospector, public domain / Unlicense,
// https://nullprogram.com/blog/2018/07/31/ and https://github.com/skeeto/hash-prospector).
//
// Why not the hash VL.Fuse uses (Dave Hoskins' "Hash without Sine")? That file is marked
// CC BY-SA 4.0, which does not mix with this repository's MIT licence. And an earlier
// attempt with the permutation polynomial from Ashima's webgl-noise (kept in the simplex
// chunk, where it belongs) failed the statistical tests in test/harness: it has period 17
// correlations that show up as diagonal streaks in value noise.
// So the noise looks like VL.Fuse noise in character but is not bit-identical to it.
//
// The hash functions take INTEGER cell coordinates (use floor() first) and return values in
// [0, 1) with 24 bits of resolution. They are deterministic on every GPU: no sin(), no
// fract() of large numbers.

precision highp int;

// Time loop support. When this is above zero the 3D hashes wrap the z cell with mod(z, period), so a
// noise that uses z as time repeats exactly every "period" cells. The noise op sets it just before it
// calls a 3D noise and puts it back to 0 straight after. 2D hashes never look at it.
float fm_loopPeriod = 0.0;

uint fm_lowbias32(uint x)
{
    x ^= x >> 16;
    x *= 0x7feb352du;
    x ^= x >> 15;
    x *= 0x846ca68bu;
    x ^= x >> 16;
    return x;
}

// uint -> float in [0, 1)
float fm_u2f(uint h)
{
    return float(h >> 8) * (1.0 / 16777216.0);
}

uint fm_hashU(uvec2 v)
{
    return fm_lowbias32(v.x + fm_lowbias32(v.y + 0x9e3779b9u));
}

uint fm_hashU(uvec3 v)
{
    return fm_lowbias32(v.x + fm_lowbias32(v.y + fm_lowbias32(v.z + 0x9e3779b9u)));
}

// 1 out, 2 in
float fm_hash12(vec2 p)
{
    return fm_u2f(fm_hashU(uvec2(ivec2(p))));
}

// 1 out, 3 in
float fm_hash13(vec3 p)
{
    if (fm_loopPeriod > 0.0) p.z = mod(p.z, fm_loopPeriod);
    return fm_u2f(fm_hashU(uvec3(ivec3(p))));
}

// 2 out, 2 in
vec2 fm_hash22(vec2 p)
{
    uint h = fm_hashU(uvec2(ivec2(p)));
    return vec2(fm_u2f(h), fm_u2f(fm_lowbias32(h + 0x68e31da4u)));
}

// 3 out, 3 in
vec3 fm_hash33(vec3 p)
{
    if (fm_loopPeriod > 0.0) p.z = mod(p.z, fm_loopPeriod);
    uint h = fm_hashU(uvec3(ivec3(p)));
    uint h2 = fm_lowbias32(h + 0x68e31da4u);
    uint h3 = fm_lowbias32(h2 + 0xb5297a4du);
    return vec3(fm_u2f(h), fm_u2f(h2), fm_u2f(h3));
}
