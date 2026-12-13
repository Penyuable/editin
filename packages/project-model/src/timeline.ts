/**
 * Pure timeline commands. Each command mutates an Immer draft of the project and throws
 * TimelineError when the edit is invalid (the store then records nothing).
 * All timeline positions are quantized to the canvas frame grid (per-frame precision, F-02).
 */
import { newEffect, newAudioClip, newTextClip, newVideoClip, defaultGrade } from './factories';
import { current, isDraft } from 'immer';
import { newId } from './ids';
import { transitionWindowFor, type TransitionWindow } from './transition-window';
import { sample } from './interpolate';
import {
  LIMITS,
  clipDuration,
  clipEnd,
  type Animatable,
  type AudioClip,
  type Canvas,
  type Clip,
  type Ease,
  type EffectType,
  type Grade,
  type Keyframe,
  type Media,
  type Project,
  type TextClip,
  type Track,
  type Transition,
  type VideoClip,
} from './schema';

export class TimelineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimelineError';
  }
}

const EPS = 1e-6;

/** Deep copy that also works on Immer drafts. */
function clone<T>(x: T): T {
  // JSON round-trip instead of structuredClone (not guaranteed on Hermes); projects are plain JSON.
  const v = isDraft(x) ? (current(x as never) as T) : x;
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

export function frameDuration(p: Project): number {
  return 1 / p.canvas.fps;
}

/** Round a time to the nearest frame boundary. */
export function quantize(p: Project, t: number): number {
  const fps = p.canvas.fps;
  return Math.max(0, Math.round(t * fps) / fps);
}

export function findClip(p: Project, clipId: string): { track: Track; clip: Clip; index: number } {
  for (const track of p.tracks) {
    const index = track.clips.findIndex((c) => c.id === clipId);
    if (index >= 0) return { track, clip: track.clips[index]!, index };
  }
  throw new TimelineError(`clip ${clipId} not found`);
}

function findTrack(p: Project, trackId: string): Track {
  const t = p.tracks.find((x) => x.id === trackId);
  if (!t) throw new TimelineError(`track ${trackId} not found`);
  return t;
}

function findMedia(p: Project, mediaId: string): Media {
  const m = p.media.find((x) => x.id === mediaId);
  if (!m) throw new TimelineError(`media ${mediaId} not found`);
  return m;
}

function sortClips(track: Track): void {
  (track.clips as Clip[]).sort((a, b) => a.start - b.start);
}

/** True when [start, end) is free on the track, ignoring `exceptId`. */
export function isFree(track: Track, start: number, end: number, exceptId?: string): boolean {
  return (track.clips as Clip[]).every((c) => c.id === exceptId || end <= c.start + EPS || start >= clipEnd(c) - EPS);
}

function assertFree(track: Track, start: number, end: number, exceptId?: string): void {
  if (!isFree(track, start, end, exceptId)) throw new TimelineError('clips cannot overlap on the same track');
}

/** Max source time available for a source-backed clip (images are unbounded). */
function sourceLimit(p: Project, c: VideoClip | AudioClip): number {
  const m = findMedia(p, c.mediaId);
  return m.kind === 'image' ? Number.POSITIVE_INFINITY : m.duration;
}

// ---------- media & insertion ----------

export function addMedia(p: Project, items: Media[]): void {
  if (items.length > LIMITS.maxImportItems) throw new TimelineError(`at most ${LIMITS.maxImportItems} items per import`);
  for (const m of items) if (!p.media.some((x) => x.id === m.id)) p.media.push(m);
}

/** Append media to a video track starting at `at`, back to back. Returns the new clip ids. */
export function insertVideoClips(p: Project, trackId: string, mediaIds: string[], at: number): string[] {
  const track = findTrack(p, trackId);
  if (track.type !== 'video') throw new TimelineError('not a video track');
  let cursor = quantize(p, at);
  const ids: string[] = [];
  for (const id of mediaIds) {
    const m = findMedia(p, id);
    if (m.kind === 'audio') throw new TimelineError('audio media goes on an audio track');
    const clip = newVideoClip(m, cursor);
    clip.out = quantizeSourceOut(p, clip);
    assertFree(track, clip.start, clipEnd(clip));
    track.clips.push(clip);
    ids.push(clip.id);
    cursor = clipEnd(clip);
  }
  sortClips(track);
  return ids;
}

export function insertAudioClip(p: Project, trackId: string, mediaId: string, at: number, role: AudioClip['role']): string {
  const track = findTrack(p, trackId);
  if (track.type !== 'audio') throw new TimelineError('not an audio track');
  const m = findMedia(p, mediaId);
  if (m.kind !== 'audio' && !(m.kind === 'video' && m.hasAudio)) throw new TimelineError('media has no audio');
  const clip = newAudioClip(m, quantize(p, at), role);
  clip.out = quantizeSourceOut(p, clip);
  assertFree(track, clip.start, clipEnd(clip));
  track.clips.push(clip);
  sortClips(track);
  return clip.id;
}

export function insertTextClip(p: Project, trackId: string, at: number, text: string): string {
  const track = findTrack(p, trackId);
  if (track.type !== 'text') throw new TimelineError('not a text track');
  const clip = newTextClip(quantize(p, at), text);
  assertFree(track, clip.start, clipEnd(clip));
  track.clips.push(clip);
  sortClips(track);
  return clip.id;
}

/** Make the clip's timeline duration a whole number of frames by adjusting `out`. */
function quantizeSourceOut(p: Project, c: VideoClip | AudioClip): number {
  const frames = Math.max(1, Math.floor(((c.out - c.in) / c.speed) * p.canvas.fps + EPS));
  return c.in + (frames / p.canvas.fps) * c.speed;
}

// ---------- structural edits ----------

export function removeClip(p: Project, clipId: string): void {
  const { track, index } = findClip(p, clipId);
  track.clips.splice(index, 1);
  dropDanglingTransitions(track);
}

export function moveClip(p: Project, clipId: string, toTrackId: string, start: number): void {
  const { track, clip, index } = findClip(p, clipId);
  const target = findTrack(p, toTrackId);
  const kindOk = (target.type === 'video' && clip.kind === 'video') || (target.type === 'audio' && clip.kind === 'audio') || (target.type === 'text' && clip.kind === 'text');
  if (!kindOk) throw new TimelineError(`a ${clip.kind} clip cannot go on a ${target.type} track`);
  const s = quantize(p, start);
  assertFree(target, s, s + clipDuration(clip), clip.id);
  clip.start = s;
  if (target !== track) {
    track.clips.splice(index, 1);
    (target.clips as Clip[]).push(clip);
    dropDanglingTransitions(track);
  }
  sortClips(target);
  dropDanglingTransitions(target);
}

/** Move the clip's left edge to `newStart` (timeline seconds), keeping later content in place. */
export function trimStart(p: Project, clipId: string, newStart: number): void {
  const { track, clip } = findClip(p, clipId);
  const fd = frameDuration(p);
  const end = clipEnd(clip);
  let s = quantize(p, newStart);
  if (s > end - fd + EPS) throw new TimelineError('clip must be at least one frame long');
  if (clip.kind !== 'text') {
    const newIn = clip.in + (s - clip.start) * clip.speed;
    if (newIn < -EPS) {
      s = quantize(p, clip.start - clip.in / clip.speed);
    }
  }
  assertFree(track, s, end, clip.id);
  const delta = s - clip.start;
  if (clip.kind === 'text') {
    clip.duration = end - s;
  } else {
    clip.in = Math.max(0, clip.in + delta * clip.speed);
  }
  clip.start = s;
  shiftClipKeyframes(clip, delta);
}

/** Move the clip's right edge to `newEnd` (timeline seconds). */
export function trimEnd(p: Project, clipId: string, newEnd: number): void {
  const { track, clip } = findClip(p, clipId);
  const fd = frameDuration(p);
  let e = quantize(p, newEnd);
  if (e < clip.start + fd - EPS) throw new TimelineError('clip must be at least one frame long');
  if (clip.kind === 'text') {
    assertFree(track, clip.start, e, clip.id);
    clip.duration = e - clip.start;
    return;
  }
  const limit = sourceLimit(p, clip);
  let newOut = clip.in + (e - clip.start) * clip.speed;
  if (newOut > limit + EPS) {
    // Clamp to the last whole frame that fits in the source.
    e = clip.start + Math.floor(((limit - clip.in) / clip.speed) * p.canvas.fps + EPS) / p.canvas.fps;
    newOut = clip.in + (e - clip.start) * clip.speed;
  }
  assertFree(track, clip.start, e, clip.id);
  clip.out = newOut;
  clampTransition(p, track, clip);
}

/** Split at timeline time `at` (snapped to frames). Returns the id of the new right-hand clip. */
export function splitClip(p: Project, clipId: string, at: number): string {
  const { track, clip, index } = findClip(p, clipId);
  const fd = frameDuration(p);
  const t = quantize(p, at);
  if (t < clip.start + fd - EPS || t > clipEnd(clip) - fd + EPS) throw new TimelineError('split point must be inside the clip');
  const right = clone(clip) as Clip;
  right.id = newId('clp');
  const offset = t - clip.start;
  right.start = t;
  if (clip.kind === 'text' && right.kind === 'text') {
    right.duration = clip.duration - offset;
    clip.duration = offset;
    clip.animOut = { type: 'none', duration: 0 };
    right.animIn = { type: 'none', duration: 0 };
  } else if (clip.kind !== 'text' && right.kind !== 'text') {
    const cut = clip.in + offset * clip.speed;
    right.in = cut;
    clip.out = cut;
    right.fadeIn = 0;
    clip.fadeOut = 0;
    if (clip.kind === 'video' && right.kind === 'video') {
      for (const fx of right.effects) fx.id = newId('fx');
      clip.transitionOut = undefined;
      delete clip.transitionOut;
    }
  }
  shiftClipKeyframes(right, offset);
  truncateClipKeyframes(clip, offset);
  track.clips.splice(index + 1, 0, right as never);
  return right.id;
}

/** Duplicate a clip right after itself if there is room, otherwise at the end of the track. */
export function duplicateClip(p: Project, clipId: string): string {
  const { track, clip } = findClip(p, clipId);
  const copy = clone(clip) as Clip;
  copy.id = newId('clp');
  if (copy.kind === 'video') for (const fx of copy.effects) fx.id = newId('fx');
  const d = clipDuration(clip);
  let start = clipEnd(clip);
  if (!isFree(track, start, start + d)) {
    start = Math.max(...(track.clips as Clip[]).map(clipEnd));
  }
  copy.start = quantize(p, start);
  (track.clips as Clip[]).push(copy);
  sortClips(track);
  return copy.id;
}

export function setSpeed(p: Project, clipId: string, speed: number): void {
  const { track, clip } = findClip(p, clipId);
  if (clip.kind === 'text') throw new TimelineError('text clips have no speed');
  if (speed < LIMITS.minSpeed - EPS || speed > LIMITS.maxSpeed + EPS) throw new TimelineError(`speed must be ${LIMITS.minSpeed}–${LIMITS.maxSpeed}×`);
  const oldDuration = clipDuration(clip);
  const newDuration = (clip.out - clip.in) / speed;
  assertFree(track, clip.start, clip.start + newDuration, clip.id);
  clip.speed = speed;
  // Keyframes stay attached to the same source frames.
  scaleClipKeyframes(clip, newDuration / oldDuration);
  clampTransition(p, track, clip);
}

// ---------- transitions ----------

/** The clip that starts where `clip` ends (within one frame) on the same track, if any. */
export function nextAdjacent(p: Project, track: Track, clip: Clip): Clip | undefined {
  const end = clipEnd(clip);
  return (track.clips as Clip[]).find((c) => c.id !== clip.id && Math.abs(c.start - end) < frameDuration(p) / 2);
}

export function setTransition(p: Project, clipId: string, transition: Transition | null): void {
  const { track, clip } = findClip(p, clipId);
  if (clip.kind !== 'video') throw new TimelineError('transitions apply to video clips');
  if (transition === null) {
    delete clip.transitionOut;
    return;
  }
  const next = nextAdjacent(p, track, clip);
  if (!next) throw new TimelineError('a transition needs an adjacent clip after this one');
  if (transition.duration < LIMITS.minTransition - EPS || transition.duration > LIMITS.maxTransition + EPS) {
    throw new TimelineError(`transition duration must be ${LIMITS.minTransition}–${LIMITS.maxTransition}s`);
  }
  const max = Math.min(clipDuration(clip), clipDuration(next));
  clip.transitionOut = { type: transition.type, duration: Math.min(transition.duration, max) };
}

/** Transition window for a clip's transitionOut, or null when it has none / no adjacent clip. */
export function transitionWindow(p: Project, track: Track, clip: Clip): TransitionWindow | null {
  if (clip.kind !== 'video' || !clip.transitionOut) return null;
  const next = nextAdjacent(p, track, clip);
  if (!next || next.kind !== 'video') return null;
  const ma = findMedia(p, clip.mediaId);
  const mb = findMedia(p, next.mediaId);
  const tail = ma.kind === 'image' ? Number.POSITIVE_INFINITY : Math.max(0, (ma.duration - clip.out) / clip.speed);
  const head = mb.kind === 'image' ? Number.POSITIVE_INFINITY : Math.max(0, next.in / next.speed);
  return transitionWindowFor(clip.transitionOut.duration, clipEnd(clip), tail, head);
}

function clampTransition(p: Project, track: Track, clip: Clip): void {
  if (clip.kind !== 'video' || !clip.transitionOut) return;
  const next = nextAdjacent(p, track, clip);
  if (!next) {
    delete clip.transitionOut;
    return;
  }
  clip.transitionOut.duration = Math.min(clip.transitionOut.duration, clipDuration(clip), clipDuration(next));
  if (clip.transitionOut.duration < LIMITS.minTransition) delete clip.transitionOut;
}

function dropDanglingTransitions(track: Track): void {
  if (track.type !== 'video') return;
  for (const c of track.clips) {
    if (!c.transitionOut) continue;
    const end = clipEnd(c);
    if (!track.clips.some((o) => o.id !== c.id && Math.abs(o.start - end) < 1e-3)) delete c.transitionOut;
  }
}

// ---------- keyframes ----------

export type ParamPath =
  | 'transform.position'
  | 'transform.scale'
  | 'transform.rotation'
  | 'transform.opacity'
  | `effect.${string}.${string}`;

type AnyAnim = Animatable<number> | Animatable<[number, number]>;

function getAnim(clip: Clip, path: ParamPath): { get: () => AnyAnim; set: (a: AnyAnim) => void } {
  if (path.startsWith('transform.')) {
    if (clip.kind === 'audio') throw new TimelineError('audio clips have no transform');
    const key = path.slice('transform.'.length) as 'position' | 'scale' | 'rotation' | 'opacity';
    const tr = clip.transform as Record<string, AnyAnim>;
    return { get: () => tr[key]!, set: (a) => { tr[key] = a; } };
  }
  const [, fxId, param] = path.split('.');
  if (clip.kind !== 'video') throw new TimelineError('only video clips have effects');
  const fx = clip.effects.find((e) => e.id === fxId);
  if (!fx || !param || !(param in fx.params)) throw new TimelineError(`unknown parameter ${path}`);
  return { get: () => fx.params[param]!, set: (a) => { fx.params[param] = a as Animatable<number>; } };
}

/** Set a parameter at clip-relative time t: updates/creates a keyframe if animated, else the static value. */
export function setParam(p: Project, clipId: string, path: ParamPath, value: number | [number, number], t: number): void {
  const { clip } = findClip(p, clipId);
  const ref = getAnim(clip, path);
  const anim = ref.get();
  if ('value' in anim) {
    ref.set({ value: value } as AnyAnim);
    return;
  }
  upsertKeyframe(anim as { keyframes: Keyframe<number | [number, number]>[] }, quantize(p, t), value);
}

/** Add a keyframe at clip-relative time t with the current interpolated value. */
export function addKeyframe(p: Project, clipId: string, path: ParamPath, t: number): void {
  const { clip } = findClip(p, clipId);
  const tq = quantize(p, t);
  if (tq > clipDuration(clip) + EPS) throw new TimelineError('keyframe outside clip');
  const ref = getAnim(clip, path);
  const anim = ref.get() as Animatable<number | [number, number]>;
  const current = sample(anim as Animatable<number>, tq) as number | [number, number];
  if ('value' in anim) {
    ref.set({ keyframes: [{ t: tq, v: current, ease: 'linear' }] } as AnyAnim);
    return;
  }
  upsertKeyframe(anim, tq, current);
}

export function removeKeyframe(p: Project, clipId: string, path: ParamPath, t: number): void {
  const { clip } = findClip(p, clipId);
  const ref = getAnim(clip, path);
  const anim = ref.get();
  if ('value' in anim) return;
  const kfs = anim.keyframes as Keyframe<unknown>[];
  const i = kfs.findIndex((k) => Math.abs(k.t - t) < frameDuration(p) / 2);
  if (i < 0) throw new TimelineError('no keyframe at this time');
  if (kfs.length === 1) {
    ref.set({ value: kfs[0]!.v } as AnyAnim);
    return;
  }
  kfs.splice(i, 1);
}

export function setKeyframeEase(p: Project, clipId: string, path: ParamPath, t: number, ease: Ease): void {
  const { clip } = findClip(p, clipId);
  const anim = getAnim(clip, path).get();
  if ('value' in anim) throw new TimelineError('parameter is not animated');
  const k = (anim.keyframes as Keyframe<unknown>[]).find((x) => Math.abs(x.t - t) < frameDuration(p) / 2);
  if (!k) throw new TimelineError('no keyframe at this time');
  k.ease = ease;
}

function upsertKeyframe<V>(anim: { keyframes: Keyframe<V>[] }, t: number, v: V): void {
  const existing = anim.keyframes.find((k) => Math.abs(k.t - t) < 1e-4);
  if (existing) {
    existing.v = v;
    return;
  }
  anim.keyframes.push({ t, v, ease: 'linear' });
  anim.keyframes.sort((a, b) => a.t - b.t);
}

function forEachAnim(clip: Clip, fn: (get: () => AnyAnim, set: (a: AnyAnim) => void) => void): void {
  if (clip.kind === 'audio') return;
  const tr = clip.transform as Record<string, AnyAnim>;
  for (const k of Object.keys(tr)) fn(() => tr[k]!, (a) => { tr[k] = a; });
  if (clip.kind === 'video') {
    for (const fx of clip.effects) {
      for (const k of Object.keys(fx.params)) fn(() => fx.params[k]!, (a) => { fx.params[k] = a as Animatable<number>; });
    }
  }
}

/** After moving the clip start by +delta, keep keyframes on the same absolute frames. */
function shiftClipKeyframes(clip: Clip, delta: number): void {
  if (Math.abs(delta) < EPS) return;
  forEachAnim(clip, (get, set) => {
    const a = get();
    if ('value' in a) return;
    const kfs = a.keyframes as Keyframe<number | [number, number]>[];
    if (delta < 0) {
      // Clip extended to the left: everything moves later relative to the new start.
      set({ keyframes: kfs.map((k) => ({ ...k, t: k.t - delta })) } as AnyAnim);
      return;
    }
    const shifted = kfs.map((k) => ({ ...k, t: k.t - delta })).filter((k) => k.t > EPS);
    if (kfs[0]!.t < delta + EPS) {
      // Something was cut off: pin the value at the new start so the animation is unchanged.
      const atZero = sample(a as Animatable<number>, delta) as number | [number, number];
      shifted.unshift({ t: 0, v: atZero, ease: easeAt(kfs, delta) });
    }
    set({ keyframes: shifted } as AnyAnim);
  });
}

/** Drop keyframes beyond `duration`, adding one at the cut with the interpolated value. */
function truncateClipKeyframes(clip: Clip, duration: number): void {
  forEachAnim(clip, (get, set) => {
    const a = get();
    if ('value' in a) return;
    const kfs = a.keyframes as Keyframe<number | [number, number]>[];
    if (kfs[kfs.length - 1]!.t <= duration + EPS) return;
    const atCut = sample(a as Animatable<number>, duration) as number | [number, number];
    const kept = kfs.filter((k) => k.t < duration - EPS);
    kept.push({ t: duration, v: atCut, ease: 'linear' });
    set({ keyframes: kept } as AnyAnim);
  });
}

function scaleClipKeyframes(clip: Clip, factor: number): void {
  forEachAnim(clip, (get, set) => {
    const a = get();
    if ('value' in a) return;
    set({ keyframes: (a.keyframes as Keyframe<number>[]).map((k) => ({ ...k, t: k.t * factor })) } as AnyAnim);
  });
}

function easeAt(kfs: Keyframe<unknown>[], t: number): Ease | undefined {
  let e: Ease | undefined;
  for (const k of kfs) if (k.t <= t) e = k.ease;
  return e;
}

// ---------- effects, grading, audio, text ----------

function videoClip(p: Project, clipId: string): VideoClip {
  const { clip } = findClip(p, clipId);
  if (clip.kind !== 'video') throw new TimelineError('not a video clip');
  return clip;
}

export function addEffect(p: Project, clipId: string, type: EffectType): string {
  const c = videoClip(p, clipId);
  if (c.effects.length >= 8) throw new TimelineError('at most 8 effects per clip');
  const fx = newEffect(type);
  c.effects.push(fx);
  return fx.id;
}

export function removeEffect(p: Project, clipId: string, effectId: string): void {
  const c = videoClip(p, clipId);
  c.effects = c.effects.filter((e) => e.id !== effectId);
}

export function setEffectEnabled(p: Project, clipId: string, effectId: string, enabled: boolean): void {
  const fx = videoClip(p, clipId).effects.find((e) => e.id === effectId);
  if (!fx) throw new TimelineError('effect not found');
  fx.enabled = enabled;
}

export function setEffectIntensity(p: Project, clipId: string, effectId: string, intensity: number): void {
  const fx = videoClip(p, clipId).effects.find((e) => e.id === effectId);
  if (!fx) throw new TimelineError('effect not found');
  fx.intensity = Math.min(1, Math.max(0, intensity));
}

export function setGrade(p: Project, clipId: string, patch: Partial<Grade>): void {
  const c = videoClip(p, clipId);
  c.grade = { ...c.grade, ...clone(patch) };
}

export function resetGrade(p: Project, clipId: string): void {
  videoClip(p, clipId).grade = defaultGrade();
}

/** Apply a full grade (e.g. a saved preset) to many clips, or every video clip when clipIds is 'all'. */
export function applyGrade(p: Project, grade: Grade, clipIds: string[] | 'all'): number {
  let n = 0;
  for (const t of p.tracks) {
    if (t.type !== 'video') continue;
    for (const c of t.clips) {
      if (clipIds === 'all' || clipIds.includes(c.id)) {
        c.grade = clone(grade);
        n++;
      }
    }
  }
  return n;
}

export function setVolume(p: Project, clipId: string, volume: number): void {
  const { clip } = findClip(p, clipId);
  if (clip.kind === 'text') throw new TimelineError('text clips have no audio');
  clip.volume = Math.min(2, Math.max(0, volume));
}

export function setFades(p: Project, clipId: string, fadeIn: number, fadeOut: number): void {
  const { clip } = findClip(p, clipId);
  if (clip.kind === 'text') throw new TimelineError('text clips have no audio');
  const d = clipDuration(clip);
  if (fadeIn < 0 || fadeOut < 0 || fadeIn + fadeOut > d + EPS) throw new TimelineError('fades must fit inside the clip');
  clip.fadeIn = fadeIn;
  clip.fadeOut = fadeOut;
}

export function updateText(p: Project, clipId: string, patch: Partial<Pick<TextClip, 'text' | 'style' | 'animIn' | 'animOut'>>): void {
  const { clip } = findClip(p, clipId);
  if (clip.kind !== 'text') throw new TimelineError('not a text clip');
  Object.assign(clip, clone(patch));
}

export function setTrackFlag(p: Project, trackId: string, flag: 'muted' | 'hidden', value: boolean): void {
  const t = findTrack(p, trackId) as Track & { muted?: boolean; hidden?: boolean };
  if (!(flag in t)) throw new TimelineError(`track has no ${flag} flag`);
  t[flag] = value;
}

export function renameProject(p: Project, name: string): void {
  p.name = name.slice(0, 200);
}

/**
 * Change the preview canvas (aspect ratio / background). Clips keep their timeline positions and
 * transforms: the canvas is the frame every track is composited into, so only the output shape
 * changes. Dimensions are kept even (encoders reject odd sizes).
 */
export function setCanvas(p: Project, patch: Partial<Pick<Canvas, 'width' | 'height' | 'fps' | 'background'>>): void {
  const next = { ...p.canvas, ...patch };
  if (!Number.isInteger(next.width) || next.width < 16 || next.width > 4096) throw new TimelineError('invalid canvas width');
  if (!Number.isInteger(next.height) || next.height < 16 || next.height > 4096) throw new TimelineError('invalid canvas height');
  if (next.width % 2 !== 0 || next.height % 2 !== 0) throw new TimelineError('canvas size must be even');
  if (![24, 25, 30, 60].includes(next.fps)) throw new TimelineError('invalid canvas fps');
  if (!/^#[0-9a-fA-F]{8}$/.test(next.background)) throw new TimelineError('invalid canvas background');
  p.canvas = next;
}

// ---------- snapping ----------

/** Snap `t` to the nearest clip edge (or playhead) within `threshold` seconds. */
export function snapTime(p: Project, t: number, threshold: number, opts: { exceptClipId?: string; playhead?: number } = {}): number {
  let best = t;
  let bestDist = threshold;
  const consider = (x: number) => {
    const d = Math.abs(x - t);
    if (d < bestDist) {
      bestDist = d;
      best = x;
    }
  };
  consider(0);
  if (opts.playhead !== undefined) consider(opts.playhead);
  for (const tr of p.tracks) {
    for (const c of tr.clips as Clip[]) {
      if (c.id === opts.exceptClipId) continue;
      consider(c.start);
      consider(clipEnd(c));
    }
  }
  return best;
}
