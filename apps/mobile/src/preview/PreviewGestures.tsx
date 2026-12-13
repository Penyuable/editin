/* eslint-disable react-hooks/refs -- Gesture Handler builder callbacks only run on gesture events (never during render); they read the latest clip/canvas state through refs. */
import { clipDuration, findClip, sample, timeline, type Canvas, type VideoClip } from '@klipr/project-model';
import { useCallback, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { flushPreview, useEditor } from '../lib/engine';
import { colors, font, space } from '../ui/theme';

const MIN_SCALE = 0.1;
const MAX_SCALE = 4;
const MAX_OFFSET = 2;

type GestureState = {
  /** Transform of the clip when the gesture started. */
  startScale: number;
  startPos: [number, number];
  /** Pinch factor relative to the start, and one-finger drag in canvas units. */
  pinch: number;
  pan: [number, number];
  /** Pinch point in canvas units (0,0 = canvas center), or null for a one-finger drag. */
  focus: { x: number; y: number } | null;
  /** Latest applied values. */
  scale: number;
  pos: [number, number];
  begun: boolean;
};

const initial = (): GestureState => ({
  startScale: 1,
  startPos: [0, 0],
  pinch: 1,
  pan: [0, 0],
  focus: null,
  scale: 1,
  pos: [0, 0],
  begun: false,
});

/**
 * CapCut-style direct manipulation over the preview: drag moves the selected clip, pinch scales
 * it around the pinch point, double-tap resets it. Values are written through the normal timeline
 * commands (one undo step per gesture), so export and the Edit panel stay in sync.
 */
export function PreviewGestures({ clipId, canvas }: { clipId: string; canvas: Canvas }) {
  const box = useRef({ w: 1, h: 1 });
  const canvasRef = useRef(canvas);
  canvasRef.current = canvas;
  const state = useRef<GestureState>(initial());
  const [scale, setScale] = useState(1);
  const [active, setActive] = useState(false);
  const touches = useRef(0);
  const lastEmit = useRef(0);
  const lastFlush = useRef(0);

  /** The live clip (the React prop can lag one frame behind during a gesture). */
  const clipNow = useCallback((): VideoClip | null => {
    const doc = useEditor.getState().doc;
    if (!doc) return null;
    try {
      const c = findClip(doc.project, clipId).clip;
      return c.kind === 'video' ? c : null;
    } catch {
      return null;
    }
  }, [clipId]);

  /** Where the canvas sits inside the preview box (contain fit, like the native surface). */
  const canvasRect = useCallback(() => {
    const { w, h } = box.current;
    const c = canvasRef.current;
    const aspect = c.width / c.height;
    const boxAspect = w / h;
    const dw = boxAspect > aspect ? h * aspect : w;
    const dh = boxAspect > aspect ? h : w / aspect;
    return { dw: Math.max(1, dw), dh: Math.max(1, dh), left: (w - dw) / 2, top: (h - dh) / 2 };
  }, []);

  const localTime = useCallback(() => {
    const c = clipNow();
    if (!c) return 0;
    const t = useEditor.getState().playhead - c.start;
    return Math.max(0, Math.min(clipDuration(c), t));
  }, [clipNow]);

  const emit = useCallback(
    (now: boolean) => {
      const st = state.current;
      if (!st.begun) return;
      const t = Date.now();
      if (!now && t - lastEmit.current < 33) return;
      lastEmit.current = t;
      const clip = clipNow();
      if (!clip) return;
      const local = localTime();
      const pos: [number, number] = [st.pos[0], st.pos[1]];
      useEditor
        .getState()
        .run(
          'preview transform',
          (d) => {
            timeline.setParam(d, clip.id, 'transform.scale', st.scale, local);
            timeline.setParam(d, clip.id, 'transform.position', pos, local);
          },
          { coalesceKey: `preview:${clip.id}` },
        );
      // Keep the paused preview refreshing during a long gesture instead of only at the end.
      if (t - lastFlush.current > 220) {
        lastFlush.current = t;
        flushPreview();
      }
    },
    [clipNow, localTime],
  );

  /** Recompute scale/position from the gesture start and the latest pinch/drag values. */
  const publish = useCallback(
    (now: boolean) => {
      const st = state.current;
      if (!st.begun) return;
      const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, st.startScale * st.pinch));
      const ratio = s / st.startScale;
      let x = st.startPos[0] + st.pan[0];
      let y = st.startPos[1] + st.pan[1];
      // Scale around the pinch focus so the content under the fingers stays put.
      if (st.focus) {
        x = st.focus.x + (st.startPos[0] - st.focus.x) * ratio + st.pan[0];
        y = st.focus.y + (st.startPos[1] - st.focus.y) * ratio + st.pan[1];
      }
      st.scale = s;
      st.pos = [Math.max(-MAX_OFFSET, Math.min(MAX_OFFSET, x)), Math.max(-MAX_OFFSET, Math.min(MAX_OFFSET, y))];
      setScale(s);
      emit(now);
    },
    [emit],
  );

  const begin = useCallback(() => {
    const clip = clipNow();
    if (!clip) return false;
    const local = localTime();
    const st = state.current;
    st.startScale = sample(clip.transform.scale, local);
    st.startPos = sample(clip.transform.position, local);
    st.pinch = 1;
    st.pan = [0, 0];
    st.focus = null;
    st.scale = st.startScale;
    st.pos = [st.startPos[0], st.startPos[1]];
    st.begun = true;
    setScale(st.startScale);
    setActive(true);
    return true;
  }, [clipNow, localTime]);

  const startPan = useCallback(() => {
    if (!begin()) return;
    touches.current++;
  }, [begin]);

  const updatePan = useCallback(
    (tx: number, ty: number) => {
      if (!state.current.begun) return;
      const { dw, dh } = canvasRect();
      state.current.pan = [tx / dw, ty / dh];
      publish(false);
    },
    [canvasRect, publish],
  );

  const startPinch = useCallback(
    (focalX: number, focalY: number) => {
      // A one-finger drag ends when the second finger lands, so begin() snapshots its result.
      if (!begin()) return;
      touches.current++;
      const r = canvasRect();
      state.current.focus = { x: (focalX - r.left) / r.dw - 0.5, y: (focalY - r.top) / r.dh - 0.5 };
    },
    [begin, canvasRect],
  );

  const updatePinch = useCallback(
    (pinch: number) => {
      if (!state.current.begun) return;
      state.current.pinch = pinch;
      publish(false);
    },
    [publish],
  );

  const finish = useCallback(() => {
    const st = state.current;
    if (st.begun) publish(true);
    touches.current = Math.max(0, touches.current - 1);
    if (touches.current === 0) {
      st.begun = false;
      setActive(false);
      useEditor.getState().endGesture();
    }
  }, [publish]);

  const reset = useCallback(() => {
    const clip = clipNow();
    if (!clip) return;
    const local = localTime();
    useEditor.getState().run('reset preview transform', (d) => {
      timeline.setParam(d, clip.id, 'transform.scale', 1, local);
      timeline.setParam(d, clip.id, 'transform.position', [0, 0], local);
    });
    state.current.begun = false;
    state.current.scale = 1;
    setScale(1);
    flushPreview();
    useEditor.getState().endGesture();
  }, [clipNow, localTime]);

  const gesture = useMemo(() => {
    const pan = Gesture.Pan()
      .runOnJS(true)
      .maxPointers(1)
      .onStart(startPan)
      .onUpdate((e) => updatePan(e.translationX, e.translationY))
      .onFinalize(finish);
    const pinch = Gesture.Pinch()
      .runOnJS(true)
      .onStart((e) => startPinch(e.focalX, e.focalY))
      .onUpdate((e) => updatePinch(e.scale))
      .onFinalize(finish);
    const doubleTap = Gesture.Tap()
      .runOnJS(true)
      .numberOfTaps(2)
      .onEnd(reset);
    return Gesture.Race(doubleTap, Gesture.Simultaneous(pan, pinch));
  }, [finish, reset, startPan, startPinch, updatePan, updatePinch]);

  return (
    <View
      style={StyleSheet.absoluteFill}
      onLayout={(e) => {
        box.current = { w: Math.max(1, e.nativeEvent.layout.width), h: Math.max(1, e.nativeEvent.layout.height) };
      }}
      testID="preview-gestures"
    >
      <GestureDetector gesture={gesture}>
        <View style={StyleSheet.absoluteFill} collapsable={false} />
      </GestureDetector>
      {active && (
        <View pointerEvents="none" style={styles.badge}>
          <Text style={styles.badgeText}>{`${scale.toFixed(2)}×`}</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  badge: { position: 'absolute', top: space.sm, alignSelf: 'center', backgroundColor: 'rgba(0,0,0,0.65)', paddingHorizontal: space.md, height: 28, borderRadius: 14, justifyContent: 'center' },
  badgeText: { color: colors.text, fontSize: font.sm, fontVariant: ['tabular-nums'], fontWeight: '600' },
});
