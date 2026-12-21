import { reportError } from "./report-error";

// Someone opened a sign-in address directly, or was refused access. Nothing failed.
const ignored = new Set(["UnknownAction", "AccessDenied"]);
// Expired, repeated or cancelled attempts. Worth counting, not worth an alert.
const expected = new Set(["InvalidCheck", "OAuthCallbackError"]);

/** Auth.js wraps the reason either in `cause` or in `cause.err`. */
function rootCause(error: Error) {
  if (error.cause instanceof Error) return error.cause;
  const wrapped = (error.cause as { err?: unknown } | undefined)?.err;
  return wrapped instanceof Error ? wrapped : null;
}

export function reportAuthError(error: Error) {
  const type = "type" in error ? String(error.type) : error.name;
  const cause = rootCause(error);
  console.error(`[auth][error] ${type}: ${error.message}`, cause ? `Cause: ${cause.message}` : "");
  if (ignored.has(type)) return;
  reportError("auth", cause && !(error.cause instanceof Error) ? cause : error, expected.has(type) ? "warning" : "error");
}
