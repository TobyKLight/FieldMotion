// FieldToTexture2D fragment shader TEMPLATE. The op replaces the marker words below
// before compiling: the compiled field code, and the expression that turns the field's
// value into a vec3 (scalar: grey, vec2: red and green, vec3 and vec4: red green blue).
//
// The markers are plain words, not comments, on purpose: when cables exports a patch it strips the
// comments from attachments, and a comment marker would silently vanish (the export then draws red stripes).

IN vec2 texCoord;

UNI vec4 fmRange;     // x min, x max, y min, y max
UNI float fmZ;        // slice position for 3D fields
UNI float fmFlipY;    // 1.0 flips the image upside down
UNI vec3 fmValMin;    // value that maps to colour Min, per channel
UNI vec3 fmValMax;    // value that maps to colour Max, per channel
UNI vec3 fmColMin;
UNI vec3 fmColCen;
UNI vec3 fmColMax;
UNI vec3 fmAlpha;     // alpha of colour Min, Center, Max
UNI vec2 fmSize;      // output size in pixels
UNI float fmSampleOn; // 1.0 draws the crosshair
UNI vec2 fmSampleUV;  // sample point, in uv of the output texture
UNI float fmSampleMode; // 1.0: write the raw field value at the sample point, nothing else

FM_FIELD_CODE

vec3 fmFieldValue(FieldCtx c)
{
    return FM_FIELD_TO_VEC3;
}

// field position of a point of the output texture
vec3 fmPosition(vec2 texUV)
{
    vec2 uv = texUV;
    if (fmFlipY > 0.5) uv.y = 1.0 - uv.y;
    return vec3(mix(fmRange.x, fmRange.y, uv.x), mix(fmRange.z, fmRange.w, uv.y), fmZ);
}

// one arm pair of the crosshair: d is the distance to the sample point in pixels, w the half width
float fmArm(vec2 d, float w)
{
    return step(d.y, w) * step(3.0 - w, d.x) * step(d.x, 12.0 + w);
}

void main()
{
    // second draw: the unmapped field value at the sample point, read back by the op
    if (fmSampleMode > 0.5)
    {
        FieldCtx cs = FieldCtx(fmPosition(fmSampleUV), vec3(0.0), 0.0, 0.0, 0.0, 0.0);
        outColor = vec4(fmFieldValue(cs), 1.0);
        return;
    }

    FieldCtx c = FieldCtx(fmPosition(texCoord), vec3(0.0), 0.0, 0.0, 0.0, 0.0);

    vec3 v = fmFieldValue(c);

    // per channel: value range -> 0..1 -> three stop colour gradient (min, centre, max)
    vec3 d = fmValMax - fmValMin;
    d = mix(d, vec3(1e-6), step(abs(d), vec3(1e-6)));   // never divide by zero
    vec3 t = clamp((v - fmValMin) / d, 0.0, 1.0);

    vec3 lo = mix(fmColMin, fmColCen, t * 2.0);
    vec3 hi = mix(fmColCen, fmColMax, t * 2.0 - 1.0);
    vec3 rgb = mix(lo, hi, step(vec3(0.5), t));

    // alpha: the same three stop gradient per channel. The most opaque channel wins, so a
    // vector field shows wherever any of its channels does (a scalar field has one t).
    vec3 aLo = mix(vec3(fmAlpha.x), vec3(fmAlpha.y), t * 2.0);
    vec3 aHi = mix(vec3(fmAlpha.y), vec3(fmAlpha.z), t * 2.0 - 1.0);
    vec3 aCh = mix(aLo, aHi, step(vec3(0.5), t));
    float alpha = max(aCh.x, max(aCh.y, aCh.z));

    // crosshair at the sample point: white core with a black halo, so it shows on any colour
    if (fmSampleOn > 0.5)
    {
        vec2 dp = abs((texCoord - fmSampleUV) * fmSize);
        float core = max(fmArm(dp, 0.75), fmArm(dp.yx, 0.75));
        float halo = max(fmArm(dp, 1.75), fmArm(dp.yx, 1.75));
        rgb = mix(rgb, vec3(0.0), halo);
        rgb = mix(rgb, vec3(1.0), core);
        alpha = max(alpha, max(core, halo));
    }

    outColor = vec4(rgb, alpha);
}
