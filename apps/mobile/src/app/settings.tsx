import { VideoEngine, type PreviewQuality } from '@klipr/engine-js';
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, Text } from 'react-native';
import { config } from '../lib/config';
import { Sentry } from '../lib/sentry';
import { kvGet, kvSet } from '../lib/storage/db';
import { Button, Segmented } from '../ui/controls';
import { colors, font, space } from '../ui/theme';

export default function Settings() {
  const { t, i18n } = useTranslation();
  const [quality, setQuality] = useState<PreviewQuality>('auto');
  useEffect(() => {
    void kvGet('preview.quality').then((q) => q && setQuality(q as PreviewQuality));
  }, []);
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md }} keyboardShouldPersistTaps="handled">
      <Text style={{ color: colors.text, fontSize: font.xl, fontWeight: '700' }}>{t('settings.title')}</Text>
      <Text style={{ color: colors.textDim }}>{t('settings.previewQuality')}</Text>
      <Segmented<PreviewQuality>
        value={quality}
        onChange={(q) => {
          setQuality(q);
          void kvSet('preview.quality', q);
          VideoEngine.setPreviewQuality(q);
        }}
        options={[{ value: 'auto', label: t('settings.auto') }, { value: 'proxy', label: t('settings.proxy') }, { value: 'full', label: t('settings.full') }]}
      />
      <Text style={{ color: colors.textDim }}>{t('settings.language')}</Text>
      <Segmented value={i18n.language === 'id' ? 'id' : 'en'} onChange={(l) => void i18n.changeLanguage(l)} options={[{ value: 'id', label: 'Bahasa Indonesia' }, { value: 'en', label: 'English' }]} />
      <Button label={t('settings.benchmark')} onPress={() => router.push('/benchmark')} testID="open-benchmark" />
      {config.appEnv !== 'production' && (
        <Button label={t('settings.sentryTest')} onPress={() => Sentry.captureException(new Error('Klipr test error (app)'))} testID="sentry-test" />
      )}
    </ScrollView>
  );
}
