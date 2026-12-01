// KSL -> Metal Shading Language mapping. Platform glue only: no rendering logic here (WARN-14).
#include <metal_stdlib>
using namespace metal;
#define vec2 float2
#define vec3 float3
#define vec4 float4
#define TEX2D texture2d<float>
#define TEX3D texture3d<float>
constexpr sampler kl_smp(coord::normalized, address::clamp_to_edge, filter::linear);
#define SAMPLE(t, uv) t.sample(kl_smp, uv)
#define SAMPLE3D(t, p) t.sample(kl_smp, p)
#define kl_atan2(y, x) atan2(y, x)
#define PI 3.14159265358979
#define KL_FN static inline

// ===== KSL common math =====
// Dialect rules (checked by the generator, compiled by glslang + metal in CI):
//  * types vec2/vec3/vec4/float/int/bool only; no arrays, no inout, no 'f' suffixes
//  * float literals always written with a decimal point (GLSL has no implicit int->float)
//  * clamp/mix/min/max/pow/step on vectors take vector arguments only (Metal overloads)
//  * texture access only through SAMPLE / SAMPLE3D; atan2 via kl_atan2; modulo via kl_mod

KL_FN float kl_mod(float x, float y) { return x - y * floor(x / y); }
KL_FN float kl_luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
KL_FN vec3 kl_sat3(vec3 c) { return clamp(c, vec3(0.0), vec3(1.0)); }
KL_FN vec3 kl_mix3(vec3 a, vec3 b, float t) { return a + (b - a) * t; }
KL_FN vec4 kl_mix4(vec4 a, vec4 b, float t) { return a + (b - a) * t; }
KL_FN float kl_hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

// BT.1886 display gamma (Rec.709 video is encoded for a 2.4 display EOTF).
KL_FN vec3 kl_to_linear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.4)); }
KL_FN vec3 kl_to_gamma(vec3 c) { return pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)); }

KL_FN vec3 kl_rgb2hsl(vec3 c) {
  float mx = max(c.r, max(c.g, c.b));
  float mn = min(c.r, min(c.g, c.b));
  float l = (mx + mn) * 0.5;
  float d = mx - mn;
  if (d < 1e-6) { return vec3(0.0, 0.0, l); }
  float s = l > 0.5 ? d / (2.0 - mx - mn) : d / (mx + mn);
  float h;
  if (mx == c.r) { h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0); }
  else if (mx == c.g) { h = (c.b - c.r) / d + 2.0; }
  else { h = (c.r - c.g) / d + 4.0; }
  return vec3(h / 6.0, s, l);
}

KL_FN float kl_hue2rgb(float p, float q, float t) {
  float tt = kl_mod(t, 1.0);
  if (tt < 1.0 / 6.0) { return p + (q - p) * 6.0 * tt; }
  if (tt < 0.5) { return q; }
  if (tt < 2.0 / 3.0) { return p + (q - p) * (2.0 / 3.0 - tt) * 6.0; }
  return p;
}

KL_FN vec3 kl_hsl2rgb(vec3 hsl) {
  if (hsl.y < 1e-6) { return vec3(hsl.z); }
  float q = hsl.z < 0.5 ? hsl.z * (1.0 + hsl.y) : hsl.z + hsl.y - hsl.z * hsl.y;
  float p = 2.0 * hsl.z - q;
  return vec3(kl_hue2rgb(p, q, hsl.x + 1.0 / 3.0), kl_hue2rgb(p, q, hsl.x), kl_hue2rgb(p, q, hsl.x - 1.0 / 3.0));
}

// Premultiplied source-over.
KL_FN vec4 kl_over(vec4 dst, vec4 src) { return src + dst * (1.0 - src.a); }

// ===== Layer placement & compositing =====
// Sources are fitted "contain" into the canvas, then the clip transform is applied.
// position is in canvas units ([1,0] = one canvas width right), rotation in degrees clockwise.

// Returns the source uv for canvas uv, or a value outside [0,1] when the pixel is not covered.
KL_FN vec2 kl_layer_uv(vec2 uv, vec4 sizes, vec4 tr) {
  float canvasAspect = sizes.x / sizes.y;
  float srcAspect = sizes.z / sizes.w;
  vec2 fit = srcAspect > canvasAspect ? vec2(1.0, canvasAspect / srcAspect) : vec2(srcAspect / canvasAspect, 1.0);
  vec2 p = uv - vec2(0.5) - tr.xy;
  p.x = p.x * canvasAspect;
  float a = -tr.w * PI / 180.0;
  float cs = cos(a);
  float sn = sin(a);
  p = vec2(p.x * cs - p.y * sn, p.x * sn + p.y * cs);
  p = p / max(tr.z, 1e-4);
  p.x = p.x / canvasAspect;
  return p / fit + vec2(0.5);
}

KL_FN float kl_inside(vec2 s) {
  return (s.x >= 0.0 && s.x <= 1.0 && s.y >= 0.0 && s.y <= 1.0) ? 1.0 : 0.0;
}

// ===== Color grading (TUGAS 4.3) =====
// Order: white balance/exposure (linear light) -> contrast/highlights/shadows/saturation
//        -> RGB curves -> HSL (8 bands) -> 3D LUT (intensity mix).
// Reference implementation: packages/shaders/src/reference/grade.ts (must stay in sync).

KL_FN vec3 kl_white_balance(vec3 lin, float temperature, float tint) {
  float k = temperature / 100.0 * 0.25;
  float m = tint / 100.0 * 0.25;
  vec3 w = vec3(1.0 + k, 1.0 - m, 1.0 - k);
  return lin * (w / kl_luma(w));
}

KL_FN vec3 kl_tone(vec3 c, float contrast, float highlights, float shadows, float saturation) {
  vec3 o = (c - vec3(0.5)) * (1.0 + contrast) + vec3(0.5);
  float l = kl_luma(o);
  float sw = 1.0 - smoothstep(0.0, 0.5, l);
  float hw = smoothstep(0.5, 1.0, l);
  o = o + vec3(shadows * 0.3 * sw + highlights * 0.3 * hw);
  float l2 = kl_luma(o);
  return vec3(l2) + (o - vec3(l2)) * (1.0 + saturation);
}

// Curve table: 256x1 texture; rgb = composed per-channel curve (channel ∘ master).
KL_FN vec3 kl_curves(vec3 c, TEX2D table) {
  float scale = 255.0 / 256.0;
  float off = 0.5 / 256.0;
  float r = SAMPLE(table, vec2(c.r * scale + off, 0.5)).r;
  float g = SAMPLE(table, vec2(c.g * scale + off, 0.5)).g;
  float b = SAMPLE(table, vec2(c.b * scale + off, 0.5)).b;
  return vec3(r, g, b);
}

// Triangular hue band: 1 at `center`, 0 at the neighbouring centers (partition of unity). Degrees.
KL_FN float kl_band(float hueDeg, float prevC, float center, float nextC) {
  float d = kl_mod(hueDeg - center + 180.0, 360.0) - 180.0;
  float wPrev = kl_mod(center - prevC, 360.0);
  float wNext = kl_mod(nextC - center, 360.0);
  if (d < 0.0) { return max(0.0, 1.0 + d / wPrev); }
  return max(0.0, 1.0 - d / wNext);
}

// Each band vec4: (hue shift -1..1 => ±30°, saturation -1..1, lightness -1..1, unused).
KL_FN vec3 kl_hsl_adjust(vec3 c, vec4 red, vec4 orange, vec4 yellow, vec4 green, vec4 aqua, vec4 blue, vec4 purple, vec4 magenta) {
  vec3 hsl = kl_rgb2hsl(c);
  float h = hsl.x * 360.0;
  float w0 = kl_band(h, 300.0, 0.0, 30.0);
  float w1 = kl_band(h, 0.0, 30.0, 60.0);
  float w2 = kl_band(h, 30.0, 60.0, 120.0);
  float w3 = kl_band(h, 60.0, 120.0, 180.0);
  float w4 = kl_band(h, 120.0, 180.0, 240.0);
  float w5 = kl_band(h, 180.0, 240.0, 270.0);
  float w6 = kl_band(h, 240.0, 270.0, 300.0);
  float w7 = kl_band(h, 270.0, 300.0, 0.0);
  vec4 a = red * w0 + orange * w1 + yellow * w2 + green * w3 + aqua * w4 + blue * w5 + purple * w6 + magenta * w7;
  float s0 = hsl.y;
  float nh = fract(hsl.x + a.x * 30.0 / 360.0);
  float ns = clamp(s0 * (1.0 + a.y), 0.0, 1.0);
  float nl = clamp(hsl.z + a.z * 0.25 * s0, 0.0, 1.0);
  return kl_hsl2rgb(vec3(nh, ns, nl));
}

KL_FN vec3 kl_lut(vec3 c, TEX3D lut, float size, vec3 domainMin, vec3 domainMax, float intensity) {
  vec3 p = clamp((c - domainMin) / (domainMax - domainMin), vec3(0.0), vec3(1.0));
  vec3 coord = p * ((size - 1.0) / size) + vec3(0.5 / size);
  vec3 l = SAMPLE3D(lut, coord).rgb;
  return kl_mix3(c, l, intensity);
}

// Uniform layout (13 x vec4), see GRADE_SLOTS in the generated constants:
// u0 = exposure, contrast, highlights, shadows
// u1 = temperature, tint, saturation, lutIntensity
// u2 = lutSize, hasLut, hasHsl, hasCurves
// u3 = lutDomainMin.xyz ; u4 = lutDomainMax.xyz ; u5..u12 = HSL bands red..magenta
KL_FN vec3 kl_grade(vec3 c, TEX2D curves, TEX3D lut, vec4 u0, vec4 u1, vec4 u2, vec4 u3, vec4 u4,
                    vec4 h0, vec4 h1, vec4 h2, vec4 h3, vec4 h4, vec4 h5, vec4 h6, vec4 h7) {
  vec3 lin = kl_to_linear(c);
  lin = kl_white_balance(lin, u1.x, u1.y);
  lin = lin * exp2(u0.x);
  vec3 o = kl_to_gamma(lin);
  o = kl_sat3(kl_tone(o, u0.y, u0.z, u0.w, u1.z));
  if (u2.w > 0.5) { o = kl_curves(o, curves); }
  if (u2.z > 0.5) { o = kl_hsl_adjust(o, h0, h1, h2, h3, h4, h5, h6, h7); }
  if (u2.y > 0.5) { o = kl_lut(o, lut, u2.x, u3.xyz, u4.xyz, u1.w); }
  return kl_sat3(o);
}

// ===== Effects (20) =====
// Signature: vec4 kl_fx_<type>(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p)
//   texel = 1/size of the layer, time = clip-local seconds, p = params in registry order
//   (packages/project-model/src/registry.ts). Inputs/outputs are premultiplied RGBA.
// The wrapper mixes the result with the original by the effect intensity.

KL_FN vec4 kl_fx_blur(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  float r = p.x * 12.0;
  vec4 acc = vec4(0.0);
  float wsum = 0.0;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      vec2 o = vec2(float(x), float(y));
      float w = exp(-dot(o, o) / 4.5);
      acc = acc + SAMPLE(src, uv + o * texel * r) * w;
      wsum = wsum + w;
    }
  }
  return acc / wsum;
}

KL_FN vec4 kl_fx_vignette(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 c = SAMPLE(src, uv);
  float d = distance(uv, vec2(0.5)) * 1.41421356;
  float inner = 1.0 - p.y;
  float f = 1.0 - p.x * smoothstep(inner * 0.8, 1.0, d);
  return vec4(c.rgb * f, c.a);
}

KL_FN vec4 kl_fx_grain(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 c = SAMPLE(src, uv);
  float cell = 1.0 + p.y * 3.0;
  vec2 g = floor(uv / (texel * cell));
  float n = kl_hash(g + vec2(floor(time * 24.0) * 17.0, 0.0)) - 0.5;
  return vec4(kl_sat3(c.rgb + vec3(n * p.x * 0.25) * c.a), c.a);
}

KL_FN vec4 kl_fx_glow(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 c = SAMPLE(src, uv);
  vec3 bloom = vec3(0.0);
  float r = 4.0 + p.y * 20.0;
  for (int i = 0; i < 12; i++) {
    float a = float(i) * (2.0 * PI / 12.0);
    vec2 o = vec2(cos(a), sin(a)) * texel * r;
    vec3 s = SAMPLE(src, uv + o).rgb;
    bloom = bloom + max(s - vec3(p.x), vec3(0.0));
  }
  return vec4(kl_sat3(c.rgb + bloom / 12.0 * 1.5), c.a);
}

KL_FN vec4 kl_fx_rgbSplit(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  float a = p.y * PI / 180.0;
  vec2 o = vec2(cos(a), sin(a)) * p.x * 0.02;
  vec4 r = SAMPLE(src, uv + o);
  vec4 g = SAMPLE(src, uv);
  vec4 b = SAMPLE(src, uv - o);
  return vec4(r.r, g.g, b.b, max(g.a, max(r.a, b.a)));
}

KL_FN vec4 kl_fx_sharpen(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 c = SAMPLE(src, uv);
  vec4 n = SAMPLE(src, uv + vec2(texel.x, 0.0)) + SAMPLE(src, uv - vec2(texel.x, 0.0)) +
           SAMPLE(src, uv + vec2(0.0, texel.y)) + SAMPLE(src, uv - vec2(0.0, texel.y));
  vec3 o = c.rgb + (c.rgb * 4.0 - n.rgb) * p.x * 0.6;
  return vec4(clamp(o, vec3(0.0), vec3(c.a)), c.a);
}

KL_FN vec4 kl_fx_pixelate(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  float block = 2.0 + p.x * 62.0;
  vec2 cell = texel * block;
  return SAMPLE(src, (floor(uv / cell) + vec2(0.5)) * cell);
}

KL_FN vec4 kl_fx_mirror(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec2 m = uv;
  if (p.x < 0.5) { m.x = m.x > 0.5 ? 1.0 - m.x : m.x; }
  else { m.y = m.y > 0.5 ? 1.0 - m.y : m.y; }
  return SAMPLE(src, m);
}

KL_FN vec4 kl_fx_invert(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 c = SAMPLE(src, uv);
  return vec4(vec3(c.a) - c.rgb, c.a);
}

KL_FN vec4 kl_fx_monochrome(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 c = SAMPLE(src, uv);
  return vec4(vec3(kl_luma(c.rgb)), c.a);
}

KL_FN vec4 kl_fx_sepia(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 c = SAMPLE(src, uv);
  vec3 s = vec3(dot(c.rgb, vec3(0.393, 0.769, 0.189)), dot(c.rgb, vec3(0.349, 0.686, 0.168)), dot(c.rgb, vec3(0.272, 0.534, 0.131)));
  return vec4(min(s, vec3(c.a)), c.a);
}

KL_FN vec4 kl_fx_posterize(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 c = SAMPLE(src, uv);
  float n = floor(2.0 + p.x * 14.0);
  vec3 un = c.a > 0.0 ? c.rgb / c.a : vec3(0.0);
  vec3 q = floor(un * (n - 1.0) + vec3(0.5)) / (n - 1.0);
  return vec4(q * c.a, c.a);
}

KL_FN vec4 kl_fx_zoomBlur(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 acc = vec4(0.0);
  vec2 dir = uv - vec2(0.5);
  for (int i = 0; i < 12; i++) {
    float s = 1.0 - p.x * 0.15 * float(i) / 11.0;
    acc = acc + SAMPLE(src, vec2(0.5) + dir * s);
  }
  return acc / 12.0;
}

KL_FN vec4 kl_fx_scanlines(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 c = SAMPLE(src, uv);
  float lines = 100.0 + p.x * 500.0;
  float m = 0.75 + 0.25 * sin(uv.y * lines * 2.0 * PI);
  return vec4(c.rgb * m, c.a);
}

KL_FN vec4 kl_fx_filmFade(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 c = SAMPLE(src, uv);
  vec3 o = c.rgb * (1.0 - p.x * 0.3) + vec3(p.x * 0.12) * c.a;
  float l = kl_luma(o);
  return vec4(kl_mix3(o, vec3(l), p.x * 0.25), c.a);
}

KL_FN vec4 kl_fx_duotone(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec4 c = SAMPLE(src, uv);
  vec3 a = kl_hsl2rgb(vec3(p.x / 360.0, 0.7, 0.3));
  vec3 b = kl_hsl2rgb(vec3(p.y / 360.0, 0.8, 0.7));
  float l = c.a > 0.0 ? kl_luma(c.rgb / c.a) : 0.0;
  return vec4(kl_mix3(a, b, l) * c.a, c.a);
}

KL_FN vec4 kl_fx_shake(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  float t = time * (1.0 + p.y * 9.0);
  vec2 o = vec2(sin(t * 41.0 + 1.3) + sin(t * 23.0), cos(t * 37.0) + sin(t * 29.0 + 0.7)) * 0.5 * p.x * 0.03;
  return SAMPLE(src, uv + o);
}

KL_FN vec4 kl_fx_kaleidoscope(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  float n = floor(2.0 + p.x * 10.0);
  vec2 d = uv - vec2(0.5);
  float r = length(d);
  float a = kl_atan2(d.y, d.x);
  float seg = 2.0 * PI / n;
  a = kl_mod(a, seg);
  a = abs(a - seg * 0.5);
  return SAMPLE(src, vec2(0.5) + vec2(cos(a), sin(a)) * r);
}

KL_FN vec4 kl_fx_fisheye(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  vec2 d = uv - vec2(0.5);
  float r2 = dot(d, d) * 4.0;
  vec2 m = vec2(0.5) + d * (1.0 + p.x * 0.5 * r2) / (1.0 + p.x * 0.5);
  if (m.x < 0.0 || m.x > 1.0 || m.y < 0.0 || m.y > 1.0) { return vec4(0.0); }
  return SAMPLE(src, m);
}

KL_FN vec4 kl_fx_vhs(TEX2D src, vec2 uv, vec2 texel, float time, vec4 p) {
  float row = floor(uv.y / (texel.y * 3.0));
  float n = kl_hash(vec2(row, floor(time * 30.0))) - 0.5;
  vec2 j = vec2(n * p.x * 0.02, 0.0);
  vec4 c = SAMPLE(src, uv + j);
  float r = SAMPLE(src, uv + j + vec2(p.x * 0.006, 0.0)).r;
  float b = SAMPLE(src, uv + j - vec2(p.x * 0.006, 0.0)).b;
  return vec4(r, c.g, b, c.a);
}

// ===== Transitions (15) =====
// Every transition is split into two single-input functions so it can run inside each clip's
// own effect chain on both platforms (Media3 per-item GlEffect / iOS compositor):
//   kl_tro_<type>(a, uv, t, aspect): how the OUTGOING clip looks at progress t
//   kl_tri_<type>(b, uv, t, aspect): how the INCOMING clip looks; drawn OVER the outgoing one
// Result = kl_over(tro, tri) (premultiplied). t = 0..1 over the transition window.

KL_FN float kl_ease(float t) { return t * t * (3.0 - 2.0 * t); }
KL_FN vec4 kl_masked(TEX2D s, vec2 uv) { return SAMPLE(s, uv) * kl_inside(uv); }

// crossfade
KL_FN vec4 kl_tro_crossfade(TEX2D a, vec2 uv, float t, float aspect) { return SAMPLE(a, uv); }
KL_FN vec4 kl_tri_crossfade(TEX2D b, vec2 uv, float t, float aspect) { return SAMPLE(b, uv) * t; }

// fade through black / white
KL_FN vec4 kl_tro_fadeBlack(TEX2D a, vec2 uv, float t, float aspect) {
  vec4 c = SAMPLE(a, uv);
  return t < 0.5 ? vec4(c.rgb * (1.0 - t * 2.0), c.a) : vec4(0.0, 0.0, 0.0, 1.0);
}
KL_FN vec4 kl_tri_fadeBlack(TEX2D b, vec2 uv, float t, float aspect) {
  vec4 c = SAMPLE(b, uv);
  float k = t * 2.0 - 1.0;
  return t < 0.5 ? vec4(0.0) : vec4(c.rgb * k + vec3(0.0) * (1.0 - k), c.a * k + (1.0 - k));
}
KL_FN vec4 kl_tro_fadeWhite(TEX2D a, vec2 uv, float t, float aspect) {
  vec4 c = SAMPLE(a, uv);
  float k = t * 2.0;
  return t < 0.5 ? vec4(c.rgb * (1.0 - k) + vec3(k), c.a * (1.0 - k) + k) : vec4(1.0);
}
KL_FN vec4 kl_tri_fadeWhite(TEX2D b, vec2 uv, float t, float aspect) {
  vec4 c = SAMPLE(b, uv);
  float k = t * 2.0 - 1.0;
  return t < 0.5 ? vec4(0.0) : vec4(c.rgb * k + vec3(1.0 - k), c.a * k + (1.0 - k));
}

// slides: outgoing moves out, incoming moves in from the opposite edge
KL_FN vec4 kl_tro_slideLeft(TEX2D a, vec2 uv, float t, float aspect) { return kl_masked(a, uv + vec2(kl_ease(t), 0.0)); }
KL_FN vec4 kl_tri_slideLeft(TEX2D b, vec2 uv, float t, float aspect) { return kl_masked(b, uv - vec2(1.0 - kl_ease(t), 0.0)); }
KL_FN vec4 kl_tro_slideRight(TEX2D a, vec2 uv, float t, float aspect) { return kl_masked(a, uv - vec2(kl_ease(t), 0.0)); }
KL_FN vec4 kl_tri_slideRight(TEX2D b, vec2 uv, float t, float aspect) { return kl_masked(b, uv + vec2(1.0 - kl_ease(t), 0.0)); }
KL_FN vec4 kl_tro_slideUp(TEX2D a, vec2 uv, float t, float aspect) { return kl_masked(a, uv + vec2(0.0, kl_ease(t))); }
KL_FN vec4 kl_tri_slideUp(TEX2D b, vec2 uv, float t, float aspect) { return kl_masked(b, uv - vec2(0.0, 1.0 - kl_ease(t))); }
KL_FN vec4 kl_tro_slideDown(TEX2D a, vec2 uv, float t, float aspect) { return kl_masked(a, uv - vec2(0.0, kl_ease(t))); }
KL_FN vec4 kl_tri_slideDown(TEX2D b, vec2 uv, float t, float aspect) { return kl_masked(b, uv + vec2(0.0, 1.0 - kl_ease(t))); }

// zooms
KL_FN vec4 kl_tro_zoomIn(TEX2D a, vec2 uv, float t, float aspect) {
  float s = 1.0 + kl_ease(t) * 1.5;
  return SAMPLE(a, (uv - vec2(0.5)) / s + vec2(0.5));
}
KL_FN vec4 kl_tri_zoomIn(TEX2D b, vec2 uv, float t, float aspect) { return SAMPLE(b, uv) * smoothstep(0.3, 1.0, t); }
KL_FN vec4 kl_tro_zoomOut(TEX2D a, vec2 uv, float t, float aspect) { return SAMPLE(a, uv); }
KL_FN vec4 kl_tri_zoomOut(TEX2D b, vec2 uv, float t, float aspect) {
  float s = 2.5 - kl_ease(t) * 1.5;
  return SAMPLE(b, (uv - vec2(0.5)) / s + vec2(0.5)) * smoothstep(0.0, 0.7, t);
}

// wipes: the incoming clip is revealed behind a soft moving edge
KL_FN float kl_wipe_mask(float edge, float coord) { return smoothstep(edge - 0.02, edge + 0.02, coord); }
KL_FN vec4 kl_tro_wipeLeft(TEX2D a, vec2 uv, float t, float aspect) { return SAMPLE(a, uv); }
KL_FN vec4 kl_tri_wipeLeft(TEX2D b, vec2 uv, float t, float aspect) { return SAMPLE(b, uv) * kl_wipe_mask(1.0 - t * 1.04 + 0.02, uv.x); }
KL_FN vec4 kl_tro_wipeRight(TEX2D a, vec2 uv, float t, float aspect) { return SAMPLE(a, uv); }
KL_FN vec4 kl_tri_wipeRight(TEX2D b, vec2 uv, float t, float aspect) { return SAMPLE(b, uv) * (1.0 - kl_wipe_mask(t * 1.04 - 0.02, uv.x)); }
KL_FN vec4 kl_tro_wipeUp(TEX2D a, vec2 uv, float t, float aspect) { return SAMPLE(a, uv); }
KL_FN vec4 kl_tri_wipeUp(TEX2D b, vec2 uv, float t, float aspect) { return SAMPLE(b, uv) * kl_wipe_mask(1.0 - t * 1.04 + 0.02, uv.y); }
KL_FN vec4 kl_tro_wipeDown(TEX2D a, vec2 uv, float t, float aspect) { return SAMPLE(a, uv); }
KL_FN vec4 kl_tri_wipeDown(TEX2D b, vec2 uv, float t, float aspect) { return SAMPLE(b, uv) * (1.0 - kl_wipe_mask(t * 1.04 - 0.02, uv.y)); }

// circle reveal
KL_FN vec4 kl_tro_circleOpen(TEX2D a, vec2 uv, float t, float aspect) { return SAMPLE(a, uv); }
KL_FN vec4 kl_tri_circleOpen(TEX2D b, vec2 uv, float t, float aspect) {
  vec2 d = (uv - vec2(0.5)) * vec2(aspect, 1.0);
  float r = t * length(vec2(aspect, 1.0)) * 0.5 * 1.05;
  return SAMPLE(b, uv) * (1.0 - smoothstep(r - 0.01, r + 0.01, length(d)));
}

// glitch: block displacement + channel shift, hard switch at the midpoint
KL_FN vec4 kl_glitch(TEX2D s, vec2 uv, float t) {
  float strength = 1.0 - abs(t - 0.5) * 2.0;
  float row = floor(uv.y * 24.0);
  float n = kl_hash(vec2(row, floor(t * 20.0))) - 0.5;
  vec2 o = vec2(n * strength * 0.15, 0.0);
  vec4 c = SAMPLE(s, uv + o);
  return vec4(SAMPLE(s, uv + o * 1.5).r, c.g, c.b, c.a);
}
KL_FN vec4 kl_tro_glitch(TEX2D a, vec2 uv, float t, float aspect) { return kl_glitch(a, uv, t); }
KL_FN vec4 kl_tri_glitch(TEX2D b, vec2 uv, float t, float aspect) { return t < 0.5 ? vec4(0.0) : kl_glitch(b, uv, t); }

// ---- vertex ----
struct KlVertexOut { float4 position [[position]]; float2 uv; };
vertex KlVertexOut kl_vertex(uint vid [[vertex_id]]) {
  float2 p = float2(float((vid << 1) & 2), float(vid & 2)) * 2.0 - 1.0;
  KlVertexOut o;
  o.position = float4(p, 0.0, 1.0);
  o.uv = float2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  return o;
}
// ---- programs ----
fragment float4 kl_layer_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec2 s = kl_layer_uv(uv, u[0], u[1]); return SAMPLE(src, s) * kl_inside(s);
}

fragment float4 kl_grade_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> curves [[texture(1)]], texture3d<float> lut [[texture(2)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 c = SAMPLE(src, uv);
  vec3 un = c.a > 0.0 ? c.rgb / c.a : vec3(0.0);
  vec3 g = kl_grade(un, curves, lut, u[0], u[1], u[2], u[3], u[4], u[5], u[6], u[7], u[8], u[9], u[10], u[11], u[12]);
  return vec4(g * c.a, c.a);
}

fragment float4 kl_blit_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return SAMPLE(src, uv) * u[0].x;
}

fragment float4 kl_split_frag(KlVertexOut in [[stage_in]], texture2d<float> a [[texture(0)]], texture2d<float> b [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float line = abs(uv.x - u[0].x) < u[0].y ? 1.0 : 0.0;
  vec4 c = uv.x < u[0].x ? SAMPLE(b, uv) : SAMPLE(a, uv);
  return kl_mix4(c, vec4(1.0), line);
}

fragment float4 kl_fx_blur_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_blur(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_vignette_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_vignette(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_grain_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_grain(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_glow_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_glow(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_rgbSplit_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_rgbSplit(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_sharpen_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_sharpen(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_pixelate_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_pixelate(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_mirror_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_mirror(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_invert_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_invert(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_monochrome_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_monochrome(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_sepia_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_sepia(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_posterize_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_posterize(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_zoomBlur_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_zoomBlur(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_scanlines_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_scanlines(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_filmFade_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_filmFade(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_duotone_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_duotone(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_shake_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_shake(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_kaleidoscope_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_kaleidoscope(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_fisheye_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_fisheye(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_fx_vhs_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 o = SAMPLE(src, uv); return kl_mix4(o, kl_fx_vhs(src, uv, u[0].xy, u[0].z, u[1]), u[0].w);
}

fragment float4 kl_tro_crossfade_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_crossfade(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_crossfade_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_crossfade(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_fadeBlack_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_fadeBlack(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_fadeBlack_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_fadeBlack(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_fadeWhite_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_fadeWhite(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_fadeWhite_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_fadeWhite(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_slideLeft_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_slideLeft(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_slideLeft_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_slideLeft(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_slideRight_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_slideRight(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_slideRight_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_slideRight(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_slideUp_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_slideUp(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_slideUp_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_slideUp(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_slideDown_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_slideDown(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_slideDown_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_slideDown(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_zoomIn_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_zoomIn(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_zoomIn_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_zoomIn(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_zoomOut_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_zoomOut(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_zoomOut_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_zoomOut(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_wipeLeft_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_wipeLeft(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_wipeLeft_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_wipeLeft(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_wipeRight_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_wipeRight(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_wipeRight_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_wipeRight(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_wipeUp_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_wipeUp(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_wipeUp_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_wipeUp(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_wipeDown_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_wipeDown(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_wipeDown_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_wipeDown(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_circleOpen_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_circleOpen(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_circleOpen_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_circleOpen(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tro_glitch_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tro_glitch(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_tri_glitch_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return kl_tri_glitch(src, uv, u[0].x, u[0].y);
}

fragment float4 kl_trot_crossfade_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_crossfade(white, uv, u[0].x, u[0].y).a; return kl_tro_crossfade(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_crossfade_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_crossfade(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_crossfade(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_fadeBlack_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_fadeBlack(white, uv, u[0].x, u[0].y).a; return kl_tro_fadeBlack(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_fadeBlack_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_fadeBlack(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_fadeBlack(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_fadeWhite_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_fadeWhite(white, uv, u[0].x, u[0].y).a; return kl_tro_fadeWhite(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_fadeWhite_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_fadeWhite(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_fadeWhite(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_slideLeft_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_slideLeft(white, uv, u[0].x, u[0].y).a; return kl_tro_slideLeft(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_slideLeft_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_slideLeft(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_slideLeft(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_slideRight_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_slideRight(white, uv, u[0].x, u[0].y).a; return kl_tro_slideRight(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_slideRight_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_slideRight(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_slideRight(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_slideUp_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_slideUp(white, uv, u[0].x, u[0].y).a; return kl_tro_slideUp(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_slideUp_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_slideUp(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_slideUp(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_slideDown_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_slideDown(white, uv, u[0].x, u[0].y).a; return kl_tro_slideDown(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_slideDown_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_slideDown(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_slideDown(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_zoomIn_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_zoomIn(white, uv, u[0].x, u[0].y).a; return kl_tro_zoomIn(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_zoomIn_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_zoomIn(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_zoomIn(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_zoomOut_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_zoomOut(white, uv, u[0].x, u[0].y).a; return kl_tro_zoomOut(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_zoomOut_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_zoomOut(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_zoomOut(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_wipeLeft_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_wipeLeft(white, uv, u[0].x, u[0].y).a; return kl_tro_wipeLeft(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_wipeLeft_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_wipeLeft(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_wipeLeft(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_wipeRight_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_wipeRight(white, uv, u[0].x, u[0].y).a; return kl_tro_wipeRight(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_wipeRight_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_wipeRight(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_wipeRight(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_wipeUp_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_wipeUp(white, uv, u[0].x, u[0].y).a; return kl_tro_wipeUp(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_wipeUp_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_wipeUp(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_wipeUp(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_wipeDown_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_wipeDown(white, uv, u[0].x, u[0].y).a; return kl_tro_wipeDown(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_wipeDown_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_wipeDown(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_wipeDown(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_circleOpen_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_circleOpen(white, uv, u[0].x, u[0].y).a; return kl_tro_circleOpen(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_circleOpen_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_circleOpen(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_circleOpen(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_trot_glitch_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_glitch(white, uv, u[0].x, u[0].y).a; return kl_tro_glitch(src, uv, u[0].x, u[0].y) * (1.0 - cov);
}

fragment float4 kl_trib_glitch_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], texture2d<float> white [[texture(1)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  float cov = kl_tri_glitch(white, uv, u[0].x, u[0].y).a; vec4 i = kl_tri_glitch(src, uv, u[0].x, u[0].y);
  return cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0);
}

fragment float4 kl_solid_frag(KlVertexOut in [[stage_in]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  return u[0];
}

fragment float4 kl_blit_unpremul_frag(KlVertexOut in [[stage_in]], texture2d<float> src [[texture(0)]], constant float4* u [[buffer(0)]]) {
  float2 uv = in.uv;
  vec4 c = SAMPLE(src, uv) * u[0].x; return c.a > 0.0 ? vec4(c.rgb / c.a, c.a) : vec4(0.0);
}
