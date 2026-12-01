import createClient, { type Middleware } from 'openapi-fetch';
import type { components, paths } from './schema.gen';

export type { paths, components };
export type Schemas = components['schemas'];
export type TokenPair = Schemas['TokenPair'];
export type Me = Schemas['Me'];
export type Project = Schemas['Project'];
export type ProjectSummary = Schemas['ProjectSummary'];
export type Asset = Schemas['Asset'];
export type ApiError = Schemas['Error'];

export type ApiClientOptions = {
  baseUrl: string;
  /** Returns the current access token, or null when signed out. */
  getAccessToken: () => Promise<string | null>;
  /** Called once on 401; should refresh tokens and return true if a retry makes sense. */
  onUnauthorized?: () => Promise<boolean>;
  fetch?: typeof fetch;
};

/** Typed API client with bearer auth and a single refresh-and-retry on 401. */
export function createApiClient(opts: ApiClientOptions) {
  const client = createClient<paths>({ baseUrl: opts.baseUrl, fetch: opts.fetch });
  const retried = new WeakSet<Request>();
  const auth: Middleware = {
    async onRequest({ request }) {
      const token = await opts.getAccessToken();
      if (token && !request.headers.has('Authorization')) request.headers.set('Authorization', `Bearer ${token}`);
      return request;
    },
    async onResponse({ request, response }) {
      if (response.status !== 401 || !opts.onUnauthorized || retried.has(request) || request.url.includes('/v1/auth/')) return response;
      const ok = await opts.onUnauthorized();
      if (!ok) return response;
      const token = await opts.getAccessToken();
      const retry = new Request(request, { headers: new Headers(request.headers) });
      if (token) retry.headers.set('Authorization', `Bearer ${token}`);
      retried.add(retry);
      return (opts.fetch ?? fetch)(retry);
    },
  };
  client.use(auth);
  return client;
}

export type ApiClient = ReturnType<typeof createApiClient>;
