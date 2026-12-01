// KSL -> GLSL ES 3.00 mapping. Platform glue only: no rendering logic here (WARN-14).
precision highp float;
precision highp sampler2D;
precision highp sampler3D;
#define TEX2D sampler2D
#define TEX3D sampler3D
// KSL uv origin is top-left; GL textures are bottom-left.
#define SAMPLE(t, uv) texture(t, vec2((uv).x, 1.0 - (uv).y))
#define SAMPLE3D(t, p) texture(t, p)
#define kl_atan2(y, x) atan(y, x)
#define PI 3.14159265358979
#define KL_FN
