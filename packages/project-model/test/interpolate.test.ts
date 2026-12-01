import { applyEase, cubicBezier, sample } from '../src/interpolate';
import { evalCurve, curveTable } from '../src/curves';
import type { Animatable, Curve, Ease } from '../src/schema';
import keyframeVectors from '../test-vectors/keyframes.json';
import curveVectors from '../test-vectors/curves.json';

describe('cubicBezier', () => {
  it('hits the endpoints', () => {
    expect(cubicBezier(0.42, 0, 0.58, 1, 0)).toBe(0);
    expect(cubicBezier(0.42, 0, 0.58, 1, 1)).toBe(1);
  });
  it('is symmetric for easeInOut', () => {
    expect(cubicBezier(0.42, 0, 0.58, 1, 0.5)).toBeCloseTo(0.5, 7);
    for (const u of [0.1, 0.2, 0.3, 0.4]) {
      expect(cubicBezier(0.42, 0, 0.58, 1, u) + cubicBezier(0.42, 0, 0.58, 1, 1 - u)).toBeCloseTo(1, 6);
    }
  });
  it('linear control points give identity', () => {
    for (let u = 0; u <= 1; u += 0.05) expect(cubicBezier(1 / 3, 1 / 3, 2 / 3, 2 / 3, u)).toBeCloseTo(u, 6);
  });
  it('matches known CSS ease values', () => {
    // CSS "ease" = cubic-bezier(0.25, 0.1, 0.25, 1); browsers give ≈0.8024 at 0.5
    expect(cubicBezier(0.25, 0.1, 0.25, 1, 0.5)).toBeCloseTo(0.8024, 3);
  });
  it('supports overshoot (y outside 0..1)', () => {
    const ys = Array.from({ length: 101 }, (_, i) => cubicBezier(0.68, -0.55, 0.27, 1.55, i / 100));
    expect(Math.min(...ys)).toBeLessThan(0);
    expect(Math.max(...ys)).toBeGreaterThan(1);
  });
  it('is monotone in u for monotone x', () => {
    let prev = -Infinity;
    for (let i = 0; i <= 1000; i++) {
      const y = cubicBezier(0.42, 0, 0.58, 1, i / 1000);
      expect(y).toBeGreaterThanOrEqual(prev - 1e-12);
      prev = y;
    }
  });
});

describe('sample', () => {
  it('returns static values', () => {
    expect(sample({ value: 3 }, 10)).toBe(3);
  });
  it('holds before the first and after the last keyframe', () => {
    const a: Animatable<number> = { keyframes: [{ t: 1, v: 10 }, { t: 2, v: 20 }] };
    expect(sample(a, 0)).toBe(10);
    expect(sample(a, 5)).toBe(20);
    expect(sample(a, 1.5)).toBe(15);
  });
  it('applies the ease of the segment start keyframe', () => {
    const a: Animatable<number> = { keyframes: [{ t: 0, v: 0, ease: 'hold' }, { t: 1, v: 1 }] };
    expect(sample(a, 0.99)).toBe(0);
    expect(sample(a, 1)).toBe(1);
  });
  it('interpolates vectors component-wise', () => {
    const a: Animatable<[number, number]> = { keyframes: [{ t: 0, v: [0, 10] }, { t: 2, v: [2, 0] }] };
    expect(sample(a, 1)).toEqual([1, 5]);
  });
});

describe('shared test vectors (same files run in Kotlin and Swift)', () => {
  const tol = keyframeVectors.tolerance;
  it.each(keyframeVectors.eases.map((c) => [JSON.stringify(c.ease), c] as const))('ease %s', (_n, c) => {
    for (const s of c.samples) expect(Math.abs(applyEase(c.ease as Ease, s.u) - s.y)).toBeLessThanOrEqual(tol);
  });
  it.each(keyframeVectors.anims.map((c) => [c.name, c] as const))('anim %s', (_n, c) => {
    for (const s of c.samples) {
      const got = sample(c.anim as Animatable<number>, s.t) as number | number[];
      if (Array.isArray(got)) (s.v as number[]).forEach((v, i) => expect(Math.abs(got[i]! - v)).toBeLessThanOrEqual(tol));
      else expect(Math.abs(got - (s.v as number))).toBeLessThanOrEqual(tol);
    }
  });
  it.each(curveVectors.curves.map((c) => [c.name, c] as const))('curve %s', (_n, c) => {
    for (const s of c.samples) expect(Math.abs(evalCurve(c.points as Curve, s.x) - s.y)).toBeLessThanOrEqual(curveVectors.tolerance);
  });
});

describe('curves', () => {
  it('identity curve is identity', () => {
    const t = curveTable(undefined);
    expect(t).toHaveLength(256);
    for (let i = 0; i < 256; i++) expect(t[i]).toBeCloseTo(i / 255, 6);
  });
  it('passes through control points', () => {
    const pts: Curve = [[0, 0], [0.25, 0.2], [0.75, 0.82], [1, 1]];
    for (const [x, y] of pts) expect(evalCurve(pts, x)).toBeCloseTo(y, 9);
  });
  it('is monotone for monotone control points (no overshoot)', () => {
    const pts: Curve = [[0, 0], [0.05, 0.9], [1, 1]];
    let prev = -1;
    for (let i = 0; i <= 200; i++) {
      const y = evalCurve(pts, i / 200);
      expect(y).toBeGreaterThanOrEqual(prev - 1e-12);
      expect(y).toBeLessThanOrEqual(1);
      prev = y;
    }
  });
});
