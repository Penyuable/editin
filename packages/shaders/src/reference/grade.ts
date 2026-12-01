/**
 * CPU reference of src/ksl/grade.ksl, used to produce golden frames for the GPU tests.
 * Mirrors the shader statement by statement; keep both in sync.
 */
import { curveTable, HSL_COLORS, type Grade } from '@klipr/project-model';
import { sampleLut, type CubeLut } from '../lut';

type V3 = [number, number, number];

const luma = (c: V3) => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const sat3 = (c: V3): V3 => [clamp(c[0], 0, 1), clamp(c[1], 0, 1), clamp(c[2], 0, 1)];
const kmod = (x: number, y: number) => x - y * Math.floor(x / y);
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
const fract = (x: number) => x - Math.floor(x);

export function toLinear(c: V3): V3 {
  return c.map((v) => Math.pow(Math.max(v, 0), 2.4)) as V3;
}
export function toGamma(c: V3): V3 {
  return c.map((v) => Math.pow(Math.max(v, 0), 1 / 2.4)) as V3;
}

export function whiteBalance(lin: V3, temperature: number, tint: number): V3 {
  const k = (temperature / 100) * 0.25;
  const m = (tint / 100) * 0.25;
  const w: V3 = [1 + k, 1 - m, 1 - k];
  const l = luma(w);
  return [lin[0] * (w[0] / l), lin[1] * (w[1] / l), lin[2] * (w[2] / l)];
}

export function tone(c: V3, contrast: number, highlights: number, shadows: number, saturation: number): V3 {
  let o = c.map((v) => (v - 0.5) * (1 + contrast) + 0.5) as V3;
  const l = luma(o);
  const sw = 1 - smoothstep(0, 0.5, l);
  const hw = smoothstep(0.5, 1, l);
  const add = shadows * 0.3 * sw + highlights * 0.3 * hw;
  o = o.map((v) => v + add) as V3;
  const l2 = luma(o);
  return o.map((v) => l2 + (v - l2) * (1 + saturation)) as V3;
}

export function rgb2hsl(c: V3): V3 {
  const mx = Math.max(c[0], c[1], c[2]);
  const mn = Math.min(c[0], c[1], c[2]);
  const l = (mx + mn) * 0.5;
  const d = mx - mn;
  if (d < 1e-6) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h: number;
  if (mx === c[0]) h = (c[1] - c[2]) / d + (c[1] < c[2] ? 6 : 0);
  else if (mx === c[1]) h = (c[2] - c[0]) / d + 2;
  else h = (c[0] - c[1]) / d + 4;
  return [h / 6, s, l];
}

function hue2rgb(p: number, q: number, t: number): number {
  const tt = kmod(t, 1);
  if (tt < 1 / 6) return p + (q - p) * 6 * tt;
  if (tt < 0.5) return q;
  if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
  return p;
}

export function hsl2rgb(h: V3): V3 {
  if (h[1] < 1e-6) return [h[2], h[2], h[2]];
  const q = h[2] < 0.5 ? h[2] * (1 + h[1]) : h[2] + h[1] - h[2] * h[1];
  const p = 2 * h[2] - q;
  return [hue2rgb(p, q, h[0] + 1 / 3), hue2rgb(p, q, h[0]), hue2rgb(p, q, h[0] - 1 / 3)];
}

export function band(hueDeg: number, prevC: number, center: number, nextC: number): number {
  const d = kmod(hueDeg - center + 180, 360) - 180;
  const wPrev = kmod(center - prevC, 360);
  const wNext = kmod(nextC - center, 360);
  if (d < 0) return Math.max(0, 1 + d / wPrev);
  return Math.max(0, 1 - d / wNext);
}

const BANDS: [number, number, number][] = [
  [300, 0, 30], [0, 30, 60], [30, 60, 120], [60, 120, 180], [120, 180, 240], [180, 240, 270], [240, 270, 300], [270, 300, 0],
];

export function hslAdjust(c: V3, adj: V3[]): V3 {
  const hsl = rgb2hsl(c);
  const h = hsl[0] * 360;
  const a: V3 = [0, 0, 0];
  BANDS.forEach(([p, ce, n], i) => {
    const w = band(h, p, ce, n);
    for (let k = 0 as 0 | 1 | 2; k < 3; k = (k + 1) as 0 | 1 | 2) a[k] += adj[i]![k] * w;
  });
  const s0 = hsl[1];
  const nh = fract(hsl[0] + (a[0] * 30) / 360);
  const ns = clamp(s0 * (1 + a[1]), 0, 1);
  const nl = clamp(hsl[2] + a[2] * 0.25 * s0, 0, 1);
  return hsl2rgb([nh, ns, nl]);
}

/** Composed per-channel curve tables (channel ∘ master), as uploaded to the GPU. */
export function composedCurveTables(grade: Grade): [Float32Array, Float32Array, Float32Array] {
  const master = curveTable(grade.curves.master);
  const ch = [curveTable(grade.curves.r), curveTable(grade.curves.g), curveTable(grade.curves.b)];
  return ch.map((t) => {
    const out = new Float32Array(256);
    for (let i = 0; i < 256; i++) out[i] = sampleTable(t, master[i]!);
    return out;
  }) as [Float32Array, Float32Array, Float32Array];
}

/** Linear-filtered lookup of a 256-entry table at x ∈ [0,1] (GPU texel-center addressing). */
export function sampleTable(t: Float32Array, x: number): number {
  const p = clamp(x, 0, 1) * (t.length - 1);
  const i = Math.floor(p);
  const f = p - i;
  const a = t[i]!;
  const b = t[Math.min(i + 1, t.length - 1)]!;
  return a + (b - a) * f;
}

export type PreparedGrade = {
  grade: Grade;
  curves: [Float32Array, Float32Array, Float32Array] | null;
  hsl: V3[] | null;
  lut: CubeLut | null;
};

export function prepareGrade(grade: Grade, lut: CubeLut | null): PreparedGrade {
  const hasCurves = !!(grade.curves.master || grade.curves.r || grade.curves.g || grade.curves.b);
  const hasHsl = Object.keys(grade.hsl).length > 0;
  return {
    grade,
    curves: hasCurves ? composedCurveTables(grade) : null,
    hsl: hasHsl ? HSL_COLORS.map((k) => { const v = grade.hsl[k]; return v ? [v.h, v.s, v.l] as V3 : [0, 0, 0] as V3; }) : null,
    lut: grade.lut && lut ? lut : null,
  };
}

/** Grade one non-premultiplied RGB pixel in [0,1]. */
export function gradePixel(c: V3, pg: PreparedGrade): V3 {
  const g = pg.grade;
  let lin = toLinear(c);
  lin = whiteBalance(lin, g.temperature, g.tint);
  const ex = Math.pow(2, g.exposure);
  lin = [lin[0] * ex, lin[1] * ex, lin[2] * ex];
  let o = toGamma(lin);
  o = sat3(tone(o, g.contrast, g.highlights, g.shadows, g.saturation));
  if (pg.curves) o = [sampleTable(pg.curves[0], o[0]), sampleTable(pg.curves[1], o[1]), sampleTable(pg.curves[2], o[2])];
  if (pg.hsl) o = hslAdjust(o, pg.hsl);
  if (pg.lut && g.lut) {
    const l = sampleLut(pg.lut, o[0], o[1], o[2]);
    const t = g.lut.intensity;
    o = [o[0] + (l[0] - o[0]) * t, o[1] + (l[1] - o[1]) * t, o[2] + (l[2] - o[2]) * t];
  }
  return sat3(o);
}

/** Grade an RGBA8 image (premultiplied alpha, like the GPU path). */
export function gradeImage(rgba: Uint8Array, pg: PreparedGrade): Uint8Array {
  const out = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3]! / 255;
    const un: V3 = a > 0 ? [rgba[i]! / 255 / a, rgba[i + 1]! / 255 / a, rgba[i + 2]! / 255 / a] : [0, 0, 0];
    const g = gradePixel(un, pg);
    out[i] = Math.round(g[0] * a * 255);
    out[i + 1] = Math.round(g[1] * a * 255);
    out[i + 2] = Math.round(g[2] * a * 255);
    out[i + 3] = rgba[i + 3]!;
  }
  return out;
}
