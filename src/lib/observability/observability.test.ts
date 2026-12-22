import { DrizzleQueryError } from "drizzle-orm/errors";
import { AccessDenied, InvalidCheck, UnknownAction } from "@auth/core/errors";
import type { ErrorEvent } from "@sentry/nextjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

import { scrubEvent, scrubText } from "./scrub";

const { captureException, flush, after } = vi.hoisted(() => ({
  captureException: vi.fn(),
  flush: vi.fn(async () => true),
  after: vi.fn((task: () => Promise<void>) => { void task(); }),
}));
vi.mock("@sentry/nextjs", () => ({ captureException, flush }));
vi.mock("next/server", () => ({ after }));

async function load(environment = "production") {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "https://key@example.test/1");
  vi.stubEnv("NEXT_PUBLIC_DEPLOY_ENV", environment);
  return { ...(await import("./report-error")), ...(await import("./report-auth-error")) };
}
const settle = () => vi.waitFor(() => expect(flush).toHaveBeenCalled());
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => { vi.clearAllMocks(); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("scrubbing", () => {
  it("removes the values bound to a failed query but keeps the query", () => {
    const error = new DrizzleQueryError("select * from users where email = $1", ["ana@example.com", "Ana\nSouza"], new Error("timeout"));
    const text = scrubText(error.message);
    expect(text).toContain("select * from users where email = $1");
    expect(text).not.toMatch(/ana|souza/i);
  });

  it.each([
    ["falha em ana.souza+x@example.com.br", "falha em [email]"],
    ["canal UCabcdefghijklmnopqrstuv ausente", "canal [canal] ausente"],
    ["postgresql://user:secret@host/db", "[credencial]@host/db"],
    ["Bearer abc.def-123", "Bearer [removido]"],
    ["GET /api/x?creator=ana&token=1 falhou", "GET /api/x falhou"],
    ['invalid input syntax for type integer: "Ana"', "invalid input syntax for type integer: [removido]"],
    ["Cannot read properties of undefined (reading 'id')", "Cannot read properties of undefined (reading 'id')"],
  ])("%s", (input, output) => expect(scrubText(input)).toBe(output));

  it("keeps what locates the failure and drops who was affected", () => {
    const event = scrubEvent({
      type: undefined,
      environment: "production",
      user: { email: "ana@example.com", ip_address: "10.0.0.1" },
      extra: { body: "segredo" },
      breadcrumbs: [{ message: "segredo" }],
      tags: { scope: "bets-api" },
      request: { method: "POST", url: "https://ludylops.live/api/x?email=ana", headers: { authorization: "segredo" }, cookies: { session: "segredo" }, data: "segredo" },
      exception: { values: [{ type: "Error", value: "ana@example.com", stacktrace: { frames: [{ filename: "a.ts", lineno: 3, vars: { name: "segredo" } }] } }] },
      contexts: { nextjs: { request_path: "/x?email=ana@example.com" } },
    } as ErrorEvent);
    expect(JSON.stringify(event)).not.toMatch(/segredo|ana@|10\.0\.0\.1|email=/);
    expect(event).toMatchObject({ environment: "production", tags: { scope: "bets-api" }, request: { method: "POST", url: "https://ludylops.live/api/x" } });
    expect(event.exception?.values?.[0].stacktrace?.frames?.[0]).toEqual({ filename: "a.ts", lineno: 3 });
  });
});

describe("reporting", () => {
  it("sends the error with its scope after the reply", async () => {
    const { reportError } = await load();
    const error = new Error("boom");
    reportError("bets-api", error);
    await settle();
    expect(after).toHaveBeenCalledOnce();
    expect(captureException).toHaveBeenCalledWith(error, { level: "error", tags: { scope: "bets-api" } });
  });

  it("still sends outside a request and never throws", async () => {
    const { reportError } = await load();
    after.mockImplementationOnce(() => { throw new Error("outside a request"); });
    captureException.mockImplementationOnce(() => { throw new Error("sentry down"); });
    expect(() => reportError("x", new Error("boom"))).not.toThrow();
    await vi.waitFor(() => expect(captureException).toHaveBeenCalled());
  });

  it("stays off outside Vercel and for invalid input", async () => {
    (await load("")).reportError("x", new Error("boom"));
    const { reportError } = await load();
    reportError("x", new ZodError([]));
    reportError("x", new SyntaxError("json"));
    await pause();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("separates failures from business refusals", async () => {
    const { isInfrastructureError } = await load();
    expect(isInfrastructureError(new Error("insufficient_balance"))).toBe(false);
    expect(isInfrastructureError(new DrizzleQueryError("select 1", [], new Error("x")))).toBe(true);
    expect(isInfrastructureError(Object.assign(new Error("x"), { code: "42P01" }))).toBe(true);
    expect(isInfrastructureError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
    expect(isInfrastructureError(Object.assign(new Error("x"), { code: "bet_closed" }))).toBe(false);
    expect(isInfrastructureError(new TypeError("x"))).toBe(true);
    expect(isInfrastructureError(new Error("wrapped", { cause: new TypeError("x") }))).toBe(true);
  });
});

describe("sign-in errors", () => {
  it("ignores direct visits and refusals", async () => {
    const { reportAuthError } = await load();
    reportAuthError(new UnknownAction("Unsupported action"));
    reportAuthError(new AccessDenied("AccessDenied"));
    await pause();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("records an expired attempt as a warning, with its reason in the log", async () => {
    const { reportAuthError } = await load();
    const error = new InvalidCheck("state value could not be parsed", { cause: new InvalidCheck("state cookie was missing") });
    reportAuthError(error);
    await settle();
    expect(captureException).toHaveBeenCalledWith(error, expect.objectContaining({ level: "warning" }));
    expect(vi.mocked(console.error).mock.calls[0][1]).toContain("state cookie was missing");
  });
});
