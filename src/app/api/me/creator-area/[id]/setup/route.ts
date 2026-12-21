import { requireApiSession } from "@/lib/api";
import { getOwnedCreatorSetup, SetupAccessError } from "@/lib/creators/setup.server";
import { reportError } from "@/lib/observability/report-error";
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const viewerId = (await requireApiSession())?.user?.activeViewerId;
    if (!viewerId) return reply({ ok: false, error: "Entre novamente para continuar." }, 401);
    return reply({ ok: true, data: await getOwnedCreatorSetup(viewerId, (await params).id) });
  } catch (error) {
    if (!(error instanceof SetupAccessError)) reportError("me/creator-area/[id]/setup", error);
    return error instanceof SetupAccessError ? reply({ ok: false, error: "Comunidade não encontrada." }, 404) : reply({ ok: false, error: "Não foi possível verificar a configuração. Tente novamente mais tarde." }, 503);
  }
}
