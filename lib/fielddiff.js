// FieldMotion difference helpers: finite difference code for the ops that differentiate a field
// (FieldGradient, FieldCurl2D, and later divergence and Laplacian).
//
// Single source of truth. scripts/sync-core.js pastes this file between the
// "fielddiff:begin" and "fielddiff:end" markers in every op that needs it.
// Rules for this file (it ends up inside cables ops): no template literals, no
// console, no module/export statements, ES2015 only.
//
// The three modes follow VL.Fuse's GradientDifferentiationMode. For a step h along one axis:
//   Forward Difference   (f(x+h) - f(x)) / h                                  first order
//   Central Difference   (f(x+h) - f(x-h)) / 2h                               second order
//   Five Point Stencil   (-f(x+2h) + 8f(x+h) - 8f(x-h) + f(x-2h)) / 12h       fourth order

const FieldDiff = (function ()
{
    const MODES = ["Forward Difference", "Central Difference", "Five Point Stencil"];
    const DEFAULT_MODE = "Central Difference";

    // GLSL helper: the same context, moved by d. Add it to the descriptor as helper "field_diff".
    const SHIFT_GLSL = [
        "FieldCtx fm_shift(FieldCtx c, vec3 d)",
        "{",
        "    c.p += d;",
        "    return c;",
        "}"
    ].join("\n");

    function modeOrDefault(name)
    {
        return MODES.indexOf(name) >= 0 ? name : DEFAULT_MODE;
    }

    // How many extra evaluations of the input field one result costs, for the given number of axes
    function sampleCount(mode, axes)
    {
        if (mode === "Forward Difference") return axes + 1;
        if (mode === "Five Point Stencil") return axes * 4;
        return axes * 2;
    }

    // GLSL literal for a number: always has a decimal point
    function num(x)
    {
        const t = String(x);
        return /[.e]/.test(t) ? t : t + ".0";
    }

    // The samples of one result: where to read the input field (in steps h, one number per axis) and how much
    // each counts towards each partial derivative (per axis). The result along axis a is
    // the sum of weight[a] * f(c + offset * h), divided by h.
    function samples(mode, axes)
    {
        const out = [];
        const unit = function (a, k) { const v = [0, 0, 0]; v[a] = k; return v; };
        if (mode === "Forward Difference")
        {
            const w = [0, 0, 0];
            for (let a = 0; a < axes; a++) w[a] = -1;
            out.push({ "offset": [0, 0, 0], "weight": w });
            for (let a = 0; a < axes; a++) out.push({ "offset": unit(a, 1), "weight": unit(a, 1) });
            return out;
        }
        for (let a = 0; a < axes; a++)
        {
            if (mode === "Five Point Stencil")
                [[2, -1 / 12], [1, 8 / 12], [-1, -8 / 12], [-2, 1 / 12]].forEach(function (p) { out.push({ "offset": unit(a, p[0]), "weight": unit(a, p[1]) }); });
            else
                [[1, 0.5], [-1, -0.5]].forEach(function (p) { out.push({ "offset": unit(a, p[0]), "weight": unit(a, p[1]) }); });
        }
        return out;
    }

    // The uniform the body below needs next to "h": how many samples to take.
    function countUniform(mode, axes)
    {
        const n = sampleCount(mode, axes);
        return { "name": "n", "type": "float", "get": function () { return n; } };
    }

    // GLSL statements that declare float d0, d1 ... : the partial derivatives of child 0 along
    // axis 0 (x), 1 (y), 2 (z). The body must declare the uniforms "h" (the step size) and "n" (countUniform).
    //
    // The samples are taken in a LOOP, so the input field's code is in the shader once. A loop whose
    // length is a uniform cannot be unrolled by the shader compiler. Written out one sample after the
    // other (or with a constant length, which the compiler unrolls), every sample is a full copy of the field
    // code: a noise field behind a five point stencil then takes seconds to compile instead of a fraction of one.
    function partialLines(mode, axes)
    {
        const list = samples(mode, axes);
        const vec = function (v) { return "vec3(" + num(v[0]) + ", " + num(v[1]) + ", " + num(v[2]) + ")"; };
        const n = list.length;
        const lines = [
            "float h = @h;",
            "const vec3 offs[" + n + "] = vec3[" + n + "](" + list.map(function (e) { return vec(e.offset); }).join(", ") + ");",
            "const vec3 ws[" + n + "] = vec3[" + n + "](" + list.map(function (e) { return vec(e.weight); }).join(", ") + ");",
            "vec3 d = vec3(0.0);",
            "for (int s = 0; float(s) < @n; s++)",
            "{",
            "    d += ws[s] * $0(fm_shift(c, offs[s] * h));",
            "}",
            "d /= h;"
        ];
        for (let a = 0; a < axes; a++) lines.push("float d" + a + " = d." + "xyz".charAt(a) + ";");
        return lines;
    }

    return {
        "MODES": MODES,
        "DEFAULT_MODE": DEFAULT_MODE,
        "SHIFT_GLSL": SHIFT_GLSL,
        "modeOrDefault": modeOrDefault,
        "sampleCount": sampleCount,
        "samples": samples,
        "countUniform": countUniform,
        "partialLines": partialLines
    };
})();
