// FieldMotion FieldNoise2DScalar Release 2
// Shared chunk lib/glsl/noise_value.frag. Edit it there and run pnpm run sync, not here.
// Value noise, 2D and 3D. Output about -1..1.
//
// Based on VL.Fuse FuseCommonNoiseValueNoise (MIT, TheFuseLab), which is Inigo Quilez's
// value noise (MIT, Copyright 2013 Inigo Quilez). Uses the FieldMotion hash.
// Requires: noise_hash

float fm_value2(vec2 p)
{
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);

    float r = mix(mix(fm_hash12(i + vec2(0.0, 0.0)), fm_hash12(i + vec2(1.0, 0.0)), u.x),
                  mix(fm_hash12(i + vec2(0.0, 1.0)), fm_hash12(i + vec2(1.0, 1.0)), u.x), u.y);
    return r * 2.0 - 1.0;
}

float fm_value3(vec3 p)
{
    vec3 i = floor(p);
    vec3 f = fract(p);
    vec3 u = f * f * (3.0 - 2.0 * f);

    float r = mix(mix(mix(fm_hash13(i + vec3(0.0, 0.0, 0.0)), fm_hash13(i + vec3(1.0, 0.0, 0.0)), u.x),
                      mix(fm_hash13(i + vec3(0.0, 1.0, 0.0)), fm_hash13(i + vec3(1.0, 1.0, 0.0)), u.x), u.y),
                  mix(mix(fm_hash13(i + vec3(0.0, 0.0, 1.0)), fm_hash13(i + vec3(1.0, 0.0, 1.0)), u.x),
                      mix(fm_hash13(i + vec3(0.0, 1.0, 1.0)), fm_hash13(i + vec3(1.0, 1.0, 1.0)), u.x), u.y), u.z);
    return r * 2.0 - 1.0;
}
