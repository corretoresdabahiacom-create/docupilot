/**
 * Teste de fumaça no navegador (Chromium + Playwright), contra apps/api/e2e/server.ts.
 * Cobre: cadastro, pasta, envio, extração no navegador (pdfjs real), busca, preview,
 * duplicado, nova versão, PDF sem texto (needs_ocr + painel de OCR) e exclusão.
 * Playwright NÃO é dependência do repositório: usa a instalação do ambiente.
 *
 * Uso: pnpm --filter @docupilot/web build
 *      (cd apps/api && node ../../node_modules/.pnpm/tsx@*\/node_modules/tsx/dist/cli.mjs e2e/server.ts) &
 *      node apps/web/e2e/smoke.mjs
 */
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
// pdf-lib é dependência de apps/web; o script roda de qualquer pasta.
const { PDFDocument } = createRequire(new URL('../package.json', import.meta.url))('pdf-lib');

const BASE = process.env.BASE_URL ?? 'http://localhost:8799';
const OUT = process.env.OUT_DIR ?? '/tmp/claude-0/e2e-out';
mkdirSync(OUT, { recursive: true });

function makePdf(pages) {
  const objs = [];
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  pages.forEach((text, i) => {
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>`,
    );
    const stream = text ? `BT /F1 14 Tf 72 700 Td (${text}) Tj ET` : '';
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out);
}

const files = {
  contrato: join(OUT, 'contrato.pdf'),
  contratoV2: join(OUT, 'contrato-v2.pdf'),
  escaneado: join(OUT, 'escaneado.pdf'),
};
writeFileSync(
  files.contrato,
  makePdf([
    'Contrato de locacao residencial firmado entre as partes',
    'Clausula segunda: o valor do aluguel mensal e de mil reais',
  ]),
);
writeFileSync(
  files.contratoV2,
  makePdf(['Contrato de locacao revisado com novo prazo de vigencia']),
);
writeFileSync(files.escaneado, makePdf(['', '']));

// Formulário com campos (AcroForm) criado com pdf-lib.
files.ficha = join(OUT, 'ficha.pdf');
{
  const doc = await PDFDocument.create();
  const pg = doc.addPage([400, 400]);
  const form = doc.getForm();
  [
    ['CPF', 360],
    ['Nome Completo', 330],
    ['Observações', 300],
    ['Cônjuge.CPF', 270],
  ].forEach(([name, y]) =>
    form.createTextField(name).addToPage(pg, { x: 20, y, width: 220, height: 20 }),
  );
  writeFileSync(files.ficha, await doc.save());
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const browser = await chromium.launch();
const context = await browser.newContext({
  locale: 'pt-BR',
  serviceWorkers: 'block',
  viewport: { width: 1000, height: 900 },
});
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
page.on('pageerror', (e) => consoleErrors.push(String(e)));

async function upload(file) {
  await page.setInputFiles('input[type=file]', file);
  await page.locator('form:has(input[type=file]) button[type=submit]').first().click();
}

try {
  // 1. cadastro
  await page.goto(`${BASE}/register`);
  await page.getByLabel('Nome').fill('Ana Teste');
  await page.getByLabel('E-mail').fill(`ana${Date.now()}@example.com`);
  await page.getByLabel('Senha').fill('correct horse battery staple');
  await page.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await page.getByRole('button', { name: 'Criar conta' }).last().click();
  await page.getByRole('heading', { name: 'Enviar documento' }).waitFor();
  check('cadastro e login', true);

  // 2. pasta
  await page.getByLabel('Nova pasta').fill('Contratos');
  await page.getByRole('button', { name: 'Criar pasta' }).click();
  await page
    .getByRole('button', { name: /Contratos/ })
    .first()
    .click();
  const crumb = page.getByRole('navigation', { name: 'Caminho da pasta' }).getByText('Contratos');
  await crumb.waitFor();
  check('cria e abre pasta', await crumb.isVisible());

  // 3. envio + extração no navegador
  await upload(files.contrato);
  await page.getByText('Arquivo enviado e validado.').waitFor({ timeout: 30000 });
  await page.getByRole('link', { name: 'contrato.pdf' }).waitFor();
  const row = page.locator('li', { hasText: 'contrato.pdf' });
  await row.getByText('Texto extraído').waitFor({ timeout: 15000 });
  check('envio e extração de texto do PDF no navegador', true);
  await page.screenshot({ path: join(OUT, '01-lista.png') });

  // 4. duplicado exato
  await upload(files.contrato);
  const dupAlert = page.getByRole('alert').filter({ hasText: 'idêntico' });
  await dupAlert.waitFor();
  check('avisa arquivo duplicado (mesmo SHA-256)', true);
  await page.getByRole('button', { name: 'Cancelar' }).click();

  // 5. busca
  await page.getByLabel('Busca por palavra-chave nos documentos').fill('alugue');
  await page.getByRole('button', { name: 'Buscar' }).click();
  await page.getByRole('heading', { name: /Resultados para/ }).waitFor();
  const mark = page.locator('mark').first();
  await mark.waitFor();
  check(
    'busca retorna trecho com destaque',
    (await mark.textContent()).toLowerCase().startsWith('alugue'),
  );
  check('resultado indica a página', await page.getByText('Página 2').first().isVisible());
  await page.screenshot({ path: join(OUT, '02-busca.png') });

  // 6. abre o resultado: preview do PDF na página citada
  await page.getByRole('link', { name: 'contrato.pdf' }).first().click();
  await page.getByText('Página 2 de 2').waitFor({ timeout: 20000 });
  const hasInk = () => {
    const c = document.querySelector('canvas');
    if (!c || !c.width) return false;
    const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    for (let i = 0; i < data.length; i += 4) if (data[i] < 128) return true; // pixels escuros (texto)
    return false;
  };
  // espera o PDF.js (carregado sob demanda) terminar de pintar o canvas
  const canvasOk = await page
    .waitForFunction(hasInk, undefined, { timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  check('preview do PDF renderiza a página citada (canvas com conteúdo)', canvasOk);
  await page.screenshot({ path: join(OUT, '03-preview.png') });
  await page.getByRole('tab', { name: 'Texto extraído' }).click();
  // escopo no cartão de pré-visualização: o cartão de análise também cita trechos do documento
  await page
    .locator('section', { has: page.getByRole('heading', { name: 'Pré-visualização' }) })
    .getByText('aluguel mensal')
    .waitFor();
  check('aba de texto extraído exibe o conteúdo', true);
  check(
    'cartão de análise estruturada aparece no documento extraído',
    await page.getByRole('heading', { name: 'Análise estruturada' }).isVisible(),
  );

  // 7. mesmo nome, conteúdo diferente → nova versão
  await page.goto(BASE);
  await page
    .getByRole('button', { name: /Contratos/ })
    .first()
    .click();
  await page
    .locator('input[type=file]')
    .first()
    .setInputFiles({
      name: 'contrato.pdf',
      mimeType: 'application/pdf',
      buffer: makePdf(['Contrato de locacao revisado com novo prazo de vigencia']),
    });
  await page.locator('form:has(input[type=file]) button[type=submit]').first().click();
  await page.getByRole('button', { name: 'Enviar como nova versão' }).click();
  await page.getByText('Arquivo enviado e validado.').waitFor({ timeout: 30000 });
  await page.getByRole('link', { name: 'contrato.pdf' }).first().click();
  await page.getByText('Versão 2').waitFor();
  await page.getByText('Versão 1').waitFor();
  check(
    'nova versão cria histórico (v2 atual, v1 preservada)',
    await page.getByText('atual', { exact: true }).isVisible(),
  );
  // 7b. comparação v1 × v2 (no navegador, sem gravar nada)
  await page.getByRole('link', { name: 'Comparar versões' }).click();
  await page.getByRole('heading', { name: 'Comparar documentos' }).waitFor();
  check(
    'aviso de que a comparação não é parecer jurídico',
    await page
      .getByText(/não avalia validade, efeito ou legalidade/)
      .first()
      .isVisible(),
  );
  await page.getByRole('button', { name: 'Comparar', exact: true }).click();
  await page.getByText(/linhas iguais/).waitFor({ timeout: 20000 });
  const hunkLabels = await page
    .locator('li span:has-text("Removido"), li span:has-text("Alterado")')
    .count();
  check('comparação de versões mostra o que mudou no texto', hunkLabels > 0);
  await page.getByRole('tab', { name: 'Campos' }).click();
  check(
    'aba de campos explica que não são gravados nem reconferidos',
    await page.getByText(/não são gravados nem reconferidos/i).isVisible(),
  );
  await page.getByRole('tab', { name: 'Cláusulas' }).click();
  check(
    'aba de cláusulas declara que é heurística',
    await page.getByText(/heurística de melhor esforço/).isVisible(),
  );
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'CSV', exact: true }).click(),
  ]);
  check('exporta a tabela comparativa em CSV', download.suggestedFilename().endsWith('.csv'));
  await page.screenshot({ path: join(OUT, '03b-comparacao.png') });
  await page.goBack();

  // busca só enxerga a versão atual
  await page.goto(`${BASE}/?q=vigencia`);
  await page.getByRole('heading', { name: /Resultados para/ }).waitFor();
  const hitLink = page.getByRole('link', { name: 'contrato.pdf' }).first();
  await hitLink.waitFor();
  check('busca enxerga o texto da versão atual', await hitLink.isVisible());
  await page.goto(`${BASE}/?q=aluguel`);
  await page.getByText('Nenhum trecho encontrado').waitFor();
  check('texto da versão antiga não aparece na busca', true);

  // 8. PDF sem texto → needs_ocr
  await page.goto(BASE);
  await upload(files.escaneado);
  await page.getByText('Arquivo enviado e validado.').waitFor({ timeout: 30000 });
  await page
    .locator('li', { hasText: 'escaneado.pdf' })
    .getByText('Precisa de OCR')
    .waitFor({ timeout: 15000 });
  check('PDF sem camada de texto fica em needs_ocr', true);
  await page.getByRole('link', { name: 'escaneado.pdf' }).click();
  await page.getByRole('heading', { name: 'OCR no navegador (experimental)' }).waitFor();
  const startBtn = page.getByRole('button', { name: 'Reconhecer texto' });
  check('OCR exige consentimento antes de habilitar', await startBtn.isDisabled());
  await page.getByRole('checkbox').check();
  check('OCR habilita após consentimento explícito', await startBtn.isEnabled());
  await page.screenshot({ path: join(OUT, '04-ocr.png') });

  // 9. exclusão: o escaneado some da lista; o contrato some do índice de busca
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Excluir' }).first().click();
  await page.getByRole('heading', { name: 'Enviar documento' }).waitFor();
  await page
    .getByRole('button', { name: /Contratos/ })
    .first()
    .waitFor();
  check(
    'documento excluído some da lista',
    (await page.getByRole('link', { name: 'escaneado.pdf' }).count()) === 0,
  );
  await page
    .getByRole('button', { name: /Contratos/ })
    .first()
    .click();
  await page.getByRole('link', { name: 'contrato.pdf' }).click();
  await page.getByText('Versão 2').waitFor();
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Excluir' }).first().click();
  await page.getByRole('heading', { name: 'Enviar documento' }).waitFor();
  await page.goto(`${BASE}/?q=vigencia`);
  await page.getByText('Nenhum trecho encontrado').waitFor();
  check('após excluir o documento, o texto some da busca', true);

  // 9b. Fase 5: perfil de dados pessoais + preenchimento assistido de formulário
  await page.goto(BASE);
  await page.getByRole('link', { name: 'Perfis de dados' }).click();
  await page.getByRole('heading', { name: 'Perfis de dados pessoais' }).waitFor();
  check(
    'novo perfil fica bloqueado até o consentimento',
    await page.getByRole('button', { name: 'Novo perfil' }).isDisabled(),
  );
  await page.getByRole('button', { name: 'Autorizar' }).click();
  await page.getByText('Consentimento ativo.').waitFor();
  await page.getByRole('button', { name: 'Novo perfil' }).click();
  await page.getByLabel('Nome do perfil').fill('Pessoal');
  await page.getByLabel('CPF', { exact: true }).fill('111.444.777-36');
  await page.getByRole('button', { name: 'Salvar perfil' }).click();
  check(
    'CPF inválido é recusado no perfil',
    await page.getByText(/Valor inválido: CPF/).isVisible(),
  );
  await page.getByLabel('CPF', { exact: true }).fill('111.444.777-35');
  await page.getByRole('button', { name: 'Salvar perfil' }).click();
  await page.getByText('Perfil salvo.').waitFor();
  check('perfil salvo (criptografado no servidor)', true);

  await page.goto(BASE);
  await upload(files.ficha);
  await page.getByText('Arquivo enviado e validado.').waitFor({ timeout: 30000 });
  await page.getByRole('link', { name: 'ficha.pdf' }).first().click();
  await page.getByRole('link', { name: 'Preencher formulário' }).click();
  await page.getByText('Fontes dos dados').waitFor({ timeout: 30000 });
  check(
    'aviso de preenchimento assistido visível',
    await page
      .getByText(/nada é escrito no PDF sem a sua confirmação/)
      .first()
      .isVisible(),
  );
  await page.getByLabel('Perfil de dados pessoais').selectOption({ label: 'Pessoal' });
  await page.getByRole('button', { name: 'Usar este perfil' }).click();
  await page.getByText(/Perfil “Pessoal” carregado/).waitFor();
  await page.getByRole('button', { name: 'Montar proposta' }).click();
  await page.getByText('Sugerido (perfil)').waitFor();
  check(
    'nada é gerado antes de confirmar',
    await page.getByRole('button', { name: 'Gerar PDF preenchido' }).isDisabled(),
  );
  check(
    'campo do cônjuge não é preenchido',
    await page.getByText(/sugere outra pessoa/).isVisible(),
  );
  await page.getByRole('button', { name: /Confirmar todos os sugeridos/ }).click();
  await page.screenshot({ path: join(OUT, '06-preenchimento.png') });
  const [filled] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Gerar PDF preenchido' }).click(),
  ]);
  const filledPath = join(OUT, 'ficha-saida.pdf');
  await filled.saveAs(filledPath);
  check('baixa o PDF preenchido', filled.suggestedFilename() === 'ficha-preenchido.pdf');
  const out = await PDFDocument.load(readFileSync(filledPath));
  const outForm = out.getForm();
  check(
    'CPF confirmado foi gravado no PDF',
    outForm.getTextField('CPF').getText() === '111.444.777-35',
  );
  check(
    'campo ausente e campo do cônjuge ficaram vazios',
    !outForm.getTextField('Observações').getText() &&
      !outForm.getTextField('Cônjuge.CPF').getText(),
  );
  await page.getByText(/Ficaram em branco:/).waitFor();
  check('lista os campos que ficaram em branco', true);

  // 9c. Fase 6: criar a partir de modelo, editar, salvar e exportar (PDF/DOCX/HTML)
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto(`${BASE}/create`);
  await page.getByRole('button', { name: /Proposta/ }).click();
  check(
    'modelos avisam que não têm validação jurídica',
    await page
      .getByText(/NÃO têm validação jurídica/)
      .first()
      .isVisible(),
  );
  await page.getByLabel('Cliente').fill('ACME Ltda');
  await page.getByRole('button', { name: 'Criar a partir do modelo' }).click();
  await page.getByLabel('Área de edição do documento').waitFor();
  check(
    'valor digitado entrou no modelo e o que faltou continua visível',
    (await page.getByLabel('Área de edição do documento').innerText()).includes('ACME Ltda') &&
      (await page.getByLabel('Área de edição do documento').innerText()).includes('{{empresa}}'),
  );
  await page.getByText(/campo\(s\) ainda sem valor/).waitFor();
  await page.getByLabel('Área de edição do documento').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' Texto acrescentado no editor.');
  await page.getByRole('button', { name: 'Negrito' }).click();
  await page.getByRole('button', { name: 'Salvar' }).click();
  await page.getByText('Documento salvo.').waitFor();
  check('salva a edição (versão 2)', await page.getByText(/versão 2/).isVisible());
  await page.screenshot({ path: join(OUT, '07-editor.png') });

  const dl = async (label) => {
    const [d] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: label, exact: true }).click(),
    ]);
    const path = join(OUT, `saida-${label}`);
    await d.saveAs(path);
    return { path, name: d.suggestedFilename() };
  };
  const pdfOut = await dl('PDF');
  const pdfDoc = await PDFDocument.load(readFileSync(pdfOut.path));
  check('exporta PDF válido', pdfOut.name.endsWith('.pdf') && pdfDoc.getPageCount() >= 1);
  const docxOut = await dl('DOCX');
  check(
    'exporta DOCX (arquivo zip)',
    docxOut.name.endsWith('.docx') && readFileSync(docxOut.path).subarray(0, 2).toString() === 'PK',
  );
  const htmlOut = await dl('HTML');
  const html = readFileSync(htmlOut.path, 'utf8');
  check(
    'HTML exportado não tem script e declara CSP',
    !/<script/i.test(html) &&
      html.includes('Content-Security-Policy') &&
      html.includes('ACME Ltda'),
  );
  await dl('MD');
  await dl('TXT');
  await page.getByText(/ainda estão em branco no arquivo/).waitFor();
  check('avisa que há campos em branco no arquivo exportado', true);

  // 9d. Fase 6: workflow só com aprovação humana (sem documentos) → pausa → aprova em duas etapas
  await page.goto(`${BASE}/workflows`);
  await page.getByRole('button', { name: 'Novo workflow' }).click();
  await page.getByLabel('Nome do workflow').fill('Fluxo de aprovação');
  await page.getByRole('button', { name: 'Remover passo' }).click();
  await page.getByLabel('Adicionar passo').selectOption('approval');
  await page.getByRole('button', { name: 'Adicionar' }).click();
  await page.getByLabel('Adicionar passo').selectOption('output');
  await page.getByRole('button', { name: 'Adicionar' }).click();
  await page.getByRole('button', { name: 'Salvar' }).click();
  await page.getByText('Fluxo de aprovação').first().waitFor();
  await page.getByRole('button', { name: 'Executar' }).first().click();
  await page.getByText(/Os documentos precisam ter sido analisados/).waitFor();
  await page.getByRole('button', { name: 'Executar' }).last().click();
  await page
    .getByText(/Aguardando aprovação/)
    .first()
    .waitFor();
  check('execução pausa na aprovação humana', true);
  await page.getByRole('button', { name: 'Aprovar…' }).click();
  check(
    'aprovação em workspace pessoal exige a caixa de irreversibilidade',
    await page.getByRole('button', { name: 'Confirmar', exact: true }).isDisabled(),
  );
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await page
    .getByText(/Concluída/)
    .first()
    .waitFor();
  check('aprovada, a execução conclui', true);
  await page.screenshot({ path: join(OUT, '08-workflow.png') });
  await page.goto(`${BASE}/notifications`);
  await page
    .getByText(/Workflow concluído/)
    .first()
    .waitFor();
  check('notificação dentro do app (sem push)', true);

  // 9b. Fase 7: empresa, convite por link, aceite por outro usuário, pasta restrita
  await page.goto(`${BASE}/team`);
  await page.getByLabel('Nome da empresa').fill('Acme Teste');
  await page.getByRole('button', { name: 'Criar', exact: true }).click();
  await page.getByText(/Membros \(1\//).waitFor();
  check('cria empresa e vira proprietário', true);

  await page.getByLabel('Papel', { exact: true }).selectOption('editor');
  await page.getByRole('button', { name: 'Gerar link' }).click();
  const linkBox = page.getByLabel('Link do convite');
  await linkBox.waitFor();
  const inviteUrl = await linkBox.inputValue();
  check('gera link de convite exibido uma vez', inviteUrl.includes('/convite/'));
  await page.reload();
  check(
    'o link não reaparece depois de recarregar',
    (await page.getByLabel('Link do convite').count()) === 0,
  );

  // pasta restrita antes do convidado entrar
  await page.goto(BASE);
  await page.getByLabel('Nova pasta').fill('Diretoria');
  await page.getByRole('button', { name: 'Criar pasta' }).click();
  const dirRow = page.locator('li', { hasText: 'Diretoria' }).first();
  await dirRow.getByRole('button', { name: 'Acesso' }).click();
  await page.getByLabel('Restringir esta pasta').click();
  await page.getByText(/Só proprietário, administrador/).waitFor();
  check('restringe a pasta', true);

  const guestCtx = await browser.newContext({ locale: 'pt-BR', serviceWorkers: 'block' });
  const guest = await guestCtx.newPage();
  await guest.goto(inviteUrl);
  await guest.getByText(/Acme Teste/).waitFor();
  check('prévia do convite sem login', (await guest.getByText('Aceitar convite').count()) === 0);
  await guest.getByRole('link', { name: 'Criar conta' }).click();
  await guest.getByLabel('Nome').fill('Beto Convidado');
  await guest.getByLabel('E-mail').fill(`beto${Date.now()}@example.com`);
  await guest.getByLabel('Senha').fill('correct horse battery staple');
  await guest.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await guest.getByRole('button', { name: 'Criar conta' }).last().click();
  await guest.getByRole('button', { name: 'Aceitar convite' }).click();
  await guest.getByLabel('Workspace ativo').waitFor();
  check('convidado cria conta, aceita o convite e vê o seletor de workspace', true);
  await guest.getByLabel('Workspace ativo').selectOption({ label: 'Geral' });
  await guest.getByRole('heading', { name: 'Enviar documento' }).waitFor();
  const guestSeesFolder = await guest.getByRole('button', { name: /Diretoria/ }).count();
  check('convidado NÃO vê a pasta restrita', guestSeesFolder === 0);
  await guest.goto(inviteUrl);
  await guest.getByText(/não é válido/).waitFor();
  check('link usado não vale mais', true);
  await guestCtx.close();

  // 9b. administração e denúncia pública
  const adminCtx = await browser.newContext({ locale: 'pt-BR', serviceWorkers: 'block' });
  const adminPage = await adminCtx.newPage();
  const adminEmail = `adm${Date.now()}@example.com`;
  await adminPage.goto(`${BASE}/register`);
  await adminPage.getByLabel('Nome').fill('Admin Teste');
  await adminPage.getByLabel('E-mail').fill(adminEmail);
  await adminPage.getByLabel('Senha').fill('correct horse battery staple');
  await adminPage.getByRole('checkbox', { name: /Li e aceito/ }).check();
  await adminPage.getByRole('button', { name: 'Criar conta' }).last().click();
  await adminPage.getByRole('heading', { name: 'Enviar documento' }).waitFor();
  check(
    'usuário comum não vê o link de administração',
    (await adminPage.getByRole('link', { name: 'Administração' }).count()) === 0,
  );
  await adminPage.goto(`${BASE}/admin`);
  await adminPage.waitForURL(`${BASE}/`);
  check('usuário comum é redirecionado ao tentar abrir /admin', true);
  await adminCtx.request.get(`${BASE}/__e2e/promote?email=${encodeURIComponent(adminEmail)}`);
  await adminPage.goto(BASE);
  await adminPage.getByRole('link', { name: 'Administração' }).click();
  await adminPage.getByRole('heading', { name: 'Administração da plataforma' }).waitFor();
  check('admin vê o painel', true);
  const notMeasured = adminPage.getByText('não é medido pelo app').first();
  await notMeasured.waitFor();
  check('painel avisa que consumo de Workers não é medido', await notMeasured.isVisible());
  const pageText = await adminPage.locator('main, body').first().innerText();
  check('painel não exibe nomes de arquivos enviados', !pageText.includes('.pdf'));
  const pub = await adminCtx.newPage();
  await pub.goto(`${BASE}/report`);
  await pub.getByLabel('Identificação do conteúdo').fill('abc-inexistente');
  await pub.getByLabel(/O que há de errado/).fill('Conteúdo de teste para validar o formulário.');
  await pub.getByRole('button', { name: 'Enviar denúncia' }).click();
  await pub.getByText('não informamos se o conteúdo existe').waitFor();
  check('denúncia pública responde sem revelar se o conteúdo existe', true);
  await adminPage.reload();
  await adminPage.getByText('abc-inexistente').first().waitFor();
  check('denúncia aparece na fila do admin', true);
  await adminPage.setViewportSize({ width: 390, height: 800 });
  for (const path of ['/admin', '/team', '/report', '/notifications']) {
    await adminPage.goto(`${BASE}${path}`);
    await adminPage.waitForLoadState('networkidle');
    const wide = await adminPage.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    check(`sem rolagem horizontal no celular em ${path}`, !wide);
  }
  await adminPage.goto(`${BASE}/admin`);
  await adminPage.waitForLoadState('networkidle');
  await adminPage.screenshot({ path: join(OUT, '06-admin-mobile.png'), fullPage: true });
  await adminCtx.close();

  // 10. layout de celular
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(BASE);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  check('sem rolagem horizontal no celular (390px)', !overflow);
  await page.screenshot({ path: join(OUT, '05-mobile.png') });
} catch (err) {
  check('execução sem exceção', false, String(err).split('\n')[0]);
  await page.screenshot({ path: join(OUT, 'erro.png') }).catch(() => undefined);
} finally {
  const relevant = consoleErrors.filter((e) => !/favicon|status of (401|404)/.test(e));
  check(
    'sem erros no console do navegador',
    relevant.length === 0,
    relevant.slice(0, 3).join(' | '),
  );
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} verificações passaram`);
process.exit(failed.length ? 1 : 0);
