import { fail, ok } from "@/lib/api";
import { guardVerifiedModules } from "@/lib/creators/module-access";
import { ingestStreamerbotEvent } from "@/lib/db/repository";
import { streamerbotEventSchema } from "@/lib/streamerbot/schemas";
import { authenticateStreamerbotRequest, authorizeStreamerbotOperation } from "@/lib/streamerbot/authenticate";
import { reportInfrastructureError } from "@/lib/observability/report-error";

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
    reportInfrastructureError("internal/streamerbot/events", error);
    console.error("[streamerbot/events] Failed to process payload.", error);
    return fail("Invalid payload.", 400);
  }
}
