/**
 * Keyframe interpolation — the canonical algorithm.
 *
 * This file is the specification for the native ports:
 *   packages/engine-android/.../Interpolation.kt
 *   packages/engine-ios/ios/Interpolation.swift
 * All three must produce identical results for test-vectors/keyframes.json (TUGAS 4.1).
 * Keep the arithmetic order unchanged when editing, and regenerate vectors (npm run gen:vectors).
 */
import type { Animatable, Ease, Keyframe } from './schema';

export const EASE_BEZIER = {
  easeIn: [0.42, 0, 1, 1],
  easeOut: [0, 0, 0.58, 1],
  easeInOut: [0.42, 0, 0.58, 1],
} as const;

const NEWTON_ITERATIONS = 8;
const BISECTION_ITERATIONS = 30;
const EPSILON = 1e-7;
const MIN_SLOPE = 1e-6;

/** CSS cubic-bezier(x1, y1, x2, y2) evaluated at progress u ∈ [0,1] (WebKit UnitBezier). */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number, u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sampleX = (s: number) => ((ax * s + bx) * s + cx) * s;
  const sampleY = (s: number) => ((ay * s + by) * s + cy) * s;
  const slopeX = (s: number) => (3 * ax * s + 2 * bx) * s + cx;

  let s = u;
  for (let i = 0; i < NEWTON_ITERATIONS; i++) {
    const x = sampleX(s) - u;
    if (Math.abs(x) < EPSILON) return sampleY(s);
    const d = slopeX(s);
    if (Math.abs(d) < MIN_SLOPE) break;
    s = s - x / d;
  }
  let lo = 0;
  let hi = 1;
  s = u;
  for (let i = 0; i < BISECTION_ITERATIONS; i++) {
    const x = sampleX(s);
    if (Math.abs(x - u) < EPSILON) break;
    if (u > x) lo = s;
    else hi = s;
    s = (lo + hi) / 2;
  }
  return sampleY(s);
}

/** Eased progress for the segment that starts at a keyframe with `ease`. */
export function applyEase(ease: Ease | undefined, u: number): number {
  if (ease === undefined || ease === 'linear') return u;
  if (ease === 'hold') return u >= 1 ? 1 : 0;
  if (typeof ease === 'string') {
    const b = EASE_BEZIER[ease];
    return cubicBezier(b[0], b[1], b[2], b[3], u);
  }
  const [x1, y1, x2, y2] = ease.bezier;
  return cubicBezier(x1, y1, x2, y2, u);
}

export type AnimValue = number | readonly number[];

function lerp<V extends AnimValue>(a: V, b: V, e: number): V {
  if (typeof a === 'number') return (a + (b as number - a) * e) as V;
  const bb = b as readonly number[];
  return (a as readonly number[]).map((av, i) => av + (bb[i]! - av) * e) as unknown as V;
}

/** Index of the last keyframe with t <= time (binary search). Assumes strictly increasing t. */
function segmentIndex<V>(kfs: readonly Keyframe<V>[], time: number): number {
  let lo = 0;
  let hi = kfs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (kfs[mid]!.t <= time) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Sample an animatable parameter at clip-relative time `time` (seconds). */
export function sample<V extends AnimValue>(anim: Animatable<V>, time: number): V {
  if ('value' in anim) return anim.value;
  const kfs = anim.keyframes;
  const first = kfs[0]!;
  const last = kfs[kfs.length - 1]!;
  if (time <= first.t) return first.v;
  if (time >= last.t) return last.v;
  const i = segmentIndex(kfs, time);
  const a = kfs[i]!;
  const b = kfs[i + 1]!;
  const u = (time - a.t) / (b.t - a.t);
  return lerp(a.v, b.v, applyEase(a.ease, u));
}
