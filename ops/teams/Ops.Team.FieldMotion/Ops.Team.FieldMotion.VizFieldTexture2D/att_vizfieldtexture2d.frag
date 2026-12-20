// VizFieldTexture2D fragment shader TEMPLATE. The op replaces the marker words below before compiling:
// the compiled field code, the expression that gives the field's value as a vec3, and the
// number of components of the field (1, 2 or 3).
//
// The markers are plain words, not comments, on purpose: when cables exports a patch it strips the
// comments from attachments, and a comment marker would silently vanish (the export then draws red stripes).
//
// Every component is mapped with the chosen value range, then shown as a colour:
//   scalar   grey
//   vec2     red and green, blue is 0
//   vec3/4   red, green, blue
// Values outside the range are black or white.

IN vec2 texCoord;

UNI vec4 fmRange;        // x min, x max, y min, y max
UNI float fmZ;           // slice position for 3D fields
UNI float fmFlipY;       // 1.0 flips the field upside down
UNI float fmValueRange;  // 0: 0 to 1 black to white, 1: -1 to 1 black to white, 2: -1 to 0 to 1 white to black to white, 3: custom
UNI vec2 fmCustom;       // custom: the value that is black, the value that is white
UNI vec2 fmSampleUV;     // sample point, in uv of the image (v up)
UNI float fmSampleMode;  // 1.0: write the raw field value at the sample point, nothing else

FM_FIELD_CODE

vec3 fmFieldValue(FieldCtx c)
{
    return FM_FIELD_TO_VEC3;
}

// field position of a point of the image
vec3 fmPosition(vec2 texUV)
{
    vec2 uv = texUV;
    if (fmFlipY > 0.5) uv.y = 1.0 - uv.y;
    return vec3(mix(fmRange.x, fmRange.y, uv.x), mix(fmRange.z, fmRange.w, uv.y), fmZ);
}

float fmMapValue(float x)
{
    float m = x;
    if (fmValueRange > 2.5)
    {
        float span = fmCustom.y - fmCustom.x;
        span = abs(span) < 0.000001 ? 0.000001 : span;
        m = (x - fmCustom.x) / span;
    }
    else if (fmValueRange > 1.5) m = abs(x);
    else if (fmValueRange > 0.5) m = x * 0.5 + 0.5;

    // values beyond the range stay black or white
    return clamp(m, 0.0, 1.0);
}

void main()
{
    if (fmSampleMode > 0.5)
    {
        FieldCtx cs = FieldCtx(fmPosition(fmSampleUV), vec3(0.0), 0.0, 0.0, 0.0, 0.0);
        outColor = vec4(fmFieldValue(cs), 1.0);
        return;
    }

    FieldCtx c = FieldCtx(fmPosition(texCoord), vec3(0.0), 0.0, 0.0, 0.0, 0.0);
    vec3 v = fmFieldValue(c);

    // a NaN or infinite value would turn into an unpredictable colour, show it as magenta
    if (isnan(v.x) || isnan(v.y) || isnan(v.z) || isinf(v.x) || isinf(v.y) || isinf(v.z))
    {
        outColor = vec4(1.0, 0.0, 1.0, 1.0);
        return;
    }

    vec3 col = vec3(fmMapValue(v.x), fmMapValue(v.y), fmMapValue(v.z));

    const int components = FM_FIELD_COMPONENTS;
    if (components == 1) col = vec3(col.x);
    else if (components == 2) col.z = 0.0;

    outColor = vec4(col, 1.0);
}
