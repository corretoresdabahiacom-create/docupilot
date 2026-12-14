import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TERMS_VERSION } from '@docupilot/shared';
import i18n from '../i18n';
import { TermsGate } from './TermsGate';

afterEach(() => vi.unstubAllGlobals());

describe('novo aceite dos termos', () => {
  it('envia o aceite da versão vigente', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ termsAccepted: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    void i18n.changeLanguage('pt');
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <TermsGate />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByRole('heading', { name: 'Atualizamos os termos' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /Li e aceito/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Aceitar e continuar' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/auth/terms/accept');
    expect(JSON.parse(init.body as string)).toEqual({
      acceptTerms: true,
      termsVersion: TERMS_VERSION,
    });
  });
});
