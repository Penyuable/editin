/**
 * Project document, schemaVersion 1 (PRD section 7).
 *
 * The same JSON is used by the app state, local storage, the native engine and cloud sync.
 * Any structural change MUST bump CURRENT_SCHEMA_VERSION and add a migration + test (WARN-06).
 *
 * Units: all times are seconds (float). Timeline positions are quantized to the canvas frame
 * grid by the commands in timeline.ts. Keyframe times are relative to the clip start.
 */
import { z } from 'zod';

export const CURRENT_SCHEMA_VERSION = 1 as const;

export const LIMITS = {
  videoTracks: 3,
  audioTracks: 2,
  textTracks: 2,
  minSpeed: 0.25,
  maxSpeed: 4,
  minTransition: 0.2,
  maxTransition: 2,
  maxImportItems: 50,
  minClipDuration: 1 / 120,
} as const;

// ---------- animatable parameters ----------

export const EASE_PRESETS = ['linear', 'easeIn', 'easeOut', 'easeInOut', 'hold'] as const;

/** Easing of the segment that starts at a keyframe. Bezier is CSS cubic-bezier(x1, y1, x2, y2). */
export const EaseSchema = z.union([
  z.enum(EASE_PRESETS),
  z.object({ bezier: z.tuple([z.number().min(0).max(1), z.number(), z.number().min(0).max(1), z.number()]) }),
]);
export type Ease = z.infer<typeof EaseSchema>;

function keyframe<T extends z.ZodTypeAny>(v: T) {
  return z.object({ t: z.number().min(0), v, ease: EaseSchema.optional() });
}

/** `{ value }` or `{ keyframes: [...] }` — the single animatable shape the engine understands. */
export function animatable<T extends z.ZodTypeAny>(v: T) {
  return z.union([
    z.object({ value: v }).strict(),
    z
      .object({ keyframes: z.array(keyframe(v)).min(1) })
      .strict()
      .refine((a) => a.keyframes.every((k, i, arr) => i === 0 || arr[i - 1]!.t < k.t), {
        message: 'keyframes must be strictly increasing in t',
      }),
  ]);
}

export const Vec2Schema = z.tuple([z.number(), z.number()]);
export type Vec2 = z.infer<typeof Vec2Schema>;

export const AnimNumberSchema = animatable(z.number());
export const AnimVec2Schema = animatable(Vec2Schema);
export type AnimNumber = z.infer<typeof AnimNumberSchema>;
export type AnimVec2 = z.infer<typeof AnimVec2Schema>;
export type Keyframe<V> = { t: number; v: V; ease?: Ease };
export type Animatable<V> = { value: V } | { keyframes: Keyframe<V>[] };

/** Position is in canvas-normalized units: [0,0] = centered, [1,0] = one full canvas width right. */
export const TransformSchema = z.object({
  position: AnimVec2Schema,
  scale: AnimNumberSchema,
  rotation: AnimNumberSchema, // degrees, clockwise
  opacity: AnimNumberSchema, // 0..1
});
export type Transform = z.infer<typeof TransformSchema>;

// ---------- effects, transitions, grading ----------

export const EFFECT_TYPES = [
  'blur', 'vignette', 'grain', 'glow', 'rgbSplit', 'sharpen', 'pixelate', 'mirror', 'invert', 'monochrome',
  'sepia', 'posterize', 'zoomBlur', 'scanlines', 'filmFade', 'duotone', 'shake', 'kaleidoscope', 'fisheye', 'vhs',
] as const;
export type EffectType = (typeof EFFECT_TYPES)[number];

export const TRANSITION_TYPES = [
  'crossfade', 'fadeBlack', 'fadeWhite', 'slideLeft', 'slideRight', 'slideUp', 'slideDown', 'zoomIn', 'zoomOut',
  'wipeLeft', 'wipeRight', 'wipeUp', 'wipeDown', 'circleOpen', 'glitch',
] as const;
export type TransitionType = (typeof TRANSITION_TYPES)[number];

export const EffectSchema = z.object({
  id: z.string().min(1),
  type: z.enum(EFFECT_TYPES),
  enabled: z.boolean(),
  /** Overall strength 0..1 (the "intensity slider", F-07). */
  intensity: z.number().min(0).max(1),
  params: z.record(z.string(), AnimNumberSchema),
});
export type Effect = z.infer<typeof EffectSchema>;

export const TransitionSchema = z.object({
  type: z.enum(TRANSITION_TYPES),
  duration: z.number().min(LIMITS.minTransition).max(LIMITS.maxTransition),
});
export type Transition = z.infer<typeof TransitionSchema>;

export const HSL_COLORS = ['red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta'] as const;
export type HslColor = (typeof HSL_COLORS)[number];

/** Control points in [0,1]², x strictly increasing, endpoints included. */
export const CurveSchema = z
  .array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]))
  .min(2)
  .max(16)
  .refine((pts) => pts.every((p, i) => i === 0 || pts[i - 1]![0] < p[0]), { message: 'curve x must be strictly increasing' });
export type Curve = z.infer<typeof CurveSchema>;

export const HslAdjustSchema = z.object({
  h: z.number().min(-1).max(1), // fraction of ±30° hue shift
  s: z.number().min(-1).max(1),
  l: z.number().min(-1).max(1),
});
export type HslAdjust = z.infer<typeof HslAdjustSchema>;

export const GradeSchema = z.object({
  exposure: z.number().min(-4).max(4), // stops
  contrast: z.number().min(-1).max(1),
  highlights: z.number().min(-1).max(1),
  shadows: z.number().min(-1).max(1),
  temperature: z.number().min(-100).max(100),
  tint: z.number().min(-100).max(100),
  saturation: z.number().min(-1).max(1),
  curves: z.object({
    master: CurveSchema.optional(),
    r: CurveSchema.optional(),
    g: CurveSchema.optional(),
    b: CurveSchema.optional(),
  }),
  hsl: z.partialRecord(z.enum(HSL_COLORS), HslAdjustSchema),
  lut: z.object({ assetId: z.string().min(1), intensity: z.number().min(0).max(1) }).optional(),
});
export type Grade = z.infer<typeof GradeSchema>;

// ---------- clips ----------

const ClipBase = {
  id: z.string().min(1),
  /** Timeline start (s). */
  start: z.number().min(0),
};

/** Source-backed clip (video, image or audio). Timeline duration = (out - in) / speed. */
const SourceRange = {
  mediaId: z.string().min(1),
  in: z.number().min(0),
  out: z.number().positive(),
  speed: z.number().min(LIMITS.minSpeed).max(LIMITS.maxSpeed),
};

export const VideoClipSchema = z
  .object({
    ...ClipBase,
    ...SourceRange,
    kind: z.literal('video'),
    transform: TransformSchema,
    effects: z.array(EffectSchema),
    grade: GradeSchema,
    transitionOut: TransitionSchema.optional(),
    volume: z.number().min(0).max(2),
    fadeIn: z.number().min(0),
    fadeOut: z.number().min(0),
  })
  .refine((c) => c.out > c.in, { message: 'out must be > in' });
export type VideoClip = z.infer<typeof VideoClipSchema>;

export const AudioClipSchema = z
  .object({
    ...ClipBase,
    ...SourceRange,
    kind: z.literal('audio'),
    role: z.enum(['music', 'voiceover', 'sfx']),
    volume: z.number().min(0).max(2),
    fadeIn: z.number().min(0),
    fadeOut: z.number().min(0),
  })
  .refine((c) => c.out > c.in, { message: 'out must be > in' });
export type AudioClip = z.infer<typeof AudioClipSchema>;

export const TEXT_ANIMATIONS = ['none', 'fade', 'slideUp', 'slideDown', 'slideLeft', 'slideRight', 'zoom', 'typewriter'] as const;

export const TextStyleSchema = z.object({
  fontFamily: z.string().min(1),
  /** Set for custom fonts from the asset library; built-in fonts use fontFamily only. */
  fontAssetId: z.string().optional(),
  /** Font size as a fraction of canvas height. */
  size: z.number().min(0.005).max(0.5),
  color: z.string().regex(/^#[0-9a-fA-F]{8}$/), // #RRGGBBAA
  align: z.enum(['left', 'center', 'right']),
  bold: z.boolean(),
  italic: z.boolean(),
  outline: z.object({ color: z.string().regex(/^#[0-9a-fA-F]{8}$/), width: z.number().min(0).max(0.2) }).optional(),
  shadow: z
    .object({ color: z.string().regex(/^#[0-9a-fA-F]{8}$/), blur: z.number().min(0).max(1), offset: Vec2Schema })
    .optional(),
});
export type TextStyle = z.infer<typeof TextStyleSchema>;

export const TextClipSchema = z.object({
  ...ClipBase,
  kind: z.literal('text'),
  duration: z.number().positive(),
  text: z.string().max(500),
  style: TextStyleSchema,
  transform: TransformSchema,
  animIn: z.object({ type: z.enum(TEXT_ANIMATIONS), duration: z.number().min(0).max(5) }),
  animOut: z.object({ type: z.enum(TEXT_ANIMATIONS), duration: z.number().min(0).max(5) }),
});
export type TextClip = z.infer<typeof TextClipSchema>;

export const VideoTrackSchema = z.object({ id: z.string(), type: z.literal('video'), muted: z.boolean(), hidden: z.boolean(), clips: z.array(VideoClipSchema) });
export const AudioTrackSchema = z.object({ id: z.string(), type: z.literal('audio'), muted: z.boolean(), clips: z.array(AudioClipSchema) });
export const TextTrackSchema = z.object({ id: z.string(), type: z.literal('text'), hidden: z.boolean(), clips: z.array(TextClipSchema) });
export const TrackSchema = z.discriminatedUnion('type', [VideoTrackSchema, AudioTrackSchema, TextTrackSchema]);
export type VideoTrack = z.infer<typeof VideoTrackSchema>;
export type AudioTrack = z.infer<typeof AudioTrackSchema>;
export type TextTrack = z.infer<typeof TextTrackSchema>;
export type Track = z.infer<typeof TrackSchema>;
export type Clip = VideoClip | AudioClip | TextClip;

export const MediaSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['video', 'image', 'audio']),
  /** Device-local URI; never uploaded unless the user enables backup (WARN-05). */
  localUri: z.string().min(1),
  /** 720p proxy for >1080p sources, used for preview only (WARN-10). */
  proxyUri: z.string().optional(),
  hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  duration: z.number().min(0), // 0 for images
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  fps: z.number().nonnegative(),
  hasAudio: z.boolean(),
});
export type Media = z.infer<typeof MediaSchema>;

export const CanvasSchema = z.object({
  width: z.number().int().min(16).max(4096),
  height: z.number().int().min(16).max(4096),
  fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(60)]),
  background: z.string().regex(/^#[0-9a-fA-F]{8}$/),
});
export type Canvas = z.infer<typeof CanvasSchema>;

export const ProjectSchema = z
  .object({
    schemaVersion: z.literal(CURRENT_SCHEMA_VERSION),
    id: z.string().regex(/^prj_[0-9A-Za-z]{10,40}$/),
    name: z.string().max(200),
    canvas: CanvasSchema,
    tracks: z.array(TrackSchema),
    media: z.array(MediaSchema),
  })
  .superRefine((p, ctx) => {
    const count = { video: 0, audio: 0, text: 0 };
    const mediaIds = new Set(p.media.map((m) => m.id));
    const ids = new Set<string>();
    for (const t of p.tracks) {
      count[t.type]++;
      if (ids.has(t.id)) ctx.addIssue({ code: 'custom', message: `duplicate id ${t.id}` });
      ids.add(t.id);
      const sorted = [...t.clips].sort((a, b) => a.start - b.start);
      for (let i = 0; i < sorted.length; i++) {
        const c = sorted[i]!;
        if (ids.has(c.id)) ctx.addIssue({ code: 'custom', message: `duplicate id ${c.id}` });
        ids.add(c.id);
        if ('mediaId' in c && !mediaIds.has(c.mediaId)) ctx.addIssue({ code: 'custom', message: `clip ${c.id} references unknown media` });
        const next = sorted[i + 1];
        if (next && clipEnd(c) > next.start + 1e-6) ctx.addIssue({ code: 'custom', message: `clips ${c.id} and ${next.id} overlap` });
      }
    }
    if (count.video > LIMITS.videoTracks || count.audio > LIMITS.audioTracks || count.text > LIMITS.textTracks) {
      ctx.addIssue({ code: 'custom', message: 'too many tracks' });
    }
  });
export type Project = z.infer<typeof ProjectSchema>;

/** Timeline end of a clip in seconds. */
export function clipDuration(c: Clip): number {
  return c.kind === 'text' ? c.duration : (c.out - c.in) / c.speed;
}

export function clipEnd(c: Clip): number {
  return c.start + clipDuration(c);
}

export function projectDuration(p: Project): number {
  let end = 0;
  for (const t of p.tracks) for (const c of t.clips) end = Math.max(end, clipEnd(c));
  return end;
}
