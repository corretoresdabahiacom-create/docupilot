import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { TERMS_VERSION } from '@docupilot/shared';
import { COMPANY, mailHref } from './company';

/*
 * RASCUNHOS dos documentos legais do DocuPilot, escritos a partir do que o código faz hoje
 * (Fase 9). Precisam de revisão de advogado antes do lançamento. Ao mudar algo relevante,
 * troque TERMS_VERSION em packages/shared/src/legal.ts: quem aceitou a versão anterior terá
 * de aceitar de novo.
 */

export interface LegalSection {
  title: string;
  body: ReactNode;
}

export interface LegalDocument {
  title: string;
  sections: LegalSection[];
}

const Email = ({ value }: { value: string }) => {
  const href = mailHref(value);
  return href ? (
    <a className="underline" href={href}>
      {value}
    </a>
  ) : (
    <span>{value}</span>
  );
};

const Controller = () => (
  <>
    {COMPANY.legalName}, CNPJ {COMPANY.cnpj}, com sede em {COMPANY.address}
  </>
);

const versionLine = `Versão de ${TERMS_VERSION.split('-').reverse().join('/')}.`;

export const PRIVACY_POLICY: LegalDocument = {
  title: 'Política de privacidade',
  sections: [
    {
      title: 'Quem somos',
      body: (
        <>
          <p>
            O {COMPANY.productName} é oferecido por <Controller />, que é a controladora dos dados
            pessoais tratados no serviço, nos termos da Lei Geral de Proteção de Dados (Lei
            13.709/2018, LGPD).
          </p>
          <p>
            Encarregado pelo tratamento de dados (DPO): {COMPANY.dpoName}, e-mail{' '}
            <Email value={COMPANY.dpoEmail} />.
          </p>
          <p>{versionLine}</p>
        </>
      ),
    },
    {
      title: 'Quais dados coletamos e para quê',
      body: (
        <ul className="list-disc pl-5">
          <li>
            <strong>Cadastro</strong>: nome, e-mail e senha. A senha é guardada só como hash
            (PBKDF2), nunca em texto. Finalidade: criar e proteger sua conta. Base legal: execução
            do contrato (art. 7º, V).
          </li>
          <li>
            <strong>Sessão</strong>: um cookie de sessão e o navegador usado (user agent). No
            servidor fica só o hash do token. Finalidade: manter você conectado com segurança. Base
            legal: execução do contrato.
          </li>
          <li>
            <strong>Documentos e conteúdo</strong>: os arquivos que você envia, o texto extraído
            deles, campos, comparações, documentos criados e workflows. Finalidade: prestar o
            serviço que você pediu. Base legal: execução do contrato. Os dados pessoais de terceiros
            que estiverem nos seus documentos são de sua responsabilidade (veja os Termos de uso).
          </li>
          <li>
            <strong>Perfis de dados pessoais</strong> (opcional): dados que você cadastra para
            preencher formulários. São criptografados (AES-256) e só são gravados com o seu
            consentimento, que pode ser revogado. Base legal: consentimento (art. 7º, I).
          </li>
          <li>
            <strong>OCR no navegador</strong> (opcional): o reconhecimento de texto roda no seu
            aparelho, com seu consentimento, que pode ser revogado.
          </li>
          <li>
            <strong>Equipes e convites</strong>: nome, e-mail e papel dos membros, convites e
            histórico de ações do workspace. Finalidade: permitir o trabalho em equipe e mostrar
            quem fez o quê. Base legal: execução do contrato e legítimo interesse (art. 7º, IX).
          </li>
          <li>
            <strong>Segurança e prevenção a abuso</strong>: registros de auditoria (só metadados,
            nunca o conteúdo de documentos), contagem de tentativas de login por e-mail e de
            denúncias pelo hash do endereço IP, e a verificação anti-robô (Cloudflare Turnstile) no
            cadastro, no login, no envio de arquivos e nas denúncias. Base legal: legítimo interesse
            e cumprimento de obrigação legal (art. 7º, II; Marco Civil da Internet).
          </li>
          <li>
            <strong>Denúncias</strong>: o que você escrever no formulário público de denúncia.
            Finalidade: analisar e remover conteúdo irregular. Base legal: legítimo interesse.
          </li>
        </ul>
      ),
    },
    {
      title: 'O que não fazemos',
      body: (
        <ul className="list-disc pl-5">
          <li>Não vendemos dados pessoais.</li>
          <li>
            Não usamos ferramentas de análise de audiência, pixels de anúncio nem cookies de
            publicidade.
          </li>
          <li>
            Não enviamos seus documentos a serviços de inteligência artificial. A extração de texto
            e de campos é feita no seu navegador ou por regras fixas.
          </li>
          <li>Não enviamos seus documentos a terceiros sem o seu consentimento registrado.</li>
        </ul>
      ),
    },
    {
      title: 'Com quem compartilhamos',
      body: (
        <>
          <p>
            Só com os fornecedores de infraestrutura que fazem o serviço funcionar, que tratam os
            dados em nosso nome e seguindo nossas instruções:
          </p>
          <ul className="list-disc pl-5">
            <li>
              Cloudflare: hospedagem do app, armazenamento de arquivos e verificação anti-robô.
            </li>
            <li>
              Google (Firebase/Firestore): contas, sessões, empresas e registros de auditoria.
            </li>
            <li>
              Supabase: banco de dados dos documentos e, se configurado, armazenamento de arquivos.
            </li>
            <li>
              jsDelivr: entrega do código do OCR ao seu navegador, quando o OCR é usado (recebe o
              endereço IP, não recebe documentos).
            </li>
          </ul>
          <p>
            Alguns desses fornecedores guardam dados fora do Brasil. Nesses casos a transferência
            internacional segue o art. 33 da LGPD, com cláusulas contratuais dos próprios
            fornecedores. Também podemos entregar dados a autoridades quando a lei ou uma ordem
            judicial exigir.
          </p>
          <p>
            Dentro de um workspace de empresa, os outros membros veem os documentos conforme o papel
            de cada um, e os administradores veem o histórico de ações.
          </p>
        </>
      ),
    },
    {
      title: 'Por quanto tempo guardamos',
      body: (
        <ul className="list-disc pl-5">
          <li>Conta e conteúdo: enquanto a conta existir, ou até você excluir o item.</li>
          <li>Sessões: até 30 dias, ou até você sair.</li>
          <li>Convites usados ou vencidos: apagados 30 dias depois.</li>
          <li>Registros de auditoria e denúncias resolvidas: 180 dias.</li>
          <li>Contadores de tentativas: 1 dia.</li>
          <li>
            Depois da exclusão da conta, podemos manter o mínimo exigido por lei, como os registros
            de acesso previstos no Marco Civil da Internet (6 meses).
          </li>
        </ul>
      ),
    },
    {
      title: 'Seus direitos',
      body: (
        <>
          <p>
            Você pode pedir a confirmação de que tratamos seus dados, acesso, correção,
            anonimização, bloqueio ou eliminação de dados desnecessários, portabilidade, informação
            sobre com quem compartilhamos, revogação do consentimento e eliminação dos dados
            tratados com consentimento (LGPD, art. 18).
          </p>
          <p>
            Documentos, perfis e consentimentos podem ser excluídos ou revogados no próprio app.
            Para os demais pedidos, inclusive a exclusão da conta, escreva para{' '}
            <Email value={COMPANY.dpoEmail} />. Respondemos em até 15 dias. Você também pode
            reclamar à Autoridade Nacional de Proteção de Dados (ANPD).
          </p>
        </>
      ),
    },
    {
      title: 'Segurança',
      body: (
        <p>
          Usamos conexão criptografada (HTTPS), senhas com hash, cookies HttpOnly, isolamento entre
          workspaces testado automaticamente e criptografia dos perfis de dados pessoais. Nenhum
          sistema é totalmente imune a falhas. Se houver um incidente que possa causar risco ou dano
          relevante, avisaremos os afetados e a ANPD.
        </p>
      ),
    },
    {
      title: 'Crianças e adolescentes',
      body: <p>O serviço não é destinado a menores de 18 anos.</p>,
    },
    {
      title: 'Cookies',
      body: (
        <p>
          Usamos só o necessário para o app funcionar. Os detalhes estão na{' '}
          <Link className="underline" to="/cookies">
            Política de cookies
          </Link>
          .
        </p>
      ),
    },
    {
      title: 'Mudanças nesta política',
      body: (
        <p>
          Se esta política mudar de forma relevante, avisaremos no app e pediremos um novo aceite
          antes de você continuar usando o serviço.
        </p>
      ),
    },
  ],
};

export const TERMS_OF_USE: LegalDocument = {
  title: 'Termos de uso',
  sections: [
    {
      title: 'Aceite',
      body: (
        <>
          <p>
            Estes termos regem o uso do {COMPANY.productName}, oferecido por <Controller />. Ao
            criar a conta você declara que leu e aceita estes termos e a{' '}
            <Link className="underline" to="/privacidade">
              Política de privacidade
            </Link>
            , e que tem pelo menos 18 anos.
          </p>
          <p>{versionLine}</p>
        </>
      ),
    },
    {
      title: 'O serviço',
      body: (
        <>
          <p>
            O {COMPANY.productName} ajuda a organizar, extrair, comparar, preencher e gerar
            documentos. O que é extração por regra, heurística ou inteligência artificial é sempre
            indicado, e o resultado deve ser revisado por você.
          </p>
          <p>
            O serviço <strong>não dá parecer jurídico, contábil, médico ou fiscal</strong>. Os
            modelos de documento não têm validação jurídica. Decisões tomadas com base no que o app
            mostra são de sua responsabilidade.
          </p>
        </>
      ),
    },
    {
      title: 'Preço, renovação e cancelamento',
      body: (
        <p>
          Hoje o uso não tem cobrança e está sujeito às cotas do plano gratuito mostradas no app. Se
          passarmos a cobrar, o preço, a periodicidade, a renovação, a forma de cancelar e as regras
          de reembolso serão informados antes de qualquer cobrança, e nada será cobrado sem a sua
          concordância. Você pode parar de usar o serviço e pedir a exclusão da conta a qualquer
          momento.
        </p>
      ),
    },
    {
      title: 'Sua conta',
      body: (
        <ul className="list-disc pl-5">
          <li>Mantenha sua senha em sigilo. Você responde pelo que for feito na sua conta.</li>
          <li>Informe dados verdadeiros no cadastro.</li>
          <li>
            Em empresas, o proprietário e os administradores definem quem entra e com qual papel.
          </li>
        </ul>
      ),
    },
    {
      title: 'Seu conteúdo',
      body: (
        <>
          <p>
            Os documentos continuam sendo seus. Você nos autoriza a armazená-los e processá-los
            somente para prestar o serviço.
          </p>
          <p>
            Você garante que tem o direito de enviar cada documento e que, se ele tiver dados
            pessoais de outras pessoas, tem base legal para isso. É proibido enviar conteúdo ilegal,
            que viole direitos de terceiros, código malicioso, ou usar o serviço para fraude ou para
            burlar limites e mecanismos de segurança.
          </p>
        </>
      ),
    },
    {
      title: 'Denúncias e remoção de conteúdo',
      body: (
        <p>
          Qualquer pessoa pode denunciar conteúdo em{' '}
          <Link className="underline" to="/report">
            Denunciar conteúdo
          </Link>
          . Em regra, o dono é avisado e tem 72 horas antes da remoção. Em casos urgentes a remoção
          pode ser imediata, com motivo registrado. Contas que violarem estes termos podem ser
          suspensas.
        </p>
      ),
    },
    {
      title: 'Disponibilidade e responsabilidade',
      body: (
        <p>
          O serviço roda em infraestrutura de terceiros e pode ficar indisponível ou mudar. Mantenha
          cópia dos documentos importantes. Na medida permitida pela lei, não respondemos por perdas
          indiretas. Nada nestes termos afasta os direitos garantidos pelo Código de Defesa do
          Consumidor.
        </p>
      ),
    },
    {
      title: 'Mudanças nos termos',
      body: (
        <p>
          Mudanças relevantes serão avisadas no app, e o uso depois delas depende de um novo aceite.
        </p>
      ),
    },
    {
      title: 'Contato e foro',
      body: (
        <p>
          Dúvidas: <Email value={COMPANY.contactEmail} />. Estes termos seguem a lei brasileira.
          Fica eleito o foro de {COMPANY.forum}, sem prejuízo do direito do consumidor de processar
          no foro do seu domicílio.
        </p>
      ),
    },
  ],
};

export const COOKIE_POLICY: LegalDocument = {
  title: 'Política de cookies',
  sections: [
    {
      title: 'Resumo',
      body: (
        <>
          <p>
            O {COMPANY.productName} usa só cookies e armazenamento local necessários para o app
            funcionar. Não usamos cookies de análise de audiência, de publicidade ou de redes
            sociais, por isso não mostramos um banner pedindo consentimento para eles.
          </p>
          <p>{versionLine}</p>
        </>
      ),
    },
    {
      title: 'O que guardamos no seu navegador',
      body: (
        <ul className="list-disc pl-5">
          <li>
            <strong>Cookie de sessão</strong> (<code>__Host-dp_session</code>): mantém você
            conectado. É HttpOnly, dura até 30 dias e é apagado ao sair.
          </li>
          <li>
            <strong>Preferências</strong> (armazenamento local): tema (<code>dp_theme</code>),
            idioma (<code>dp_locale</code>) e workspace ativo (<code>docupilot.workspace</code>).
          </li>
          <li>
            <strong>Convite pendente</strong> (armazenamento da aba,{' '}
            <code>docupilot.pendingInvite</code>): guarda o link de convite enquanto você entra;
            some ao fechar a aba.
          </li>
          <li>
            <strong>Cópia do app para uso offline</strong>: o navegador guarda os arquivos do app
            (não os seus documentos) para abrir mais rápido.
          </li>
        </ul>
      ),
    },
    {
      title: 'Serviços de terceiros',
      body: (
        <p>
          A verificação anti-robô da Cloudflare (Turnstile), usada no cadastro, no login, no envio
          de arquivos e nas denúncias, pode usar dados técnicos do navegador para distinguir pessoas
          de robôs, sem fins de publicidade. O OCR baixa seu código do jsDelivr quando é usado.
        </p>
      ),
    },
    {
      title: 'Como controlar',
      body: (
        <p>
          Você pode apagar cookies e dados do site nas configurações do navegador. Sem o cookie de
          sessão não é possível ficar conectado. Se passarmos a usar qualquer cookie que não seja
          necessário, pediremos seu consentimento antes. Mais detalhes na{' '}
          <Link className="underline" to="/privacidade">
            Política de privacidade
          </Link>
          .
        </p>
      ),
    },
  ],
};
