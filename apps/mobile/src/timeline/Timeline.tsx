/* eslint-disable react-hooks/refs -- Gesture Handler builder callbacks only run on gesture events (never during render); they read the latest props/gesture state through refs that are updated in useLayoutEffect. */
import { Canvas, Group, Image as SkImageNode, Line, RoundedRect, Text as SkText, matchFont, Skia, type SkImage } from '@shopify/react-native-skia';
import { clipEnd, snapTime, timeline, type Clip, type Project, type Track } from '@klipr/project-model';
import { VideoEngine } from '@klipr/engine-js';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform, Pressable, View, type LayoutChangeEvent } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useDerivedValue, useFrameCallback, useSharedValue } from 'react-native-reanimated';
import { useEditor } from '../lib/engine';
import { Icon } from '../ui/Icon';
import { colors } from '../ui/theme';

/**
 * Multi-track timeline (TUGAS 3.3) drawn with Skia for 60 fps.
 * The playhead is fixed in the middle; panning scrubs (seek during drag, exact seek at the end).
 * Tap selects a clip; dragging a selected clip moves it (snapping to edges/playhead, across
 * tracks of the same kind); its edge handles trim at frame precision. Pinch zooms.
 *
 * Performance: clips are laid out in timeline space and the whole layer is shifted by a
 * Reanimated shared value on the UI thread, so playback and scrubbing never re-render React.
 * While playing, the playhead is extrapolated per frame between the engine's 100 ms time
 * updates. Only clips/thumbnails within a window of three screen widths around the playhead are
 * drawn; React re-renders when the playhead crosses into the next window, on edits, or on zoom.
 */
const ROW = { video: 42, text: 28, audio: 32 } as const;
const GAP = 4;
/** Width of the track-header column (type icon; tap to add to that track). */
const GUTTER = 44;
const TRACK_COLOR = { video: colors.trackVideo, audio: colors.trackAudio, text: colors.trackText } as const;
const HANDLE = 18;
const SNAP_PX = 10;
const MIN_PPS = 8;
const MAX_PPS = 600;

type Props = {
  project: Project;
  selectedId: string | null;
  onSeek: (t: number, exact: boolean) => void;
  onSelect: (clipId: string | null) => void;
  /** Runs a timeline edit as part of a continuous gesture (coalesced into one undo step). */
  onEdit: (label: string, coalesceKey: string, fn: (d: Project) => void) => void;
  onEditEnd: () => void;
  /** Tap on a track header: add media/text to that track. */
  onAddToTrack: (track: Track) => void;
  /** Accessibility label per track type for the header buttons. */
  addLabels: Record<Track['type'], string>;
};

/** Height the timeline will take for this project (used by the editor layout). */
export function timelineHeight(project: Project): number {
  const l = lanes(project);
  const last = l[l.length - 1];
  return (last?.y ?? 0) + (last?.h ?? 0) + 8;
}

type Lane = { track: Track; y: number; h: number };

function lanes(project: Project): Lane[] {
  // Top to bottom: text, video v3..v1, audio a1..a2.
  const order = [
    ...project.tracks.filter((t) => t.type === 'text'),
    ...project.tracks.filter((t) => t.type === 'video').reverse(),
    ...project.tracks.filter((t) => t.type === 'audio'),
  ];
  let y = 8;
  return order.map((track) => {
    const h = ROW[track.type];
    const lane = { track, y, h };
    y += h + GAP;
    return lane;
  });
}

const font = matchFont({ fontFamily: Platform.select({ ios: 'Helvetica', default: 'sans-serif' }), fontSize: 11, fontWeight: '600' });

/**
 * Thumbnail strips per media id (generated natively in the background, WARN-09; the native side
 * decodes them at strip size and keeps a bounded disk cache). The decoded images hold native
 * memory the JS garbage collector does not see, so they are released when the editor closes.
 */
function useThumbnails(project: Project): Record<string, SkImage[]> {
  const [thumbs, setThumbs] = useState<Record<string, SkImage[]>>({});
  const requested = useRef(new Set<string>());
  const created = useRef<SkImage[]>([]);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const owned = created.current;
    return () => {
      alive.current = false;
      // Deferred so the canvas that drew them is gone before the pixels are freed.
      setTimeout(() => {
        for (const img of owned.splice(0)) img.dispose();
      }, 2000);
    };
  }, []);
  useEffect(() => {
    for (const m of project.media) {
      if (requested.current.has(m.id) || m.kind === 'audio') continue;
      requested.current.add(m.id);
      void (async () => {
        try {
          const uris = m.kind === 'image' ? [m.localUri] : await VideoEngine.generateThumbnails(m.proxyUri ?? m.localUri, Math.min(30, Math.max(2, Math.ceil(m.duration / 2))), 96);
          const imgs: SkImage[] = [];
          for (const u of uris) {
            if (!alive.current) break;
            const data = await Skia.Data.fromURI(u);
            const img = Skia.Image.MakeImageFromEncoded(data);
            if (img) imgs.push(img);
          }
          if (!alive.current) {
            for (const img of imgs) img.dispose();
            return;
          }
          created.current.push(...imgs);
          setThumbs((t) => ({ ...t, [m.id]: imgs }));
        } catch {
          /* thumbnails are cosmetic */
        }
      })();
    }
  }, [project.media]);
  return thumbs;
}

/**
 * The playhead as a UI-thread value. Follows the editor store; while playing it advances every
 * frame from the last engine time update (never stepping back by a few ms when a late update
 * arrives; real jumps such as seeks apply at once).
 */
function usePlayheadValue(duration: number) {
  const initial = useEditor.getState().playhead;
  const ph = useSharedValue(initial);
  const base = useSharedValue(initial);
  const baseSeq = useSharedValue(0);
  const seenSeq = useSharedValue(-1);
  const seenAt = useSharedValue(0);
  const end = useSharedValue(duration);
  const seq = useRef(0);

  useEffect(() => {
    end.value = duration;
  }, [duration, end]);

  const frame = useFrameCallback((f) => {
    'worklet';
    if (seenSeq.value !== baseSeq.value) {
      seenSeq.value = baseSeq.value;
      seenAt.value = f.timestamp;
    }
    const target = Math.min(end.value, base.value + (f.timestamp - seenAt.value) / 1000);
    const cur = ph.value;
    if (target >= cur || cur - target > 0.25) ph.value = target;
  }, false);

  useEffect(() => {
    frame.setActive(useEditor.getState().playing);
    const unsub = useEditor.subscribe((s, prev) => {
      if (s.playhead !== prev.playhead) {
        seq.current += 1;
        base.value = s.playhead;
        baseSeq.value = seq.current;
        if (!s.playing) ph.value = s.playhead;
      }
      if (s.playing !== prev.playing) {
        frame.setActive(s.playing);
        if (!s.playing) ph.value = s.playhead;
      }
    });
    return () => {
      unsub();
      frame.setActive(false);
    };
  }, [base, baseSeq, frame, ph]);

  return ph;
}

/** Current playhead for gesture math (the store follows the engine and every seek). */
const playheadNow = () => useEditor.getState().playhead;

export function Timeline(props: Props) {
  const { project, selectedId } = props;
  const [width, setWidth] = useState(1);
  const [pps, setPps] = useState(60); // pixels per second
  const thumbs = useThumbnails(project);
  const layout = useMemo(() => lanes(project), [project]);
  const mediaById = useMemo(() => new Map(project.media.map((m) => [m.id, m])), [project.media]);
  const end = useMemo(() => timelineEnd(project), [project]);
  const height = timelineHeight(project);
  const center = width / 2;
  // Screen <-> time for gestures (screen x is relative to the canvas).
  const toX = (t: number) => center + (t - playheadNow()) * pps;
  const toT = (x: number) => playheadNow() + (x - center) / pps;

  const ph = usePlayheadValue(end);
  const shift = useDerivedValue(() => [{ translateX: center - ph.value * pps }], [center, pps]);
  // Drawn window in timeline-space pixels: the screen around the playhead plus one screen of
  // margin on each side. Changes only when the playhead crosses into the next screen width.
  const span = Math.max(1, width);
  const page = useEditor((s) => Math.floor((s.playhead * pps) / span));
  const winX0 = (page - 1) * span;
  const winX1 = (page + 2) * span;

  // Gesture state lives in refs so callbacks always see current values.
  const g = useRef({ mode: 'none' as 'none' | 'scrub' | 'move' | 'trimL' | 'trimR', active: false, startPlayhead: 0, clipId: '', startValue: 0, startPps: 60, laneIdx: -1 });
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  const hit = (x: number, y: number): { lane: Lane; clip: Clip | null; idx: number } | null => {
    const idx = layout.findIndex((l) => y >= l.y && y <= l.y + l.h);
    if (idx < 0) return null;
    const lane = layout[idx]!;
    const t = toT(x);
    const clip = (lane.track.clips as Clip[]).find((c) => t >= c.start && t <= clipEnd(c)) ?? null;
    return { lane, clip, idx };
  };

  const snap = (t: number, except: string) => snapTime(latest.current.project, t, SNAP_PX / pps, { exceptClipId: except, playhead: playheadNow() });

  const pan = Gesture.Pan()
    .runOnJS(true)
    .minDistance(4)
    .onBegin((e) => {
      const s = g.current;
      s.startPlayhead = playheadNow();
      s.mode = 'scrub';
      s.active = false;
      const h = hit(e.x, e.y);
      const sel = latest.current.selectedId;
      if (h?.clip && h.clip.id === sel) {
        const x0 = toX(h.clip.start);
        const x1 = toX(clipEnd(h.clip));
        s.clipId = h.clip.id;
        s.laneIdx = h.idx;
        if (e.x <= x0 + HANDLE) {
          s.mode = 'trimL';
          s.startValue = h.clip.start;
        } else if (e.x >= x1 - HANDLE) {
          s.mode = 'trimR';
          s.startValue = clipEnd(h.clip);
        } else {
          s.mode = 'move';
          s.startValue = h.clip.start;
        }
      }
    })
    .onStart(() => {
      g.current.active = true;
    })
    .onUpdate((e) => {
      const s = g.current;
      const dt = e.translationX / pps;
      if (s.mode === 'scrub') {
        latest.current.onSeek(Math.max(0, s.startPlayhead - dt), false);
      } else if (s.mode === 'trimL') {
        latest.current.onEdit('trim', `trim:${s.clipId}`, (d) => timeline.trimStart(d, s.clipId, snap(s.startValue + dt, s.clipId)));
      } else if (s.mode === 'trimR') {
        latest.current.onEdit('trim', `trim:${s.clipId}`, (d) => timeline.trimEnd(d, s.clipId, snap(s.startValue + dt, s.clipId)));
      } else if (s.mode === 'move') {
        const h = hit(e.x, e.y);
        const src = layout[s.laneIdx]!.track;
        const target = h && h.lane.track.type === src.type ? h.lane.track : src;
        latest.current.onEdit('move', `move:${s.clipId}`, (d) => timeline.moveClip(d, s.clipId, target.id, Math.max(0, snap(s.startValue + dt, s.clipId))));
      }
    })
    .onFinalize(() => {
      const s = g.current;
      // Exact seek only after a real scrub: a tap (pan never activated) must not seek.
      if (s.mode === 'scrub') {
        if (s.active) latest.current.onSeek(playheadNow(), true);
      } else if (s.mode !== 'none') {
        latest.current.onEditEnd();
      }
      s.mode = 'none';
      s.active = false;
    });

  const pinch = Gesture.Pinch()
    .runOnJS(true)
    .onBegin(() => {
      g.current.startPps = pps;
    })
    .onUpdate((e) => setPps(Math.min(MAX_PPS, Math.max(MIN_PPS, g.current.startPps * e.scale))));

  const tap = Gesture.Tap()
    .runOnJS(true)
    .onEnd((e) => {
      const h = hit(e.x, e.y);
      latest.current.onSelect(h?.clip?.id ?? null);
    });

  const gesture = Gesture.Simultaneous(pinch, Gesture.Exclusive(pan, tap));

  return (
    <View style={{ height, flexDirection: 'row', backgroundColor: colors.bg }}>
      <View style={{ width: GUTTER, height }}>
        {layout.map((l) => (
          <Pressable
            key={l.track.id}
            onPress={() => props.onAddToTrack(l.track)}
            accessibilityRole="button"
            accessibilityLabel={props.addLabels[l.track.type]}
            testID={`track-${l.track.id}`}
            style={({ pressed }) => ({
              position: 'absolute', top: l.y, left: 4, width: GUTTER - 8, height: l.h, borderRadius: 6,
              alignItems: 'center', justifyContent: 'center', backgroundColor: pressed ? colors.border : colors.surface2,
            })}
          >
            <Icon name={l.track.type} size={l.h >= 36 ? 18 : 15} color={TRACK_COLOR[l.track.type]} />
            <View style={{ position: 'absolute', right: 1, bottom: 1 }}>
              <Icon name="plus" size={10} color={colors.textDim} />
            </View>
          </Pressable>
        ))}
      </View>
      <View style={{ flex: 1, height }} onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)} accessibilityLabel="timeline" testID="timeline">
      <GestureDetector gesture={gesture}>
        <Canvas style={{ width, height }}>
          {layout.map((l) => (
            <RoundedRect key={l.track.id} x={0} y={l.y} width={width + 8} height={l.h} r={6} color={colors.surface} />
          ))}
          <Group transform={shift}>
            {layout.map((l) => (
              <Group key={l.track.id}>
                {(l.track.clips as Clip[]).map((c) => {
                  // Timeline-space x (the group transform puts the playhead at the centre).
                  const x0 = c.start * pps;
                  const x1 = clipEnd(c) * pps;
                  if (x1 < winX0 || x0 > winX1) return null;
                  const selected = c.id === selectedId;
                  const fill = TRACK_COLOR[l.track.type];
                  const strip = c.kind === 'video' ? thumbs[c.mediaId] : undefined;
                  const tileW = (l.h - 4) * (16 / 9);
                  const tiles: ReactNode[] = [];
                  if (strip && strip.length > 0 && c.kind === 'video') {
                    const m = mediaById.get(c.mediaId);
                    const first = Math.max(0, Math.floor((winX0 - x0) / tileW));
                    const last = Math.min(Math.ceil((x1 - x0) / tileW) - 1, Math.floor((winX1 - x0) / tileW));
                    for (let i = first; i <= last; i++) {
                      const tx = x0 + i * tileW;
                      const srcT = c.in + ((tx - x0) / pps) * c.speed;
                      const idx = m && m.duration > 0 ? Math.min(strip.length - 1, Math.floor((srcT / m.duration) * strip.length)) : 0;
                      tiles.push(<SkImageNode key={i} image={strip[Math.max(0, idx)]!} x={tx} y={l.y + 2} width={tileW} height={l.h - 4} fit="cover" opacity={0.85} />);
                    }
                  }
                  return (
                    <Group key={c.id} clip={{ x: x0, y: l.y, width: Math.max(1, x1 - x0), height: l.h }}>
                      <RoundedRect x={x0} y={l.y} width={Math.max(2, x1 - x0)} height={l.h} r={6} color={fill} />
                      {tiles}
                      <SkText x={x0 + 6} y={l.y + 14} text={label(c)} font={font} color={colors.text} />
                      {c.kind === 'video' && c.transitionOut ? <RoundedRect x={x1 - 8} y={l.y + l.h / 2 - 8} width={16} height={16} r={3} color={colors.accent} /> : null}
                      {selected ? (
                        <Group>
                          <RoundedRect x={x0} y={l.y} width={Math.max(2, x1 - x0)} height={l.h} r={6} color={colors.accent} style="stroke" strokeWidth={3} />
                          <RoundedRect x={x0} y={l.y} width={HANDLE * 0.6} height={l.h} r={4} color={colors.accent} />
                          <RoundedRect x={x1 - HANDLE * 0.6} y={l.y} width={HANDLE * 0.6} height={l.h} r={4} color={colors.accent} />
                        </Group>
                      ) : null}
                    </Group>
                  );
                })}
              </Group>
            ))}
          </Group>
          <Line p1={{ x: center, y: 0 }} p2={{ x: center, y: height }} color={colors.playhead} strokeWidth={2} />
        </Canvas>
      </GestureDetector>
      </View>
    </View>
  );
}

function timelineEnd(p: Project): number {
  let end = 0;
  for (const t of p.tracks) for (const c of t.clips as Clip[]) end = Math.max(end, clipEnd(c));
  return end;
}

function label(c: Clip): string {
  if (c.kind === 'text') return c.text.slice(0, 24) || 'T';
  const speed = c.speed !== 1 ? ` ${c.speed}×` : '';
  const d = clipEnd(c) - c.start;
  // Plain text only: the Skia system font has no music/box glyphs (the track header shows the type).
  return `${d.toFixed(1)}s${speed}`;
}
