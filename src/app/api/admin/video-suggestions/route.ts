import { guardModuleRequest } from '@/lib/creators/module-access';
import { fail, ok, requireAdminApiSession } from "@/lib/api";
import { listAdminVideoSuggestions } from "@/lib/db/video-suggestions";

export async function GET(request: Request) {
  const moduleDenial = await guardModuleRequest(request, ["video_suggestions"]);
  if (moduleDenial) return moduleDenial;

  const session = await requireAdminApiSession();
  if (!session) {
    return fail("Forbidden", 403);
  }

  return ok(await listAdminVideoSuggestions());
}
