/* eslint-disable react-hooks/refs -- Gesture Handler builder callbacks only run on gesture events (never during render); they read the latest props/gesture state through refs that are updated in useLayoutEffect. */
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { Icon, type IconName } from './Icon';
import { colors, font, space, TOUCH } from './theme';

export function Button(props: { label: string; onPress: () => void; kind?: 'primary' | 'ghost' | 'danger'; disabled?: boolean; compact?: boolean; style?: StyleProp<ViewStyle>; testID?: string }) {
  const kind = props.kind ?? 'ghost';
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: !!props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.button,
        props.compact && styles.buttonCompact,
        kind === 'primary' && { backgroundColor: colors.accent },
        kind === 'danger' && { backgroundColor: colors.danger },
        pressed && { opacity: 0.7 },
        props.disabled && { opacity: 0.4 },
        props.style,
      ]}
    >
      <Text style={[styles.buttonText, props.compact && { fontSize: font.sm }, kind === 'primary' && { color: colors.accentText }]}>{props.label}</Text>
    </Pressable>
  );
}

/** Compact pill tab (36dp) used for panel and color-mode switchers. */
export function Chip(props: { label: string; active?: boolean; onPress: () => void; testID?: string }) {
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="tab"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: !!props.active }}
      onPress={props.onPress}
      style={({ pressed }) => [styles.chip, props.active && styles.chipActive, pressed && { opacity: 0.7 }]}
    >
      <Text style={[styles.chipText, props.active && { color: colors.text }]}>{props.label}</Text>
    </Pressable>
  );
}

export function IconButton(props: {
  label: string;
  /** Vector icon; takes precedence over `glyph`. */
  icon?: IconName;
  glyph?: string;
  /** Highlighted (accent) button for the primary actions, e.g. adding media. */
  primary?: boolean;
  /** Icon-only, 40dp wide button for tight rows such as the editor header. */
  compact?: boolean;
  onPress: () => void;
  disabled?: boolean;
  active?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const fg = props.primary ? colors.accentText : colors.text;
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      hitSlop={6}
      style={({ pressed }) => [
        styles.icon,
        props.compact && styles.iconCompact,
        props.active && { backgroundColor: colors.surface2 },
        props.primary && { backgroundColor: colors.accent },
        (pressed || props.disabled) && { opacity: 0.4 },
        props.style,
      ]}
    >
      {props.icon ? <Icon name={props.icon} size={20} color={fg} /> : <Text style={[styles.iconGlyph, { color: fg }]}>{props.glyph}</Text>}
      {!props.compact && <Text style={[styles.iconLabel, props.primary && { color: colors.accentText, fontWeight: '700' }]} numberOfLines={1}>{props.label}</Text>}
    </Pressable>
  );
}

export function Segmented<T extends string>(props: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; testID?: string }) {
  return (
    <View style={styles.segmented} accessibilityRole="tablist" testID={props.testID}>
      {props.options.map((o) => (
        <Pressable
          key={o.value}
          accessibilityRole="tab"
          accessibilityState={{ selected: o.value === props.value }}
          onPress={() => props.onChange(o.value)}
          style={[styles.segment, o.value === props.value && styles.segmentActive]}
        >
          <Text style={[styles.segmentText, o.value === props.value && { color: colors.text }]}>{o.label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

/**
 * Horizontal slider driven by Gesture Handler. Emits onChange continuously and onEnd once
 * (the editor uses onEnd to close an undo step). Double-tap resets to `defaultValue`.
 */
export function Slider(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  defaultValue?: number;
  step?: number;
  format?: (v: number) => string;
  onChange: (v: number) => void;
  onEnd?: () => void;
  testID?: string;
}) {
  const [width, setWidth] = useState(1);
  const startValue = useRef(props.value);
  const { min, max } = props;
  const ratio = (Math.min(max, Math.max(min, props.value)) - min) / (max - min);
  const snap = useCallback(
    (v: number) => {
      const s = props.step ?? 0;
      const c = Math.min(max, Math.max(min, v));
      return s > 0 ? Math.round(c / s) * s : c;
    },
    [min, max, props.step],
  );
  const onPanStart = () => {
    startValue.current = props.value;
  };
  const onPan = (dx: number) => props.onChange(snap(startValue.current + (dx / width) * (max - min)));
  const onTap = (x: number) => props.onChange(snap(min + (x / width) * (max - min)));
  const reset = () => {
    if (props.defaultValue !== undefined) {
      props.onChange(props.defaultValue);
      props.onEnd?.();
    }
  };
  const end = () => props.onEnd?.();
  // Callbacks run on the JS thread: they only update editor state (no frame work).
  const pan = Gesture.Pan()
    .runOnJS(true)
    .activeOffsetX([-4, 4])
    .onStart(onPanStart)
    .onUpdate((e) => onPan(e.translationX))
    .onEnd(end);
  const tap = Gesture.Tap()
    .runOnJS(true)
    .onEnd((e) => {
      onTap(e.x);
      end();
    });
  const dbl = Gesture.Tap().runOnJS(true).numberOfTaps(2).onEnd(reset);
  const gesture = Gesture.Exclusive(pan, dbl, tap);
  const fmt = props.format ?? ((v: number) => v.toFixed(2));
  return (
    <View style={styles.sliderRow} testID={props.testID}>
      <View style={styles.sliderHead}>
        <Text style={styles.sliderLabel}>{props.label}</Text>
        <Text style={styles.sliderValue}>{fmt(props.value)}</Text>
      </View>
      <GestureDetector gesture={gesture}>
        <View
          style={styles.sliderTrack}
          onLayout={(e: LayoutChangeEvent) => setWidth(Math.max(1, e.nativeEvent.layout.width))}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={props.label}
          accessibilityValue={{ min, max, now: props.value, text: fmt(props.value) }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(e) => {
            const stepA = props.step ?? (max - min) / 20;
            props.onChange(snap(props.value + (e.nativeEvent.actionName === 'increment' ? stepA : -stepA)));
            props.onEnd?.();
          }}
        >
          <View style={styles.sliderRail} />
          <View style={[styles.sliderFill, { width: `${ratio * 100}%` }]} />
          <View style={[styles.sliderThumb, { left: `${ratio * 100}%` }]} />
        </View>
      </GestureDetector>
    </View>
  );
}

export function Row(props: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ flexDirection: 'row', alignItems: 'center', gap: space.sm }, props.style]}>{props.children}</View>;
}

export function Label(props: { children: ReactNode; dim?: boolean }) {
  return <Text style={{ color: props.dim ? colors.textDim : colors.text, fontSize: font.md }}>{props.children}</Text>;
}

const styles = StyleSheet.create({
  button: { minHeight: TOUCH, paddingHorizontal: space.lg, borderRadius: 10, backgroundColor: colors.surface2, alignItems: 'center', justifyContent: 'center' },
  buttonCompact: { minHeight: 36, paddingHorizontal: space.md, borderRadius: 18 },
  buttonText: { color: colors.text, fontSize: font.md, fontWeight: '600' },
  chip: { height: 36, paddingHorizontal: space.md, justifyContent: 'center', borderRadius: 18, backgroundColor: colors.surface },
  chipActive: { backgroundColor: colors.surface2 },
  chipText: { color: colors.textDim, fontSize: font.sm, fontWeight: '600' },
  icon: { minWidth: TOUCH + 12, minHeight: TOUCH + 8, alignItems: 'center', justifyContent: 'center', borderRadius: 10, paddingHorizontal: 4 },
  iconCompact: { width: 40, minWidth: 40, minHeight: 40, paddingHorizontal: 0 },
  iconGlyph: { color: colors.text, fontSize: 18 },
  iconLabel: { color: colors.textDim, fontSize: 10, marginTop: 2 },
  segmented: { flexDirection: 'row', backgroundColor: colors.surface, borderRadius: 10, padding: 3 },
  segment: { flex: 1, minHeight: TOUCH - 8, alignItems: 'center', justifyContent: 'center', borderRadius: 8 },
  segmentActive: { backgroundColor: colors.surface2 },
  segmentText: { color: colors.textDim, fontSize: font.sm, fontWeight: '600' },
  sliderRow: { paddingVertical: 6 },
  sliderHead: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 4 },
  sliderLabel: { color: colors.text, fontSize: font.sm },
  sliderValue: { color: colors.textDim, fontSize: font.sm, fontVariant: ['tabular-nums'] },
  sliderTrack: { height: TOUCH - 8, justifyContent: 'center' },
  sliderRail: { height: 4, borderRadius: 2, backgroundColor: colors.border },
  sliderFill: { position: 'absolute', height: 4, borderRadius: 2, backgroundColor: colors.accent },
  sliderThumb: { position: 'absolute', width: 22, height: 22, marginLeft: -11, borderRadius: 11, backgroundColor: colors.text },
});
