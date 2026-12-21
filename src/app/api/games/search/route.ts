import { guardModuleRequest } from '@/lib/creators/module-access';
import { fail, ok } from "@/lib/api";
import { isIgdbConfigured, searchIgdbGames } from "@/lib/igdb";
import { reportError } from "@/lib/observability/report-error";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const moduleDenial = await guardModuleRequest(request, ["game_suggestions"]);
  if (moduleDenial) return moduleDenial;

  const url = new URL(request.url);
  const query = url.searchParams.get("q") ?? "";

  if (query.trim().length < 2) {
    return ok([]);
  }

  if (!isIgdbConfigured()) {
    return fail("igdb_unavailable", 503);
  }

  try {
    return ok(await searchIgdbGames(query));
  } catch (error) {
    reportError("games/search", error);
    return fail("igdb_unavailable", 503);
  }
}
