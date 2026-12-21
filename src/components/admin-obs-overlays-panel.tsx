"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { ObsOverlayAdminStatusRecord } from "@/lib/types";
import { formatDateTime, formatPipetz } from "@/lib/utils";
import type { ObsOverlayStyle } from "@/lib/obs-overlay-style";

const overlays = [
  {
    id: "superchats",
    name: "Super Chats no OBS",
    description: "Mostra a mensagem do Super Chat com nome, valor, cor do nível e som de alerta, um por vez.",
    liveHref: "/obs/superchats",
    demoHref: "/obs/superchats?demo=1",
    minimalHref: "/obs/superchats?style=obscur",
    minimalDemoHref: "/obs/superchats?demo=1&style=obscur",
    apiHref: "/api/obs/superchats/current",
  },
  {
    id: "stickers",
    name: "Super Stickers no OBS",
    description: "Mostra o sticker original enviado pelo YouTube, com nome, valor e som de alerta, um por vez.",
    liveHref: "/obs/stickers",
    demoHref: "/obs/stickers?demo=1",
    minimalHref: "/obs/stickers?style=obscur",
    minimalDemoHref: "/obs/stickers?demo=1&style=obscur",
    apiHref: "/api/obs/stickers/current",
  },
  {
    id: "gifts",
    name: "Presentes com joias no OBS",
    description: "Mostra o presente enviado com joias no YouTube, com nome, joias, som de alerta e combos agrupados num só alerta.",
    liveHref: "/obs/gifts",
    demoHref: "/obs/gifts?demo=1",
    minimalHref: "/obs/gifts?style=obscur",
    minimalDemoHref: "/obs/gifts?demo=1&style=obscur",
    apiHref: "/api/obs/gifts/current",
  },
  {
    id: "quotes",
    name: "Quotes no OBS",
    description: "Overlay das quotes pagas em pipetz, com som embutido e visual pronto para browser source.",
    liveHref: "/obs/quotes",
    demoHref: "/obs/quotes?demo=1",
    minimalHref: "/obs/quotes?style=obscur",
    minimalDemoHref: "/obs/quotes?demo=1&style=obscur",
    apiHref: "/api/obs/quotes/current",
  },
  {
    id: "likes",
    name: "Meta de likes no OBS",
    description: "Overlay da meta ativa de likes, com contador, progresso e recompensa exibidos ao vivo.",
    liveHref: "/obs/likes",
    demoHref: "/obs/likes?demo=1",
    minimalHref: "/obs/likes?style=obscur",
    minimalDemoHref: "/obs/likes?demo=1&style=obscur",
    apiHref: "/api/obs/likes/current",
  },
  {
    id: "subscribers",
    name: "Novos inscritos no OBS",
    description: "Overlay de nova inscrição, com imagem configurável, som de alerta e fila local para eventos consecutivos.",
    liveHref: "/obs/subscribers",
    demoHref: "/obs/subscribers?demo=1",
    minimalHref: "/obs/subscribers?style=obscur",
    minimalDemoHref: "/obs/subscribers?demo=1&style=obscur",
    apiHref: "/api/obs/subscribers/current",
  },
  {
    id: "bets",
    name: "Apostas no OBS",
    description: "Overlay da aposta aberta, com pool, opções e distribuição dos votos atualizados automaticamente.",
    liveHref: "/obs/bets",
    demoHref: "/obs/bets?demo=1",
    minimalHref: "/obs/bets?style=obscur",
    minimalDemoHref: "/obs/bets?demo=1&style=obscur",
    apiHref: "/api/obs/bets/current",
  },
  {
    id: "wheel",
    name: "Roleta no OBS",
    description: "Overlay da roleta da live, com animação visual e resultado final mantido na tela.",
    liveHref: "/obs/wheel",
    demoHref: "/obs/wheel?demo=1",
    minimalHref: "/obs/wheel?style=obscur",
    minimalDemoHref: "/obs/wheel?demo=1&style=obscur",
    apiHref: "/api/obs/wheel/current",
  },
];

export function AdminObsOverlaysPanel({
  initialStatus,
  embedded = false,
}: {
  initialStatus: ObsOverlayAdminStatusRecord;
  embedded?: boolean;
}) {
  const router = useRouter();
  const [status, setStatus] = useState(initialStatus);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const isPaused = status.control.status === "paused";
  const hasConfigurationError = status.control.status === "error";

  function submitAction(action: "pause" | "resume" | "cancel_queue" | "set_style", style?: ObsOverlayStyle) {
    setFeedback(null);
    startTransition(async () => {
      try {
        const response = await fetch("/api/admin/obs-overlays", {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({ action, style }),
        });
        const payload = (await response.json()) as {
          ok?: boolean;
          error?: string;
          data?: ObsOverlayAdminStatusRecord;
        };

        if (!response.ok || !payload.ok || !payload.data) {
          setFeedback(payload.error ?? "Falha ao atualizar chamadas do OBS.");
          return;
        }

        setStatus(payload.data);
        setFeedback(
          action === "set_style"
            ? "Estilo dos overlays atualizado."
            : action === "pause"
            ? "Chamadas ao OBS pausadas."
            : action === "resume"
              ? "Chamadas ao OBS retomadas."
              : "Fila pendente cancelada.",
        );
        router.refresh();
      } catch (error) {
        setFeedback(error instanceof Error ? error.message : "Falha ao atualizar chamadas do OBS.");
      }
    });
  }

  function submitStyle(style: ObsOverlayStyle) {
    submitAction("set_style", style);
  }

  const content = (
    <div className="panel surface-section p-6">
          <h2
            className="text-3xl uppercase sm:text-4xl"
            style={{ fontFamily: "var(--font-display)" }}
          >
            Seus browser sources
          </h2>
          <p className="mt-3 max-w-3xl text-sm leading-7 text-[var(--color-ink-soft)] sm:text-base">
            Aqui ficam os overlays hospedados pelo app. O OBS pode continuar usando os links sem
            parâmetros; o estilo ativo é aplicado pelo app.
          </p>

          <div className="mt-6 grid gap-4 xl:grid-cols-[0.8fr_1fr_1fr]">
            <div className="card-brutal-static surface-card-accent p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="mono text-[10px] uppercase tracking-[0.24em] text-[var(--color-ink-soft)]">
                    chamadas ao OBS
                  </p>
                  <p className="mt-2 text-2xl font-black uppercase">
                    {hasConfigurationError
                      ? "Configurar banco"
                      : isPaused
                        ? "Pausadas"
                        : status.pendingCount > 0
                          ? "Processando fila"
                          : "Ativas"}
                  </p>
                </div>
                <span className="sticker px-3 py-1.5 text-xs">
                  {status.pendingCount} pendente{status.pendingCount === 1 ? "" : "s"}
                </span>
              </div>
              <p className="mt-3 text-sm leading-6 text-[var(--color-ink-soft)]">
                Quando pausado, novas quotes pagas entram em fila FIFO. A fila aceita até 20 itens e
                cada item expira em 2 horas com reembolso automático se não for exibido.
              </p>
              {status.control.lastError ? (
                <p className="mt-3 border-2 border-[var(--color-ink)] bg-[var(--color-rose)] px-3 py-2 text-sm font-black text-[var(--color-ink)]">
                  {status.control.lastError}
                </p>
              ) : null}
              <div className="mt-4 flex flex-wrap gap-2">
                <Button
                  type="button"
                  onClick={() => submitAction("pause")}
                  disabled={isPending || isPaused || hasConfigurationError}
                  variant="danger"
                  size="sm"
                >
                  Pausar chamadas
                </Button>
                <Button
                  type="button"
                  onClick={() => submitAction("resume")}
                  disabled={isPending || !isPaused || hasConfigurationError}
                  variant="success"
                  size="sm"
                >
                  Retomar fila
                </Button>
                <Button
                  type="button"
                  onClick={() => submitAction("cancel_queue")}
                  disabled={isPending || status.pendingCount === 0 || hasConfigurationError}
                  variant="neutral"
                  size="sm"
                >
                  Cancelar fila
                </Button>
              </div>
              <div className="mt-4 grid gap-2 text-sm text-[var(--color-ink-soft)]">
                <p>Atualizado em {formatDateTime(status.control.updatedAt)}</p>
                {status.control.updatedBy ? <p>Por {status.control.updatedBy}</p> : null}
                {feedback ? <p className="font-bold text-[var(--color-ink)]">{feedback}</p> : null}
              </div>
            </div>

            <div className="card-brutal-static surface-card p-4">
              <p className="mono text-[10px] uppercase tracking-[0.24em] text-[var(--color-ink-soft)]">
                estilo ativo
              </p>
              <p className="mt-2 text-2xl font-black uppercase">
                {status.overlayStyle.style === "obscur" ? "Minimalista" : "Clássico"}
              </p>
              <p className="mt-3 text-sm leading-6 text-[var(--color-ink-soft)]">
                Altera todos os Browser Sources `/obs/*` sem precisar trocar URL no OBS.
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                <Button
                  type="button"
                  onClick={() => submitStyle("classic")}
                  disabled={isPending || status.overlayStyle.style === "classic"}
                  variant="neutral"
                  size="sm"
                >
                  Usar clássico
                </Button>
                <Button
                  type="button"
                  onClick={() => submitStyle("obscur")}
                  disabled={isPending || status.overlayStyle.style === "obscur"}
                  variant="success"
                  size="sm"
                >
                  Usar minimalista
                </Button>
              </div>
              <div className="mt-4 grid gap-2 text-sm text-[var(--color-ink-soft)]">
                <p>Atualizado em {formatDateTime(status.overlayStyle.updatedAt)}</p>
                {status.overlayStyle.updatedBy ? <p>Por {status.overlayStyle.updatedBy}</p> : null}
              </div>
            </div>

            <div className="card-brutal-static surface-card p-4">
              <p className="mono text-[10px] uppercase tracking-[0.24em] text-[var(--color-ink-soft)]">
                fila pendente
              </p>
              <div className="mt-3 grid gap-3">
                {status.pending.length > 0 ? (
                  status.pending.slice(0, 5).map((entry, index) => (
                    <div
                      key={entry.id}
                      className="grid gap-2 border-t-2 border-[var(--color-ink)] pt-3 sm:grid-cols-[auto_1fr_auto]"
                    >
                      <span className="mono text-xs font-black">#{index + 1}</span>
                      <div>
                        <p className="font-black">Quote #{entry.quoteNumber}</p>
                        <p className="text-sm text-[var(--color-ink-soft)]">
                          {entry.requestedByDisplayName} - {formatDateTime(entry.queuedAt)}
                        </p>
                      </div>
                      <span className="mono text-xs font-black">{formatPipetz(entry.cost)}</span>
                    </div>
                  ))
                ) : (
                  <p className="text-sm font-bold text-[var(--color-ink-soft)]">
                    Nenhuma chamada aguardando.
                  </p>
                )}
              </div>
            </div>
          </div>

          <div className="mt-6 grid gap-4">
            {overlays.map((overlay) => (
              <Card
                key={overlay.id}
                variant="poster"
                className="surface-card gap-4 p-4"
              >
                <CardHeader className="gap-2">
                  <CardTitle
                    className="text-3xl uppercase leading-none"
                    style={{ fontFamily: "var(--font-display)" }}
                  >
                    {overlay.name}
                  </CardTitle>
                </CardHeader>

                <CardContent className="grid gap-4">
                  <p className="text-sm leading-6 text-[var(--color-ink-soft)]">
                    {overlay.description}
                  </p>

                  <div className="grid gap-3 md:grid-cols-3">
                    <div className="card-brutal-static bg-[var(--color-paper)] p-4">
                      <p className="mono text-[10px] uppercase tracking-[0.24em] text-[var(--color-ink-soft)]">
                        URL do OBS
                      </p>
                      <p className="mt-2 break-all text-sm font-black text-[var(--color-ink)]">
                        {overlay.liveHref}
                      </p>
                    </div>
                    <div className="card-brutal-static bg-[var(--color-paper)] p-4">
                      <p className="mono text-[10px] uppercase tracking-[0.24em] text-[var(--color-ink-soft)]">
                        Demo visual
                      </p>
                      <p className="mt-2 break-all text-sm font-black text-[var(--color-ink)]">
                        {overlay.demoHref}
                      </p>
                    </div>
                    <div className="card-brutal-static bg-[var(--color-paper)] p-4">
                      <p className="mono text-[10px] uppercase tracking-[0.24em] text-[var(--color-ink-soft)]">
                        Feed JSON
                      </p>
                      <p className="mt-2 break-all text-sm font-black text-[var(--color-ink)]">
                        {overlay.apiHref}
                      </p>
                    </div>
                  </div>
                </CardContent>

                <CardFooter className="flex flex-wrap items-center gap-3">
                  <Link href={overlay.liveHref} className="btn-brutal ink-button px-4 py-2 text-xs">
                    Abrir overlay
                  </Link>
                  <Link href={overlay.demoHref} className="btn-brutal accent-button px-4 py-2 text-xs">
                    Abrir demo
                  </Link>
                  <Link href={overlay.minimalDemoHref} className="btn-brutal bg-[var(--color-paper)] px-4 py-2 text-xs">
                    Abrir demo minimalista
                  </Link>
                </CardFooter>
              </Card>
            ))}
          </div>
        </div>
  );

  if (embedded) {
    return content;
  }

  return (
    <section className="landing-plane landing-divider bg-[var(--color-paper)] py-8 sm:py-10">
      <div className="mx-auto w-full max-w-[1500px] px-4 sm:px-6 lg:px-10">
        {content}
      </div>
    </section>
  );
}
