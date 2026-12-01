/**
 * Effect and transition parameter registry, shared by the UI and the engine.
 * Parameter names here are the uniform names in packages/shaders (single source, WARN-14).
 */
import type { EffectType, TransitionType } from './schema';

export type ParamDef = { default: number; min: number; max: number };

export const EFFECT_PARAMS: Record<EffectType, Record<string, ParamDef>> = {
  blur: { radius: { default: 0.5, min: 0, max: 1 } },
  vignette: { amount: { default: 0.5, min: 0, max: 1 }, softness: { default: 0.5, min: 0.05, max: 1 } },
  grain: { amount: { default: 0.3, min: 0, max: 1 }, size: { default: 0.3, min: 0, max: 1 } },
  glow: { threshold: { default: 0.7, min: 0, max: 1 }, radius: { default: 0.5, min: 0, max: 1 } },
  rgbSplit: { amount: { default: 0.3, min: 0, max: 1 }, angle: { default: 0, min: 0, max: 360 } },
  sharpen: { amount: { default: 0.5, min: 0, max: 1 } },
  pixelate: { size: { default: 0.3, min: 0, max: 1 } },
  mirror: { axis: { default: 0, min: 0, max: 1 } }, // 0 = horizontal, 1 = vertical
  invert: {},
  monochrome: {},
  sepia: {},
  posterize: { levels: { default: 0.3, min: 0, max: 1 } },
  zoomBlur: { amount: { default: 0.3, min: 0, max: 1 } },
  scanlines: { density: { default: 0.5, min: 0, max: 1 } },
  filmFade: { lift: { default: 0.5, min: 0, max: 1 } },
  duotone: { hueA: { default: 220, min: 0, max: 360 }, hueB: { default: 30, min: 0, max: 360 } },
  shake: { amount: { default: 0.3, min: 0, max: 1 }, speed: { default: 0.5, min: 0, max: 1 } },
  kaleidoscope: { segments: { default: 0.3, min: 0, max: 1 } },
  fisheye: { amount: { default: 0.5, min: -1, max: 1 } },
  vhs: { jitter: { default: 0.4, min: 0, max: 1 } },
};

export const TRANSITION_DEFAULT_DURATION: Record<TransitionType, number> = {
  crossfade: 0.5, fadeBlack: 0.6, fadeWhite: 0.6, slideLeft: 0.4, slideRight: 0.4, slideUp: 0.4, slideDown: 0.4,
  zoomIn: 0.4, zoomOut: 0.4, wipeLeft: 0.5, wipeRight: 0.5, wipeUp: 0.5, wipeDown: 0.5, circleOpen: 0.6, glitch: 0.3,
};
