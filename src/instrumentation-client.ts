import * as Sentry from "@sentry/nextjs";
import { sentryOptions } from "@/lib/observability/sentry-options";

Sentry.init({
  ...sentryOptions,
  denyUrls: [/^(chrome|moz|safari(-web)?)-extension:\/\//],
  ignoreErrors: ["ResizeObserver loop"],
});
