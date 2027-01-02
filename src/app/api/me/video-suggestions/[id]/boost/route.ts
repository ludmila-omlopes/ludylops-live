import { guardModuleRequest } from '@/lib/creators/module-access';
import { ZodError } from "zod";

import { fail, isTrustedAppMutationRequest, ok, requireLinkedApiSession } from "@/lib/api";
import { boostVideoSuggestion } from "@/lib/db/video-suggestions";
import {
  boostVideoSuggestionSchema,
  formatVideoSuggestionSchemaError,
  validateVideoSuggestionBoostAmount,
} from "@/lib/video-suggestions/service";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const moduleDenial = await guardModuleRequest(request, ["video_suggestions", "points"]);
  if (moduleDenial) return moduleDenial;

  if (!isTrustedAppMutationRequest(request)) {
    return fail("Forbidden", 403);
  }

  const session = await requireLinkedApiSession();
  if (!session?.user?.activeViewerId) {
    return fail("Unauthorized", 401);
  }

  const { id } = await params;

  try {
    const json = await request.json();
    const parsed = boostVideoSuggestionSchema.safeParse(json);
    if (!parsed.success) {
      return fail(formatVideoSuggestionSchemaError(parsed.error), 400);
    }

    const validationError = validateVideoSuggestionBoostAmount(parsed.data.amount);
    if (validationError) {
      return fail(validationError, 400);
    }

    const suggestion = await boostVideoSuggestion({
      suggestionId: id,
      viewerId: session.user.activeViewerId,
      amount: parsed.data.amount,
      source: "web",
    });

    return ok(suggestion, { status: 201 });
  } catch (error) {
    if (error instanceof ZodError) {
      return fail(formatVideoSuggestionSchemaError(error), 400);
    }

    if (error instanceof SyntaxError) {
      return fail("Payload invalido.", 400);
    }

    const message = error instanceof Error ? error.message : "Falha ao dar boost.";
    return fail(message, 400);
  }
}
