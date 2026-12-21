# Banco: migrações e preparação de dados

## Política

Os arquivos `drizzle/*.sql`, na ordem de `drizzle/meta/_journal.json`, são a única forma de mudar a estrutura de um banco. `npm run db:push` deixou de existir: ele comparava o código com o banco sem deixar histórico, então ninguém sabia o que já tinha sido aplicado.

| Comando | Escreve no banco? | O que faz |
|---|---|---|
| `npm run db:generate -- --name <nome>` | Não | Gera o SQL a partir da mudança em `src/lib/db/schema.ts` |
| `npm run db:check` | Não | Compara o banco com as migrações e lista as pendentes |
| `npm run db:adopt -- --apply` | Só o histórico | Registra as migrações até `0030_game_owned` como já aplicadas, se a estrutura for a esperada |
| `npm run db:migrate -- --apply` | Sim | Aplica as pendentes em uma única transação |

`db:check` retorna `0` somente com histórico registrado, nenhuma pendência e nenhuma diferença. `1` indica pendência, diferença ou erro; `2`, argumentos ou `DATABASE_URL` inválidos, sem conexão. Os três comandos nunca imprimem a URL nem erros brutos do banco.

A comparação cobre colunas (tipo, tamanho, obrigatoriedade e padrão), índices e constraints do schema `public`. Não cobre dados, permissões, triggers, funções nem sequences. `unmanagedTables` lista tabelas que as migrações não conhecem; elas são informadas, mas não bloqueiam.

### Mudar a estrutura

1. Edite `src/lib/db/schema.ts` e execute `npm run db:generate -- --name <nome>`.
2. Revise o SQL. O gerador erra em casos como troca de chave primária (veja a 0025). Corrija antes de aplicar em qualquer banco; depois de aplicado, um arquivo não muda mais.
3. `npm test -- migrations` recria o banco do zero e falha se o SQL não produzir exatamente o que o código declara.
4. Aplique antes do deploy que depende da mudança, depois de backup e aprovação: `db:check`, `db:migrate -- --apply`, `db:check`.

Tudo roda em uma transação, então `CREATE INDEX CONCURRENTLY` não funciona aqui.

### Adotar um banco que já existe

Bancos mantidos com `db:push` não têm histórico, ou têm um que parou no tempo. Neles, `db:migrate` se recusa a rodar (`history_missing` ou `schema_differs`): reaplicar desde o início repetiria os seeds da `0021_hard_riptide.sql`, que sobrescrevem nome, identidade visual e configurações.

1. Confirme o alvo e o backup/PITR.
2. `npm run db:check`. `difference.missing` e `difference.unexpected` precisam estar vazios. Se não estiverem, pare e corrija a diferença com uma decisão explícita; não edite o histórico à mão.
3. `npm run db:adopt -- --apply` refaz a comparação e grava apenas as linhas que faltam em `drizzle.__drizzle_migrations`. Nenhuma tabela da aplicação muda.
4. `npm run db:migrate -- --apply` aplica o que vier depois da 0030.

A `0031_reconcile_history.sql` recria um índice e uma constraint que existiam no SQL antigo, mas não no código, e que o push pode ter removido. A falta desses dois não impede a adoção. A constraint recusa status de vídeo fora de `open`, `accepted`, `reacted` e `rejected`: confira antes se não há outro valor, senão a migração falha e desfaz tudo.

O timestamp da 0017 no journal era anterior ao da 0016, e o migrador pula entradas fora de ordem. Ele foi corrigido; um teste impede que isso se repita. `0001_loose_miek.sql` e `0001_wealthy_brother_voodoo.sql` são rascunhos fora do journal e nunca são executados.

**Estado da produção:** adotada em 2026-12-21 e atualizada até a 0031, sem pendências nem diferenças. O histórico tinha parado na 0012.

### Banco dos previews

Os previews da Vercel devem usar a branch `preview` do Neon, uma cópia completa da produção feita em 2026-12-21. Na Vercel, `DATABASE_URL` precisa de duas entradas: uma só para Production e outra para Preview e Development. Com uma única entrada para os três ambientes, um teste em um preview altera saldos e resgates reais.

- A cópia tem dados reais de espectadores. Trate o acesso a ela como o da produção.
- Sem `DATABASE_URL`, um preview roda em modo demonstração, com dados em memória e sem checagem de admin.
- Um PR com migração nova exige `db:migrate -- --apply` na branch `preview` antes do teste. Os PRs abertos dividem esse banco.
- Para voltar aos dados atuais da produção, use **Reset from parent** na branch `preview`. Isso apaga o que foi testado nela.

## Dados de fundação: comandos e ambiente

Execute na raiz do checkout escolhido, depois de `npm ci`:

```bash
npm run db:baseline:check
npm run db:baseline:ensure -- --apply
npm run db:baseline:check
```

O segundo comando escreve: execute somente no alvo revisado e, em banco compartilhado, após aprovação explícita do operador. `ensure` sem `--apply` é recusado antes de carregar ambiente/conectar. A execução direta de `scripts/creator-baseline.ts` sem argumentos equivale a check. `check --apply` e argumentos desconhecidos são recusados; `--help` não conecta.

O transporte usa o driver Neon existente (`@neondatabase/serverless`, Client via WebSocket). Para verificação descartável, use uma branch Neon isolada: PostgreSQL local com TCP puro não é suportado diretamente por este CLI.

CLI e `drizzle.config.ts` usam `@next/env`, já instalado pelo Next, sem importar autenticação/cliente da aplicação. A prioridade é: variáveis do processo, `.env.<ambiente>.local`, `.env.local`, `.env.<ambiente>`, `.env`. O padrão é produção; `NODE_ENV=development` seleciona desenvolvimento e `NODE_ENV=test` ignora `.env.local`. Variáveis do processo, inclusive vazias, prevalecem. Expansão `$VAR` segue Next.js.

Não imprima `DATABASE_URL`, credenciais ou erros brutos nos relatórios, nem passe URLs na linha de comando. Configure o ambiente com segurança e confirme o alvo no gerenciador do banco. Para testes/build em demo, isole os arquivos `.env*` reais e use segredo fictício; limpar somente uma variável pode manter integrações reais carregadas.

| Saída | Significado |
|---|---|
| `0` | Baseline pronto, ensure concluído, ou ajuda solicitada |
| `1` | Registros faltando, conflito, schema ausente/incompleto, erro de conexão/permissão/transação ou fechamento |
| `2` | Argumentos inválidos, ensure sem apply, URL ausente/inválida; sem conexão |

O JSON contém apenas `version`, `ready`, `creatorExists`, `missing` e `inserted`. `missing` identifica `creator`, `branding`, `domain` e `module:<chave>`. Não expõe nomes personalizados, dono, configurações ou hostname do banco. `schema_missing` exige reconciliar a estrutura; nunca autoriza criar tabelas automaticamente. Outros erros SQL são sanitizados.

## Contrato do baseline v1

`creator-foundation-v1`, congelado em `src/lib/db/creator-baseline.ts`, captura os defaults e os dados iniciais de 0021: `creator_ludylops` (slug `ludylops`, nome `Ludylops`, ativo e sem dono), domínio `ludylops.live`, identidade visual e onze módulos: points, ranking, redemptions, bets, product_recommendations, game_suggestions, video_suggestions, creator_suggestions, quotes, obs_overlays e streamerbot.

Defaults futuros exigem nova versão deliberada. Não existe tabela de execução do seed: a versão está no código/relatório e o estado real é verificado a cada execução.

Check usa transação `REPEATABLE READ READ ONLY`, verificando quatro tabelas em `public`, colunas necessárias e identidades. Não escreve nem adquire locks de escrita. O estado pode mudar depois do check.

Ensure bloqueia escritas nas quatro tabelas em transação curta (`SHARE ROW EXCLUSIVE`), valida conflitos antes de inserir, insere somente registros faltantes com parâmetros SQL e verifica antes do commit. Limites: conexão 10 s, espera de lock 5 s, statement 15 s, query do cliente 20 s. Falhas provocam rollback e a conexão é fechada inclusive após erro. Planeje uma janela: os locks podem atrasar escritas da aplicação.

Registros existentes nunca recebem UPDATE: slug, nome, dono, status, branding, flags de domínio, configurações e timestamps permanecem intactos. Módulo desativado conta como existente. Chave natural existente sob outro ID é aceita. Se houver domínio primário personalizado, o padrão faltante é inserido como secundário. Uma segunda execução não altera nem timestamps.

Conflitos falham sem apropriação: slug padrão ocupado por outro criador, hostname padrão pertencente a outro, ID determinístico de domínio/módulo usado para outra identidade. Isso inclui `creator_domain_ludylops_live` com hostname personalizado, mesmo pertencendo ao criador padrão: o operador deve reconciliar a intenção; o CLI preserva os dados e não inventa outro ID. Primários múltiplos preexistentes não são corrigidos automaticamente.

`ready=true` comprova a fundação v1, **não certifica segurança de DDL, constraints, dados operacionais ou histórico de migrações**. `creatorExists=true` isoladamente não libera planos dependentes: exija saída 0 do check completo e revisão operacional.

### Banco vazio

`npm run db:migrate -- --apply` cria a estrutura e os dados de fundação da 0021. Confirme com `npm run db:baseline:check`.

Para um banco já em uso com registros de fundação faltando, execute `db:baseline:check`, revise os faltantes e o backup, e só então `db:baseline:ensure -- --apply` com aprovação.

## Recuperação

Falha antes de commit reverte os inserts; repita check antes de tentar novamente. Falha de rede durante commit pode deixar resultado desconhecido: não assuma rollback, reconecte e execute check. Repetir ensure aprovado é idempotente.

Não há comando automático de desfazer seed: após commit, outros dados podem referenciá-lo. Não apague o criador para desfazer a entrega. Se schema falhar, interrompa a implantação e compare estado real com backup/DDL revisado. Use restauração/PITR para alvo isolado e recuperação aprovada; reverter Git não reverte banco.

## Validação offline

```bash
npm test -- creator-baseline
npm test
npm run typecheck
npm run lint -- --ignore-pattern '.claude/**' --ignore-pattern '.worktrees/**'
```

`npm test -- migrations` usa um PostgreSQL embutido, em memória. O CI repete o percurso de adoção em PostgreSQL 17 real. Os testes do baseline exercitam SQL parametrizado, transações/rollback, preservação, conflitos, gates, fechamento, CLI executável e ambiente em subprocessos. Não equivalem a PostgreSQL real: antes de implantar, repita o percurso em cópia descartável, verificando locks, constraints e resultados contra o servidor.
