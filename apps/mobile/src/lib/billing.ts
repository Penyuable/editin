import { api, restoreSession } from './auth';
import { config } from './config';

/**
 * In-app purchases (TUGAS 6.3). The store purchase only produces a receipt; Pro is granted
 * exclusively by the backend after verifying it with Google Play / the App Store (WARN-04).
 * The client never sets Pro locally: after verification it re-reads /v1/me.
 */
export type StoreProduct = { id: string; title: string; price: string };

export type PurchaseReceipt =
  | { platform: 'google'; productId: string; purchaseToken: string }
  | { platform: 'apple'; productId: string; signedTransaction: string };

/** Store adapter (implemented with expo-iap in billing.store.ts; mocked in tests). */
export type StoreAdapter = {
  connect: () => Promise<void>;
  products: (ids: string[]) => Promise<StoreProduct[]>;
  /** Starts the purchase flow; `accountToken` (user id) is bound to the purchase. */
  purchase: (productId: string, accountToken: string) => Promise<PurchaseReceipt | null>;
  /** Acknowledge/finish after the server verified it. */
  finish: (receipt: PurchaseReceipt) => Promise<void>;
  restore: () => Promise<PurchaseReceipt[]>;
};

export class BillingError extends Error {}

export async function verifyWithServer(r: PurchaseReceipt): Promise<boolean> {
  const res = await api.POST('/v1/billing/verify', {
    body: r.platform === 'google'
      ? { platform: 'google', productId: r.productId, purchaseToken: r.purchaseToken }
      : { platform: 'apple', productId: r.productId, signedTransaction: r.signedTransaction },
  });
  if (!res.data) throw new BillingError(`verify failed (${res.response.status})`);
  return res.data.pro;
}

export async function buy(store: StoreAdapter, productId: string, userId: string): Promise<boolean> {
  await store.connect();
  const receipt = await store.purchase(productId, userId);
  if (!receipt) return false;
  const pro = await verifyWithServer(receipt);
  // Finish only after the server stored the entitlement so an interrupted flow can be retried.
  await store.finish(receipt);
  await restoreSession();
  return pro;
}

export async function restorePurchases(store: StoreAdapter): Promise<boolean> {
  await store.connect();
  let pro = false;
  for (const r of await store.restore()) {
    try {
      pro = (await verifyWithServer(r)) || pro;
    } catch {
      /* receipts of other accounts / expired ones are ignored */
    }
  }
  await restoreSession();
  return pro;
}

export const PRODUCT_IDS = config.iapProducts;
