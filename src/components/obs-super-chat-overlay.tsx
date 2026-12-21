"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { readAlertSoundSettings, useAlertSound } from "@/lib/obs-alert-sound";
import { normalizeObsOverlayStyle, type ObsOverlayStyle } from "@/lib/obs-overlay-style";
import { safeYoutubeStickerUrl } from "@/lib/youtube-stickers";
import { isSuperChatAlert, superChatColors, superChatDuration, type SuperChatAlert } from "@/lib/youtube-superchats";
import { readOverlayDuration, useObsAlertQueue } from "./use-obs-alert-queue";

function Avatar({ url }: { url: string | null }) {
  const [failed, setFailed] = useState(false);
  const imageUrl = safeYoutubeStickerUrl(url);
  return imageUrl && !failed ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={imageUrl} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)}
      className="h-20 w-20 shrink-0 rounded-full object-cover" />
  ) : null;
}

export function ObsSuperChatOverlay({ creatorSlug, initialStyle = "classic" }: { creatorSlug: string; initialStyle?: ObsOverlayStyle }) {
  const params = useSearchParams();
  const demo = params.get("demo") === "1";
  const minimal = (normalizeObsOverlayStyle(params.get("style")) ?? initialStyle) === "obscur";
  const requestedDuration = params.get("duration");
  const active = useObsAlertQueue({ creatorSlug, endpoint: "/api/obs/superchats/current", storageKey: "youtube-superchats:v1",
    duration: readOverlayDuration(requestedDuration, 8000), durationFor: requestedDuration ? undefined : superChatDuration,
    enabled: !demo, isAlert: isSuperChatAlert });

  const demoTier = Number(params.get("tier") ?? 4);
  const alert: SuperChatAlert | null = demo ? {
    id: "demo", receivedAt: "", displayName: "Teste de Super Chat", amount: "R$ 20,00",
    message: "A mensagem enviada com o Super Chat aparece aqui.", tier: Number.isInteger(demoTier) ? demoTier : 4, avatarUrl: null,
  } : active;
  useAlertSound(alert?.id ?? null, readAlertSoundSettings(params));
  if (!alert) return null;
  const colors = superChatColors(alert.tier);
  return <main className="pointer-events-none fixed inset-0 flex items-end justify-center bg-transparent p-10">
    <section aria-live="polite" className={`w-full max-w-3xl overflow-hidden rounded-3xl text-white ${minimal ? "bg-black/75" : "bg-black/85"}`}
      style={minimal ? { borderLeft: `10px solid ${colors.background}` } : undefined}>
      <header className="flex items-center gap-5 px-8 py-5" style={minimal ? undefined : colors}>
        <Avatar key={`${alert.id}:${alert.avatarUrl}`} url={alert.avatarUrl} />
        <p className="min-w-0 flex-1 break-words text-3xl font-black">{alert.displayName}</p>
        {alert.amount ? <p className="shrink-0 text-4xl font-black">{alert.amount}</p> : null}
      </header>
      {alert.message ? <p className={`break-words px-8 font-bold leading-snug ${minimal ? "pb-6" : "py-6"} ${alert.message.length > 200 ? "text-2xl" : "text-3xl"}`}>
        {alert.message}
      </p> : null}
    </section>
  </main>;
}
