# Differences from VL.Fuse

First off the goal is not to bring in all of VL fuse, just some of the noise and field stuff. 

---
## Noise function porting 

## Noise value range: Worley and Random

VL.Fuse's Worley returns the raw distance to the nearest feature point (0 at a point, about 1 between points), and its Random returns the average of four hash layers (0 to 1). Simplex, Value, Gradient, Sine and Triangle are -1 to 1. VL.Fuse's Amplitude and Center are only scale and add, so in vvvv amplitude 1 and center 0 gives 0 to 1 for those two types.

FieldMotion remaps Worley and Random to -1 to 1, so **amplitude 1 and center 0 gives -1 to 1 for every type**. Fields get combined (unions, maths, forces), and one predictable range is worth more than matching two types. The cost is that bias, inflection and the value range of a renderer act on the remapped value, so Worley with Ridge looks different from the same settings in vvvv. In VL.Fuse, Ridge of Worley has bright cell centres, because `1 - distance` is 1 at a feature point. Here the centres are dark, because the remapped value is -1 there and `1 - abs(-1)` is 0. No setting reproduces the VL.Fuse look, because amplitude and center come after bias and inflection. If that look matters, a separate Worley op that keeps the raw distance would be the way to get it.

## The hash

FieldMotion's noise (value, gradient, Worley and random) needs a hash: a function that turns an integer cell coordinate into a pseudo-random number in [0, 1). The one in `att_noise_hash.frag` is NOT the one VL.Fuse uses. 

### Why not VL.Fuse's hash

The noise functions are ports of VL.Fuse's common noise shaders (MIT). But VL.Fuse's hash, in `FuseCoreMathHash`, is David Hoskins' "Hash without Sine", and that file marks it **CC BY-SA 4.0**. ShareAlike does not mix with an MIT repository, so I did not copy it. Gavoronoise has no licence header at all, so I skipped it too.

The consequence is that FieldMotion noise is similar in character to VL.Fuse noise but **not bit-identical**.

### The final hash: lowbias32

The final hash is Chris Wellons' `lowbias32` integer hash, from his Hash Prospector (public domain, Unlicense): https://nullprogram.com/blog/2018/07/31/ and https://github.com/skeeto/hash-prospector

```
x ^= x >> 16;  x *= 0x7feb352d;
x ^= x >> 15;  x *= 0x846ca68b;
x ^= x >> 16;
```

Cell coordinates are combined by chaining it, and the top 24 bits become the float. It is deterministic on any GPU: no `sin()`, no `fract()` of large numbers.

### Credits

The hash is credited in `legal.txt` and `credits.txt` (public domain, Chris Wellons). The unused Hoskins hash is noted in `legal.txt` under "Not used on purpose".
