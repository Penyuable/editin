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
