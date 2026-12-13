import { newId } from './ids';
import { EFFECT_PARAMS } from './registry';
import {
  CURRENT_SCHEMA_VERSION,
  type AudioClip,
  type Canvas,
  type Effect,
  type EffectType,
  type Grade,
  type Media,
  type Project,
  type TextClip,
  type Transform,
  type VideoClip,
} from './schema';

export const ASPECTS = {
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
  '16:9': { width: 1920, height: 1080 },
  '4:5': { width: 1080, height: 1350 },
  '3:4': { width: 1080, height: 1440 },
} as const;
export type Aspect = keyof typeof ASPECTS;

export const IMAGE_DEFAULT_DURATION = 3;

export function defaultGrade(): Grade {
  return {
    exposure: 0, contrast: 0, highlights: 0, shadows: 0, temperature: 0, tint: 0, saturation: 0,
    curves: {}, hsl: {},
  };
}

export function isNeutralGrade(g: Grade): boolean {
  return (
    g.exposure === 0 && g.contrast === 0 && g.highlights === 0 && g.shadows === 0 && g.temperature === 0 &&
    g.tint === 0 && g.saturation === 0 && !g.curves.master && !g.curves.r && !g.curves.g && !g.curves.b &&
    Object.keys(g.hsl).length === 0 && !g.lut
  );
}

export function defaultTransform(): Transform {
  return { position: { value: [0, 0] }, scale: { value: 1 }, rotation: { value: 0 }, opacity: { value: 1 } };
}

export function newProject(name: string, aspect: Aspect = '9:16', fps: Canvas['fps'] = 30): Project {
  const { width, height } = ASPECTS[aspect];
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: newId('prj'),
    name,
    canvas: { width, height, fps, background: '#000000ff' },
    tracks: [
      { id: 'trk_v1', type: 'video', muted: false, hidden: false, clips: [] },
      { id: 'trk_v2', type: 'video', muted: false, hidden: false, clips: [] },
      { id: 'trk_v3', type: 'video', muted: false, hidden: false, clips: [] },
      { id: 'trk_a1', type: 'audio', muted: false, clips: [] },
      { id: 'trk_a2', type: 'audio', muted: false, clips: [] },
      { id: 'trk_t1', type: 'text', hidden: false, clips: [] },
    ],
    media: [],
  };
}

export function newVideoClip(media: Media, start: number): VideoClip {
  const out = media.kind === 'image' ? IMAGE_DEFAULT_DURATION : media.duration;
  return {
    id: newId('clp'), kind: 'video', mediaId: media.id, start, in: 0, out, speed: 1,
    transform: defaultTransform(), effects: [], grade: defaultGrade(), volume: 1, fadeIn: 0, fadeOut: 0,
  };
}

export function newAudioClip(media: Media, start: number, role: AudioClip['role']): AudioClip {
  return { id: newId('clp'), kind: 'audio', role, mediaId: media.id, start, in: 0, out: media.duration, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0 };
}

export function newTextClip(start: number, text: string): TextClip {
  return {
    id: newId('clp'), kind: 'text', start, duration: 3, text,
    style: { fontFamily: 'Inter', size: 0.05, color: '#ffffffff', align: 'center', bold: true, italic: false,
      outline: undefined, shadow: { color: '#00000099', blur: 0.2, offset: [0.002, 0.002] } },
    transform: defaultTransform(),
    animIn: { type: 'fade', duration: 0.3 },
    animOut: { type: 'fade', duration: 0.3 },
  };
}

export function newEffect(type: EffectType): Effect {
  const params: Effect['params'] = {};
  for (const [k, def] of Object.entries(EFFECT_PARAMS[type])) params[k] = { value: def.default };
  return { id: newId('fx'), type, enabled: true, intensity: 1, params };
}
