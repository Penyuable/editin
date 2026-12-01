/**
 * Tone curves — the canonical algorithm (monotone cubic Hermite, Fritsch–Carlson).
 *
 * The engine bakes each curve into a CURVE_TABLE_SIZE-entry table uploaded as a texture.
 * Native ports (CurveTable.kt / CurveTable.swift) must match test-vectors/curves.json.
 */
import type { Curve } from './schema';

export const CURVE_TABLE_SIZE = 256;

export const IDENTITY_CURVE: Curve = [
  [0, 0],
  [1, 1],
];

function tangents(xs: readonly number[], ys: readonly number[]): number[] {
  const n = xs.length;
  const d: number[] = [];
  for (let k = 0; k < n - 1; k++) d.push((ys[k + 1]! - ys[k]!) / (xs[k + 1]! - xs[k]!));
  const m: number[] = new Array<number>(n).fill(0);
  m[0] = d[0]!;
  m[n - 1] = d[n - 2]!;
  for (let k = 1; k < n - 1; k++) {
    const a = d[k - 1]!;
    const b = d[k]!;
    m[k] = a * b > 0 ? (a + b) / 2 : 0;
  }
  for (let k = 0; k < n - 1; k++) {
    const dk = d[k]!;
    if (dk === 0) {
      m[k] = 0;
      m[k + 1] = 0;
      continue;
    }
    const alpha = m[k]! / dk;
    const beta = m[k + 1]! / dk;
    const s = alpha * alpha + beta * beta;
    if (s > 9) {
      const tau = 3 / Math.sqrt(s);
      m[k] = tau * alpha * dk;
      m[k + 1] = tau * beta * dk;
    }
  }
  return m;
}

/** Evaluate a curve at x ∈ [0,1]. Output is clamped to [0,1]. */
export function evalCurve(points: Curve, x: number): number {
  const n = points.length;
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  if (x <= xs[0]!) return clamp01(ys[0]!);
  if (x >= xs[n - 1]!) return clamp01(ys[n - 1]!);
  const m = tangents(xs, ys);
  let k = 0;
  while (k < n - 2 && x >= xs[k + 1]!) k++;
  const h = xs[k + 1]! - xs[k]!;
  const t = (x - xs[k]!) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  return clamp01(h00 * ys[k]! + h10 * h * m[k]! + h01 * ys[k + 1]! + h11 * h * m[k + 1]!);
}

/** Bake a curve into a lookup table of `size` entries over x ∈ [0,1]. */
export function curveTable(points: Curve | undefined, size: number = CURVE_TABLE_SIZE): Float32Array {
  const out = new Float32Array(size);
  const pts = points ?? IDENTITY_CURVE;
  for (let i = 0; i < size; i++) out[i] = evalCurve(pts, i / (size - 1));
  return out;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
