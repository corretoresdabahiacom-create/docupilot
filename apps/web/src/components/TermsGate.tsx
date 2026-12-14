import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { TERMS_VERSION } from '@docupilot/shared';
import { api, ApiError } from '../lib/api';
import { TermsCheckbox } from './TermsCheckbox';
import { Banner, Button, Card } from './ui';

/** Aparece no lugar das telas para quem ainda não aceitou a versão vigente dos termos. */
export function TermsGate() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/auth/terms/accept', {
        method: 'POST',
        body: { acceptTerms: true, termsVersion: TERMS_VERSION },
      });
      await qc.invalidateQueries({ queryKey: ['me'] });
    } catch (err) {
      setError(err instanceof ApiError ? err.code : 'INTERNAL');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <h1 className="mb-2 text-xl font-semibold">{t('legal.gateTitle')}</h1>
      <p className="mb-4 text-sm text-[var(--muted)]">{t('legal.gateIntro')}</p>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <TermsCheckbox id="terms-gate" />
        {error && (
          <Banner tone="error">
            {t(`errors.${error}`, { defaultValue: t('errors.INTERNAL') })}
          </Banner>
        )}
        <Button type="submit" disabled={busy}>
          {t('legal.gateSubmit')}
        </Button>
      </form>
    </Card>
  );
}
