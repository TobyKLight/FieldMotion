// FieldToArrowTexture2D fragment shader TEMPLATE. The op replaces the marker words below
// before compiling: the compiled field code, and the expression that gives the field's value
// as a vec2 (the x and y of a vector field, whatever its size).
//
// The markers are plain words, not comments, on purpose: when cables exports a patch it strips the
// comments from attachments, and a comment marker would silently vanish (the export then draws red stripes).
//
// Each pixel asks the arrows near it whether it is inside their shaft or head. An arrow is read
// from the field once, at its own centre. With Max Arrow Size up to 1 an arrow stays inside its
// own cell, so only the nearest arrow is asked. Bigger arrows overlap their neighbours, and the
// pixel then asks every arrow that could reach it, but the field is only read for the ones
// that really are close enough. Where arrows overlap, the one covering the pixel most wins.

IN vec2 texCoord;

UNI vec4 fmRange;            // x min, x max, y min, y max
UNI float fmZ;               // slice position for 3D fields
UNI float fmFlipY;           // 1.0 flips the image upside down
UNI vec2 fmSize;             // output size in pixels
UNI vec2 fmGrid;             // arrows across, arrows down
UNI float fmGapAtEdge;       // 1.0: a gap to the border as wide as between arrows. 0.0: edge to edge
UNI float fmArrowSize;       // longest arrow as a multiple of the grid spacing, 0..5
UNI float fmScaleByStrength; // 1.0: arrow length follows the vector length
UNI float fmMaxStrength;     // vector length that gives the longest arrow and the full colour
UNI float fmColourByVector;  // 1.0: red for x, blue for y
UNI float fmArrowHead;       // 1.0: arrows have a head, 0.0: plain lines
UNI float fmTransparent;     // 1.0: the background is see-through instead of black
UNI float fmSampleOn;        // 1.0 draws the sample point crosshair
UNI vec2 fmSampleUV;         // sample point, in uv of the output texture
UNI float fmSampleMode;      // 1.0: write the raw field value at the sample point, nothing else

FM_FIELD_CODE

vec2 fmFieldVector(FieldCtx c)
{
    return FM_FIELD_TO_VEC2;
}

// the field value as a vec3 (vec2: x and y, then 0), for the sample point read back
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

float fmSafe(float v)
{
    return abs(v) < 1e-6 ? 1e-6 : v;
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

    // Arrows sit on a grid with the same gap between neighbours as between an edge arrow and
    // the border of the texture: N arrows make N + 1 gaps.
    // With Gap At Edge off the first and last arrows sit on the border: N arrows make N - 1 gaps
    // (one arrow alone sits in the middle).
    vec2 edgeGap = vec2(fmGapAtEdge > 0.5 ? 1.0 : 0.0);
    vec2 gaps = mix(max(fmGrid - 1.0, vec2(1.0)), fmGrid + 1.0, edgeGap);
    vec2 spacing = fmSize / gaps;
    vec2 pixel = texCoord * fmSize;
    vec2 home = clamp(floor(texCoord * gaps + 0.5), edgeGap, fmGrid - 1.0 + edgeGap);   // nearest arrow

    float maxLen = clamp(fmArrowSize, 0.0, 5.0) * min(spacing.x, spacing.y);
    float reachPx = 0.5 * maxLen + 2.0;   // an arrow never reaches further than this from its centre

    // how many cells away an arrow can still reach this pixel: none while it fits in its cell
    ivec2 reach = clamp(ivec2(ceil(vec2(0.5 * maxLen) / spacing - 0.5)), ivec2(0), ivec2(4));

    // Which way a vector points on the image. A pixel is a different size in field units in x
    // and in y when the ranges or the image are not square, and Flip Y turns y around.
    vec2 unitsToPx = fmSize / vec2(fmSafe(fmRange.y - fmRange.x), fmSafe(fmRange.w - fmRange.z));
    if (fmFlipY > 0.5) unitsToPx.y = -unitsToPx.y;

    float cover = 0.0;
    vec3 rgb = vec3(1.0);

    for (int j = -reach.y; j <= reach.y; j++)
    {
        for (int i = -reach.x; i <= reach.x; i++)
        {
            vec2 index = home + vec2(float(i), float(j));
            if (index.x < edgeGap.x || index.y < edgeGap.y || index.x > fmGrid.x - 1.0 + edgeGap.x || index.y > fmGrid.y - 1.0 + edgeGap.y) continue;

            vec2 centreUV = index / gaps;
            centreUV = mix(centreUV, vec2(0.5), step(fmGrid, vec2(1.0)) * (1.0 - edgeGap));   // a single arrow is centred
            vec2 d = pixel - centreUV * fmSize;
            if (dot(d, d) > reachPx * reachPx) continue;   // too far from this arrow, do not read the field

            FieldCtx c = FieldCtx(fmPosition(centreUV), vec3(0.0), 0.0, 0.0, 0.0, 0.0);
            vec2 v = fmFieldVector(c);
            float strength = length(v);
            if (strength <= 1e-6) continue;   // no direction, no arrow

            vec2 dir = normalize(v * unitsToPx);
            float len = maxLen;
            if (fmScaleByStrength > 0.5) len = maxLen * clamp(strength / fmSafe(fmMaxStrength), 0.0, 1.0);
            if (len <= 0.5) continue;

            // pixel in the arrow's own frame: q.x along the arrow, q.y across it
            vec2 q = vec2(dot(d, dir), dot(d, vec2(-dir.y, dir.x)));

            float halfLen = 0.5 * len;
            float headLen = 0.4 * len * fmArrowHead;   // 0 without a head: the shaft then runs the whole length
            float headHalfW = 0.22 * len;
            float shaftHalfW = 0.5 * min(max(2.0, 0.1 * maxLen), 0.3 * len);

            // shaft: a box from the tail to a little inside the head
            float dShaft = max(abs(q.x + 0.5 * headLen) - 0.5 * (len - headLen), abs(q.y) - shaftHalfW);

            // head: a triangle, the back edge and the two slanted edges (symmetric in q.y)
            vec2 n = normalize(vec2(headHalfW, headLen));
            float dHead = fmArrowHead > 0.5 ? max((halfLen - headLen) - q.x, dot(vec2(q.x - halfLen, abs(q.y)), n)) : 1000000.0;

            // distance in pixels, so 0.5 either side of the edge is the antialiasing
            float a = clamp(0.5 - min(dShaft, dHead), 0.0, 1.0);
            if (a > cover)
            {
                cover = a;
                rgb = vec3(1.0);
                if (fmColourByVector > 0.5)
                {
                    vec2 m = clamp(abs(v) / fmSafe(fmMaxStrength), 0.0, 1.0);
                    rgb = max(vec3(m.x, 0.0, m.y), vec3(0.1));
                }
            }
        }
    }

    // crosshair at the sample point: white core with a black halo, drawn over the arrows
    if (fmSampleOn > 0.5)
    {
        vec2 dp = abs((texCoord - fmSampleUV) * fmSize);
        float core = max(fmArm(dp, 0.75), fmArm(dp.yx, 0.75));
        float halo = max(fmArm(dp, 1.75), fmArm(dp.yx, 1.75));
        rgb = mix(rgb, vec3(0.0), halo);
        rgb = mix(rgb, vec3(1.0), core);
        cover = max(cover, halo);
    }

    // opaque: arrows on black. transparent: the arrow colour with the coverage as alpha
    // (straight alpha, not premultiplied), so the background shows through.
    outColor = fmTransparent > 0.5 ? vec4(rgb, cover) : vec4(rgb * cover, 1.0);
}
