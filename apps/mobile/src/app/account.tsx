import { GoogleSignin } from '@react-native-google-signin/google-signin';
import * as AppleAuthentication from 'expo-apple-authentication';
import * as Crypto from 'expo-crypto';
import { router } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Platform, ScrollView, Text, TextInput } from 'react-native';
import { AuthError, deleteAccount, login, loginWithApple, loginWithGoogle, logout, register, useSession } from '../lib/auth';
import { config } from '../lib/config';
import { kvGet, kvSet } from '../lib/storage/db';
import { Button, Row } from '../ui/controls';
import { colors, font, space } from '../ui/theme';

async function deviceId(): Promise<string> {
  const existing = await kvGet('device.id');
  if (existing) return existing;
  const id = Crypto.randomUUID();
  await kvSet('device.id', id);
  return id;
}

export default function Account() {
  const { t } = useTranslation();
  const me = useSession((s) => s.me);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const attempt = async (fn: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      const code = e instanceof AuthError ? e.code : 'network';
      setError(t(`account.errors.${code}`, { defaultValue: code }));
    } finally {
      setBusy(false);
    }
  };

  const google = () =>
    attempt(async () => {
      GoogleSignin.configure({ webClientId: config.googleWebClientId });
      await GoogleSignin.hasPlayServices();
      const r = await GoogleSignin.signIn();
      const token = r.type === 'success' ? r.data.idToken : null;
      if (!token) throw new AuthError('cancelled');
      await loginWithGoogle(token, await deviceId());
    });

  const apple = () =>
    attempt(async () => {
      const raw = Crypto.randomUUID();
      const hashed = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, raw);
      const cred = await AppleAuthentication.signInAsync({
        requestedScopes: [AppleAuthentication.AppleAuthenticationScope.FULL_NAME, AppleAuthentication.AppleAuthenticationScope.EMAIL],
        nonce: hashed,
      });
      if (!cred.identityToken) throw new AuthError('cancelled');
      const name = [cred.fullName?.givenName, cred.fullName?.familyName].filter(Boolean).join(' ');
      await loginWithApple(cred.identityToken, raw, name, await deviceId());
    });

  if (me) {
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md }} keyboardShouldPersistTaps="handled">
        <Text style={{ color: colors.text, fontSize: font.xl, fontWeight: '700' }}>{me.name || t('account.title')}</Text>
        <Text style={{ color: colors.textDim }}>{me.pro ? t('account.pro') : t('account.free')}</Text>
        {!me.pro && <Button label={t('account.upgrade')} kind="primary" onPress={() => router.push('/paywall')} />}
        <Button label={t('account.logout')} onPress={() => void logout()} />
        <Button
          label={t('account.deleteAccount')}
          kind="danger"
          onPress={() =>
            Alert.alert(t('account.deleteAccount'), t('account.deleteConfirm'), [
              { text: t('common.cancel'), style: 'cancel' },
              { text: t('common.delete'), style: 'destructive', onPress: () => void attempt(deleteAccount) },
            ])
          }
          testID="delete-account"
        />
        {error && <Text style={{ color: colors.danger }}>{error}</Text>}
      </ScrollView>
    );
  }

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md }} keyboardShouldPersistTaps="handled">
      <Text style={{ color: colors.text, fontSize: font.xl, fontWeight: '700' }}>{t('account.title')}</Text>
      <TextInput value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="email" placeholder={t('account.email')} placeholderTextColor={colors.textDim}
        style={{ minHeight: 44, color: colors.text, backgroundColor: colors.surface, borderRadius: 8, paddingHorizontal: space.md }} accessibilityLabel={t('account.email')} />
      <TextInput value={password} onChangeText={setPassword} secureTextEntry autoComplete="password" placeholder={t('account.password')} placeholderTextColor={colors.textDim}
        style={{ minHeight: 44, color: colors.text, backgroundColor: colors.surface, borderRadius: 8, paddingHorizontal: space.md }} accessibilityLabel={t('account.password')} />
      {error && <Text style={{ color: colors.danger }}>{error}</Text>}
      <Row>
        <Button label={t('account.login')} kind="primary" disabled={busy} onPress={() => void attempt(async () => login(email.trim(), password, await deviceId()))} style={{ flex: 1 }} />
        <Button label={t('account.register')} disabled={busy} onPress={() => void attempt(async () => register(email.trim(), password, '', await deviceId()))} style={{ flex: 1 }} />
      </Row>
      <Button label={t('account.google')} disabled={busy} onPress={() => void google()} />
      {Platform.OS === 'ios' && <Button label={t('account.apple')} disabled={busy} onPress={() => void apple()} />}
    </ScrollView>
  );
}
