import '../lib/i18n';
import { VideoEngine } from '@klipr/engine-js';
import { setRandomSource } from '@klipr/project-model';
import * as Clipboard from 'expo-clipboard';
import * as Crypto from 'expo-crypto';
import { Stack, type ErrorBoundaryProps } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, AppState, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { restoreSession } from '../lib/auth';
import { initSentry, reportError, Sentry } from '../lib/sentry';
import { flushSaves } from '../lib/storage/projects';
import { startSyncLoop } from '../lib/sync';
import { Button } from '../ui/controls';
import { colors, font, space } from '../ui/theme';

initSentry();
setRandomSource((bytes) => bytes.set(Crypto.getRandomBytes(bytes.length)));

/** A render error anywhere below shows this screen instead of closing the app. */
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const { t } = useTranslation();
  useEffect(() => {
    reportError(error, { op: 'render' });
  }, [error]);
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg, padding: space.xl, justifyContent: 'center', gap: space.md }}>
      <Text style={{ color: colors.text, fontSize: font.xl, fontWeight: '700' }}>{t('crash.screenTitle')}</Text>
      <Text style={{ color: colors.textDim }}>{t('crash.screenBody')}</Text>
      <Text style={{ color: colors.textDim, fontSize: font.sm }} numberOfLines={4}>{error.message}</Text>
      <Button label={t('common.retry')} kind="primary" onPress={() => void retry()} />
    </View>
  );
}

/** Shows the report of a native crash from the previous session once, with a copy option. */
function useLastCrashReport() {
  const { t } = useTranslation();
  useEffect(() => {
    let report: string | null = null;
    try {
      report = VideoEngine.takeLastCrash();
    } catch {
      report = null;
    }
    if (!report) return;
    const text = report;
    Alert.alert(t('crash.title'), `${t('crash.body')}\n\n${text.slice(0, 700)}`, [
      { text: t('crash.copy'), onPress: () => void Clipboard.setStringAsync(text).catch(() => undefined) },
      { text: t('common.ok') },
    ]);
  }, [t]);
}

function RootLayout() {
  useLastCrashReport();
  useEffect(() => {
    void restoreSession();
    const stopSync = startSyncLoop();
    // Make sure the last edit is on disk before the OS may kill the app (TUGAS 3.5).
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') void flushSaves();
    });
    return () => {
      stopSync();
      sub.remove();
    };
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.bg }}>
      <StatusBar style="light" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: colors.bg },
          headerTintColor: colors.text,
          contentStyle: { backgroundColor: colors.bg },
        }}
      >
        <Stack.Screen name="index" options={{ title: 'Klipr' }} />
        <Stack.Screen name="editor/[id]" options={{ headerShown: false }} />
        <Stack.Screen name="export/[id]" options={{ presentation: 'modal', title: '' }} />
        <Stack.Screen name="account" options={{ presentation: 'modal', title: '' }} />
        <Stack.Screen name="paywall" options={{ presentation: 'modal', title: '' }} />
        <Stack.Screen name="settings" options={{ title: '' }} />
        <Stack.Screen name="benchmark" options={{ title: '' }} />
      </Stack>
    </GestureHandlerRootView>
  );
}

export default Sentry.wrap(RootLayout);
