// FieldMotion FieldNoise2DScalar Release 2
// Shared chunk lib/glsl/noise_basic.frag. Edit it there and run pnpm run sync, not here.
// The three simple basis noises: random, sine, triangle. 2D and 3D, range -1..1.
//
// Based on VL.Fuse FuseCommonNoiseRandom, FuseCommonNoiseSine and FuseCommonNoiseTri
// (MIT, TheFuseLab).
//  - random: average of 4 hash layers like VL.Fuse remapped to -1..1 (VL.Fuse gives 0..1, see
//    docs/design/differencesFromVL.Fuse.md), so the values are bell shaped around 0, not flat. It is white noise at about 1/200 of a field unit: sample finer than
//    that and you see blocks.
//  - sine: a cheap smooth basis, sum of sines.
//  - triangle: sharp folded lattice.
// Requires: noise_hash (random only)

float fm_random2(vec2 p)
{
    float a = 0.0;
    for (int t = 0; t < 4; t++)
    {
        float v = float(t + 1) * 0.132;
        a += fm_hash12(floor(p * v * 1500.0 + 50.0));
    }
    return a * 0.25 * 2.0 - 1.0;
}

float fm_random3(vec3 p)
{
    float a = 0.0;
    for (int t = 0; t < 4; t++)
    {
        float v = float(t + 1) * 0.132;
        a += fm_hash13(floor(p * v * 1500.0 + 50.0));
    }
    return a * 0.25 * 2.0 - 1.0;
}

float fm_sine2(vec2 p)
{
    vec2 s = sin(p * 2.0);
    return (s.x + s.y) * 0.5;
}

float fm_sine3(vec3 p)
{
    vec3 s = sin(p * 2.0);
    return (s.x + s.y + s.z) * 0.33333333333;
}

float fm_tri2(vec2 p)
{
    vec2 f = abs(fract(p) - 0.5);
    return (f.x + f.y) * 2.0 - 1.0;
}

float fm_tri3(vec3 p)
{
    vec3 f = abs(fract(p) - 0.5);
    return (f.x + f.y + f.z) * 1.333333333 - 1.0;
}
