/* eslint-disable react-hooks/refs -- Gesture Handler builder callbacks only run on gesture events (never during render); they read the latest props/gesture state through refs that are updated in useLayoutEffect. */
import { Canvas, Group, Image as SkImageNode, Line, RoundedRect, Text as SkText, matchFont, Skia, type SkImage } from '@shopify/react-native-skia';
import { clipEnd, snapTime, timeline, type Clip, type Project, type Track } from '@klipr/project-model';
import { VideoEngine } from '@klipr/engine-js';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, View, type LayoutChangeEvent } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { Icon } from '../ui/Icon';
import { colors } from '../ui/theme';

/**
 * Multi-track timeline (TUGAS 3.3) drawn with Skia for 60 fps.
 * The playhead is fixed in the middle; panning scrubs (seek during drag, exact seek at the end).
 * Tap selects a clip; dragging a selected clip moves it (snapping to edges/playhead, across
 * tracks of the same kind); its edge handles trim at frame precision. Pinch zooms.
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
  playhead: number;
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

/** Thumbnail strips per media id (generated natively in the background, WARN-09). */
function useThumbnails(project: Project): Record<string, SkImage[]> {
  const [thumbs, setThumbs] = useState<Record<string, SkImage[]>>({});
  const requested = useRef(new Set<string>());
  useEffect(() => {
    for (const m of project.media) {
      if (requested.current.has(m.id) || m.kind === 'audio') continue;
      requested.current.add(m.id);
      void (async () => {
        try {
          const uris = m.kind === 'image' ? [m.localUri] : await VideoEngine.generateThumbnails(m.proxyUri ?? m.localUri, Math.min(30, Math.max(2, Math.ceil(m.duration / 2))), 96);
          const imgs: SkImage[] = [];
          for (const u of uris) {
            const data = await Skia.Data.fromURI(u);
            const img = Skia.Image.MakeImageFromEncoded(data);
            if (img) imgs.push(img);
          }
          setThumbs((t) => ({ ...t, [m.id]: imgs }));
        } catch {
          /* thumbnails are cosmetic */
        }
      })();
    }
  }, [project.media]);
  return thumbs;
}

export function Timeline(props: Props) {
  const { project, playhead, selectedId } = props;
  const [width, setWidth] = useState(1);
  const [pps, setPps] = useState(60); // pixels per second
  const thumbs = useThumbnails(project);
  const layout = useMemo(() => lanes(project), [project]);
  const height = timelineHeight(project);
  const center = width / 2;
  const toX = (t: number) => center + (t - playhead) * pps;
  const toT = (x: number) => playhead + (x - center) / pps;

  // Gesture state lives in refs so callbacks always see current values.
  const g = useRef({ mode: 'none' as 'none' | 'scrub' | 'move' | 'trimL' | 'trimR', startPlayhead: 0, clipId: '', startValue: 0, startPps: 60, laneIdx: -1 });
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

  const snap = (t: number, except: string) => snapTime(latest.current.project, t, SNAP_PX / pps, { exceptClipId: except, playhead: latest.current.playhead });

  const pan = Gesture.Pan()
    .runOnJS(true)
    .minDistance(4)
    .onBegin((e) => {
      const s = g.current;
      s.startPlayhead = latest.current.playhead;
      s.mode = 'scrub';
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
      if (s.mode === 'scrub') latest.current.onSeek(latest.current.playhead, true);
      else if (s.mode !== 'none') latest.current.onEditEnd();
      s.mode = 'none';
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
  const totalW = Math.max(width, toX(Math.max(1, timelineEnd(project)) + 5));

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
            <Group key={l.track.id}>
              <RoundedRect x={0} y={l.y} width={totalW} height={l.h} r={6} color={colors.surface} />
              {(l.track.clips as Clip[]).map((c) => {
                const x0 = toX(c.start);
                const x1 = toX(clipEnd(c));
                if (x1 < 0 || x0 > width) return null;
                const selected = c.id === selectedId;
                const fill = l.track.type === 'video' ? colors.trackVideo : l.track.type === 'audio' ? colors.trackAudio : colors.trackText;
                const strip = c.kind === 'video' ? thumbs[c.mediaId] : undefined;
                const tileW = (l.h - 4) * (16 / 9);
                return (
                  <Group key={c.id} clip={{ x: x0, y: l.y, width: Math.max(1, x1 - x0), height: l.h }}>
                    <RoundedRect x={x0} y={l.y} width={Math.max(2, x1 - x0)} height={l.h} r={6} color={fill} />
                    {strip && strip.length > 0 && c.kind === 'video'
                      ? Array.from({ length: Math.ceil((x1 - x0) / tileW) }, (_, i) => {
                          const tx = x0 + i * tileW;
                          if (tx > width || tx + tileW < 0) return null;
                          const srcT = c.in + ((tx - x0) / pps) * c.speed;
                          const m = project.media.find((mm) => mm.id === c.mediaId);
                          const idx = m && m.duration > 0 ? Math.min(strip.length - 1, Math.floor((srcT / m.duration) * strip.length)) : 0;
                          return <SkImageNode key={i} image={strip[idx]!} x={tx} y={l.y + 2} width={tileW} height={l.h - 4} fit="cover" opacity={0.85} />;
                        })
                      : null}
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
