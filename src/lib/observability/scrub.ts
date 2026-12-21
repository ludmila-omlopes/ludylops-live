import type { ErrorEvent } from "@sentry/nextjs";

const rules: [RegExp, string][] = [
  // Drizzle appends the bound values (emails, names, balances) to the message of a failed query.
  [/\nparams:[\s\S]*$/, "\nparams: [removido]"],
  // PostgreSQL quotes the rejected value.
  [/(invalid input [^"]*): "[^\n]*"/g, "$1: [removido]"],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@/gi, "[credencial]@"],
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]"],
  [/\bUC[\w-]{22}\b/g, "[canal]"],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, "$1 [removido]"],
  [/\beyJ[\w-]+\.[\w.-]+/g, "[token]"],
  [/\?[^\s"'`<>)]*=[^\s"'`<>)]*/g, ""],
];

export function scrubText(text: string) {
  return rules.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}

function scrubValue(value: unknown): unknown {
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scrubValue(entry)]));
  return value;
}

/** Last step before an event leaves: keeps what locates the failure, drops who was affected. */
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  const { user: _user, extra: _extra, breadcrumbs: _breadcrumbs, server_name: _serverName, request, ...rest } = event;
  void [_user, _extra, _breadcrumbs, _serverName];
  for (const exception of rest.exception?.values ?? []) {
    if (exception.value) exception.value = scrubText(exception.value);
    for (const frame of exception.stacktrace?.frames ?? []) delete frame.vars;
  }
  return {
    ...rest,
    ...(rest.message ? { message: scrubText(rest.message) } : {}),
    ...(rest.transaction ? { transaction: scrubText(rest.transaction) } : {}),
    ...(rest.contexts ? { contexts: scrubValue(rest.contexts) as ErrorEvent["contexts"] } : {}),
    ...(rest.tags ? { tags: scrubValue(rest.tags) as ErrorEvent["tags"] } : {}),
    ...(request ? { request: { method: request.method, url: request.url?.split(/[?#]/)[0] } } : {}),
  };
}
