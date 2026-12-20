// FieldMotion FieldNoise2DScalar Release 2
// Shared chunk lib/glsl/noise_gradient.frag. Edit it there and run pnpm run sync, not here.
// Gradient noise (Perlin style), 2D and 3D. Output about -1..1.
//
// Based on VL.Fuse FuseCommonNoiseGradientNoise (MIT, TheFuseLab), which is Inigo
// Quilez's gradient noise (MIT, Copyright 2017 Inigo Quilez). Uses the FieldMotion hash.
// Requires: noise_hash

float fm_gradient2(vec2 p)
{
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);

    return 2.0 * mix(mix(dot(fm_hash22(i + vec2(0.0, 0.0)) * 2.0 - 1.0, f - vec2(0.0, 0.0)),
                         dot(fm_hash22(i + vec2(1.0, 0.0)) * 2.0 - 1.0, f - vec2(1.0, 0.0)), u.x),
                     mix(dot(fm_hash22(i + vec2(0.0, 1.0)) * 2.0 - 1.0, f - vec2(0.0, 1.0)),
                         dot(fm_hash22(i + vec2(1.0, 1.0)) * 2.0 - 1.0, f - vec2(1.0, 1.0)), u.x), u.y);
}

float fm_gradient3(vec3 p)
{
    vec3 i = floor(p);
    vec3 f = fract(p);
    vec3 u = f * f * (3.0 - 2.0 * f);

    return 2.0 * mix(mix(mix(dot(fm_hash33(i + vec3(0.0, 0.0, 0.0)) * 2.0 - 1.0, f - vec3(0.0, 0.0, 0.0)),
                             dot(fm_hash33(i + vec3(1.0, 0.0, 0.0)) * 2.0 - 1.0, f - vec3(1.0, 0.0, 0.0)), u.x),
                         mix(dot(fm_hash33(i + vec3(0.0, 1.0, 0.0)) * 2.0 - 1.0, f - vec3(0.0, 1.0, 0.0)),
                             dot(fm_hash33(i + vec3(1.0, 1.0, 0.0)) * 2.0 - 1.0, f - vec3(1.0, 1.0, 0.0)), u.x), u.y),
                     mix(mix(dot(fm_hash33(i + vec3(0.0, 0.0, 1.0)) * 2.0 - 1.0, f - vec3(0.0, 0.0, 1.0)),
                             dot(fm_hash33(i + vec3(1.0, 0.0, 1.0)) * 2.0 - 1.0, f - vec3(1.0, 0.0, 1.0)), u.x),
                         mix(dot(fm_hash33(i + vec3(0.0, 1.0, 1.0)) * 2.0 - 1.0, f - vec3(0.0, 1.0, 1.0)),
                             dot(fm_hash33(i + vec3(1.0, 1.0, 1.0)) * 2.0 - 1.0, f - vec3(1.0, 1.0, 1.0)), u.x), u.y), u.z);
}
