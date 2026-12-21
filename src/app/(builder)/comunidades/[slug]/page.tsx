import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";

import { CommunitySectionHeading } from "@/components/community-section-heading";
import { RefreshButton } from "@/components/refresh-button";
import { getOwnedChatRewards } from "@/lib/creators/chat-rewards-settings.server";
import { isCommunitySectionAvailable } from "@/lib/creators/community-sections";
import { loadCommunitySection } from "@/lib/creators/community-workspace.server";
import { communitySectionPath, summarizeSetup } from "@/lib/creators/owner-dashboard";
import type { SetupStep } from "@/lib/creators/setup";
import { getOwnedCreatorSetup } from "@/lib/creators/setup.server";
import { formatDuration } from "@/lib/duration";
import { hasLiveModules } from "@/lib/creators/modules";
import { reportAndUse } from "@/lib/observability/report-error";

export const metadata: Metadata = {
  title: "Visão geral da comunidade",
};

const stepLabels: Record<SetupStep["state"], string> = {
  configured: "Registrado",
  pending: "Falta configurar",
  blocked: "Indisponível",
  verify: "Verificar na live",
};

const stepTones: Record<SetupStep["state"], string> = {
  configured: "hub-chip-success",
  pending: "hub-chip-warning",
  blocked: "",
  verify: "hub-chip-on",
};

type SummaryItem = { label: string; value: string; href?: string };

function SummaryCard({ item }: { item: SummaryItem }) {
  const content = (
    <>
      <span className="hub-muted text-sm">{item.label}</span>
      <span className="mt-1 block break-words text-base font-semibold">{item.value}</span>
    </>
  );
  const className = "hub-card block p-5";

  return item.href ? (
    <Link href={item.href} className={`${className} transition-transform hover:-translate-y-0.5`}>
      {content}
    </Link>
  ) : (
    <div className={className}>{content}</div>
  );
}

export default async function CommunityOverviewPage({ params }: { params: Promise<{ slug: string }> }) {
  const { community, tenant, viewerId } = await loadCommunitySection(params, "overview");
  const slug = community.slug;
  const live = hasLiveModules(tenant.modules);

  const setup = await getOwnedCreatorSetup(viewerId, community.id).catch(reportAndUse("comunidades/[slug]", null));
  // Chat rewards only apply with the Streamer.bot action installed.
  const chatRewards =
    community.status === "active" && isCommunitySectionAvailable(tenant, "economia") && isCommunitySectionAvailable(tenant, "integracao")
      ? await getOwnedChatRewards(viewerId, community.id).catch(reportAndUse("comunidades/[slug]", null))
      : null;
  const progress = setup ? summarizeSetup(setup) : null;
  const percent = progress && progress.total > 0 ? Math.round((progress.configured / progress.total) * 100) : 0;

  const summary: SummaryItem[] = [];
  if (setup && isCommunitySectionAvailable(tenant, "economia")) {
    summary.push({
      label: "Moeda",
      value: setup.currencyLabel,
      href: isCommunitySectionAvailable(tenant, "identidade") ? communitySectionPath(slug, "identidade") : undefined,
    });
  }
  if (chatRewards) {
    summary.push({
      label: "Ganhos no chat",
      value: chatRewards.enabled
        ? `${chatRewards.amount} ${setup?.currencyLabel ?? "unidades"} a cada ${formatDuration(chatRewards.cooldownSeconds)}`
        : "Pausados",
      href: communitySectionPath(slug, "economia"),
    });
  }
  if (progress && isCommunitySectionAvailable(tenant, "integracao")) {
    summary.push({
      label: "Streamer.bot",
      value: progress.authenticated ? "Autenticação recebida" : "Aguardando autenticação",
      href: communitySectionPath(slug, "integracao"),
    });
  }

  return (
    <>
      <CommunitySectionHeading title="Visão geral" />

      {summary.length > 0 ? (
        <div className="mb-8 grid gap-4 sm:grid-cols-3">
          {summary.map((item) => (
            <SummaryCard key={item.label} item={item} />
          ))}
        </div>
      ) : null}

      <section aria-labelledby="primeiros-passos" className="hub-card grid gap-6 p-6 sm:p-7">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="primeiros-passos" className="hub-h2">
            {live ? "Antes da primeira live" : "Primeiros passos"}
          </h2>
          <RefreshButton label="Verificar novamente" pendingLabel="Verificando…" />
        </div>

        {setup && progress ? (
          <>
            <div className="grid gap-2">
              <p className="text-sm font-semibold">
                {progress.configured} de {progress.total} etapas registradas
              </p>
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={progress.total}
                aria-valuenow={progress.configured}
                aria-label="Etapas registradas"
                className="hub-progress"
              >
                <span style={{ width: `${percent}%` }} />
              </div>
              <p className="hub-muted text-sm leading-6">
                {live
                  ? "Depois de mudar uma configuração, verifique novamente. Itens marcados para verificar na live só se confirmam com um teste real."
                  : "Escolha o que seu público vai encontrar e compartilhe com ele. A divulgação do endereço fica por sua conta."}
              </p>
            </div>

            <ol className="grid gap-3">
              {setup.steps.map((step, index) => (
                <li key={step.id} className="hub-well grid min-w-0 gap-2 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-semibold">
                      {index + 1}. {step.title}
                    </h3>
                    <span className={`hub-chip ${stepTones[step.state]}`}>
                      {step.state === "verify" && !live ? "Por sua conta" : stepLabels[step.state]}
                    </span>
                  </div>
                  <p className="hub-muted break-words text-sm leading-6">{step.detail}</p>
                  {step.href ? (
                    <Link
                      href={step.href}
                      className="hub-link justify-self-start text-sm"
                    >
                      {step.link}
                      <ArrowRight className="size-4" aria-hidden="true" />
                    </Link>
                  ) : null}
                </li>
              ))}
            </ol>
          </>
        ) : (
          <p role="alert" className="text-sm">
            Não foi possível verificar a configuração agora. Tente novamente em instantes.
          </p>
        )}
      </section>
    </>
  );
}
