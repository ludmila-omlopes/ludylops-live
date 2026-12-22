import type { Metadata } from "next";

import { CommunityGamesManager } from "@/components/community-games-manager";
import { CommunitySectionHeading } from "@/components/community-section-heading";
import { loadCommunitySection } from "@/lib/creators/community-workspace.server";
import { listOwnedCommunityGames } from "@/lib/creators/games.server";
import { reportAndUse } from "@/lib/observability/report-error";

export const metadata: Metadata = { title: "Jogos" };

export default async function CommunityGamesPage({ params }: { params: Promise<{ slug: string }> }) {
  const { community, viewerId } = await loadCommunitySection(params, "jogos");
  const board = await listOwnedCommunityGames(community.id, viewerId).catch(reportAndUse("comunidades/[slug]/jogos", null));

  return (
    <>
      <CommunitySectionHeading
        title="Jogos"
        description="Escolha o que vai jogar entre as sugestões do seu público. Os votos e os bônus definem a prioridade. Marque os jogos que você já possui ou já jogou e recuse o que não combina com você."
      />
      {board
        ? <CommunityGamesManager creatorId={community.id} initial={board} />
        : <p role="alert" className="text-sm">Não foi possível consultar os jogos agora. Tente novamente em instantes.</p>}
    </>
  );
}
