# Arquitetura (Fase 4)

```
Navegador (React PWA)
  ├─ extração de texto no cliente (pdfjs-dist, mammoth, OCR opcional com tesseract.js)   [decisão D1]
  ├─ PUT direto no armazenamento (URL assinada)
  └─ /api/*  ──►  Worker (Hono)  ──►  Firestore (REST + service account)
                        └────────►  StorageProvider (R2 | Supabase | não configurado)
```

## Hierarquia

`organization → workspace → folder (até 5 níveis) → document → versions`. Usuário individual = 1 organização pessoal + 1 workspace pessoal, criados no cadastro.

## Cadeia de autorização

1. `csrfOrigin`: verifica `Origin` (ou `X-Requested-With`) nas requisições que alteram estado.
2. `requireAuth`: resolve a sessão pelo cookie (hash do token no banco) e rotaciona após 24 h.
3. `requireWorkspacePermission(perm)`: não-membro recebe **404**; membro sem permissão recebe **403**.

## Upload

1. `POST /api/workspaces/:id/uploads`: valida corpo, Turnstile, quotas, pasta; grava `uploads` pendente; devolve URL assinada (TTL 5 min) com checksum SHA-256 assinado.
2. Cliente envia o arquivo direto ao armazenamento (o corpo nunca passa pelo Worker).
3. `POST .../uploads/:uploadId/complete`: confere tamanho real, lê início/fim do objeto, valida magic bytes contra o tipo declarado, reaplica quotas; só então cria `document`, `document_version` e `document_hashes`. Se inválido, o objeto é **excluído**.

## Extração, busca e versões (Fase 2)

1. Após o envio validado, o navegador extrai o texto do arquivo local (PDF: camada de texto; DOCX/TXT/MD/CSV: texto bruto) e o envia em lotes (`PUT .../versions/:id/pages`, até 10 páginas e 150.000 caracteres por lote).
2. `POST .../extraction/complete` fixa o estado (`extracted`, `needs_ocr` ou `extraction_failed`), grava metadados e conta a extração do mês.
3. A busca (`GET /workspaces/:id/search`) usa o índice de busca próprio (chaves por prefixo guardadas em cada página no Firestore, conferência exata em memória) sobre a versão atual e devolve documento, página/seção e trecho.
4. Pastas (`/folders`, até 5 níveis, 200 por workspace), documentos (renomear, mover, excluir), versões (tornar atual, excluir) e URLs de download assinadas (15 min) completam o CRUD.
5. A pré-visualização usa pdfjs (PDF), `<img>` (imagem) e texto escapado (demais); nunca HTML do documento.

## Análise estruturada (Fase 3)

1. Com o texto extraído, o navegador roda os padrões (`packages/shared/src/extraction`) e envia só as ocorrências (`POST .../documents/:id/analysis`).
2. O Worker reconfere cada ocorrência contra a página armazenada (D12), agrupa em `extracted_fields` + `extraction_sources`, roda os detectores de inconsistência e grava tudo em um lote atômico.
3. `GET .../analysis` devolve campos com página e trecho, achados por categoria e duplicados (exato por SHA-256, similar por SimHash); o resultado de versão anterior aparece como `stale`.
4. Busca no documento, consultas rápidas e resumo extrativo rodam sobre o texto/campos já guardados.

## Comparação (Fase 4)

1. Em `/compare` o usuário escolhe dois lados (documento + versão) do mesmo workspace.
2. O navegador lê o texto armazenado de cada versão (`GET .../documents/:id/pages?versionId=`, 10 páginas por requisição) e roda `compare()` de `@docupilot/shared`: diff de linhas (`diff_textual`), diff de campos (`diff_fields`) e diff de cláusulas (`diff_clause` sobre `clause_boundary`).
3. A tela mostra texto, campos e cláusulas com página e trecho de origem dos dois lados e exporta a tabela em CSV, JSON ou MD. Nada é enviado nem gravado no servidor (D13).

## Preenchimento de formulário e perfis (Fase 5)

1. Em `/documents/:id/fill` o navegador baixa o PDF, lê os campos com `pdf-lib` (`readFormFields`) e os descreve com `acroform_field`. PDF criptografado, ilegível, sem campos ou XFA recebem aviso próprio.
2. A pessoa escolhe um perfil (`GET /api/me/profiles/:id`, decifra e audita) e/ou documentos de referência (`GET .../analysis`). `proposeFill` liga cada campo a um dado (`acroform_type_mapping`) e devolve estados; nada é escrito.
3. A pessoa confirma, escolhe candidato ou digita. `fillPdf` grava só os `confirmado` e baixa `<nome>-preenchido.pdf`; a tela lista o que ficou em branco ou falhou (D14).
4. `/profiles` gerencia perfis (`/api/me/profiles`, AES-GCM) e o consentimento `pii_profile`.

## Criação e automação (Fase 6)

1. Em `/create` a pessoa começa em branco ou por um dos 10 modelos (`POST .../generated`, valores `{{chave}}` digitados). Em `/create/:id` o Tiptap edita; salvar envia o JSON com a `version` (`PUT`, 409 em conflito) e o servidor revalida com `validateDoc`.
2. Exportar: o navegador chama `POST .../generated/:id/exports` (permissão, cota, auditoria) e **só então** gera TXT/MD/HTML (`@docupilot/shared`) ou PDF/DOCX (`apps/web/src/lib/docExport.ts`) e baixa (D15).
3. Em `/workflows` monta-se uma lista linear de passos (validada no navegador e no servidor). `POST .../workflows/:id/run` executa com `runWorkflow` (motor puro em `@docupilot/shared`, executores em `apps/api/src/workflows/executors.ts`) e grava o estado em `workflow_executions.step_log`.
4. Em `approval` a execução pausa, avisa os aprovadores em `/notifications` e espera `POST .../workflow-executions/:id/decision`; aprovando, o motor continua do passo seguinte. Nenhum passo envia nada para fora do DocuPilot.

## Estados reais (R4)

`GET /api/health` informa se o armazenamento, o Turnstile e a chave dos perfis (`pii`) estão configurados e o valor das feature flags. A interface desabilita o envio e mostra o motivo quando o armazenamento não está configurado. Em produção, sem segredo do Turnstile, cadastro/login/upload respondem `SERVICE_NOT_CONFIGURED`.

## Monetização

`feature_flags.monetization_enabled = false`; `/api/billing/*` responde 404; nenhum SDK de pagamento.

## Empresas (Fase 7)

```
organization (company) ──► workspace ──► workspace_members (papel, cota por membro)
                              ├─ organization_invites (token com hash, papel, expiração, uso único)
                              └─ folders (restricted) ──► folder_members (view | edit)
```

A autorização é sempre `usuário → workspace → papel` (`requireWorkspacePermission`); a restrição por pasta é calculada por requisição em `apps/api/src/access.ts` e aplicada em todo ponto que carrega documento ou pasta. Detalhes e limites: `docs/decisions.md` (D17) e `docs/limitations.md`.

## Administração (Fase 8)

`/api/admin/*` (atrás de `requireAdmin`) lê agregados e metadados; `/api/reports` é público e limitado. `runRetention` roda no `scheduled()` do Worker. Detalhes: `docs/decisions.md` (D18).
