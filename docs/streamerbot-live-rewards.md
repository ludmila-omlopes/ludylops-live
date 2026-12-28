# Recompensas da live pelo Streamer.bot

Esta integração usa `POST /api/internal/streamerbot/events` com HMAC, como os demais eventos do Streamer.bot.

## Inscrição no canal

- Trigger no Streamer.bot: `YouTube > General > New Subscriber`.
- Observação da documentação oficial consultada em 2026-06-04: esse trigger depende da integração do StreamElements configurada no Streamer.bot.
- Variáveis oficiais relevantes para a action: `userId`, `user`, `userName`, `userProfileUrl`, `broadcastId`, `isSubscribed` e `userIsSponsor`.
- Script recomendado: `streamerbot/channel-subscription-reward.cs`.
- Payload esperado pelo app:
  - `eventType`: `channel_subscription`
  - `viewerExternalId`: ID do canal do YouTube da pessoa inscrita
  - `youtubeDisplayName`: nome visível, quando disponível
  - `youtubeHandle`: handle, quando disponível
  - `occurredAt`: data em ISO
  - `payload.broadcastId`: opcional
- Regra de pagamento: 2000 pipetz uma única vez por viewer. Se o Streamer.bot reenviar o mesmo `eventId`, o app evita duplicidade; se outro evento chegar para o mesmo viewer, o app ignora a nova recompensa porque já existe ledger `channel_subscription`.

### Falhas de envio

- Se o site não conseguir salvar o evento, ele responde com status 500 e não marca o evento como recebido. Reenviar o mesmo `eventId` credita normalmente, e só uma vez. Uma resposta 400 indica um evento inválido, e reenviar não adianta.
- `streamerbot/channel-subscription-reward.cs` tenta até 3 vezes e `streamerbot/presence-tick-from-present-viewers.cs` até 2, sempre com o mesmo `eventId`. Se todas falharem, o evento fica só no log do Streamer.bot.
- `streamerbot/like-count-update.cs` não precisa repetir: a próxima atualização de likes paga a meta que ficou pendente.
- Na instalação antiga da Ludylops, que só tem `lojaneon.streamerbotSharedSecret`, defina `UseLegacyAuthentication = true` nesses dois scripts, como nos de Super Chat e Super Stickers. O arquivo distribuído vem com `false`.

### Overlay de nova inscrição

- Abra `/obs/subscribers` como Browser Source no OBS ou em ferramenta equivalente.
- Use `/obs/subscribers?demo=1` para testar o visual e o som sem depender de eventos reais.
- O estilo usado pelo OBS é escolhido no admin, sem alterar essa URL. Para testar manualmente o visual minimalista, use `/obs/subscribers?demo=1&style=obscur`.
- O overlay consulta `GET /api/obs/subscribers/current` a cada segundo e enfileira localmente os eventos novos recebidos nos últimos 2 minutos.
- Cada alerta toca o som uma vez, fica visível por 7 segundos por padrão e sai automaticamente. Eventos consecutivos são exibidos em sequência.
- Parâmetros opcionais do Browser Source:
  - `imageUrl` ou `image`: imagem exibida no alerta. Sem esse parâmetro, o overlay não mostra imagem.
  - `soundUrl` ou `sound`: arquivo de áudio do alerta. Sem esse parâmetro, o overlay usa um som sintético embutido; `sound=off` deixa o alerta sem som.
  - `durationMs` ou `duration`: duração em milissegundos, entre 3000 e 20000.
  - `title`: texto do selo principal. Padrão: `Nova inscrição`.
  - `subtitle`: texto abaixo do nome. Padrão: `chegou no canal`.
  - `volume`: volume do som, de `0` a `1`; padrão `0.8`. `volume=0` também deixa o alerta sem som.
  - `style`: override manual opcional; use `obscur`, `minimal` ou `minimalista` para o visual mais leve.

## Metas de likes

- Trigger no Streamer.bot: `YouTube > Broadcast > Statistics Updated`.
- A variável `likeCount` é usada para comparar com as metas cadastradas no admin.
- Payload esperado pelo app:
  - `eventType`: `like_count_update`
  - `balance` ou `payload.likeCount`: número atual de likes
  - `payload.broadcastId`: ID da live, usado para garantir que cada meta pague só uma vez por live
  - `payload.isLive`: `true` quando o evento veio da live monitorada
  - `occurredAt`: data em ISO
- Critério de presença: viewers com ledger `presence_tick` na mesma `broadcastId` do evento de likes, desde o início da live até o momento em que a meta bateu.
- Overlay do OBS: use `/obs/likes` como browser source. Para testar o visual sem live, use `/obs/likes?demo=1`.
- O estilo ativo é escolhido no admin. Para demo manual do visual minimalista, use `/obs/likes?demo=1&style=obscur`.
- Feed do overlay: `/api/obs/likes/current`, atualizado pelo último `like_count_update` recebido.

### Overlay da meta de likes

- Abra `/obs/likes` como Browser Source no OBS ou em ferramenta equivalente.
- Use `/obs/likes?demo=1` para testar o visual sem depender de eventos reais.
- Escolha o estilo minimalista no admin para ocupar menos tela sem alterar a URL do OBS.
- O overlay lê a meta ativa cadastrada no admin e o último `like_count_update` aceito pela API.
- Para atualizar o progresso ao vivo, mantenha o script `streamerbot/like-count-update.cs` em uma action ligada ao trigger `YouTube > Broadcast > Statistics Updated`.

Fontes da configuração Streamer.bot:

- https://docs.streamer.bot/api/triggers/youtube/general/new-subscriber
- https://docs.streamer.bot/api/triggers/youtube/broadcast/statistics-updated
- https://docs.streamer.bot/api/triggers/youtube/general/present-viewers
