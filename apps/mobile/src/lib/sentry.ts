import * as Sentry from '@sentry/react-native';
import { config } from './config';

/**
 * Crash/error reporting (PRD observability). No PII: emails, tokens and media paths are never
 * attached (WARN-16); breadcrumbs from console are dropped because they may contain paths.
 */
export function initSentry(): void {
  if (!config.sentryDsn) return;
  Sentry.init({
    dsn: config.sentryDsn,
    environment: config.appEnv,
    sendDefaultPii: false,
    tracesSampleRate: config.appEnv === 'production' ? 0.05 : 0.5,
    beforeBreadcrumb: (b) => (b.category === 'console' ? null : b),
    beforeSend: (event) => {
      if (event.user) event.user = { id: event.user.id };
      return scrub(event);
    },
  });
}

const PATH_RE = /(file|content):\/\/[^\s"']+/g;
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.]+/g;

function scrub<T>(event: T): T {
  return JSON.parse(JSON.stringify(event).replace(PATH_RE, '<path>').replace(EMAIL_RE, '<email>')) as T;
}

export function reportError(e: unknown, context?: Record<string, string>): void {
  if (!config.sentryDsn) return;
  Sentry.captureException(e, context ? { tags: context } : undefined);
}

export { Sentry };
