/**
 * Generates shared test vectors from the canonical TS implementation.
 * Kotlin and Swift tests load these files and must reproduce the outputs (TUGAS 4.1).
 * Run: npm run gen:vectors -w @klipr/project-model
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sample, applyEase } from '../src/interpolate.ts';
import { evalCurve } from '../src/curves.ts';
import type { Animatable, Curve, Ease } from '../src/schema.ts';
import { transitionWindowFor } from '../src/transition-window.ts';
import { textAnimState, type TextAnimType } from '../src/text-anim.ts';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'test-vectors');
mkdirSync(out, { recursive: true });

const eases: Ease[] = ['linear', 'hold', 'easeIn', 'easeOut', 'easeInOut', { bezier: [0.25, 0.1, 0.25, 1] }, { bezier: [0.68, -0.55, 0.27, 1.55] }, { bezier: [0, 1, 1, 0] }, { bezier: [1, 0, 0, 1] }];
const us = Array.from({ length: 21 }, (_, i) => i / 20).concat([0.001, 0.333, 0.999]);

const easeCases = eases.map((ease) => ({ ease, samples: us.map((u) => ({ u, y: applyEase(ease, u) })) }));

const anims: { name: string; anim: Animatable<number> | Animatable<[number, number]> }[] = [
  { name: 'static', anim: { value: 0.75 } },
  { name: 'single', anim: { keyframes: [{ t: 1, v: 2 }] } },
  { name: 'scale-prd', anim: { keyframes: [{ t: 0, v: 1.0, ease: 'easeOut' }, { t: 2, v: 1.15 }] } },
  { name: 'multi', anim: { keyframes: [{ t: 0, v: 0, ease: 'easeIn' }, { t: 0.5, v: 1, ease: 'hold' }, { t: 1.25, v: -1, ease: { bezier: [0.1, 0.7, 0.3, 1] } }, { t: 3, v: 4 }] } },
  { name: 'vec2', anim: { keyframes: [{ t: 0, v: [0, 0], ease: 'easeInOut' }, { t: 2, v: [0.5, -0.25] }] } },
];
const ts = [-1, 0, 0.1, 0.25, 0.5, 0.75, 1, 1.2, 1.25, 1.5, 2, 2.5, 3, 4];
const animCases = anims.map(({ name, anim }) => ({ name, anim, samples: ts.map((t) => ({ t, v: sample(anim as Animatable<number>, t) })) }));

writeFileSync(join(out, 'keyframes.json'), JSON.stringify({ tolerance: 1e-9, eases: easeCases, anims: animCases }, null, 1) + '\n');

const curves: { name: string; points: Curve }[] = [
  { name: 'identity', points: [[0, 0], [1, 1]] },
  { name: 'prd-master', points: [[0, 0], [0.25, 0.2], [0.75, 0.82], [1, 1]] },
  { name: 's-curve', points: [[0, 0.05], [0.3, 0.2], [0.5, 0.5], [0.7, 0.8], [1, 0.95]] },
  { name: 'non-monotone', points: [[0, 0], [0.4, 0.9], [0.6, 0.1], [1, 1]] },
  { name: 'flat-segment', points: [[0, 0.2], [0.3, 0.2], [0.6, 0.2], [1, 1]] },
  { name: 'steep', points: [[0, 0], [0.05, 0.9], [1, 1]] },
];
const xs = Array.from({ length: 33 }, (_, i) => i / 32).concat([0.0001, 0.4999, 0.9999]);
const curveCases = curves.map(({ name, points }) => ({ name, points, samples: xs.map((x) => ({ x, y: evalCurve(points, x) })) }));
writeFileSync(join(out, 'curves.json'), JSON.stringify({ tolerance: 1e-9, curves: curveCases }, null, 1) + '\n');

const inf = 1e9; // JSON has no Infinity; native tests treat >= 1e9 as unlimited
const windowCases = [
  [1, 5, inf, inf], [1, 5, 2, 2], [1, 5, 0, 2], [1, 5, 2, 0], [1, 5, 0.2, 2], [1, 5, 2, 0.2], [1, 5, 0.2, 0.3], [1, 5, 0, 0], [0.5, 3, 0.25, 0.25], [2, 10, 0.5, inf],
].map(([d, cut, tail, head]) => ({ requested: d!, tail: tail!, head: head!, ...transitionWindowFor(d!, cut!, tail!, head!) }));
writeFileSync(join(out, 'transitions.json'), JSON.stringify({ tolerance: 1e-12, cases: windowCases }, null, 1) + '\n');

const types: TextAnimType[] = ['none', 'fade', 'slideUp', 'slideDown', 'slideLeft', 'slideRight', 'zoom', 'typewriter'];
const textCases = types.flatMap((tin) =>
  types.map((tout) => {
    const animIn = { type: tin, duration: 0.5 };
    const animOut = { type: tout, duration: 0.4 };
    return { animIn, animOut, duration: 2, samples: [0, 0.1, 0.25, 0.49, 0.5, 1, 1.6, 1.75, 1.99, 2].map((t) => ({ t, ...textAnimState(animIn, animOut, t, 2) })) };
  }),
);
writeFileSync(join(out, 'text-anim.json'), JSON.stringify({ tolerance: 1e-12, cases: textCases }) + '\n');

console.log('wrote', join(out, 'keyframes.json'), 'curves.json, transitions.json and text-anim.json');
