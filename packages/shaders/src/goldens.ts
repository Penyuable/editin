/**
 * Golden-frame cases shared by the CPU reference and the native GPU tests (TUGAS 4.4 DoD).
 * Native instrumented tests (Android: GoldenFrameTest, iOS: GoldenFrameTests) load
 * goldens/cases.json + goldens/source.png, render every case on the GPU and compare with
 * goldens/<case>.png using GOLDEN_TOLERANCE.
 */
import { defaultGrade, type Grade } from '@klipr/project-model';
import { makeLut } from './lut';

/** Max per-channel difference (0-255) allowed per pixel, and fraction of pixels allowed above it. */
export const GOLDEN_TOLERANCE = { perChannel: 3, maxBadFraction: 0.002 };

export const SOURCE_SIZE = { width: 192, height: 108 };

/** Deterministic test chart: hue sweep, gray ramp, skin-tone and saturated patches. */
export function sourcePattern(): Uint8Array {
  const { width: w, height: h } = SOURCE_SIZE;
  const out = new Uint8Array(w * h * 4);
  const patches: [number, number, number][] = [
    [0.78, 0.57, 0.44], [0.36, 0.48, 0.61], [0.35, 0.42, 0.26], [0.95, 0.85, 0.2], [0.85, 0.15, 0.15], [0.15, 0.6, 0.85],
  ];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1);
      let c: [number, number, number];
      if (y < h / 3) {
        // Hue sweep at varying lightness.
        const hh = u * 6;
        const i = Math.floor(hh) % 6;
        const f = hh - Math.floor(hh);
        const v = 0.35 + 0.6 * (y / (h / 3));
        const rgb = [[1, f, 0], [1 - f, 1, 0], [0, 1, f], [0, 1 - f, 1], [f, 0, 1], [1, 0, 1 - f]][i]!;
        c = [rgb[0]! * v, rgb[1]! * v, rgb[2]! * v];
      } else if (y < (2 * h) / 3) {
        c = [u, u, u];
      } else {
        c = patches[Math.min(patches.length - 1, Math.floor(u * patches.length))]!;
      }
      const o = (y * w + x) * 4;
      out[o] = Math.round(c[0] * 255);
      out[o + 1] = Math.round(c[1] * 255);
      out[o + 2] = Math.round(c[2] * 255);
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Synthetic "teal & orange" look used by LUT cases (size 17 to exercise interpolation). */
export const tealOrangeLut = () =>
  makeLut(17, 'Klipr Test Teal Orange', (r, g, b) => {
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const warm = Math.max(0, Math.min(1, (l - 0.4) * 2));
    return [
      Math.min(1, r * 0.9 + warm * 0.12),
      Math.min(1, g * 0.95 + 0.02),
      Math.min(1, b * 0.85 + (1 - warm) * 0.12),
    ];
  });

function g(patch: Partial<Grade>): Grade {
  return { ...defaultGrade(), ...patch };
}

export const GRADE_CASES: { name: string; grade: Grade; usesLut?: boolean }[] = [
  { name: 'grade_neutral', grade: g({}) },
  { name: 'grade_exposure_plus1', grade: g({ exposure: 1 }) },
  { name: 'grade_exposure_minus1', grade: g({ exposure: -1 }) },
  { name: 'grade_contrast', grade: g({ contrast: 0.5 }) },
  { name: 'grade_highlights_shadows', grade: g({ highlights: -0.6, shadows: 0.6 }) },
  { name: 'grade_wb_warm', grade: g({ temperature: 60, tint: -20 }) },
  { name: 'grade_saturation', grade: g({ saturation: -0.7 }) },
  { name: 'grade_curves', grade: g({ curves: { master: [[0, 0], [0.25, 0.2], [0.75, 0.82], [1, 1]], b: [[0, 0.1], [1, 0.9]] } }) },
  { name: 'grade_hsl', grade: g({ hsl: { orange: { h: 0.3, s: -0.4, l: 0.2 }, blue: { h: -0.5, s: 0.5, l: -0.3 } } }) },
  { name: 'grade_lut', grade: g({ lut: { assetId: 'lut_test', intensity: 1 } }), usesLut: true },
  { name: 'grade_lut_half', grade: g({ lut: { assetId: 'lut_test', intensity: 0.5 } }), usesLut: true },
  {
    name: 'grade_prd_example',
    usesLut: true,
    grade: g({
      exposure: 0.2, contrast: 0.1, temperature: -5, tint: 2,
      curves: { master: [[0, 0], [0.25, 0.2], [0.75, 0.82], [1, 1]] },
      hsl: { orange: { h: 0, s: -0.1, l: 0.05 } },
      lut: { assetId: 'lut_test', intensity: 0.7 },
    }),
  },
];
