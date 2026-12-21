# Alertas de erro (Sentry)

Falhas do servidor e do navegador vão para o Sentry somente nos deploys da Vercel (`production` e `preview`) e somente quando `NEXT_PUBLIC_SENTRY_DSN` existe. Localmente e no CI nada é enviado.

## O que é enviado

O erro, o trecho do código, a rota, o ambiente e a versão. São enviados só erros: sem tracing, replay ou logs.

Não são enviados: usuário, IP, cookies, cabeçalhos, corpo da requisição, parâmetros da URL, valores das consultas ao banco e variáveis locais. Em seguida, `scrubEvent` (`src/lib/observability/scrub.ts`) apaga e-mails, canais do YouTube, tokens e credenciais que apareçam no texto do erro.

O endereço da página é enviado sem os parâmetros. Não coloque dados pessoais no caminho de uma rota nem na mensagem de um erro.

## Ao escrever código

Um erro não tratado é registrado sozinho. Um erro capturado por `catch` não é, então use uma destas funções de `src/lib/observability/report-error.ts`:

- `reportError(escopo, erro)` quando o `catch` já separou as recusas esperadas e vai responder 5xx.
- `reportInfrastructureError(escopo, erro)` quando o mesmo `catch` também recebe recusas normais, como saldo insuficiente. Só falhas de banco, rede ou programação são registradas.
- `.catch(reportAndUse(escopo, valor))` para usar um valor alternativo na página.

## Login

- `UnknownAction` e `AccessDenied` não são registrados: alguém abriu um endereço de login diretamente ou teve o acesso recusado.
- `InvalidCheck` e `OAuthCallbackError` entram como aviso (`warning`): a tentativa expirou, foi repetida ou cancelada. O motivo aparece no evento e no log da Vercel.
- O restante entra como erro.

## Configuração

Na Vercel, em **Production** e **Preview**:

| Variável | Uso |
| --- | --- |
| `NEXT_PUBLIC_SENTRY_DSN` | Endereço público do projeto. Obrigatória. |
| `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_AUTH_TOKEN` | Opcionais. Enviam os source maps no build, para o erro mostrar o código original. O token é secreto. |

As variáveis valem a partir do próximo deploy.

### Localização

O Sentry deduz país e cidade pelo IP da conexão, mesmo sem guardar o IP e mesmo com o código pedindo que não use. Isso só se desliga no projeto, em **Settings > Security & Privacy**:

- Em **Advanced Data Scrubbing**, a regra `[Remove] [Anything] from [$user.geo.**]`.
- **Prevent Storing of IP Addresses** ligado.

As duas precisam estar ativas antes de o DSN valer em produção.

O alerta no Sentry deve filtrar `environment: production` e nível `error`.
