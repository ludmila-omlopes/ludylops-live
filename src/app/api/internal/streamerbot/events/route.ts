import { ZodError } from "zod";

import { fail, ok } from "@/lib/api";
import { guardVerifiedModules } from "@/lib/creators/module-access";
import { ingestStreamerbotEvent } from "@/lib/db/repository";
import { streamerbotEventSchema } from "@/lib/streamerbot/schemas";
import { authenticateStreamerbotRequest, authorizeStreamerbotOperation } from "@/lib/streamerbot/authenticate";
import { isInfrastructureError, reportError } from "@/lib/observability/report-error";

export async function POST(request: Request) {
  const authentication = await authenticateStreamerbotRequest(request);
  if (!authentication.ok) return authentication.response;
  const denied = await authorizeStreamerbotOperation(authentication, "events");
  if (denied) return denied;
  const raw = authentication.raw;

  try {
    const payload = streamerbotEventSchema.parse(JSON.parse(raw));
    if (payload.eventType === "like_count_update") {
      const denied = await guardVerifiedModules(authentication, ["points", "obs_overlays"]);
      if (denied) return denied;
    }
    const result = await ingestStreamerbotEvent(payload);
    console.info("[streamerbot/events] Processed event.", {
      eventId: payload.eventId,
      eventType: payload.eventType,
      result,
    });
    return ok(result);
  } catch (error) {
    console.error("[streamerbot/events] Failed to process payload.", error);
    // Nothing was saved, so the sender can repeat the same eventId. A 400 would mean repeating is useless.
    if (!(error instanceof ZodError) && !(error instanceof SyntaxError) && isInfrastructureError(error)) {
      reportError("internal/streamerbot/events", error);
      return fail("Event not saved. Send it again with the same eventId.", 500);
    }
    return fail("Invalid payload.", 400);
  }
}
