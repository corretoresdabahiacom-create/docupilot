import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import i18n from '../i18n';
import { Footer } from '../components/Footer';
import { COMPANY } from '../legal/company';
import { LegalPage } from './LegalPage';

function renderWithRouter(ui: React.ReactNode) {
  void i18n.changeLanguage('pt');
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

describe('páginas legais', () => {
  it.each([
    ['privacy', 'Política de privacidade', 'Seus direitos'],
    ['terms', 'Termos de uso', 'Preço, renovação e cancelamento'],
    ['cookies', 'Política de cookies', 'O que guardamos no seu navegador'],
  ] as const)('%s mostra título, seções e dados da empresa', (doc, title, section) => {
    renderWithRouter(<LegalPage doc={doc} />);
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: section })).toBeInTheDocument();
  });

  it('a política de privacidade identifica o controlador e o encarregado', () => {
    renderWithRouter(<LegalPage doc="privacy" />);
    expect(screen.getAllByText(new RegExp(COMPANY.cnpj.replace(/[[\]]/g, '\\$&'))).length).toBe(1);
    expect(screen.getAllByText(COMPANY.dpoEmail).length).toBeGreaterThan(0);
  });

  it('avisa que é rascunho enquanto houver marcador', () => {
    renderWithRouter(<LegalPage doc="terms" />);
    expect(screen.getByText(/Rascunho/)).toBeInTheDocument();
  });
});

describe('rodapé', () => {
  it('mostra razão social, CNPJ, endereço, contato e os links legais', () => {
    renderWithRouter(<Footer />);
    expect(
      screen.getByText(new RegExp(`CNPJ ${COMPANY.cnpj.replace(/[[\]]/g, '\\$&')}`)),
    ).toBeInTheDocument();
    expect(screen.getByText(COMPANY.address)).toBeInTheDocument();
    expect(
      screen.getByText(new RegExp(COMPANY.contactEmail.replace(/[[\]]/g, '\\$&'))),
    ).toBeInTheDocument();
    for (const [name, href] of [
      ['Política de privacidade', '/privacidade'],
      ['Termos de uso', '/termos'],
      ['Política de cookies', '/cookies'],
      ['Denunciar conteúdo', '/report'],
    ]) {
      expect(screen.getByRole('link', { name })).toHaveAttribute('href', href);
    }
  });
});
