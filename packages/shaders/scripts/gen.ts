/**
 * KSL shader generator (single source of truth for GPU logic, WARN-14).
 *
 * Inputs : src/ksl/*.ksl (logic), src/ksl/prelude.{glsl,metal} (type/sampling glue only),
 *          packages/project-model/src/registry.ts (effect parameter order).
 * Outputs: generated/glsl/*.frag + kl.vert       — validated with glslangValidator in CI
 *          generated/metal/klipr.metal           — validated with `xcrun metal` in CI
 *          engine-android .../gl/GeneratedShaders.kt
 *          engine-ios ios/Generated/GeneratedShaders.swift
 *          generated/programs.json
 * Run: npm run gen -w @klipr/shaders   (CI fails if the committed output is stale)
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EFFECT_PARAMS } from '../../project-model/src/registry.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const repo = join(root, '..', '..');
const read = (p: string) => readFileSync(join(root, 'src', 'ksl', p), 'utf8');

export const KSL_FILES = ['common.ksl', 'layer.ksl', 'grade.ksl', 'effects.ksl', 'transitions.ksl'];
const ksl = KSL_FILES.map(read).join('\n');

// ---------- dialect lint ----------
const forbidden: [RegExp, string][] = [
  [/\btexture\s*\(/, 'use SAMPLE()'],
  [/\batan\s*\(/, 'use kl_atan2()'],
  [/\bmod\s*\(/, 'use kl_mod()'],
  [/\b\d+\.\d*f\b/, "no 'f' float suffix"],
  [/\binout\b|\bout\s+(float|vec)/, 'no out/inout parameters'],
  [/\[\s*\d*\s*\]/, 'no arrays'],
  [/\bfloat[234]\b|\bhalf\b/, 'use vec2/vec3/vec4'],
];
ksl.split('\n').forEach((line, i) => {
  const code = line.replace(/\/\/.*$/, '');
  for (const [re, msg] of forbidden) if (re.test(code)) throw new Error(`KSL line ${i + 1}: ${msg}\n  ${line.trim()}`);
});

// ---------- program table ----------
type Tex = { name: string; kind: '2d' | '3d' | 'oes' };
type Program = { name: string; textures: Tex[]; uniforms: number; body: string; glslOnly?: boolean };

const U = (i: number) => `U(${i})`;
const programs: Program[] = [
  {
    name: 'layer',
    textures: [{ name: 'src', kind: '2d' }],
    uniforms: 2,
    body: `vec2 s = kl_layer_uv(uv, U(0), U(1)); KL_OUT(SAMPLE(src, s) * kl_inside(s));`,
  },
  {
    name: 'layer_oes',
    glslOnly: true,
    textures: [{ name: 'src', kind: 'oes' }],
    uniforms: 2,
    body: `vec2 s = kl_layer_uv(uv, U(0), U(1)); KL_OUT(SAMPLE_OES(src, s) * kl_inside(s));`,
  },
  {
    name: 'grade',
    textures: [{ name: 'src', kind: '2d' }, { name: 'curves', kind: '2d' }, { name: 'lut', kind: '3d' }],
    uniforms: 13,
    body: `vec4 c = SAMPLE(src, uv);
  vec3 un = c.a > 0.0 ? c.rgb / c.a : vec3(0.0);
  vec3 g = kl_grade(un, curves, lut, ${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(U).join(', ')});
  KL_OUT(vec4(g * c.a, c.a));`,
  },
  {
    name: 'blit',
    textures: [{ name: 'src', kind: '2d' }],
    uniforms: 1,
    body: `KL_OUT(SAMPLE(src, uv) * U(0).x);`,
  },
  {
    name: 'split',
    textures: [{ name: 'a', kind: '2d' }, { name: 'b', kind: '2d' }],
    uniforms: 1,
    body: `float line = abs(uv.x - U(0).x) < U(0).y ? 1.0 : 0.0;
  vec4 c = uv.x < U(0).x ? SAMPLE(b, uv) : SAMPLE(a, uv);
  KL_OUT(kl_mix4(c, vec4(1.0), line));`,
  },
];

const effectNames = Object.keys(EFFECT_PARAMS);
for (const fx of effectNames) {
  programs.push({
    name: `fx_${fx}`,
    textures: [{ name: 'src', kind: '2d' }],
    uniforms: 2,
    body: `vec4 o = SAMPLE(src, uv); KL_OUT(kl_mix4(o, kl_fx_${fx}(src, uv, U(0).xy, U(0).z, U(1)), U(0).w));`,
  });
}
const transitionNames = [
  'crossfade', 'fadeBlack', 'fadeWhite', 'slideLeft', 'slideRight', 'slideUp', 'slideDown', 'zoomIn', 'zoomOut',
  'wipeLeft', 'wipeRight', 'wipeUp', 'wipeDown', 'circleOpen', 'glitch',
];
// Transitions run per clip: tro_* on the outgoing clip, tri_* on the incoming clip (drawn over).
// u0 = (progress, canvas aspect, 0, 0)
for (const tr of transitionNames) {
  for (const role of ['tro', 'tri'] as const) {
    if (!ksl.includes(`kl_${role}_${tr}(`)) throw new Error(`missing transition kl_${role}_${tr}`);
    programs.push({ name: `${role}_${tr}`, textures: [{ name: 'src', kind: '2d' }], uniforms: 1, body: `KL_OUT(kl_${role}_${tr}(src, uv, U(0).x, U(0).y));` });
  }
}
// A/B-roll z-order complement (see CompositionPlan.kt): when the OUTGOING clip is on the upper
// roll and the INCOMING clip below it, over(top, bottom) must still equal over(tro, tri).
// coverage = alpha of tri_* evaluated on an opaque 1x1 white texture (incoming assumed opaque).
//   trot_* (outgoing, top):    tro * (1 - coverage)
//   trib_* (incoming, bottom): tri / coverage with alpha 1 where coverage > 0
for (const tr of transitionNames) {
  programs.push({
    name: `trot_${tr}`,
    textures: [{ name: 'src', kind: '2d' }, { name: 'white', kind: '2d' }],
    uniforms: 1,
    body: `float cov = kl_tri_${tr}(white, uv, U(0).x, U(0).y).a; KL_OUT(kl_tro_${tr}(src, uv, U(0).x, U(0).y) * (1.0 - cov));`,
  });
  programs.push({
    name: `trib_${tr}`,
    textures: [{ name: 'src', kind: '2d' }, { name: 'white', kind: '2d' }],
    uniforms: 1,
    body: `float cov = kl_tri_${tr}(white, uv, U(0).x, U(0).y).a; vec4 i = kl_tri_${tr}(src, uv, U(0).x, U(0).y);
  KL_OUT(cov > 0.0 ? vec4(i.rgb / cov, 1.0) : vec4(0.0));`,
  });
}
// Solid color (background sequence / transparent fillers). u0 = premultiplied RGBA.
programs.push({ name: 'solid', textures: [], uniforms: 1, body: `KL_OUT(U(0));` });
// Straight-alpha output for compositors that blend with SRC_ALPHA (Media3 DefaultVideoCompositor).
programs.push({
  name: 'blit_unpremul',
  textures: [{ name: 'src', kind: '2d' }],
  uniforms: 1,
  body: `vec4 c = SAMPLE(src, uv) * U(0).x; KL_OUT(c.a > 0.0 ? vec4(c.rgb / c.a, c.a) : vec4(0.0));`,
});
for (const fx of effectNames) if (!ksl.includes(`kl_fx_${fx}(`)) throw new Error(`missing effect kl_fx_${fx}`);

// ---------- GLSL ----------
const GLSL_VERT = `#version 300 es
// Fullscreen triangle from gl_VertexID; uv origin top-left (KSL convention).
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0;
  v_uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

function glsl(p: Program): string {
  const oes = p.textures.some((t) => t.kind === 'oes');
  const decls = p.textures
    .map((t) => (t.kind === 'oes' ? `uniform samplerExternalOES ${t.name};` : t.kind === '3d' ? `uniform sampler3D ${t.name};` : `uniform sampler2D ${t.name};`))
    .join('\n');
  const body = p.body.replace(/KL_OUT\(([\s\S]*?)\);/g, 'o_color = $1; return;').replace(/U\((\d+)\)/g, 'u[$1]');
  return `#version 300 es
${oes ? '#extension GL_OES_EGL_image_external_essl3 : require\n' : ''}${read('prelude.glsl')}
${oes ? '#define SAMPLE_OES(t, uv) texture(t, (u_texMatrix * vec4((uv).x, 1.0 - (uv).y, 0.0, 1.0)).xy)\nuniform mat4 u_texMatrix;\n' : ''}${ksl}
// ---- program: ${p.name} ----
${decls}
uniform vec4 u[${p.uniforms}];
in vec2 v_uv;
out vec4 o_color;
void main() {
  vec2 uv = v_uv;
  ${body}
}
`;
}

// ---------- MSL ----------
function msl(): string {
  const fns = programs
    .filter((p) => !p.glslOnly)
    .map((p) => {
      const params = [
        'KlVertexOut in [[stage_in]]',
        ...p.textures.map((t, i) => `${t.kind === '3d' ? 'texture3d<float>' : 'texture2d<float>'} ${t.name} [[texture(${i})]]`),
        'constant float4* u [[buffer(0)]]',
      ].join(', ');
      const body = p.body.replace(/KL_OUT\(([\s\S]*?)\);/g, 'return $1;').replace(/U\((\d+)\)/g, 'u[$1]');
      return `fragment float4 kl_${p.name}_frag(${params}) {
  float2 uv = in.uv;
  ${body}
}`;
    })
    .join('\n\n');
  return `${read('prelude.metal')}
${ksl}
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
${fns}
`;
}

// ---------- write ----------
const gen = join(root, 'generated');
mkdirSync(join(gen, 'glsl'), { recursive: true });
mkdirSync(join(gen, 'metal'), { recursive: true });
writeFileSync(join(gen, 'glsl', 'kl.vert'), GLSL_VERT);
const glslSources: Record<string, string> = {};
for (const p of programs) {
  glslSources[p.name] = glsl(p);
  writeFileSync(join(gen, 'glsl', `${p.name}.frag`), glslSources[p.name]!);
}
const metalSource = msl();
writeFileSync(join(gen, 'metal', 'klipr.metal'), metalSource);

const table = programs.map((p) => ({ name: p.name, textures: p.textures.map((t) => t.name), uniforms: p.uniforms, glslOnly: !!p.glslOnly }));
const effectParamOrder = Object.fromEntries(Object.entries(EFFECT_PARAMS).map(([k, v]) => [k, Object.keys(v)]));
writeFileSync(join(gen, 'programs.json'), JSON.stringify({ programs: table, effectParamOrder, transitions: transitionNames }, null, 2) + '\n');

const banner = '// GENERATED by packages/shaders/scripts/gen.ts — do not edit. Edit the .ksl sources instead.';
if (/\$/.test(Object.values(glslSources).join(''))) throw new Error('GLSL contains $, which breaks Kotlin raw strings');

const kt = `${banner}
package app.klipr.engine.gl

@Suppress("MaxLineLength", "LargeClass")
object GeneratedShaders {
    val VERTEX: String = """${GLSL_VERT}"""

    /** Program name -> fragment source (GLSL ES 3.00). */
    val FRAGMENTS: Map<String, String> = mapOf(
${programs.map((p) => `        "${p.name}" to """${glslSources[p.name]}""",`).join('\n')}
    )

    /** Program name -> sampler uniform names in texture-unit order. */
    val TEXTURES: Map<String, List<String>> = mapOf(
${programs.map((p) => `        "${p.name}" to listOf(${p.textures.map((t) => `"${t.name}"`).join(', ')}),`).join('\n')}
    )

    /** Program name -> number of vec4 uniforms in u[]. */
    val UNIFORM_VEC4S: Map<String, Int> = mapOf(
${programs.map((p) => `        "${p.name}" to ${p.uniforms},`).join('\n')}
    )

    /** Effect type -> parameter names in p.xyzw order. */
    val EFFECT_PARAMS: Map<String, List<String>> = mapOf(
${Object.entries(effectParamOrder).map(([k, v]) => `        "${k}" to listOf(${v.map((x) => `"${x}"`).join(', ')}),`).join('\n')}
    )
}
`;
const ktPath = join(repo, 'packages', 'engine-android', 'android', 'src', 'main', 'java', 'app', 'klipr', 'engine', 'gl', 'GeneratedShaders.kt');
mkdirSync(dirname(ktPath), { recursive: true });
writeFileSync(ktPath, kt);

const swift = `${banner}
// swiftlint:disable all
enum GeneratedShaders {
    static let metalSource: String = #"""
${metalSource}
"""#

    /** Program name -> number of float4 uniforms in u[]. */
    static let uniformVec4s: [String: Int] = [
${programs.filter((p) => !p.glslOnly).map((p) => `        "${p.name}": ${p.uniforms},`).join('\n')}
    ]

    /** Effect type -> parameter names in p.xyzw order. */
    static let effectParams: [String: [String]] = [
${Object.entries(effectParamOrder).map(([k, v]) => `        "${k}": [${v.map((x) => `"${x}"`).join(', ')}],`).join('\n')}
    ]
}
`;
const swiftPath = join(repo, 'packages', 'engine-ios', 'ios', 'Generated', 'GeneratedShaders.swift');
mkdirSync(dirname(swiftPath), { recursive: true });
writeFileSync(swiftPath, swift);

console.log(`generated ${programs.length} programs (${effectNames.length} effects, ${transitionNames.length} transitions)`);
