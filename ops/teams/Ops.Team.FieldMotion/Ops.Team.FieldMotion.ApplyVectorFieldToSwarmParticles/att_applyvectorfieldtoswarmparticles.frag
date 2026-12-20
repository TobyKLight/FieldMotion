// ApplyVectorFieldToSwarmParticles fragment shader TEMPLATE. The op replaces the marker words
// below before compiling: the compiled field code, and the expression that gives the field's
// value as a vec3 (a vec2 field gets z = 0, a vec4 field loses w).
//
// The markers are plain words, not comments, on purpose: when cables exports a patch it strips the
// comments from attachments, and a comment marker would silently vanish (the export then draws red stripes).
//
// One fullscreen pass over the particle velocity texture, like the SwarmMotion forces. It only
// ever changes vel.xyz. vel.a is SwarmMotion's kill flag and is passed through untouched, and the
// simulation moves the particles afterwards with pos += vel * dt.

IN vec2 texCoord;

UNI sampler2D tex;           // current velocity
UNI sampler2D texPos;        // xyz position, a is 1 while the particle exists
UNI sampler2D texTiming;     // r time left, g lifetime, b age fallback
UNI float time;
UNI float deltaTime;
UNI float fmTexSize;         // particle texture is fmTexSize x fmTexSize

UNI float fmMode;            // 0 force, 1 velocity, 2 steer
UNI float fmStrength;
UNI float fmBlend;           // 0..1 overall weight of the effect
UNI float fmResponse;        // steer: how fast velocity follows the field, per second
UNI float fmMidpoint;        // 1.0: read the field half a step ahead (velocity and steer)
UNI float fmMaxSpeed;        // 0 = no limit
UNI vec3 fmAxis;             // per axis scale of the field

UNI vec3 zonePos;
UNI float useZone;
UNI float useAge;
UNI float range;
UNI float falloff;
UNI float ageMin;
UNI float ageMax;

FM_FIELD_CODE

vec3 fmFieldVector(FieldCtx c)
{
    return FM_FIELD_TO_VEC3;
}

void main()
{
    vec4 vel = texture(tex, texCoord);
    vec4 pos = texture(texPos, texCoord);
    vec4 timing = texture(texTiming, texCoord);

    bool alive = timing.r > 0.0 && pos.a > 0.0;

    if (alive)
    {
        float dt = max(0.00001, deltaTime);
        float lifeProgress = timing.g > 0.0 ? 1.0 - (timing.r / timing.g) : timing.b;
        lifeProgress = clamp(lifeProgress, 0.0, 1.0);

        float influence = 1.0;
        if (useZone > 0.5 && range > 0.00001)
        {
            float dist = length(zonePos - pos.xyz);
            float t = clamp(dist / range, 0.0, 1.0);
            float inner = clamp(1.0 - falloff, 0.0, 1.0);
            influence = 1.0 - smoothstep(inner, 1.0, t);
        }
        if (useAge > 0.5)
            influence *= step(ageMin, lifeProgress) * step(lifeProgress, ageMax);

        influence *= clamp(fmBlend, 0.0, 1.0);

        if (influence > 0.0)
        {
            // particle number, so a field can treat particles differently
            vec2 cell = floor(texCoord * fmTexSize);
            float id = cell.y * fmTexSize + cell.x;

            FieldCtx c = FieldCtx(pos.xyz, vel.xyz, lifeProgress, id, time, deltaTime);
            vec3 f = fmFieldVector(c) * fmAxis * fmStrength;

            // velocity and steer: read the field where the particle will be half a step on,
            // which follows curved flow better than reading it where the particle is now
            if (fmMode > 0.5 && fmMidpoint > 0.5 && !(isnan(f.x) || isnan(f.y) || isnan(f.z)))
            {
                c.p = pos.xyz + 0.5 * dt * f;
                vec3 f2 = fmFieldVector(c) * fmAxis * fmStrength;
                if (!(isnan(f2.x) || isnan(f2.y) || isnan(f2.z))) f = f2;
            }

            // a field that returns nan or inf must not poison the particle
            if (!(isnan(f.x) || isnan(f.y) || isnan(f.z) || isinf(f.x) || isinf(f.y) || isinf(f.z)))
            {
                if (fmMode < 0.5)
                {
                    // force: the field is an acceleration
                    vel.xyz += f * dt * influence;
                }
                else
                {
                    // velocity: the field is the velocity. steer: velocity eases towards it.
                    float k = fmMode > 1.5 ? 1.0 - exp(-max(0.0, fmResponse) * dt) : 1.0;
                    vel.xyz = mix(vel.xyz, f, clamp(k * influence, 0.0, 1.0));
                }

                if (fmMaxSpeed > 0.0)
                {
                    float s = length(vel.xyz);
                    if (s > fmMaxSpeed) vel.xyz *= fmMaxSpeed / s;
                }
            }
        }
    }

    outColor = vel;
}
