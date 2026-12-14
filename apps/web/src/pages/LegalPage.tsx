import { useTranslation } from 'react-i18next';
import { Banner, Card } from '../components/ui';
import { hasPlaceholders } from '../legal/company';
import {
  COOKIE_POLICY,
  PRIVACY_POLICY,
  TERMS_OF_USE,
  type LegalDocument,
} from '../legal/documents';

const DOCS: Record<'privacy' | 'terms' | 'cookies', LegalDocument> = {
  privacy: PRIVACY_POLICY,
  terms: TERMS_OF_USE,
  cookies: COOKIE_POLICY,
};

/** Páginas públicas (não exigem login): política de privacidade, termos de uso e cookies. */
export function LegalPage({ doc }: { doc: keyof typeof DOCS }) {
  const { t, i18n } = useTranslation();
  const d = DOCS[doc];
  return (
    <Card>
      <article lang="pt-BR" className="flex flex-col gap-4 text-sm leading-relaxed">
        <h1 className="text-xl font-semibold">{d.title}</h1>
        {!i18n.language.startsWith('pt') && <Banner>{t('legal.onlyPortuguese')}</Banner>}
        {hasPlaceholders && <Banner>{t('legal.draft')}</Banner>}
        {d.sections.map((s) => (
          <section key={s.title} className="flex flex-col gap-2">
            <h2 className="text-base font-semibold">{s.title}</h2>
            {s.body}
          </section>
        ))}
      </article>
    </Card>
  );
}
