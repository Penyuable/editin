import { VideoEngine } from '@klipr/engine-js';
import { defaultGrade, HSL_COLORS, timeline, type Curve, type Grade, type HslColor, type VideoClip } from '@klipr/project-model';
import * as DocumentPicker from 'expo-document-picker';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { flushPreview, useEditor } from '../lib/engine';
import { importLut, listLibrary, savePreset, type LibraryItem } from '../lib/storage/library';
import { Button, Chip, Row, Segmented, Slider } from '../ui/controls';
import { colors, space } from '../ui/theme';
import { CurveEditor } from './CurveEditor';

type Tab = 'basic' | 'curves' | 'hsl' | 'lut' | 'presets';
const TABS: Tab[] = ['basic', 'curves', 'hsl', 'lut', 'presets'];
const CHANNEL_COLORS = { master: '#FFFFFF', r: '#FF5A5A', g: '#4CD964', b: '#4C8DFF' } as const;
const SWATCH: Record<HslColor, string> = { red: '#E5484D', orange: '#F76B15', yellow: '#FFC53D', green: '#46A758', aqua: '#12A594', blue: '#0090FF', purple: '#8E4EC6', magenta: '#D6409F' };

/** Color grading (F-08/F-09/F-10, TUGAS 4.3/4.4). Every slider drag is one undo step. */
export function GradePanel({ clip }: { clip: VideoClip }) {
  const { t } = useTranslation();
  const run = useEditor((s) => s.run);
  const endGesture = useEditor((s) => s.endGesture);
  const [tab, setTab] = useState<Tab>('basic');
  const [channel, setChannel] = useState<'master' | 'r' | 'g' | 'b'>('master');
  const [band, setBand] = useState<HslColor>('orange');
  const [compare, setCompare] = useState(false);
  const g = clip.grade;
  // The engine debounces paused-preview rebuilds; a long slider drag would otherwise show its
  // result only after the finger stops. Ask for a fresh frame at most every ~220 ms while dragging.
  const lastFlush = useRef(0);
  const live = useCallback(() => {
    const now = Date.now();
    if (now - lastFlush.current < 220) return;
    lastFlush.current = now;
    flushPreview();
  }, []);

  const set = (patch: Partial<Grade>, key: string) => {
    run('grade', (d) => timeline.setGrade(d, clip.id, patch), { coalesceKey: `grade:${clip.id}:${key}` });
    live();
  };

  useEffect(() => {
    VideoEngine.setCompareSplit(clip.id, compare ? 0.5 : -1);
    flushPreview();
    return () => VideoEngine.setCompareSplit(clip.id, -1);
  }, [compare, clip.id]);

  const slider = (key: keyof Grade, min: number, max: number, scale = 1) => (
    <Slider
      key={key}
      label={t(`grade.${key}`)}
      value={(g[key] as number) * scale}
      min={min * scale}
      max={max * scale}
      defaultValue={0}
      format={(v) => (v > 0 ? `+${v.toFixed(scale === 1 ? 2 : 0)}` : v.toFixed(scale === 1 ? 2 : 0))}
      onChange={(v) => set({ [key]: v / scale } as Partial<Grade>, key)}
      onEnd={endGesture}
    />
  );

  return (
    <View style={{ flex: 1, minHeight: 0, gap: space.sm }}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ flexGrow: 0, flexShrink: 0 }}
        contentContainerStyle={{ gap: 6, alignItems: 'center' }}
      >
        {TABS.map((v) => (
          <Chip key={v} label={t(`grade.${v}`)} active={tab === v} onPress={() => setTab(v)} testID={`grade-tab-${v}`} />
        ))}
        <View style={{ width: 1, height: 22, backgroundColor: colors.border, marginHorizontal: 2 }} />
        <Button compact label={t('grade.compare')} kind={compare ? 'primary' : 'ghost'} onPress={() => setCompare((c) => !c)} />
        <Button compact label={t('common.reset')} onPress={() => run('reset grade', (d) => timeline.resetGrade(d, clip.id))} />
      </ScrollView>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: space.xl }}>
        {tab === 'basic' && (
          <View>
            {slider('exposure', -4, 4)}
            {slider('contrast', -1, 1)}
            {slider('highlights', -1, 1)}
            {slider('shadows', -1, 1)}
            {slider('temperature', -100, 100)}
            {slider('tint', -100, 100)}
            {slider('saturation', -1, 1)}
          </View>
        )}
        {tab === 'curves' && (
          <View style={{ gap: space.sm }}>
            <Segmented value={channel} onChange={setChannel} options={(['master', 'r', 'g', 'b'] as const).map((c) => ({ value: c, label: t(`grade.channel.${c}`) }))} />
            <CurveEditor
              value={g.curves[channel]}
              color={CHANNEL_COLORS[channel]}
              onChange={(c: Curve) => set({ curves: { ...g.curves, [channel]: c } }, `curve:${channel}`)}
              onEnd={endGesture}
            />
          </View>
        )}
        {tab === 'hsl' && (
          <View>
            <Row style={{ flexWrap: 'wrap', justifyContent: 'space-between', marginBottom: space.sm }}>
              {HSL_COLORS.map((c) => (
                <Pressable
                  key={c}
                  accessibilityRole="button"
                  accessibilityLabel={t(`grade.colors.${c}`)}
                  accessibilityState={{ selected: band === c }}
                  onPress={() => setBand(c)}
                  style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: SWATCH[c], borderWidth: band === c ? 3 : 0, borderColor: colors.text }}
                />
              ))}
            </Row>
            {(['h', 's', 'l'] as const).map((k) => {
              const cur = g.hsl[band] ?? { h: 0, s: 0, l: 0 };
              return (
                <Slider
                  key={k}
                  label={t(k === 'h' ? 'grade.hue' : k === 's' ? 'grade.saturation' : 'grade.lightness')}
                  value={cur[k]}
                  min={-1}
                  max={1}
                  defaultValue={0}
                  onChange={(v) => {
                    const next = { ...cur, [k]: v };
                    const hsl = { ...g.hsl };
                    if (next.h === 0 && next.s === 0 && next.l === 0) delete hsl[band];
                    else hsl[band] = next;
                    set({ hsl }, `hsl:${band}:${k}`);
                  }}
                  onEnd={endGesture}
                />
              );
            })}
          </View>
        )}
        {tab === 'lut' && <LutTab clip={clip} onSet={set} onEnd={endGesture} />}
        {tab === 'presets' && <PresetTab clip={clip} />}
      </ScrollView>
    </View>
  );
}

function LutTab({ clip, onSet, onEnd }: { clip: VideoClip; onSet: (p: Partial<Grade>, key: string) => void; onEnd: () => void }) {
  const { t } = useTranslation();
  const [luts, setLuts] = useState<LibraryItem[]>([]);
  const reload = () => void listLibrary('lut').then(setLuts);
  useEffect(reload, []);
  const g = clip.grade;
  const pick = async () => {
    const res = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
    if (res.canceled || !res.assets[0]) return;
    try {
      const item = await importLut(res.assets[0].uri, res.assets[0].name.replace(/\.cube$/i, ''));
      reload();
      onSet({ lut: { assetId: item.id, intensity: 1 } }, 'lut');
      onEnd();
    } catch {
      Alert.alert(t('grade.lutInvalid'));
    }
  };
  return (
    <View style={{ gap: space.sm }}>
      <Button label={t('grade.importLut')} kind="primary" onPress={() => void pick()} testID="import-lut" />
      <Pressable accessibilityRole="button" onPress={() => { onSet({ lut: undefined }, 'lut'); onEnd(); }} style={{ padding: space.md, backgroundColor: !g.lut ? colors.surface2 : colors.surface, borderRadius: 8 }}>
        <Text style={{ color: colors.text }}>{t('grade.noLut')}</Text>
      </Pressable>
      {luts.map((l) => (
        <Pressable
          key={l.id}
          accessibilityRole="button"
          accessibilityState={{ selected: g.lut?.assetId === l.id }}
          onPress={() => { onSet({ lut: { assetId: l.id, intensity: g.lut?.intensity ?? 1 } }, 'lut'); onEnd(); }}
          style={{ padding: space.md, backgroundColor: g.lut?.assetId === l.id ? colors.surface2 : colors.surface, borderRadius: 8 }}
        >
          <Text style={{ color: colors.text }}>{l.name}</Text>
          <Text style={{ color: colors.textDim, fontSize: 11 }}>{(JSON.parse(l.meta) as { size?: number }).size ?? '?'}³</Text>
        </Pressable>
      ))}
      {g.lut && (
        <Slider label={t('grade.intensity')} value={g.lut.intensity * 100} min={0} max={100} step={1} defaultValue={100} format={(v) => `${v.toFixed(0)}%`}
          onChange={(v) => onSet({ lut: { assetId: g.lut!.assetId, intensity: v / 100 } }, 'lut-intensity')} onEnd={onEnd} />
      )}
    </View>
  );
}

function PresetTab({ clip }: { clip: VideoClip }) {
  const { t } = useTranslation();
  const run = useEditor((s) => s.run);
  const [presets, setPresets] = useState<LibraryItem[]>([]);
  const [name, setName] = useState('');
  const reload = () => void listLibrary('preset').then(setPresets);
  useEffect(reload, []);
  return (
    <View style={{ gap: space.sm }}>
      <Row>
        <TextInput
          value={name}
          onChangeText={setName}
          placeholder={t('grade.presetName')}
          placeholderTextColor={colors.textDim}
          style={{ flex: 1, minHeight: 44, color: colors.text, backgroundColor: colors.surface, borderRadius: 8, paddingHorizontal: space.md }}
        />
        <Button label={t('common.save')} kind="primary" disabled={!name.trim()} onPress={() => void savePreset(name.trim(), clip.grade).then(() => { setName(''); reload(); })} />
      </Row>
      {presets.map((p) => {
        const grade = { ...defaultGrade(), ...(JSON.parse(p.data ?? '{}') as Grade) };
        return (
          <View key={p.id} style={{ padding: space.md, backgroundColor: colors.surface, borderRadius: 8, gap: space.sm }}>
            <Text style={{ color: colors.text, fontWeight: '600' }}>{p.name}</Text>
            <Row>
              <Button label={t('grade.applyClip')} onPress={() => run('apply preset', (d) => timeline.applyGrade(d, grade, [clip.id]))} />
              <Button label={t('grade.applyAll')} onPress={() => run('apply preset', (d) => timeline.applyGrade(d, grade, 'all'))} />
            </Row>
          </View>
        );
      })}
    </View>
  );
}
