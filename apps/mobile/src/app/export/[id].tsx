import { VideoEngine } from '@klipr/engine-js';
import { File, Paths } from 'expo-file-system';
import { Asset, requestPermissionsAsync } from 'expo-media-library';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Text, View, ScrollView } from 'react-native';
import { useSession } from '../../lib/auth';
import { useEditor } from '../../lib/engine';
import { exportSize } from '../../lib/exportSize';
import { cleanStaleExports } from '../../lib/storage/exports';
import { projectDuration } from '@klipr/project-model';
import { reportError } from '../../lib/sentry';
import { Button, Segmented } from '../../ui/controls';
import { colors, font, space } from '../../ui/theme';

type Res = '720' | '1080' | '2160';

export default function ExportScreen() {
  const { t } = useTranslation();
  const project = useEditor((s) => s.doc?.project);
  // Pro comes from the server-verified /v1/me (WARN-04); signed-out users are Free.
  const pro = useSession((s) => s.me?.pro === true);
  const [res, setRes] = useState<Res>('1080');
  const [fps, setFps] = useState<'24' | '30' | '60'>(String(project?.canvas.fps === 60 ? 60 : 30) as '30');
  const [codec, setCodec] = useState<'h264' | 'hevc'>('h264');
  const [quality, setQuality] = useState<'auto' | 'high'>('auto');
  const [progress, setProgress] = useState<number | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    const sub = VideoEngine.addListener('onProgress', (e) => e.kind === 'export' && setProgress(e.progress));
    cleanStaleExports();
    return () => sub.remove();
  }, []);

  if (!project) return null;
  const size = exportSize(project.canvas, Number(res));
  const empty = projectDuration(project) <= 0;

  const start = async () => {
    setStatus(null);
    setProgress(0);
    try {
      // Optional permissions must never block or break the export itself.
      await Notifications.requestPermissionsAsync().catch(() => undefined);
      const out = `${Paths.cache.uri.replace(/\/$/, '')}/export_${project.id}_${Date.now()}.mp4`;
      const defaultBitrate = Math.round(size.width * size.height * Number(fps) * (codec === 'hevc' ? 0.06 : 0.1));
      const result = await VideoEngine.export({
        width: size.width, height: size.height, fps: Number(fps) as 24 | 30 | 60, codec,
        bitrate: quality === 'high' ? defaultBitrate * 2 : 0,
        watermark: !pro,
        outputUri: out,
      });
      let saved = false;
      try {
        const perm = await requestPermissionsAsync(true);
        if (perm.granted) {
          await Asset.create(result.uri);
          saved = true;
        }
      } catch (e) {
        reportError(e, { op: 'export.saveToGallery' });
      }
      // The gallery holds its own copy now; the cache copy would only take storage.
      if (saved) {
        try {
          new File(result.uri).delete();
        } catch (e) {
          reportError(e, { op: 'export.cleanup' });
        }
      }
      setStatus(saved ? t('export.done') : t('export.savedNoGallery'));
      await Notifications.scheduleNotificationAsync({ content: { title: t('export.notificationTitle'), body: t('export.notificationBody') }, trigger: null }).catch(() => undefined);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const cancelled = (e as { code?: unknown } | null)?.code === 'E_EXPORT_CANCELLED' || msg.includes('cancel');
      if (!cancelled) {
        setStatus(t('export.failed', { msg }));
        reportError(e, { op: 'export' });
      }
    } finally {
      setProgress(null);
    }
  };

  const busy = progress !== null;
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md }} keyboardShouldPersistTaps="handled">
      <Text style={{ color: colors.text, fontSize: font.xl, fontWeight: '700' }}>{t('export.title')}</Text>
      <Text style={{ color: colors.textDim }}>{t('export.resolution')}</Text>
      <Segmented<Res> value={res} onChange={(v) => (v === '2160' && !pro ? router.push('/paywall') : setRes(v))}
        options={[{ value: '720', label: '720p' }, { value: '1080', label: '1080p' }, { value: '2160', label: pro ? '4K' : '4K · Pro' }]} />
      <Text style={{ color: colors.textDim }}>{t('export.fps')}</Text>
      <Segmented value={fps} onChange={setFps} options={['24', '30', '60'].map((v) => ({ value: v as '24', label: v }))} />
      <Text style={{ color: colors.textDim }}>{t('export.codec')}</Text>
      <Segmented value={codec} onChange={setCodec} options={[{ value: 'h264', label: 'H.264' }, { value: 'hevc', label: 'HEVC' }]} />
      <Text style={{ color: colors.textDim }}>{t('export.bitrate')}</Text>
      <Segmented value={quality} onChange={setQuality} options={[{ value: 'auto', label: t('export.bitrateAuto') }, { value: 'high', label: t('export.bitrateHigh') }]} />
      <Text style={{ color: colors.textDim }}>{size.width}×{size.height}</Text>
      {!pro && <Text style={{ color: colors.accent }}>{t('export.watermark')}</Text>}
      {busy ? (
        <>
          <View style={{ height: 8, backgroundColor: colors.surface2, borderRadius: 4 }}>
            <View style={{ height: 8, width: `${Math.round((progress ?? 0) * 100)}%`, backgroundColor: colors.accent, borderRadius: 4 }} />
          </View>
          <Text style={{ color: colors.text }}>{t('export.progress', { pct: Math.round((progress ?? 0) * 100) })}</Text>
          <Button label={t('export.cancel')} kind="danger" onPress={() => VideoEngine.cancelExport()} testID="cancel-export" />
        </>
      ) : (
        <>
          <Button label={t('export.start')} kind="primary" disabled={empty} onPress={() => void start()} testID="start-export" />
          {empty && <Text style={{ color: colors.textDim }}>{t('editor.emptyProject')}</Text>}
        </>
      )}
      {status && <Text style={{ color: colors.text }} testID="export-status">{status}</Text>}
    </ScrollView>
  );
}
