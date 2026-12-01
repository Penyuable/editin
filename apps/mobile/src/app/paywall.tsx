import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Text, View } from 'react-native';
import { useSession } from '../lib/auth';
import { buy, PRODUCT_IDS, restorePurchases, type StoreProduct } from '../lib/billing';
import { reportError } from '../lib/sentry';
import { storeAdapter } from '../lib/billing.store';
import { Button } from '../ui/controls';
import { colors, font, space } from '../ui/theme';

/** Paywall (F-16). Pro is granted only after server-side receipt verification (WARN-04). */
export default function Paywall() {
  const { t } = useTranslation();
  const me = useSession((s) => s.me);
  const [products, setProducts] = useState<StoreProduct[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void storeAdapter.connect().then(() => storeAdapter.products(PRODUCT_IDS)).then(setProducts).catch((e: unknown) => reportError(e, { op: 'iap.products' }));
  }, []);

  if (!me) {
    return (
      <View style={{ flex: 1, padding: space.lg, gap: space.md }}>
        <Text style={{ color: colors.text, fontSize: font.xl, fontWeight: '700' }}>{t('paywall.title')}</Text>
        <Button label={t('account.login')} kind="primary" onPress={() => router.replace('/account')} />
      </View>
    );
  }

  const purchase = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const pro = await buy(storeAdapter, id, me.id);
      if (pro) router.back();
    } catch (e) {
      setError(t('paywall.failed'));
      reportError(e, { op: 'iap.buy' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ flex: 1, padding: space.lg, gap: space.md }}>
      <Text style={{ color: colors.text, fontSize: font.xl, fontWeight: '700' }}>{t('paywall.title')}</Text>
      <Text style={{ color: colors.textDim }}>{t('paywall.benefits')}</Text>
      {products.map((p) => (
        <Button key={p.id} label={`${p.title} · ${p.price}`} kind="primary" disabled={busy} onPress={() => void purchase(p.id)} />
      ))}
      <Button label={t('account.restore')} disabled={busy} onPress={() => void restorePurchases(storeAdapter).catch((e) => reportError(e, { op: 'iap.restore' }))} />
      {busy && (
        <View style={{ flexDirection: 'row', gap: space.sm, alignItems: 'center' }}>
          <ActivityIndicator color={colors.accent} />
          <Text style={{ color: colors.text }}>{t('paywall.verifying')}</Text>
        </View>
      )}
      {error && <Text style={{ color: colors.danger }}>{error}</Text>}
    </View>
  );
}
