import { produce } from 'immer';
import * as tl from '../src/timeline';
import { ProjectSchema, clipEnd, type Project, type VideoClip } from '../src/schema';
import { project } from './helpers';

/** Run a command like the store does (on an Immer draft) and validate the result. */
function run<R>(p: Project, fn: (d: Project) => R): { p: Project; r: R } {
  let r!: R;
  const next = produce(p, (d) => {
    r = fn(d as Project);
  });
  const parsed = ProjectSchema.safeParse(next);
  if (!parsed.success) throw new Error('invalid project after command: ' + JSON.stringify(parsed.error.issues));
  return { p: next, r };
}

function vclip(p: Project, id: string): VideoClip {
  const c = tl.findClip(p, id).clip;
  if (c.kind !== 'video') throw new Error('not video');
  return c;
}

describe('insert', () => {
  it('appends clips back to back on a video track', () => {
    const { p, r: ids } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a', 'med_b', 'med_img'], 0));
    const [a, b, img] = ids.map((id) => vclip(p, id));
    expect(a!.start).toBe(0);
    expect(b!.start).toBe(10);
    expect(img!.start).toBe(15);
    expect(clipEnd(img!)).toBe(18); // images default to 3s
  });
  it('rejects overlap and wrong track types', () => {
    const { p } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a'], 0));
    expect(() => run(p, (d) => tl.insertVideoClips(d, 'trk_v1', ['med_b'], 5))).toThrow(tl.TimelineError);
    expect(() => run(p, (d) => tl.insertVideoClips(d, 'trk_a1', ['med_b'], 0))).toThrow('not a video track');
    expect(() => run(p, (d) => tl.insertVideoClips(d, 'trk_v1', ['med_song'], 20))).toThrow('audio track');
  });
  it('limits imports to 50 items', () => {
    const items = Array.from({ length: 51 }, (_, i) => ({ ...project().media[0]!, id: `med_${i}` }));
    expect(() => run(project(), (d) => tl.addMedia(d, items))).toThrow('at most 50');
  });
  it('inserts audio and text', () => {
    const { p, r } = run(project(), (d) => [tl.insertAudioClip(d, 'trk_a1', 'med_song', 0, 'music'), tl.insertTextClip(d, 'trk_t1', 1, 'Hi')]);
    expect(tl.findClip(p, r[0]!).clip.kind).toBe('audio');
    expect(tl.findClip(p, r[1]!).clip.kind).toBe('text');
  });
});

describe('trim (per-frame precision)', () => {
  const base = () => run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a', 'med_b'], 0));

  it('snaps trims to the frame grid', () => {
    const { p: p0, r: [a] } = base();
    const { p } = run(p0, (d) => tl.trimEnd(d, a!, 4.01));
    expect(vclip(p, a!).out).toBeCloseTo(4, 9);
    const { p: p2 } = run(p, (d) => tl.trimStart(d, a!, 1 + 1 / 30 + 0.004));
    const c = vclip(p2, a!);
    expect(c.start * 30).toBeCloseTo(31, 9);
    expect(c.in * 30).toBeCloseTo(31, 9);
  });
  it('cannot extend past the source or into a neighbour', () => {
    const { p: p0, r: [a, b] } = base();
    // a already uses its full source, so extending clamps at 10s instead of overlapping.
    expect(clipEnd(vclip(run(p0, (d) => tl.trimEnd(d, a!, 11)).p, a!))).toBeCloseTo(10, 9);
    // Shorten a, move b closer, then extending a runs into b.
    const { p: q } = run(p0, (d) => { tl.trimEnd(d, a!, 6); tl.moveClip(d, b!, 'trk_v1', 7); });
    expect(() => run(q, (d) => tl.trimEnd(d, a!, 9))).toThrow('overlap');
    // b's end clamps to the media duration.
    const { p } = run(p0, (d) => tl.trimEnd(d, b!, 100));
    expect(vclip(p, b!).out).toBeCloseTo(5, 9);
    // Start cannot go before source frame 0.
    const { p: p2 } = run(p0, (d) => tl.trimStart(d, b!, 12));
    const { p: p3 } = run(p2, (d) => tl.trimStart(d, b!, 10.5));
    expect(vclip(p3, b!).in).toBeCloseTo(0.5, 9);
  });
  it('refuses clips shorter than one frame', () => {
    const { p, r: [a] } = base();
    expect(() => run(p, (d) => tl.trimEnd(d, a!, 0))).toThrow('one frame');
  });
});

describe('split', () => {
  it('splits at the playhead preserving source continuity', () => {
    const { p: p0, r: [a] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a'], 0));
    const { p, r: right } = run(p0, (d) => tl.splitClip(d, a!, 4));
    const L = vclip(p, a!);
    const R = vclip(p, right);
    expect(L.out).toBeCloseTo(4, 9);
    expect(R.in).toBeCloseTo(4, 9);
    expect(R.start).toBeCloseTo(4, 9);
    expect(clipEnd(R)).toBeCloseTo(10, 9);
  });
  it('splits keyframes so the animation is unchanged', () => {
    const { p: p0, r: [a] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a'], 0));
    const { p: p1 } = run(p0, (d) => {
      const c = vclip(d, a!);
      c.transform.scale = { keyframes: [{ t: 0, v: 1 }, { t: 8, v: 2 }] };
    });
    const { p, r: right } = run(p1, (d) => tl.splitClip(d, a!, 4));
    expect(vclip(p, a!).transform.scale).toEqual({ keyframes: [{ t: 0, v: 1 }, { t: 4, v: 1.5, ease: 'linear' }] });
    const rk = vclip(p, right).transform.scale;
    expect('keyframes' in rk && rk.keyframes.map((k) => [k.t, k.v])).toEqual([[0, 1.5], [4, 2]]);
  });
  it('rejects split at the edges', () => {
    const { p, r: [a] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a'], 0));
    expect(() => run(p, (d) => tl.splitClip(d, a!, 0))).toThrow();
    expect(() => run(p, (d) => tl.splitClip(d, a!, 10))).toThrow();
  });
});

describe('move, duplicate, speed', () => {
  it('moves across tracks of the same type and snaps', () => {
    const { p: p0, r: [a, b] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a', 'med_b'], 0));
    const { p } = run(p0, (d) => tl.moveClip(d, b!, 'trk_v2', 2.016));
    expect(tl.findClip(p, b!).track.id).toBe('trk_v2');
    expect(tl.findClip(p, b!).clip.start).toBeCloseTo(2, 9); // 2.016s = 60.48 frames -> frame 60
    expect(() => run(p, (d) => tl.moveClip(d, a!, 'trk_a1', 0))).toThrow('cannot go on');
    expect(tl.snapTime(p, 9.95, 0.1)).toBe(10);
    expect(tl.snapTime(p, 7.5, 0.1, { playhead: 7.55 })).toBe(7.55);
  });
  it('duplicates after the clip or at the end', () => {
    const { p: p0, r: [a] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a', 'med_b'], 0));
    const { p, r: dup } = run(p0, (d) => tl.duplicateClip(d, a!));
    expect(tl.findClip(p, dup).clip.start).toBe(15);
  });
  it('changes duration with speed and validates range', () => {
    const { p: p0, r: [b] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_b'], 0));
    const { p } = run(p0, (d) => tl.setSpeed(d, b!, 2));
    expect(clipEnd(tl.findClip(p, b!).clip)).toBeCloseTo(2.5, 9);
    expect(() => run(p, (d) => tl.setSpeed(d, b!, 5))).toThrow('speed');
    expect(() => run(p, (d) => tl.setSpeed(d, b!, 0.1))).toThrow('speed');
  });
});

describe('transitions', () => {
  it('needs an adjacent clip and clamps duration', () => {
    const { p: p0, r: [a, b] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a', 'med_b'], 0));
    const { p } = run(p0, (d) => tl.setTransition(d, a!, { type: 'crossfade', duration: 2 }));
    expect(vclip(p, a!).transitionOut).toEqual({ type: 'crossfade', duration: 2 });
    expect(() => run(p, (d) => tl.setTransition(d, b!, { type: 'crossfade', duration: 0.5 }))).toThrow('adjacent');
    expect(() => run(p, (d) => tl.setTransition(d, a!, { type: 'crossfade', duration: 0.1 }))).toThrow('0.2');
    // Removing the next clip drops the transition.
    const { p: p2 } = run(p, (d) => tl.removeClip(d, b!));
    expect(vclip(p2, a!).transitionOut).toBeUndefined();
  });
});

describe('transition window (handles)', () => {
  it('centers on the cut when both clips have handles, shifts or shortens otherwise', () => {
    const { p: p0, r: [a] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a', 'med_b'], 0));
    // a uses all 10s of med_a (no tail handle); b starts at source 0 (no head handle) -> hard cut.
    const { p } = run(p0, (d) => tl.setTransition(d, a!, { type: 'crossfade', duration: 1 }));
    const track = tl.findClip(p, a!).track;
    expect(tl.transitionWindow(p, track, tl.findClip(p, a!).clip)).toEqual({ cut: 10, before: 0, after: 0 });
    // Give a a 2s tail handle: window moves entirely after the cut.
    const { p: p2 } = run(p, (d) => tl.trimEnd(d, a!, 8));
    const { p: p3 } = run(p2, (d) => {
      const b = d.tracks[0]!.clips[1]!;
      tl.moveClip(d, b.id, 'trk_v1', 8);
      tl.setTransition(d, a!, { type: 'crossfade', duration: 1 });
    });
    const w = tl.transitionWindow(p3, p3.tracks[0]!, tl.findClip(p3, a!).clip)!;
    expect([w.cut, w.before, w.after]).toEqual([8, 0, 1]);
  });
});

describe('keyframes', () => {
  it('adds, edits, eases and removes keyframes', () => {
    const { p: p0, r: [a] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a'], 0));
    let { p } = run(p0, (d) => tl.addKeyframe(d, a!, 'transform.opacity', 0));
    ({ p } = run(p, (d) => tl.setParam(d, a!, 'transform.opacity', 0, 2)));
    ({ p } = run(p, (d) => tl.setKeyframeEase(d, a!, 'transform.opacity', 0, 'easeOut')));
    expect(vclip(p, a!).transform.opacity).toEqual({ keyframes: [{ t: 0, v: 1, ease: 'easeOut' }, { t: 2, v: 0, ease: 'linear' }] });
    ({ p } = run(p, (d) => tl.removeKeyframe(d, a!, 'transform.opacity', 2)));
    ({ p } = run(p, (d) => tl.removeKeyframe(d, a!, 'transform.opacity', 0)));
    expect(vclip(p, a!).transform.opacity).toEqual({ value: 1 });
  });
  it('animates effect parameters', () => {
    const { p: p0, r: [a] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a'], 0));
    const { p: p1, r: fx } = run(p0, (d) => tl.addEffect(d, a!, 'vignette'));
    const { p } = run(p1, (d) => tl.addKeyframe(d, a!, `effect.${fx}.amount`, 1));
    expect('keyframes' in vclip(p, a!).effects[0]!.params.amount!).toBe(true);
    expect(() => run(p, (d) => tl.addKeyframe(d, a!, 'effect.nope.amount', 1))).toThrow('unknown parameter');
  });
});

describe('effects, grading, audio, text', () => {
  it('stacks, toggles and sets intensity', () => {
    const { p: p0, r: [a] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a'], 0));
    const { p, r: fx } = run(p0, (d) => [tl.addEffect(d, a!, 'blur'), tl.addEffect(d, a!, 'grain')]);
    const { p: p2 } = run(p, (d) => {
      tl.setEffectEnabled(d, a!, fx[0]!, false);
      tl.setEffectIntensity(d, a!, fx[1]!, 1.7);
    });
    const c = vclip(p2, a!);
    expect(c.effects.map((e) => [e.type, e.enabled, e.intensity])).toEqual([['blur', false, 1], ['grain', true, 1]]);
  });
  it('stores grade per clip and applies presets to all', () => {
    const { p: p0, r: [a, b] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_a', 'med_b'], 0));
    const { p } = run(p0, (d) => tl.setGrade(d, a!, { exposure: 0.2, lut: { assetId: 'lut_x', intensity: 0.7 } }));
    expect(vclip(p, a!).grade.exposure).toBe(0.2);
    expect(vclip(p, b!).grade.exposure).toBe(0);
    const { p: p2, r: n } = run(p, (d) => tl.applyGrade(d, vclip(p, a!).grade, 'all'));
    expect(n).toBe(2);
    expect(vclip(p2, b!).grade.lut?.assetId).toBe('lut_x');
  });
  it('validates fades and volume', () => {
    const { p: p0, r: [b] } = run(project(), (d) => tl.insertVideoClips(d, 'trk_v1', ['med_b'], 0));
    const { p } = run(p0, (d) => { tl.setVolume(d, b!, 3); tl.setFades(d, b!, 1, 1); });
    expect(vclip(p, b!).volume).toBe(2);
    expect(() => run(p, (d) => tl.setFades(d, b!, 3, 3))).toThrow('fades');
  });
  it('updates text', () => {
    const { p: p0, r: t } = run(project(), (d) => tl.insertTextClip(d, 'trk_t1', 0, 'Hi'));
    const { p } = run(p0, (d) => tl.updateText(d, t, { text: 'Hello', animIn: { type: 'slideUp', duration: 0.5 } }));
    const c = tl.findClip(p, t).clip;
    expect(c.kind === 'text' && c.text).toBe('Hello');
  });
});
