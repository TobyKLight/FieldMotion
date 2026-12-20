// FieldMotion FieldNoise2DScalar Release 2
// Shared chunk lib/glsl/noise_shape.frag. Edit it there and run pnpm run sync, not here.
// Shaping for noise values: Schlick's bias curve. Needs no WebGL2 features.
//
// Based on the bias function in VL.Fuse FuseCoreMathMap (MIT, TheFuseLab), which is Christophe
// Schlick's "Fast Alternatives to Perlin's Bias and Gain Functions" (Graphics Gems IV, 1994).
// See credits.txt and legal.txt.
//
// fm_bias expects x in 0..1 and a control value in -1..1:
//   0.5   leaves x unchanged
//   > 0.5 bends the curve one way, up to 1.0, which pushes most values to the top
//   < 0.5 bends it the other way, and a negative control mirrors the whole curve
// The control is kept away from 0 and +-1, where the formula divides by zero.
// x above 1 happens, gradient noise overshoots -1..1 a little. Clamping it would flatten the
// peaks (zero gradient there), so above 1 the curve carries on as a straight line with the
// slope it has at 1, which keeps the value and the slope continuous.
float fm_bias(float x, float control)
{
    float a = clamp(abs(control), 0.001, 0.999);
    float r;
    if (x > 1.0) r = 1.0 + (x - 1.0) * ((1.0 / a) - 1.0);
    else r = x / (((1.0 / a) - 2.0) * (1.0 - x) + 1.0);
    return control >= 0.0 ? r : 1.0 - r;
}
