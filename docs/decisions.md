# Decisões de arquitetura — DocuPilot AI

Registro das decisões tomadas ao final da Fase 0 (2026-11-09). Todas respeitam R1 (custo zero, sem cartão).

## D1. Extração de texto roda no navegador

`pdfjs-dist` (PDF) e `mammoth` (DOCX) rodam no cliente. O servidor recebe o texto já extraído por página, valida tamanho e formato e grava. Motivo: o Workers Free tem 10 ms de CPU por requisição, insuficiente para parsear PDFs no servidor.

- O servidor **não confia** no texto enviado: hash do arquivo (SHA-256) e tamanho real são conferidos contra o objeto no armazenamento; o texto fica marcado `extracted_by = 'client'`.
- Regex/heurísticas leves (CPF, CNPJ, datas) também rodam no cliente; o resultado é validado por esquema (`zod`) no servidor.
- `unpdf` sai da stack do servidor. Fica proibido parsear PDF dentro do Worker.

## D2. Armazenamento de arquivos: interface `StorageProvider`

Interface única (`createUploadUrl`, `head`, `readRange`, `createDownloadUrl`, `delete`) com duas implementações.

| Provedor                                       | Papel       | Observação                                                                                                                            |
| ---------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare R2 (via `aws4fetch`, presigned PUT) | Alvo padrão | 10 GB, egress gratuito. **A ativação passa por um checkout; não foi confirmado em fonte oficial se pede cartão.**                     |
| Supabase Storage                               | Plano B     | 1 GB, 5 GB de banda/mês; um artigo de terceiros cita limite de 50 MB por arquivo (não confirmado). Projeto pausa após 7 dias sem uso. |

Regra: o usuário ativa o R2 por conta própria (criar conta e inserir dados de pagamento é ação proibida para o agente). Se o checkout exigir cartão, o provedor passa a ser o Supabase Storage, sem mudar o restante do código. Enquanto nenhum provedor estiver configurado, a UI mostra "armazenamento não configurado" (R4).

Como o R2 não tem teto rígido, o limite é aplicado **pela aplicação**: teto global de 8 GB (80% dos 10 GB).

## D3. Rate limit

Em camadas, sem gastar escritas de KV nem de D1:

1. **Rate Limiting binding** do Workers (janelas de 10 ou 60 s; aproximado e por localização). Disponibilidade no plano Free **não confirmada na documentação**; será testada na Fase 1 e, se indisponível, esta camada é removida.
2. **Turnstile** em cadastro, login, upload e `/report`.
3. **Contador de falhas de login no D1** (uma escrita só quando há falha), com bloqueio temporário por conta.

Proibido usar KV para contadores (1.000 escritas/dia).

## D4. Quotas ajustadas ao free tier

Configuráveis em `system_settings`, com teto global além do por workspace.

| Quota                                  | Briefing | Decidido                |
| -------------------------------------- | -------- | ----------------------- |
| Armazenamento por workspace            | 5 GB     | 1 GB                    |
| Armazenamento global                   | n/d      | 8 GB                    |
| Tamanho por arquivo                    | 100 MB   | 25 MB                   |
| Documentos por workspace               | 500      | 200                     |
| Extrações por mês                      | 1.000    | 300                     |
| Análises por mês (Fase 3)              | n/d      | 300                     |
| Exportações por mês                    | 200      | 100                     |
| Membros por workspace                  | 20       | 5                       |
| Escritas D1 por dia (orçamento global) | n/d      | 80.000 (80% de 100.000) |

Ao se aproximar do orçamento de escritas, operações não essenciais são recusadas com `QUOTA_EXCEEDED`.

## D5. Limites de execução

- Máximo de 40 queries D1 por requisição (limite da plataforma: 50); gravações em lote.
- Máximo de 40 subrequests por requisição (limite: 50).
- Limpeza de retenção em cron: lotes pequenos, no máximo 5 triggers na conta.
- Hash de senha: PBKDF2 via Web Crypto (nativo). O custo de CPU em 10 ms será medido na Fase 1; o número de iterações fica configurável e documentado.

## D6. GitHub

O repositório `corretoresdabahiacom-create/docupilot` recebe o código ao final de cada fase, com autorização explícita do usuário para push.

## D7. Busca textual: FTS5 com alternativa em LIKE (Fase 2)

Tabela virtual `document_pages_fts` (FTS5, conteúdo externo sobre `document_pages`, tokenizer `unicode61 remove_diacritics 2`) mantida por três gatilhos (insert/delete/update). Ordenação por `bm25`, trecho com `snippet()` e marcadores de controle que a ingestão remove do texto. Só a **versão atual** de cada documento é pesquisada, sempre filtrando por workspace. Se o banco não tiver FTS5, a rota cai para `LIKE` (não ignora acentos, mais lenta; a interface avisa).

- Suporte a FTS5 no D1: confirmado na documentação oficial de SQL statements. **Não verificado**: custo em linhas escritas das tabelas sombra do FTS5 no D1 Free (100.000 escritas/dia) nem o comportamento em D1 real; só foi testado em libSQL local.
- O índice FTS5 é global ao banco; o filtro de workspace é aplicado depois do `MATCH`. Isolamento correto (testado), mas o custo de leitura cresce com o total do banco.
- Mitigações de custo: máx. 300 páginas por documento, 10 páginas por requisição, 5.000.000 de caracteres de texto por workspace, 300 extrações por mês.

## D8. Texto extraído por página ou seção

`document_pages` guarda o texto por página (PDF/OCR) ou por **seção** (DOCX, TXT, MD, CSV, que não têm páginas reais; ~6.000 caracteres). O servidor nunca confia no cliente: higieniza caracteres de controle, limita tamanho e recusa texto com sinais inequívocos de corrupção. `document_metadata.extracted_by` diz se veio da camada de texto (`client`) ou de OCR (`client_ocr`). PDF sem texto → `needs_ocr`; PDF com texto ilegível → `extraction_failed`.

## D9. Duplicados e versões

- Mesmo SHA-256 no workspace: `409 DUPLICATE_FILE` com o documento existente; `allowDuplicate` permite enviar mesmo assim. `POST /uploads/precheck` avisa antes do envio e também sugere "nova versão" quando o nome já existe na pasta com conteúdo diferente.
- Nova versão: envio com `documentId`; máximo de 50 versões (`QUOTA_EXCEEDED`). A nova versão vira a atual e o documento volta para `needs_text`. É possível tornar atual uma versão antiga e excluir versões não atuais.
- Limitação: `document_metadata` é por documento, não por versão; ao trocar a versão atual ele é recalculado só com contagem de páginas e caracteres.

## D10. OCR no navegador: opt-in e consentimento

tesseract.js no cliente, só em desktop (verificação feita no navegador; o servidor não consegue confirmar o dispositivo), até 10 páginas por execução e imagens até 5 MB. O consentimento fica em `user_consents` (revogável) e o **servidor recusa** texto `client_ocr` sem consentimento ativo (`CONSENT_REQUIRED`). O documento não sai do computador, mas por padrão o tesseract.js baixa **worker, núcleo WASM e idiomas do jsDelivr** (verificado no código da biblioteca); `VITE_OCR_WORKER_PATH`, `VITE_OCR_CORE_PATH` e `VITE_OCR_LANG_PATH` permitem hospedar cópias próprias.

## D11. Exclusão

Documento: o banco é limpo primeiro (páginas, índice, hashes, metadados, versões) e os objetos depois. Se a remoção no armazenamento falhar, sobram objetos órfãos (custo), nunca documentos apontando para arquivo inexistente; a resposta traz `storageCleaned`. Faxina de órfãos por cron fica para fase posterior. Pasta só é excluída se estiver vazia.

## D12. Extração estruturada: no navegador, reconferida no servidor (Fase 3)

O navegador roda os padrões (regex e heurísticas de `packages/shared/src/extraction`, catálogo em `docs/heuristics.md`) e envia **apenas o que encontrou**: `pattern_id`, página, posição (início/fim) e o trecho bruto. O Worker nunca varre o documento inteiro (10 ms de CPU). Para **cada** item o servidor:

1. confere inteiros e intervalo; exige `raw_value == texto.slice(início, fim)` (máx. 400 caracteres);
2. reexecuta o padrão nomeado numa janela de ±80 caracteres e exige o mesmo trecho e a mesma posição;
3. **regenera** valor normalizado, confiança, tipo de fonte e rótulo; o que o cliente mandou nesses campos é ignorado.

Item que não confere é descartado e contado (`rejected`); se todos forem recusados a resposta é 400. Assim "nunca inventar dados" depende de código verificável e não de confiança no cliente.

- **Agrupamento**: ocorrências com o mesmo (tipo, padrão, valor normalizado) viram **uma** linha em `extracted_fields` com até 5 fontes em `extraction_sources` (página, posição e trecho gerado no servidor).
- **Escrita**: INSERTs com `json_each` em lotes de 40, dentro de `runBatch` (atômico), apagando antes o resultado anterior. Poucas instruções por requisição (limite de 50 queries do D1). **Verificado em libSQL; não verificado em D1 real.**
- **Estado**: metadados da análise em `document_tasks` (`kind='analysis'`), achados em `kind='inconsistency'`. O GET compara a versão analisada com a atual: `fresh`, `stale` (campos e achados ocultos) ou `none`.
- **Duplicados** calculados na leitura: exato = mesmo SHA-256 da versão atual; similar = SimHash com distância de Hamming ≤ 6, só entre documentos `extracted`. O SimHash vem do navegador e o servidor só valida o formato; é **consultivo**.
- **Idioma**: contagem própria de palavras funcionais (pt/en/es/und), não `franc` (desvio declarado: só precisamos distinguir três idiomas).
- **Cota**: `analysesPerMonth = 300` (`usage_records`, métrica `analyses`).
- **Busca no documento**: a mesma busca por palavra-chave, com filtro `documentId`. Não é pergunta em linguagem natural (exigiria IA externa, desligada por padrão).
- **Resumo**: extrativo (TextRank) calculado no navegador sobre o texto já armazenado; modos por cláusulas e por obrigações aparecem como indisponíveis.
- **Desvios do briefing** (todos em `docs/heuristics.md` §15): conflitos só para rótulos de valor único (lista fechada); `cpf_cnpj_dv_invalid` exige a palavra CPF/CNPJ até 20 caracteres antes; regra de anexo compara com nomes de arquivo; campo obrigatório vazio em AcroForm é **informado pelo cliente** (`reportedBy: 'client'`), pois o servidor não relê o PDF.

## D13. Comparação no navegador, sem rota nova e sem gravação (Fase 4)

O texto de cada versão já fica em `document_pages` (inclusive das versões antigas) e a rota de páginas aceita `versionId`. Por isso a comparação **não tem rota própria**: o navegador baixa o texto das duas versões (10 páginas por requisição, permissão de leitura) e roda o motor de `@docupilot/shared` localmente (limite de 10 ms de CPU do Worker e custo zero de escritas no D1).

- **Nada é gravado.** As tabelas `document_comparisons` e `comparison_results` continuam sem uso; o resultado existe só na tela e nos arquivos exportados. Histórico de comparações fica fora do escopo da Fase 4. Teste confirma que a comparação não altera campos, tarefas nem comparações no banco.
- **Dois lados no mesmo workspace**: versões do mesmo documento ou documentos diferentes. Comparar entre workspaces não é possível (cada leitura exige membro do workspace).
- **Texto** (`diff_textual`): `diff@9` (Myers) sobre linhas/frases; blocos substituídos recebem alinhamento por similaridade de palavras (≥ 0,3), com diff de palavras por par. Limite de 3.000 linhas por lado (excedente avisado).
- **Campos** (`diff_fields`): os padrões da Fase 3 rodam nos dois textos; "alterado" só com o mesmo rótulo. Diferente da análise da Fase 3, **esses campos não passam pela reconferência do servidor**, porque não são gravados; a tela diz isso e mostra página e trecho de origem dos dois lados.
- **Cláusulas** (`clause_boundary` + `diff_clause`): heurística por numeração no começo da linha; "possível renumeração" (palavras em comum ≥ 80%) é marcada como exige revisão humana. Os rótulos descrevem **mudança de texto**, nunca validade jurídica.
- **Exportação** (CSV, JSON, MD) gerada no navegador. CSV com BOM UTF-8 e proteção contra injeção de fórmula (células iniciadas por `= + - @` recebem apóstrofo); Markdown com escape; nome de arquivo sanitizado; todos levam o aviso de comparação heurística.
- `contract_party`, `deadline_expression` e `obligation_marker` não fazem parte da Fase 4 do briefing e seguem **não implementados**.

## D14. Preenchimento assistido no navegador e perfil criptografado (Fase 5)

O PDF **não passa pelo servidor** no preenchimento: o navegador baixa a versão atual, lê os campos AcroForm com `pdf-lib` e grava o resultado localmente (`apps/web/src/lib/form.ts`). A decisão sobre o que preencher é código puro em `@docupilot/shared` (`forms/fill.ts`, padrões `acroform_field` e `acroform_type_mapping`), testado sem navegador.

- **Fontes de dados** (nesta ordem de confiança): perfil do usuário, campos já extraídos de documentos de referência escolhidos (análise da Fase 3, com página de origem) e digitação manual. Sem fonte, o campo fica **em branco** (`campo_ausente`); nada é inferido.
- **Só `confirmado` vai para o PDF.** Mapeamento por tabela com um único valor → "sugerido"; nome só parecido (regex) ou mais de um valor distinto → "aguardando confirmação"; valor que não cabe (formato, `maxLength`, opção fora da lista, caractere fora do WinAnsi) → "inválido". A pessoa confirma campo a campo ou na ação explícita "Confirmar todos os sugeridos" (que não toca ambíguos, ausentes nem inválidos).
- **Campo de outra pessoa** (cônjuge, responsável, testemunha, contato, emergência…) nunca recebe dado do usuário. A lista é conservadora de propósito e pode bloquear campos legítimos (ex.: "E-mail para contato"): o usuário pode digitar manualmente.
- **Não achata** o formulário: os campos continuam editáveis. Caractere que a fonte não codifica é checado **antes** de gravar o campo (o pdf-lib só reclamaria ao gerar a aparência, derrubando tudo); o campo falho é relatado e o PDF original não é modificado.
- **Perfil de dados pessoais**: por usuário (não por workspace), até 10. Criptografia AES-GCM 256 (WebCrypto) com chave do segredo `PII_ENCRYPTION_KEY` (base64, 32 bytes), IV novo a cada gravação e AAD = id do perfil + id do usuário (trocar linhas no banco impede a leitura). Sem chave válida, as rotas respondem 503 `SERVICE_NOT_CONFIGURED` e `/health` mostra `pii.configured=false` (R4). A listagem devolve só metadados (nome, datas), nunca conteúdo nem quais campos existem.
- **Consentimento** `pii_profile`, revogável: sem ele **criar e alterar** dão 403 `CONSENT_REQUIRED`; **ler, exportar e excluir** continuam permitidos (direito de acesso e eliminação). Exportar e excluir exigem `{confirm:true}`.
- **Auditoria** (`profile.created|read|updated|exported|deleted`, só metadados): toda leitura é registrada, inclusive ao carregar o perfil numa tela de preenchimento. Excluir o perfil também apaga `extracted_fields.personal_profile_id` que apontem para ele.
- **Honestidade sobre o escopo**: nada na Fase 5 grava linhas em `extracted_fields` com `personal_profile_id`; só a limpeza (testada com linha semeada) existe. Valores do perfil trafegam em claro pelo TLS até o navegador e ficam em memória durante o preenchimento.

## D15. Criação de documentos e workflows lineares (Fase 6)

**Documento criado.** O editor (Tiptap: `StarterKit`, `Table`, `Image`, `Link`; sem colunas e sem quebra de página manual) guarda JSON em `generated_documents.content`. O servidor **sempre revalida** o conteúdo com `validateDoc` (`@docupilot/shared`): só nós e marcas da lista fechada, atributos desconhecidos removidos, links só `http`/`https`/`mailto`, imagens só `data:image/png|jpeg|gif` embutidas (imagem remota e `javascript:` não passam), profundidade ≤ 12, ≤ 20.000 nós, ≤ 900.000 caracteres. Salvar usa versão otimista (`UPDATE … WHERE version = ?`, 409 `CONFLICT` se outra edição ganhou).

**Modelos.** Dez modelos de texto (proposta, relatório, orçamento, carta, comunicado, declaração, ata, formulário, recibo, checklist) com campos `{{chave}}`. Campo não preenchido **continua visível** como `{{chave}}` e o editor avisa quantos faltam; nada é inventado. **Nenhum modelo tem validação jurídica, contábil ou fiscal**: cada um termina com essa nota e a tela de escolha repete o aviso. Modelos próprios (`document_templates`) **não** foram implementados.

**Exportação.** TXT, Markdown e HTML são código puro em `@docupilot/shared` (HTML sem script, com CSP restritiva e tudo escapado). PDF (`pdf-lib`) e DOCX (`docx`) são gerados **no navegador** (`apps/web/src/lib/docExport.ts`) com layout simples: títulos, parágrafos, listas, citações, código, linha, tabelas básicas e imagens PNG/JPEG. O servidor só autoriza (permissão de exportar), conta a cota mensal (`usage_records`, métrica `exports`, padrão 100/mês — o briefing citava 200; ver D4) e audita `generated.exported`. A pessoa exporta o **conteúdo atual do editor**, já saneado pelo mesmo validador. Layout complexo: exportar HTML e imprimir pelo navegador. Fonte padrão do PDF (Helvetica/WinAnsi): caractere fora dela vira `?` e a tela **avisa**; GIF não entra no PDF (aviso).

**Workflows.** Definição em `workflow_definitions` + `workflow_steps`; execução em `workflow_executions`. Seis tipos de passo, nenhum que aja fora do DocuPilot (sem e-mail, webhook, assinatura, protocolo): `input_extract`, `validate`, `compare`, `generate`, `approval`, `output`. Regras: lista linear (sem laço nem ramificação), até 10 passos, até 3 aprovações, `generate`/`validate` exigem leitura da entrada principal antes, `compare` exige as duas, `output` por último e único, e cada campo mapeado em `generate` precisa existir no modelo (`validateStepOrder`). Limites do motor (`runWorkflow`, puro, com executor e relógio injetados): 5 min no total, 30 s por passo, no máximo 2 novas tentativas, **só** para falha transitória (`RetryableError`) ou estouro do tempo do passo; falha de regra não é repetida. O tempo total conta apenas tempo ativo (a espera por aprovação não consome o orçamento).

- **Estado da execução** num JSON em `step_log` (passos "congelados" no início, entradas, contexto enquanto pausada, log de cada passo). O contexto traz dados extraídos e por isso é **apagado** quando a execução termina; o log guarda só contagens e mensagens, nunca conteúdo de documento.
- **Executores leves** (cada passo faz poucas consultas, por causa dos 50 acessos ao D1 por invocação do plano Free): `input_extract` lê os campos **já gravados** pela análise da Fase 3 e **falha** se o documento não tem análise ou ela está desatualizada; `validate` confere tipos obrigatórios e, opcionalmente, inconsistências abertas; `compare` compara **conjuntos de campos extraídos** (consultivo; comparação de texto e cláusulas continua em `/compare`); `generate` cria um documento criado a partir do modelo com `pickFieldValue` (só preenche com **um** valor distinto; ausente ou ambíguo fica em branco e é relatado); `output` apenas resume.
- **Aprovação**: a execução pausa (`awaiting_approval`). Em workspace pessoal (1 membro) o próprio usuário decide em **duas etapas** (janela de confirmação + caixa "entendo que não pode ser desfeita"; o servidor exige `confirm:true` para aprovar). Em equipe, **quem iniciou não aprova a própria execução** e só papéis com a permissão `approve` decidem. Cada decisão vai para `approvals` (`subjectType='workflow_execution'`) e para a auditoria; a "reivindicação" da execução usa `UPDATE` condicional (a segunda decisão recebe 409). Cancelar só vale enquanto aguarda aprovação.
- **Notificações** só dentro do app (`notifications`, sem Web Push nem e-mail): aprovadores recebem "aprovação pendente"; quem iniciou recebe o fim (concluído, falhou, tempo esgotado, rejeitado, cancelado).
- **Isolamento**: entradas precisam ser documentos do mesmo workspace (404 caso contrário); definições e execuções de outro workspace dão 404.

## D16 — Banco de dados: Supabase Postgres (substitui o D1)

- **Decisão (usuário, 2026-11-23):** migrar o banco para o Supabase, com driver Postgres direto (Drizzle + `postgres.js` pelo pooler, porta 6543, sem Hyperdrive). O projeto Supabase será criado pelo usuário com **outro e-mail**; esta sessão não cria projeto nem toca nos projetos existentes da conta conectada.
- **Por quê:** remove o teto de 50 queries/invocação e de 100 parâmetros do D1; FTS nativo; lotes transacionais reais.
- **Como:** schema em `pgTable` (datas seguem em epoch ms, `bigint mode:number`); `runBatch` agora é `db.transaction` com replay de `toSQL()`; busca com `tsvector` 'simple' + `f_unaccent` (IMMUTABLE, `translate`, sem extensão) em coluna gerada com índice GIN; RLS ligado em todas as tabelas, sem policies; sem `DATABASE_URL` a API responde 503 (R4).
- **Conexão no Worker:** 1 cliente por request (`max:1`, `prepare:false`, `fetch_types:false`), encerrado com `ctx.waitUntil`; exige `nodejs_compat`.
- **Não verificado:** postgres.js e CPU de 10 ms em Worker real; pooler do Supabase; migrações aplicadas no Supabase.
- **Supera** a escolha do D1 das decisões anteriores.

## D18 — Administração da plataforma, denúncias e retenção (Fase 8)

- **Admin** = `users.is_platform_admin`; não existe rota para obter o papel (é definido por SQL). Não-admin recebe **404** (não revela que o painel existe); anônimo, 401. Todas as rotas `/admin/*` passam por `requireAdmin`, e toda ação grava auditoria `admin.*`.
- **Só metadados**: o painel lista documentos sem nome nem texto (id, tipo, status, tamanho, páginas). Decisão deliberada: o admin não precisa ler o conteúdo para operar a plataforma.
- **Suspensão**: `resolveSession` recusa usuário não ativo, então a suspensão derruba as sessões na hora. Não se suspende a si mesmo nem outro admin.
- **Flags**: só podem ser **desligadas**; ligar responde 409, porque monetização e IA externa não têm implementação (R4/R7/R8).
- **Cotas**: sobrescrita em `system_settings` (`quota.<nome>`), lida por `loadQuotas` nos pontos que aplicam limite.
- **Denúncias**: `POST /reports` é público, com Turnstile (quando há chave) e 5/hora por hash do IP; sempre 201, para não revelar se o alvo existe. Fluxo de remoção de documento: `notify-owner` (notificação no app ao owner/admins do workspace, prazo `REPORT_GRACE_HOURS` = 72 h) → `remove` só depois do prazo. **Urgente** dispensa o prazo mas exige `urgentReason` e grava `admin.report_removed_urgent`; o dono é avisado depois. Remover reaproveita `deleteDocumentCascade` (o mesmo código da exclusão normal). Só alvos `document` são removíveis; `shared_link` e `other` só podem ser arquivados.
- **Retenção** (`runRetention`, cron `0 4 * * *` no Worker via `scheduled()`): auditoria > 180 d, sessões expiradas, links expirados há > 30 d, denúncias resolvidas > 180 d, convites usados/expirados > 30 d, contadores > 1 d.
- **Consumo**: o painel mostra só o que o app mede (armazenamento registrado, tamanho do banco). Workers e armazenamento de objetos aparecem como **não medidos**, e o limite nominal do banco como **não verificado**.
- **Carregamento por página** (`React.lazy`): a tela de login deixou de baixar PDF.js e editor (bundle inicial 1,76 MB → 310 KB).

## D17 — Empresas, convites e pastas compartilhadas (Fase 7)

- **Modelo**: `organizations` (kind `company`) → `workspaces` → `workspace_members`. A autorização é SEMPRE no workspace; o papel na organização só vale para criar novos workspaces (owner/admin). O workspace pessoal não aceita convites.
- **Convites**: link com token de 256 bits (`randomToken(32)`), guardado como SHA-256; uso único, consumo atômico (`UPDATE … WHERE used_at IS NULL AND expires_at > now`, em transação junto da criação do vínculo); token inválido, usado, expirado ou revogado dão a **mesma** resposta 404. O papel `owner` não é convidável; só o owner convida `admin`.
- **Hierarquia de gestão** (`canAssignRole`/`canManageMember` em `packages/shared`): só se concede ou altera papéis **abaixo** do próprio; o owner nunca é alterado; não se altera o próprio papel; o owner não sai do workspace (não há transferência de propriedade ainda).
- **Pastas restritas**: `folders.restricted` + `folder_members(folder_id, user_id, access view|edit)`. Concessão herda para as subpastas; nível efetivo = mínimo entre as pastas restritas do caminho. owner/admin/manager sempre veem tudo. Pasta oculta responde **404** (não revela existência); concessão `view` em ação que altera dados responde 403. O papel do workspace segue valendo (a concessão não eleva).
- **Aplicação da restrição** (pontos de entrada revisados): carga de documento (`loadAccessibleDocument`, usada por todas as rotas de documento e análise), listagem de pastas e de documentos, busca, upload (pasta alvo, nova versão, duplicado/pré-checagem), mover documento, criar/renomear/mover/excluir pasta, comparação de duplicados na análise e entradas de workflow.
- **Cota por membro**: soma de `document_versions.size_bytes` por `created_by` no workspace contra `workspace_members.quota_bytes` (nulo = `storageBytesPerMember`, 256 MB). Só em workspace de empresa. Recusa com 429 `QUOTA_EXCEEDED` (`details.scope = member`).
- **Histórico**: leitura de `audit_logs` por `workspace_id`, com paginação por cursor; exige `share` (owner/admin/manager).
- **RLS**: a migração `0002` liga RLS em `folder_members` (a `0001` só cobriu as tabelas então existentes).

## D19 — Firestore no lugar do Postgres (Fase 9, EM ANDAMENTO, branch `fase9-firestore`)

- **Decisão (usuário, 2026-12-10):** trocar o banco por Firestore, plano gratuito (Spark), projeto Firebase `docupilor`. Arquivos continuam fora do Firebase Storage (exige Blaze/cartão). O trabalho está na branch `fase9-firestore`; o `main` segue em Postgres e funcionando.
- **Fundação** (`apps/api/src/firestore/`): codificação de valores, login por service account com Web Crypto, cliente REST (CRUD, lote atômico, incremento atômico, consulta com paginação, transação com repetição), `factory.ts` (emulador ou service account; sem configuração = `null`, R4). Achado: no emulador, `GET …?transaction=` trava; leitura em transação usa `documents:batchGet`.
- **Modelo de dados da fatia de identidade** (`apps/api/src/store/identity.ts`): `emails/{sha256(email)}` garante e-mail único (o `create` falha se já existe, dentro do mesmo lote do cadastro); `users/{id}` junta usuário e perfil; `sessions/{sha256(token)}` (login = 2 leituras); `workspaces/{id}/members/{uid}` (checagem de permissão = 1 leitura); `users/{uid}/memberships/{wsId}` é cópia para listar os workspaces do usuário; `organizations/…`, `rateLimits/…`, `auditLogs/…`.
- **Ambiente de teste**: cada teste usa um projeto próprio no emulador (isolamento total). `pnpm --filter @docupilot/api test` sobe o emulador sozinho (`emulators:exec`). **Transitório**: `registerUser`/`addMember` dos testes espelham usuário/workspace no PGlite para as rotas ainda não migradas; some quando a última migrar.

### Estado da migração

| Fatia                                                                                                                              | Estado                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Cliente Firestore, sessão, cadastro/login/logout/`me`, permissão de membro, limite de tentativas, escrita de auditoria             | **migrado e testado no emulador** (`auth.test.ts` 20/20)                                                   |
| Equipe: empresas, workspaces, membros, convites por link, histórico (`teams.ts`)                                                   | **migrado e testado no emulador** (`teams.test.ts` 24/24; uso único do convite em transação; mutação pega) |
| Concessões de pasta (`folder_members`) e pastas restritas (`access.ts`)                                                            | **ainda em Postgres**; a rota já usa membros e auditoria do Firestore                                      |
| Admin, denúncias, retenção, cotas, flags, notificações (`admin.ts`, `reports.ts`, `retention.ts`, `quotas.ts`, `notifications.ts`) | **migrado e testado no emulador** (`admin.test.ts` 15/15; 3 mutações pegas; suíte da API 223/223)          |
| Pastas, documentos, uploads, busca, análise, comparação, gerados, workflows, perfis, consentimentos, notificações                  | **pendente** (ainda em Postgres; testes verdes só por causa do espelho)                                    |
| Busca de texto (índice próprio de palavras), contadores do workspace, cotas                                                        | **pendente**                                                                                               |

- **Custo no plano gratuito (não verificado)**: cota diária do Spark de leituras/escritas deve ser confirmada no painel. Cada requisição autenticada gasta 3 leituras (sessão, usuário, membro).
- **Equipe — modelo**: `organizations/{id}` + `members`; `users/{uid}/orgMemberships` (cópia para listar empresas); convites em `workspaces/{ws}/invites/{id}` com índice `inviteTokens/{sha256(token)}` (o token em claro nunca é gravado); o aceite roda em transação (uso único e limite de membros conferidos juntos). O histórico lê `auditLogs` por workspace e exige o índice composto de `apps/api/firestore.indexes.json`, que precisa ser implantado no Firebase.
- **Transitório na equipe**: uso por membro (`documentVersions`), cotas (`system_settings`) e concessões de pasta ainda vêm do Postgres. A auditoria das rotas ainda não migradas continua no Postgres e **não aparece** no histórico do Firestore até a sua fatia migrar (as ações de pasta da própria equipe já gravam nos dois lugares).
- **Índices compostos**: consultas com filtro + ordenação em campos diferentes exigem índice composto em produção (o emulador não exige). Ao migrar essas consultas, criar `firestore.indexes.json`.
- **Não verificado**: nada rodou contra o Firestore real (falta a service account como segredo `FIREBASE_SERVICE_ACCOUNT`) nem em Worker real.
- **Admin — modelo**: `reports/{id}`, `flags/{key}` (padrões no código; nenhuma flag pode ser ligada), `settings/quota.<nome>` (sobrescritas de cota; `loadQuotas(fs)` lê só os documentos existentes), `users/{uid}/notifications/{id}`. Contagens do painel usam agregação do servidor (`count`, ~1 leitura por 1000 entradas), não leitura documento a documento. Busca de usuário por e-mail é por **prefixo** (o Firestore não tem busca por trecho). Notificação + mudança de estado + auditoria de cada ação de moderação saem num único lote atômico. O limite de 5 denúncias/hora por IP é contado em transação (denúncias simultâneas não furam o limite; sob rajada muito alta a transação pode esgotar as tentativas e responder erro, o que mantém o limite).
- **Retenção no Firestore**: apaga em lotes (até 4000 documentos por coleção por execução; o resto sai na execução seguinte) auditoria >180 d, sessões expiradas, denúncias resolvidas >180 d, convites usados/vencidos >30 d (consulta em grupo de coleções `invites`, junto com o índice `inviteTokens`) e contadores de limite >1 d. Links compartilhados e a auditoria antiga ainda estão no Postgres e são limpos pelo mesmo cron enquanto ele existir. **Implantar**: o `fieldOverrides` de `invites` (escopo COLLECTION_GROUP) e o índice composto de `reports` (status + createdAt) em `apps/api/firestore.indexes.json`.
- **Transitório no admin**: totais de documentos, armazenamento, jobs, falhas, compartilhamentos e a remoção de documento denunciado ainda leem o Postgres; os contadores por workspace (`documentCount`, `storageBytesUsed`) do painel vêm do Postgres até a fatia de documentos migrar. **Atenção**: enquanto as rotas de documentos não migrarem, workspaces criados só no Firestore não existem no Postgres, então uploads reais falhariam; esta branch ainda NÃO deve ser implantada.
- **Achado no cliente**: filtro `== null` no REST do Firestore só funciona como filtro unário (`IS_NULL`); o cliente agora faz isso (teste novo). O cliente também ganhou `count`, `offset`, consulta em grupo de coleções e devolve o caminho completo de cada documento.
