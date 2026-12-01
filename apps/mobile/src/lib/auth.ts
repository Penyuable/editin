import { createApiClient, type Me, type TokenPair } from '@klipr/api-client';
import * as SecureStore from 'expo-secure-store';
import { create } from 'zustand';
import { config } from './config';

/**
 * Session (TUGAS 6.1). Tokens are stored only in the Keychain / Android Keystore via
 * expo-secure-store — never AsyncStorage, never logged (WARN-16). Pro status always comes
 * from the server (/v1/me), never from the client (WARN-04).
 */
const KEY = 'klipr.session.v1';

type Stored = { accessToken: string; accessTokenExpiresAt: string; refreshToken: string };

type SessionState = {
  me: Me | null;
  ready: boolean;
  setMe: (me: Me | null) => void;
};

export const useSession = create<SessionState>((set) => ({ me: null, ready: false, setMe: (me) => set({ me, ready: true }) }));

let cached: Stored | null = null;
let refreshing: Promise<boolean> | null = null;

async function readStored(): Promise<Stored | null> {
  if (cached) return cached;
  const raw = await SecureStore.getItemAsync(KEY);
  cached = raw ? (JSON.parse(raw) as Stored) : null;
  return cached;
}

async function store(t: Stored | null): Promise<void> {
  cached = t;
  if (t) await SecureStore.setItemAsync(KEY, JSON.stringify(t), { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });
  else await SecureStore.deleteItemAsync(KEY);
}

export const api = createApiClient({
  baseUrl: config.apiUrl,
  getAccessToken: async () => (await readStored())?.accessToken ?? null,
  onUnauthorized: () => refresh(),
});

async function adopt(pair: TokenPair): Promise<Me> {
  await store({ accessToken: pair.accessToken, accessTokenExpiresAt: pair.accessTokenExpiresAt, refreshToken: pair.refreshToken });
  useSession.getState().setMe(pair.user);
  return pair.user;
}

/** Rotate tokens once; concurrent callers share the same refresh. */
export function refresh(): Promise<boolean> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const s = await readStored();
    if (!s) return false;
    const r = await api.POST('/v1/auth/refresh', { body: { refreshToken: s.refreshToken } });
    if (r.data) {
      await adopt(r.data);
      return true;
    }
    if (r.response.status === 401) {
      await store(null);
      useSession.getState().setMe(null);
    }
    return false;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

export class AuthError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function unwrap(p: Promise<{ data?: TokenPair; error?: { error: { code: string } } }>): Promise<Me> {
  try {
    const r = await p;
    if (r.data) return adopt(r.data);
    throw new AuthError(r.error?.error.code ?? 'unknown');
  } catch (e) {
    if (e instanceof AuthError) throw e;
    throw new AuthError('network');
  }
}

export const login = (email: string, password: string, deviceId: string) =>
  unwrap(api.POST('/v1/auth/login', { body: { email, password, deviceId } }) as never);
export const register = (email: string, password: string, name: string, deviceId: string) =>
  unwrap(api.POST('/v1/auth/register', { body: { email, password, name, deviceId } }) as never);
export const loginWithGoogle = (idToken: string, deviceId: string) =>
  unwrap(api.POST('/v1/auth/oauth/google', { body: { idToken, deviceId } }) as never);
export const loginWithApple = (idToken: string, nonce: string, name: string, deviceId: string) =>
  unwrap(api.POST('/v1/auth/oauth/apple', { body: { idToken, nonce, name, deviceId } }) as never);

export async function logout(): Promise<void> {
  const s = await readStored();
  if (s) await api.POST('/v1/auth/logout', { body: { refreshToken: s.refreshToken } }).catch(() => undefined);
  await store(null);
  useSession.getState().setMe(null);
}

/** Permanently delete the account and its server data (store policy / UU PDP). */
export async function deleteAccount(): Promise<void> {
  const r = await api.DELETE('/v1/me', { body: { confirm: 'DELETE' } });
  if (!r.response.ok) throw new AuthError(r.error?.error.code ?? 'network');
  await store(null);
  useSession.getState().setMe(null);
}

/** Restore the session at startup and refresh the server-side Pro flag. */
export async function restoreSession(): Promise<void> {
  if (!(await readStored())) {
    useSession.getState().setMe(null);
    return;
  }
  try {
    const r = await api.GET('/v1/me');
    useSession.getState().setMe(r.data ?? null);
  } catch {
    useSession.getState().setMe(useSession.getState().me); // offline: keep last known
  }
}

export async function isSignedIn(): Promise<boolean> {
  return (await readStored()) !== null;
}
