import type { Instrumentation } from "next";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") await import("./sentry.server.config");
}

export const onRequestError: Instrumentation.onRequestError = async (...args) => {
  const { captureRequestError } = await import("@sentry/nextjs");
  await captureRequestError(...args);
};
