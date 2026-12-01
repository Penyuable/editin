import {
  fetchProducts,
  finishTransaction,
  getAvailablePurchases,
  getTransactionJwsIOS,
  initConnection,
  purchaseErrorListener,
  purchaseUpdatedListener,
  requestPurchase,
  type Purchase,
} from 'expo-iap';
import { Platform } from 'react-native';
import type { PurchaseReceipt, StoreAdapter, StoreProduct } from './billing';

/**
 * expo-iap (OpenIAP: Google Play Billing + StoreKit 2) adapter. The user id is bound to the
 * purchase (obfuscatedAccountId / appAccountToken) so the server can match webhooks to accounts.
 */
const purchases = new Map<string, Purchase>();
let connected = false;

async function toReceipt(p: Purchase): Promise<PurchaseReceipt | null> {
  purchases.set(p.id, p);
  if (Platform.OS === 'android') {
    return p.purchaseToken ? { platform: 'google', productId: p.productId, purchaseToken: p.purchaseToken } : null;
  }
  const jws = (await getTransactionJwsIOS(p.id)) ?? p.purchaseToken ?? null;
  return jws ? { platform: 'apple', productId: p.productId, signedTransaction: jws } : null;
}

function waitForPurchase(productId: string, timeoutMs = 300_000): Promise<Purchase | null> {
  return new Promise((resolve, reject) => {
    const done = (fn: () => void) => {
      clearTimeout(timer);
      ok.remove();
      err.remove();
      fn();
    };
    const ok = purchaseUpdatedListener((p) => {
      if (p.productId === productId) done(() => resolve(p));
    });
    const err = purchaseErrorListener((e) => done(() => (String(e.code).includes('cancel') ? resolve(null) : reject(new Error(e.message)))));
    const timer = setTimeout(() => done(() => resolve(null)), timeoutMs);
  });
}

export const storeAdapter: StoreAdapter = {
  async connect() {
    if (!connected) connected = !!(await initConnection());
  },

  async products(ids) {
    const list = ((await fetchProducts({ skus: ids, type: 'subs' })) ?? []) as { id: string; title: string; displayPrice: string }[];
    return list.map((p): StoreProduct => ({ id: p.id, title: p.title, price: p.displayPrice }));
  },

  async purchase(productId, accountToken) {
    const pending = waitForPurchase(productId);
    const result = await requestPurchase({
      type: 'subs',
      request: {
        apple: { sku: productId, appAccountToken: accountToken },
        google: { skus: [productId], obfuscatedAccountId: accountToken },
      },
    });
    const direct = Array.isArray(result) ? result.find((p) => p.productId === productId) : result;
    const p = direct ?? (await pending);
    return p ? toReceipt(p) : null;
  },

  async finish(receipt) {
    const p = [...purchases.values()].find((x) => x.productId === receipt.productId);
    if (p) await finishTransaction({ purchase: p, isConsumable: false });
  },

  async restore() {
    const out: PurchaseReceipt[] = [];
    for (const p of (await getAvailablePurchases()) ?? []) {
      const r = await toReceipt(p);
      if (r) out.push(r);
    }
    return out;
  },
};
