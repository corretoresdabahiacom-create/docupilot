import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { COMPANY, mailHref } from '../legal/company';

/** Rodapé de todas as telas: quem oferece o serviço e links para os documentos legais. */
export function Footer() {
  const { t } = useTranslation();
  const mail = mailHref(COMPANY.contactEmail);
  const links = [
    ['/privacidade', t('legal.privacy')],
    ['/termos', t('legal.terms')],
    ['/cookies', t('legal.cookies')],
    ['/report', t('legal.report')],
  ] as const;

  return (
    <footer className="mt-auto border-t border-[var(--border)] pt-4 text-xs text-[var(--muted)]">
      <nav aria-label={t('legal.nav')} className="mb-2 flex flex-wrap gap-x-4 gap-y-1">
        {links.map(([to, label]) => (
          <Link key={to} to={to} className="inline-flex min-h-8 items-center underline">
            {label}
          </Link>
        ))}
      </nav>
      <p>
        {COMPANY.productName} · {COMPANY.legalName} · CNPJ {COMPANY.cnpj}
      </p>
      <p>{COMPANY.address}</p>
      <p>
        {t('legal.contact')}:{' '}
        {mail ? (
          <a className="underline" href={mail}>
            {COMPANY.contactEmail}
          </a>
        ) : (
          COMPANY.contactEmail
        )}
      </p>
    </footer>
  );
}
