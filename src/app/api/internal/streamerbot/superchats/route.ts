import { authenticateStreamerbotRequest, authorizeStreamerbotOperation } from "@/lib/streamerbot/authenticate";
import { receiveSuperChat } from "@/lib/streamerbot/superchats";
import { superChatSchema } from "@/lib/youtube-superchats";
import { reportError } from "@/lib/observability/report-error";

export async function POST(request: Request) {
  const auth = await authenticateStreamerbotRequest(request);
  if (!auth.ok) return auth.response;
  const denied = await authorizeStreamerbotOperation(auth, "superchats");
  if (denied) return denied;
  let body: unknown;
  try { body = JSON.parse(auth.raw); } catch { return Response.json({ ok: false, error: "invalid_payload" }, { status: 400 }); }
  const parsed = superChatSchema.safeParse(body);
  if (!parsed.success) return Response.json({ ok: false, error: "invalid_payload" }, { status: 400 });
  try {
    return Response.json({ ok: true, data: await receiveSuperChat(auth, parsed.data) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    reportError("internal/streamerbot/superchats", error);
    return Response.json({ ok: false, error: "superchat_storage_unavailable" }, { status: 503 });
  }
}
