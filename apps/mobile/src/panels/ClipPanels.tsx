import {
  EFFECT_PARAMS,
  EFFECT_TYPES,
  LIMITS,
  TEXT_ANIMATIONS,
  TRANSITION_DEFAULT_DURATION,
  TRANSITION_TYPES,
  clipEnd,
  sample,
  timeline,
  transitionWindow,
  type Animatable,
  type AudioClip,
  type Clip,
  type Ease,
  type ParamPath,
  type TextClip,
  type VideoClip,
} from '@klipr/project-model';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native';
import { useEditor } from '../lib/engine';
import { Button, Row, Segmented, Slider } from '../ui/controls';
import { colors, space } from '../ui/theme';

const EASES: { value: string; ease: Ease }[] = [
  { value: 'linear', ease: 'linear' },
  { value: 'easeIn', ease: 'easeIn' },
  { value: 'easeOut', ease: 'easeOut' },
  { value: 'easeInOut', ease: 'easeInOut' },
  { value: 'bezier', ease: { bezier: [0.68, -0.55, 0.27, 1.55] } },
];

/**
 * Playhead for panel values: exact while paused (keyframe editing), but only 4 steps per second
 * while playing, so the panels do not re-render on every playback time update.
 */
function usePanelPlayhead(): number {
  return useEditor((s) => (s.playing ? Math.floor(s.playhead * 4) / 4 : s.playhead));
}

/** Keyframe-aware control for one animatable number (F-05). */
function AnimSlider(props: { clip: Clip; path: ParamPath; label: string; anim: Animatable<number>; min: number; max: number; def: number }) {
  const { t } = useTranslation();
  const playhead = usePanelPlayhead();
  const run = useEditor((s) => s.run);
  const endGesture = useEditor((s) => s.endGesture);
  const local = Math.min(clipEnd(props.clip) - props.clip.start, Math.max(0, playhead - props.clip.start));
  const value = sample(props.anim, local);
  const kf = 'keyframes' in props.anim ? props.anim.keyframes.find((k) => Math.abs(k.t - local) < 1 / 60) : undefined;
  return (
    <View>
      <Slider label={props.label} value={value} min={props.min} max={props.max} defaultValue={props.def}
        onChange={(v) => run('param', (d) => timeline.setParam(d, props.clip.id, props.path, v, local), { coalesceKey: `p:${props.clip.id}:${props.path}` })}
        onEnd={endGesture} />
      <Row>
        <Button label={kf ? `◆ ${t('editor.removeKeyframe')}` : `◇ ${t('editor.addKeyframe')}`}
          onPress={() => run('keyframe', (d) => (kf ? timeline.removeKeyframe(d, props.clip.id, props.path, local) : timeline.addKeyframe(d, props.clip.id, props.path, local)))} />
        {kf && (
          <Segmented value={typeof kf.ease === 'object' ? 'bezier' : (kf.ease ?? 'linear')} onChange={(v) => run('ease', (d) => timeline.setKeyframeEase(d, props.clip.id, props.path, local, EASES.find((e) => e.value === v)!.ease))}
            options={EASES.map((e) => ({ value: e.value, label: e.value }))} />
        )}
      </Row>
    </View>
  );
}

export function EditPanel({ clip }: { clip: Clip }) {
  const { t } = useTranslation();
  const run = useEditor((s) => s.run);
  const endGesture = useEditor((s) => s.endGesture);
  const playhead = usePanelPlayhead();
  const local = Math.max(0, playhead - clip.start);
  const tr = clip.kind !== 'audio' ? clip.transform : null;
  return (
    <ScrollView contentContainerStyle={{ gap: space.sm, paddingBottom: space.xl }}>
      {clip.kind !== 'text' && (
        <Slider label={t('editor.speed')} value={clip.speed} min={LIMITS.minSpeed} max={LIMITS.maxSpeed} step={0.05} defaultValue={1} format={(v) => `${v.toFixed(2)}×`}
          onChange={(v) => run('speed', (d) => timeline.setSpeed(d, clip.id, v), { coalesceKey: `speed:${clip.id}` })} onEnd={endGesture} />
      )}
      {tr && (
        <>
          <AnimSlider clip={clip} path="transform.scale" label={t('editor.scale')} anim={tr.scale} min={0.1} max={4} def={1} />
          <AnimSlider clip={clip} path="transform.rotation" label={t('editor.rotation')} anim={tr.rotation} min={-180} max={180} def={0} />
          <AnimSlider clip={clip} path="transform.opacity" label={t('editor.opacity')} anim={tr.opacity} min={0} max={1} def={1} />
          {(['x', 'y'] as const).map((axis, i) => {
            const pos = sample(tr.position, local) as [number, number];
            return (
              <Slider key={axis} label={`${t('editor.position')} ${axis.toUpperCase()}`} value={pos[i] ?? 0} min={-1} max={1} defaultValue={0}
                onChange={(v) => run('position', (d) => timeline.setParam(d, clip.id, 'transform.position', i === 0 ? [v, pos[1]] : [pos[0], v], local), { coalesceKey: `pos:${clip.id}` })}
                onEnd={endGesture} />
            );
          })}
          <Button label={`◇ ${t('editor.addKeyframe')} (${t('editor.position')})`} onPress={() => run('keyframe', (d) => timeline.addKeyframe(d, clip.id, 'transform.position', local))} />
        </>
      )}
    </ScrollView>
  );
}

export function EffectsPanel({ clip }: { clip: VideoClip }) {
  const { t } = useTranslation();
  const run = useEditor((s) => s.run);
  const endGesture = useEditor((s) => s.endGesture);
  return (
    <ScrollView contentContainerStyle={{ gap: space.sm, paddingBottom: space.xl }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm }}>
        {EFFECT_TYPES.map((type) => (
          <Button key={type} label={`+ ${type}`} onPress={() => run('add effect', (d) => timeline.addEffect(d, clip.id, type))} testID={`fx-${type}`} />
        ))}
      </ScrollView>
      {clip.effects.map((fx) => (
        <View key={fx.id} style={{ backgroundColor: colors.surface, borderRadius: 10, padding: space.md, gap: 4 }}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Text style={{ color: colors.text, fontWeight: '600' }}>{fx.type}</Text>
            <Row>
              <Switch accessibilityLabel={t('effects.enabled')} value={fx.enabled} onValueChange={(v) => run('toggle', (d) => timeline.setEffectEnabled(d, clip.id, fx.id, v))} />
              <Button label="✕" onPress={() => run('remove effect', (d) => timeline.removeEffect(d, clip.id, fx.id))} />
            </Row>
          </Row>
          <Slider label={t('grade.intensity')} value={fx.intensity} min={0} max={1} defaultValue={1}
            onChange={(v) => run('intensity', (d) => timeline.setEffectIntensity(d, clip.id, fx.id, v), { coalesceKey: `fx:${fx.id}` })} onEnd={endGesture} />
          {Object.entries(EFFECT_PARAMS[fx.type]).map(([name, def]) => (
            <AnimSlider key={name} clip={clip} path={`effect.${fx.id}.${name}`} label={name} anim={fx.params[name]!} min={def.min} max={def.max} def={def.default} />
          ))}
        </View>
      ))}
    </ScrollView>
  );
}

export function TransitionsPanel({ clip }: { clip: VideoClip }) {
  const { t } = useTranslation();
  const run = useEditor((s) => s.run);
  const endGesture = useEditor((s) => s.endGesture);
  const project = useEditor((s) => s.doc!.project);
  const track = project.tracks.find((tr) => tr.clips.some((c) => c.id === clip.id))!;
  const w = transitionWindow(project, track, clip);
  const shortened = clip.transitionOut && w && w.before + w.after < clip.transitionOut.duration - 1e-3;
  return (
    <ScrollView contentContainerStyle={{ gap: space.sm, paddingBottom: space.xl }}>
      <Row style={{ flexWrap: 'wrap' }}>
        <Button label={t('grade.noLut')} kind={!clip.transitionOut ? 'primary' : 'ghost'} onPress={() => run('transition', (d) => timeline.setTransition(d, clip.id, null))} />
        {TRANSITION_TYPES.map((type) => (
          <Button key={type} label={type} kind={clip.transitionOut?.type === type ? 'primary' : 'ghost'}
            onPress={() => run('transition', (d) => timeline.setTransition(d, clip.id, { type, duration: clip.transitionOut?.duration ?? TRANSITION_DEFAULT_DURATION[type] }))} />
        ))}
      </Row>
      {clip.transitionOut && (
        <Slider label={t('effects.duration')} value={clip.transitionOut.duration} min={LIMITS.minTransition} max={LIMITS.maxTransition} step={0.1} format={(v) => `${v.toFixed(1)}s`}
          onChange={(v) => run('transition', (d) => timeline.setTransition(d, clip.id, { type: clip.transitionOut!.type, duration: v }), { coalesceKey: `tr:${clip.id}` })} onEnd={endGesture} />
      )}
      {shortened ? <Text style={{ color: colors.accent }}>{t('editor.transitionShortened')}</Text> : null}
      {useEditor.getState().lastError ? <Text style={{ color: colors.danger }}>{useEditor.getState().lastError}</Text> : null}
    </ScrollView>
  );
}

export function TextPanel({ clip }: { clip: TextClip }) {
  const run = useEditor((s) => s.run);
  const endGesture = useEditor((s) => s.endGesture);
  const st = clip.style;
  const palette = ['#ffffffff', '#000000ff', '#f5a524ff', '#e5484dff', '#0090ffff', '#46a758ff'];
  return (
    <ScrollView contentContainerStyle={{ gap: space.sm, paddingBottom: space.xl }}>
      <TextInput value={clip.text} multiline onChangeText={(text) => run('text', (d) => timeline.updateText(d, clip.id, { text }), { coalesceKey: `text:${clip.id}` })} onBlur={endGesture}
        style={{ minHeight: 60, color: colors.text, backgroundColor: colors.surface, borderRadius: 8, padding: space.md }} accessibilityLabel="text" />
      <Row style={{ flexWrap: 'wrap' }}>
        {palette.map((c) => (
          <Pressable key={c} accessibilityRole="button" accessibilityLabel={c} onPress={() => run('text color', (d) => timeline.updateText(d, clip.id, { style: { ...st, color: c } }))}
            style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: `#${c.slice(1, 7)}`, borderWidth: st.color === c ? 3 : 1, borderColor: colors.accent }} />
        ))}
      </Row>
      <Slider label="Size" value={st.size} min={0.02} max={0.2} defaultValue={0.05} onChange={(v) => run('text size', (d) => timeline.updateText(d, clip.id, { style: { ...st, size: v } }), { coalesceKey: `ts:${clip.id}` })} onEnd={endGesture} />
      <Row>
        <Button label="B" kind={st.bold ? 'primary' : 'ghost'} onPress={() => run('bold', (d) => timeline.updateText(d, clip.id, { style: { ...st, bold: !st.bold } }))} />
        <Button label="I" kind={st.italic ? 'primary' : 'ghost'} onPress={() => run('italic', (d) => timeline.updateText(d, clip.id, { style: { ...st, italic: !st.italic } }))} />
        <Button label="Outline" kind={st.outline ? 'primary' : 'ghost'}
          onPress={() => run('outline', (d) => timeline.updateText(d, clip.id, { style: { ...st, outline: st.outline ? undefined : { color: '#000000ff', width: 0.004 } } }))} />
        <Button label="Shadow" kind={st.shadow ? 'primary' : 'ghost'}
          onPress={() => run('shadow', (d) => timeline.updateText(d, clip.id, { style: { ...st, shadow: st.shadow ? undefined : { color: '#00000099', blur: 0.2, offset: [0.002, 0.002] } } }))} />
      </Row>
      {(['animIn', 'animOut'] as const).map((k) => (
        <View key={k} style={{ gap: 4 }}>
          <Text style={{ color: colors.textDim }}>{k === 'animIn' ? 'In' : 'Out'}</Text>
          <ScrollView horizontal contentContainerStyle={{ gap: space.sm }}>
            {TEXT_ANIMATIONS.map((a) => (
              <Button key={a} label={a} kind={clip[k].type === a ? 'primary' : 'ghost'} onPress={() => run('text anim', (d) => timeline.updateText(d, clip.id, { [k]: { ...clip[k], type: a } }))} />
            ))}
          </ScrollView>
        </View>
      ))}
      <AnimSlider clip={clip} path="transform.opacity" label="Opacity" anim={clip.transform.opacity} min={0} max={1} def={1} />
      <Button label="◇ Keyframe position" onPress={() => run('keyframe', (d) => timeline.addKeyframe(d, clip.id, 'transform.position', Math.max(0, useEditor.getState().playhead - clip.start)))} />
    </ScrollView>
  );
}

export function AudioPanel({ clip }: { clip: VideoClip | AudioClip }) {
  const { t } = useTranslation();
  const run = useEditor((s) => s.run);
  const endGesture = useEditor((s) => s.endGesture);
  const max = (clipEnd(clip) - clip.start) / 2;
  return (
    <ScrollView contentContainerStyle={{ gap: space.sm, paddingBottom: space.xl }}>
      <Slider label="Volume" value={clip.volume * 100} min={0} max={200} step={1} defaultValue={100} format={(v) => `${v.toFixed(0)}%`}
        onChange={(v) => run('volume', (d) => timeline.setVolume(d, clip.id, v / 100), { coalesceKey: `vol:${clip.id}` })} onEnd={endGesture} />
      <Slider label="Fade in" value={clip.fadeIn} min={0} max={max} step={0.1} defaultValue={0} format={(v) => `${v.toFixed(1)}s`}
        onChange={(v) => run('fade', (d) => timeline.setFades(d, clip.id, v, Math.min(clip.fadeOut, max * 2 - v)), { coalesceKey: `fade:${clip.id}` })} onEnd={endGesture} />
      <Slider label="Fade out" value={clip.fadeOut} min={0} max={max} step={0.1} defaultValue={0} format={(v) => `${v.toFixed(1)}s`}
        onChange={(v) => run('fade', (d) => timeline.setFades(d, clip.id, Math.min(clip.fadeIn, max * 2 - v), v), { coalesceKey: `fade:${clip.id}` })} onEnd={endGesture} />
      <Text style={{ color: colors.textDim }}>{t('editor.audio')}</Text>
    </ScrollView>
  );
}
