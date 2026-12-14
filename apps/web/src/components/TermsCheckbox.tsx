import { Trans } from 'react-i18next';
import { Link } from 'react-router';

/** Caixa de aceite obrigatória (desmarcada por padrão); os links abrem em outra aba. */
export function TermsCheckbox({ id }: { id: string }) {
  const link = (to: string) => (
    <Link to={to} target="_blank" rel="noopener" className="underline" />
  );
  return (
    <div className="flex items-start gap-2">
      <input
        id={id}
        name="acceptTerms"
        type="checkbox"
        required
        className="mt-1 size-5 shrink-0 accent-[var(--primary)]"
      />
      <label htmlFor={id} className="text-sm">
        <Trans
          i18nKey="legal.acceptLabel"
          components={{ terms: link('/termos'), privacy: link('/privacidade') }}
        />
      </label>
    </div>
  );
}
