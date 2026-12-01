import { VideoEngine, VideoEngineView, type EngineStats } from '@klipr/engine-js';
import { newProject, timeline, type Project } from '@klipr/project-model';
import * as Clipboard from 'expo-clipboard';
import { Paths } from 'expo-file-system';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, Text, View } from 'react-native';
import { useEditor } from '../lib/engine';
import { importFromGallery } from '../lib/media';
import { importLut } from '../lib/storage/library';
import { formatCube, makeLut } from '@klipr/shaders';
import { Button } from '../ui/controls';
import { colors, font, space } from '../ui/theme';

type Sample = EngineStats & { t: number };

/**
 * Benchmark page (TUGAS 1.4): records preview fps, dropped frames, frame time, RAM, seek
 * latency and export time for the spike scenario (1 clip + exposure + curves + LUT + 2 effects).
 * Results are only valid on physical devices (WARN-13); copy them into docs/spike-report.md.
 */
export default function Benchmark() {
  const { t } = useTranslation();
  const [samples, setSamples] = useState<Sample[]>([]);
  const [running, setRunning] = useState(false);
  const [exportMs, setExportMs] = useState<number | null>(null);
  const doc = useEditor((s) => s.doc);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearInterval(timer.current);
    VideoEngine.pause();
  }, []);

  const setup = async () => {
    const p: Project = newProject('Benchmark', '16:9');
    useEditor.getState().open(p);
    await importFromGallery(() => undefined);
    const clip = useEditor.getState().doc?.project.tracks[0]?.clips[0];
    if (!clip) return;
    // Spike scenario: exposure + curve + 33-point 3D LUT + 2 effects (TUGAS 1.2).
    const cube = formatCube(makeLut(33, 'Bench Teal Orange', (r, g, b) => [Math.min(1, r * 0.92 + 0.06 * g), Math.min(1, g * 0.97 + 0.02), Math.min(1, b * 0.88 + 0.08 * (1 - r))]));
    const src = `${Paths.cache.uri.replace(/\/$/, '')}/bench_33.cube`;
    await VideoEngine.writeFileAtomic(src, cube);
    const lut = await importLut(src, 'Bench 33');
    useEditor.getState().run('bench grade', (d) => {
      timeline.setGrade(d, clip.id, { exposure: 0.3, contrast: 0.2, curves: { master: [[0, 0], [0.25, 0.2], [0.75, 0.82], [1, 1]] }, lut: { assetId: lut.id, intensity: 0.8 } });
      timeline.addEffect(d, clip.id, 'vignette');
      timeline.addEffect(d, clip.id, 'grain');
    });
  };

  const run = async () => {
    setSamples([]);
    setRunning(true);
    VideoEngine.resetStats();
    VideoEngine.seek(0, true);
    // Measure one exact seek.
    await new Promise((r) => setTimeout(r, 500));
    VideoEngine.seek(1, true);
    await new Promise((r) => setTimeout(r, 500));
    VideoEngine.play();
    const started = Date.now();
    timer.current = setInterval(() => {
      const s = VideoEngine.getStats();
      setSamples((xs) => [...xs, { ...s, t: (Date.now() - started) / 1000 }]);
      if (Date.now() - started > 20_000) {
        clearInterval(timer.current!);
        VideoEngine.pause();
        setRunning(false);
      }
    }, 1000);
  };

  const runExport = async () => {
    const out = `${Paths.cache.uri.replace(/\/$/, '')}/bench_${Date.now()}.mp4`;
    const r = await VideoEngine.export({ width: 1920, height: 1080, fps: 30, codec: 'h264', bitrate: 0, watermark: false, outputUri: out });
    setExportMs(r.durationMs);
  };

  const steady = samples.slice(2);
  const avg = (k: keyof EngineStats) => (steady.length ? steady.reduce((a, s) => a + (s[k] as number), 0) / steady.length : 0);
  const last = samples[samples.length - 1];
  const report = {
    device: last?.device, previewHeight: last?.previewHeight, avgFps: avg('fps'), minFps: steady.length ? Math.min(...steady.map((s) => s.fps)) : 0,
    droppedFrames: last?.droppedFrames, frameTimeMs: avg('frameTimeMs'), maxMemoryMb: Math.max(0, ...samples.map((s) => s.memoryMb)),
    seekMs: last?.lastSeekMs, thermal: last?.thermal, exportMs, clipSeconds: doc ? doc.project.tracks[0]?.clips[0] && (doc.project.tracks[0].clips[0] as { out: number; in: number }).out - (doc.project.tracks[0].clips[0] as { out: number; in: number }).in : null,
  };

  return (
    <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <Text style={{ color: colors.text, fontSize: font.xl, fontWeight: '700' }}>{t('benchmark.title')}</Text>
      <Text style={{ color: colors.accent }}>{t('benchmark.note')}</Text>
      <View style={{ height: 200, backgroundColor: '#000' }}>
        <VideoEngineView style={{ flex: 1 }} />
      </View>
      <Button label={t('benchmark.pick')} onPress={() => void setup()} testID="bench-pick" />
      <Button label={t('benchmark.run')} kind="primary" disabled={running || !doc} onPress={() => void run()} testID="bench-run" />
      <Button label={t('benchmark.export')} disabled={running || !doc} onPress={() => void runExport()} testID="bench-export" />
      {[
        [t('benchmark.device'), report.device ?? '-'],
        [t('benchmark.fps'), `${report.avgFps.toFixed(1)} (min ${report.minFps.toFixed(0)}) @ ${report.previewHeight ?? '-'}p`],
        [t('benchmark.dropped'), String(report.droppedFrames ?? '-')],
        [t('benchmark.frameTime'), `${report.frameTimeMs.toFixed(1)} ms`],
        [t('benchmark.memory'), `${report.maxMemoryMb.toFixed(0)} MB`],
        [t('benchmark.seek'), `${(report.seekMs ?? 0).toFixed(0)} ms`],
        [t('benchmark.thermal'), report.thermal ?? '-'],
        [t('benchmark.exportTime'), exportMs !== null ? `${(exportMs / 1000).toFixed(1)} s` : '-'],
      ].map(([k, v]) => (
        <View key={k} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
          <Text style={{ color: colors.textDim }}>{k}</Text>
          <Text style={{ color: colors.text, fontVariant: ['tabular-nums'] }}>{v}</Text>
        </View>
      ))}
      <Button label={t('benchmark.copy')} onPress={() => void Clipboard.setStringAsync(JSON.stringify({ report, samples }, null, 2))} />
    </ScrollView>
  );
}
