import { after } from "next/server";
import { ZodError } from "zod";
import { isErrorReportingEnabled } from "./sentry-options";

type Level = "error" | "warning";

/**
 * Reports a failure that a route catches and turns into a 5xx reply, which Sentry cannot see by itself.
 * `scope` names the route or feature. Never pass viewer data: only the error and the scope are sent.
 */
export function reportError(scope: string, error: unknown, level: Level = "error") {
  if (!isErrorReportingEnabled || error instanceof ZodError || error instanceof SyntaxError) return;
  const send = async () => {
    try {
      const Sentry = await import("@sentry/nextjs");
      Sentry.captureException(error, { level, tags: { scope } });
      await Sentry.flush(2_000);
    } catch { /* Reporting must never break the request. */ }
  };
  // Runs after the reply is sent; outside a request there is nothing to wait for.
  try { after(send); } catch { void send(); }
}

/** Database, network and programming failures, as opposed to business rules thrown as plain errors. */
export function isInfrastructureError(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError || error instanceof AggregateError) return true;
  // Drizzle query errors carry the query; PostgreSQL and network errors carry a code.
  if ("query" in error || ("code" in error && typeof error.code === "string" && /^([0-9A-Z]{5}|E[A-Z]+)$/.test(error.code))) return true;
  return error.cause instanceof Error && isInfrastructureError(error.cause);
}

/** For places where the caught error may be an ordinary refusal, such as an insufficient balance. */
export function reportInfrastructureError(scope: string, error: unknown) {
  if (isInfrastructureError(error)) reportError(scope, error);
}

/** `promise.catch(reportAndUse("scope", null))` */
export function reportAndUse<T>(scope: string, fallback: T) {
  return (error: unknown): T => {
    reportInfrastructureError(scope, error);
    return fallback;
  };
}
