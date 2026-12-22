import { scrubEvent } from "./scrub";

/** Public address of the Sentry project. Without it, or outside Vercel, nothing is sent. */
export const sentryDsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
const environment = process.env.NEXT_PUBLIC_DEPLOY_ENV;
export const isErrorReportingEnabled = Boolean(sentryDsn && environment);

/** Errors only: no tracing, replay or logs. The SDK collects everything below by default. */
export const sentryOptions = {
  dsn: sentryDsn,
  environment,
  enabled: isErrorReportingEnabled,
  maxBreadcrumbs: 0,
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    databaseQueryData: false,
    stackFrameVariables: false,
  },
  beforeSend: scrubEvent,
};
