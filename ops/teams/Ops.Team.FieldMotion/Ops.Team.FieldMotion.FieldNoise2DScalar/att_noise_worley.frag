// FieldMotion FieldNoise2DScalar Release 2
// Shared chunk lib/glsl/noise_worley.frag. Edit it there and run pnpm run sync, not here.
// Worley (cellular) noise, simple F1: distance to the nearest feature point.
// 2D and 3D. Output -1..1: -1 at a feature point, rising with distance, clamped at +1.
//
// Same algorithm as VL.Fuse FuseCommonNoiseWorley "Simple F1" (MIT, TheFuseLab) with the
// distance (0..1 there) remapped to -1..1 so every noise type shares one range. This is a
// deliberate difference from VL.Fuse, see docs/design/differencesFromVL.Fuse.md.
// jitter 0 gives a regular grid, 1 gives fully random feature points. VL.Fuse default 0.7.
// Requires: noise_hash

float fm_worley2(vec2 p, float jitter)
{
    vec2 cell = floor(p);
    vec2 local = p - cell;
    float minD = 8.0;
    for (int y = -1; y <= 1; y++)
    {
        for (int x = -1; x <= 1; x++)
        {
            vec2 off = vec2(float(x), float(y));
            vec2 pt = off + fm_hash22(cell + off) * jitter;
            vec2 d = pt - local;
            minD = min(minD, dot(d, d));
        }
    }
    return clamp(sqrt(minD), 0.0, 1.0) * 2.0 - 1.0;
}

float fm_worley3(vec3 p, float jitter)
{
    vec3 cell = floor(p);
    vec3 local = p - cell;
    float minD = 8.0;
    for (int z = -1; z <= 1; z++)
    {
        for (int y = -1; y <= 1; y++)
        {
            for (int x = -1; x <= 1; x++)
            {
                vec3 off = vec3(float(x), float(y), float(z));
                vec3 pt = off + fm_hash33(cell + off) * jitter;
                vec3 d = pt - local;
                minD = min(minD, dot(d, d));
            }
        }
    }
    return clamp(sqrt(minD), 0.0, 1.0) * 2.0 - 1.0;
}
