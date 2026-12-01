import '../lib/i18n';
import { setRandomSource } from '@klipr/project-model';
import * as Crypto from 'expo-crypto';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { restoreSession } from '../lib/auth';
import { initSentry, Sentry } from '../lib/sentry';
import { flushSaves } from '../lib/storage/projects';
import { startSyncLoop } from '../lib/sync';
import { colors } from '../ui/theme';

initSentry();
setRandomSource((bytes) => bytes.set(Crypto.getRandomBytes(bytes.length)));

function RootLayout() {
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
