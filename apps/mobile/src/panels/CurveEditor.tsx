/* eslint-disable react-hooks/refs -- Gesture Handler builder callbacks only run on gesture events (never during render); they read the latest props/gesture state through refs that are updated in useLayoutEffect. */
import { Canvas, Circle, Line, Path, Skia } from '@shopify/react-native-skia';
import { evalCurve, IDENTITY_CURVE, type Curve } from '@klipr/project-model';
import { useLayoutEffect, useRef, useState } from 'react';
import { View, type LayoutChangeEvent } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { colors } from '../ui/theme';

/**
 * Interactive tone curve: drag points, tap empty space to add, double-tap a point to remove.
 * The drawn curve uses the same evalCurve() the engine bakes into its curve texture.
 */
export function CurveEditor(props: { value: Curve | undefined; color: string; onChange: (c: Curve) => void; onEnd: () => void }) {
  const [size, setSize] = useState(1);
  const pts = props.value ?? IDENTITY_CURVE;
  const dragIdx = useRef(-1);
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const pad = 12;
  const inner = Math.max(1, size - pad * 2);
  const toPx = (p: readonly [number, number]) => ({ x: pad + p[0] * inner, y: pad + (1 - p[1]) * inner });
  const fromPx = (x: number, y: number): [number, number] => [clamp01((x - pad) / inner), clamp01(1 - (y - pad) / inner)];

  const nearest = (x: number, y: number) => {
    let best = -1;
    let bestD = 28;
    (latest.current.value ?? IDENTITY_CURVE).forEach((p, i) => {
      const q = toPx(p);
      const d = Math.hypot(q.x - x, q.y - y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  };

  const update = (idx: number, x: number, y: number) => {
    const cur = [...(latest.current.value ?? IDENTITY_CURVE)] as Curve;
    let [px, py] = fromPx(x, y);
    const prev = cur[idx - 1];
    const next = cur[idx + 1];
    // Keep x strictly increasing; endpoints stay at x = 0 / 1.
    if (idx === 0) px = 0;
    else if (idx === cur.length - 1) px = 1;
    else px = Math.min((next?.[0] ?? 1) - 0.01, Math.max((prev?.[0] ?? 0) + 0.01, px));
    cur[idx] = [px, py];
    latest.current.onChange(cur);
  };

  const pan = Gesture.Pan()
    .runOnJS(true)
    .minDistance(0)
    .onBegin((e) => {
      dragIdx.current = nearest(e.x, e.y);
      if (dragIdx.current < 0) {
        const [x, y] = fromPx(e.x, e.y);
        const cur = [...(latest.current.value ?? IDENTITY_CURVE)] as Curve;
        if (cur.length >= 16) return;
        const i = cur.findIndex((p) => p[0] > x);
        if (i <= 0) return;
        cur.splice(i, 0, [x, y]);
        dragIdx.current = i;
        latest.current.onChange(cur);
      }
    })
    .onUpdate((e) => {
      if (dragIdx.current >= 0) update(dragIdx.current, e.x, e.y);
    })
    .onFinalize(() => {
      dragIdx.current = -1;
      latest.current.onEnd();
    });

  const dbl = Gesture.Tap()
    .runOnJS(true)
    .numberOfTaps(2)
    .onEnd((e) => {
      const i = nearest(e.x, e.y);
      const cur = latest.current.value ?? IDENTITY_CURVE;
      if (i > 0 && i < cur.length - 1) {
        latest.current.onChange(cur.filter((_, k) => k !== i) as Curve);
        latest.current.onEnd();
      }
    });

  const builder = Skia.PathBuilder.Make();
  for (let i = 0; i <= 64; i++) {
    const x = i / 64;
    const p = toPx([x, evalCurve(pts, x)]);
    if (i === 0) builder.moveTo(p.x, p.y);
    else builder.lineTo(p.x, p.y);
  }
  const path = builder.build();

  return (
    <View style={{ aspectRatio: 1, width: '100%', maxWidth: 320, alignSelf: 'center' }} onLayout={(e: LayoutChangeEvent) => setSize(e.nativeEvent.layout.width)} accessibilityLabel="curve editor">
      <GestureDetector gesture={Gesture.Exclusive(dbl, pan)}>
        <Canvas style={{ width: size, height: size }}>
          {[0.25, 0.5, 0.75].map((g) => (
            <Line key={`v${g}`} p1={{ x: pad + g * inner, y: pad }} p2={{ x: pad + g * inner, y: pad + inner }} color={colors.border} strokeWidth={1} />
          ))}
          {[0.25, 0.5, 0.75].map((g) => (
            <Line key={`h${g}`} p1={{ x: pad, y: pad + g * inner }} p2={{ x: pad + inner, y: pad + g * inner }} color={colors.border} strokeWidth={1} />
          ))}
          <Line p1={toPx([0, 0])} p2={toPx([1, 1])} color={colors.surface2} strokeWidth={1} />
          <Path path={path} color={props.color} style="stroke" strokeWidth={2.5} />
          {pts.map((p, i) => {
            const q = toPx(p);
            return <Circle key={i} cx={q.x} cy={q.y} r={7} color={props.color} />;
          })}
        </Canvas>
      </GestureDetector>
    </View>
  );
}

function clamp01(v: number) {
  return Math.min(1, Math.max(0, v));
}
