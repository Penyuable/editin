import Constants from 'expo-constants';

type Extra = { apiUrl?: string; sentryDsn?: string; appEnv?: 'dev' | 'staging' | 'production' };

const extra = (Constants.expoConfig?.extra ?? {}) as Extra;

/**
 * Runtime config. Values come from app.config / EAS environment (EXPO_PUBLIC_* at build time).
 * No secrets live in the app (WARN-03): the API URL and Sentry DSN are public identifiers.
 */
export const config = {
  apiUrl: process.env.EXPO_PUBLIC_API_URL ?? extra.apiUrl ?? 'http://10.0.2.2:8080',
  sentryDsn: process.env.EXPO_PUBLIC_SENTRY_DSN ?? extra.sentryDsn ?? '',
  appEnv: (process.env.EXPO_PUBLIC_APP_ENV ?? extra.appEnv ?? 'dev') as 'dev' | 'staging' | 'production',
  googleWebClientId: process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID ?? '',
  iapProducts: ['klipr_pro_monthly', 'klipr_pro_yearly'],
};
