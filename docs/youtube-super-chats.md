# Super Chats do YouTube no OBS

A fonte `/obs/superchats` mostra a mensagem do Super Chat, o nome e a foto de quem enviou, o valor e a cor do nível, do azul ao vermelho. Os alertas aparecem um por vez, na ordem de chegada. Sem foto válida, aparece só o nome; sem mensagem, aparecem o nome e o valor.

## Streamer.bot

1. Conecte o canal do YouTube no Streamer.bot e monitore a transmissão.
2. Crie uma action **Super Chat no OBS** com o trigger **YouTube → Chat → Super Chat**.
3. Adicione **Core → C# → Execute C# Code** e cole `streamerbot/youtube-super-chat.cs`. Clique **Find Refs** e depois **Compile**; o script usa `System.Net.Http` e `Newtonsoft.Json` (disponíveis na instalação do Streamer.bot). Aguarde `Compiled successfully` antes de salvar.
4. Use as globals persistidas `lojaneon.appBaseUrl`, `lojaneon.streamerbotCredentialId` e `lojaneon.streamerbotCredentialSecret`, já usadas nas outras integrações (veja `docs/streamerbot-credentials.md`). Na instalação antiga da Ludylops, que só tem `lojaneon.streamerbotSharedSecret`, defina `UseLegacyAuthentication = true` no C#, como nos scripts de Super Stickers e de joias, enquanto `STREAMERBOT_LEGACY_AUTH_ENABLED` estiver habilitado no servidor. O arquivo distribuído vem com `false`.
5. Ative os módulos Streamer.bot e Overlays OBS para a comunidade. A credencial determina o canal que recebe o alerta; o corpo da requisição não aceita outro canal.

O script lê `messageId`, `user`, `userProfileUrl`, `amount`, `message` e `tier`. `messageId` é obrigatório e deve ser preservado em reenvios. Super Stickers têm trigger próprio e continuam na fonte `/obs/stickers`.

Se já existir outro alerta de Super Chat no OBS, como o do StreamElements, desative um dos dois para o mesmo Super Chat não aparecer duas vezes.

Referência: [trigger Super Chat e suas variáveis](https://docs.streamer.bot/api/triggers/youtube/chat/super-chat).

## OBS

Adicione uma fonte **Navegador**, 1920 × 1080, com `https://ludylops.live/obs/superchats`. Para outro canal, use o domínio próprio ou acrescente `?creator=slug-do-canal` no domínio da plataforma. Mantenha a fonte carregada enquanto quiser receber alertas. Ela é independente das fontes de Super Stickers e de joias: se as três ficarem na mesma posição da cena, alertas simultâneos podem se sobrepor.

Parâmetros opcionais:

- `duration=12000`: tempo fixo de cada alerta em milissegundos, entre 3000 e 30000. Sem o parâmetro, cada alerta fica 8 segundos, e mensagens com mais de 60 caracteres ganham tempo de leitura até o limite de 25 segundos.
- `style=obscur`: apresentação escura, com a cor do nível só na lateral.
- `sound=https://…/arquivo.mp3`: troca o som do alerta por um arquivo próprio. Sem o parâmetro, toca o mesmo "plim" do alerta de novos inscritos; `sound=off` deixa o alerta sem som.
- `volume=0.8`: volume do som, de 0 a 1; padrão 0.8.
- `demo=1`: prévia do enquadramento com texto de exemplo, sem gravar eventos. Acrescente `tier=1` a `tier=7` para ver as cores.

## Teste sem compra

Crie uma action de teste separada, sem trigger, com sub-actions **Set Argument** antes do mesmo C#:

- `messageId=teste-superchat-001`
- `user=Teste`
- `amount=R$ 10,00`
- `message=Você chegou no OBS!`
- `tier=3`

Repetir o mesmo `messageId` não gera outro alerta; use um novo ID para um novo teste. O alerta pode aparecer no OBS, então teste fora da transmissão ou numa cena de teste.

## Entrega e segurança

`POST /api/internal/streamerbot/superchats` usa a autenticação HMAC existente e grava em `streamerbot_event_log`, sem migração e sem alterar pontos, saldos, apostas ou recompensas. Mensagens com mais de 500 caracteres são encurtadas, não recusadas; quebras de linha viram espaços.

`GET /api/obs/superchats/current` expõe somente nome, foto, valor, mensagem e nível, nunca credenciais, IDs de espectadores ou o payload bruto. O feed, o cursor, a fila e a recuperação após recarregar a fonte funcionam como descrito em `docs/youtube-super-stickers.md`.

A mensagem é exibida como texto, nunca como HTML. Não há filtro de palavras além da moderação do próprio YouTube: o que chega pelo trigger aparece na tela.
