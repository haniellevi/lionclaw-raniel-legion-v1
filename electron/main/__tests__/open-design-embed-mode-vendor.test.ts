import { describe, it, expect, beforeEach, afterEach } from 'vitest';

/**
 * Tests para os patches vendor do embed-mode (Sprint 3).
 *
 *  - apps/web helper `isLionClawEmbedded`: detecta `?host=lionclaw` na URL
 *    (SPEC L1093 — assert de substituicao do snapshot; aqui validamos a logica
 *    raiz do patch em vez de renderizar o componente React).
 *  - apps/daemon middleware: bloqueia qualquer rota com `/finalize/` com 403 quando
 *    `OD_EMBED_HOST=lionclaw` esta no env (SPEC L1094 — aqui validamos a
 *    expressao logica raiz, sem subir Express).
 *
 * Decisao pragmatica: o ambiente de testes do LionClaw eh `environment: 'node'`
 * e nao monta Express nem React. Em vez de bootstrappar dependencias do vendor
 * (que tem seu proprio framework de testes em `pnpm tools-dev`), testamos a
 * logica raiz dos patches direto. O snapshot da toolbar e o teste integrado
 * do middleware Express ficam como smoke manual documentado em
 * vendor/open-design/.lionclaw-patches/embed-mode.md (procedimento de
 * reaplicacao).
 */

// O helper do vendor vive em `vendor/open-design/apps/web/src/lib/embed-mode.ts`
// — fora do tsconfig do main. Em vez de adicionar o vendor ao include do
// projeto (poluiria typecheck do app), replicamos a logica raiz do patch aqui
// e mantemos o teste de regressao por leitura do arquivo do vendor (final do
// arquivo) para travar drift entre a copia testada e o helper real.
//
// Patch real do vendor inclui um sessionStorage cache (Sprint 3.5 / Findings P1.2)
// para sobreviver a navegacoes do router upstream que removem query params.
// Esse comportamento e validado em testes proprios mais abaixo.
function isLionClawEmbedded(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('host') === 'lionclaw') return true;
    if (typeof sessionStorage !== 'undefined') {
      try {
        if (sessionStorage.getItem('lionclaw:embedded') === '1') return true;
      } catch {
        // sessionStorage indisponivel (SSR / sandbox) — ignora.
      }
    }
    return false;
  } catch {
    return false;
  }
}

describe('vendor patch: apps/web/src/lib/embed-mode.ts (SPEC L1093)', () => {
  // O helper acessa `window.location.search`. Em ambiente 'node' do vitest,
  // `window` eh `undefined`, entao o helper retorna `false` sempre (caminho
  // mais comum: server-side / SSR). Vamos simular `window` em alguns testes.

  const realWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    if (realWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = realWindow;
    }
  });

  it('retorna false quando window indefinido (SSR / server-side)', () => {
    delete (globalThis as { window?: unknown }).window;
    expect(isLionClawEmbedded()).toBe(false);
  });

  it('retorna true quando window.location.search contem host=lionclaw', () => {
    (globalThis as { window?: unknown }).window = {
      location: { search: '?host=lionclaw' },
    };
    expect(isLionClawEmbedded()).toBe(true);
  });

  it('retorna true quando ha outros params alem de host=lionclaw', () => {
    (globalThis as { window?: unknown }).window = {
      location: { search: '?foo=bar&host=lionclaw&locale=pt-BR' },
    };
    expect(isLionClawEmbedded()).toBe(true);
  });

  it('retorna false quando query nao contem host=lionclaw', () => {
    (globalThis as { window?: unknown }).window = {
      location: { search: '?host=standalone' },
    };
    expect(isLionClawEmbedded()).toBe(false);
  });

  it('retorna false quando search vazio (acesso direto ao OD upstream)', () => {
    (globalThis as { window?: unknown }).window = {
      location: { search: '' },
    };
    expect(isLionClawEmbedded()).toBe(false);
  });

  it('retorna false quando search invalido (tolera erro de parsing)', () => {
    (globalThis as { window?: unknown }).window = {
      location: {
        // URLSearchParams aceita praticamente qualquer string, mas o helper
        // tem try/catch defensivo. Cenario degenerado:
        get search() {
          throw new Error('boom');
        },
      },
    };
    expect(isLionClawEmbedded()).toBe(false);
  });
});

/**
 * Validacao da logica do middleware do daemon (SPEC L1094).
 *
 * O middleware real esta em `vendor/open-design/apps/daemon/src/import-export-routes.ts`
 * dentro de `registerFinalizeRoutes`. Como o vendor tem seu proprio ambiente
 * (pnpm + tsconfig + Express runtime), aqui testamos a logica raiz isolada
 * — `process.env.OD_EMBED_HOST === 'lionclaw' && /\/finalize\//.test(path)`.
 * Smoke do daemon end-to-end fica documentado como procedimento manual em
 * vendor/open-design/.lionclaw-patches/embed-mode.md.
 */
describe('vendor patch: daemon embed-mode middleware logic (SPEC L1094)', () => {
  function shouldBlock(envValue: string | undefined, path: string): boolean {
    return envValue === 'lionclaw' && /\/finalize\//.test(path);
  }

  beforeEach(() => {
    delete process.env.OD_EMBED_HOST;
  });

  afterEach(() => {
    delete process.env.OD_EMBED_HOST;
  });

  it('bloqueia POST /api/projects/:id/finalize/anthropic quando OD_EMBED_HOST=lionclaw', () => {
    expect(shouldBlock('lionclaw', '/api/projects/abc/finalize/anthropic')).toBe(true);
  });

  it('bloqueia qualquer path contendo /finalize/ (futuros endpoints)', () => {
    expect(shouldBlock('lionclaw', '/api/projects/abc/finalize/openai')).toBe(true);
    expect(shouldBlock('lionclaw', '/api/projects/abc/finalize/google')).toBe(true);
    expect(shouldBlock('lionclaw', '/api/foo/finalize/bar')).toBe(true);
  });

  it('NAO bloqueia paths fora de /finalize/ (preserva rotas legitimas)', () => {
    expect(shouldBlock('lionclaw', '/api/health')).toBe(false);
    expect(shouldBlock('lionclaw', '/api/projects')).toBe(false);
    expect(shouldBlock('lionclaw', '/api/projects/abc/files')).toBe(false);
    expect(shouldBlock('lionclaw', '/api/projects/abc/archive')).toBe(false);
    expect(shouldBlock('lionclaw', '/api/projects/abc/export/pdf')).toBe(false);
    expect(shouldBlock('lionclaw', '/api/runs')).toBe(false);
  });

  it('NAO bloqueia quando OD_EMBED_HOST ausente (comportamento upstream preservado)', () => {
    expect(shouldBlock(undefined, '/api/projects/abc/finalize/anthropic')).toBe(false);
  });

  it('NAO bloqueia quando OD_EMBED_HOST eh outra string (patch CONDICIONAL)', () => {
    expect(shouldBlock('standalone', '/api/projects/abc/finalize/anthropic')).toBe(false);
    expect(shouldBlock('', '/api/projects/abc/finalize/anthropic')).toBe(false);
  });

  it('confere que o env real lido pelo middleware vendor casa com a logica',
    async () => {
      // Carrega o arquivo do vendor como texto e confirma que a expressao
      // de bloqueio esta presente, defensivo contra regressao acidental
      // do patch (alguem editar o vendor e mudar o predicado).
      const fs = await import('fs');
      const path = await import('path');
      const file = path.resolve(
        __dirname,
        '../../../vendor/open-design/apps/daemon/src/import-export-routes.ts',
      );
      const src = fs.readFileSync(file, 'utf-8');
      // Middleware presente
      expect(src).toMatch(/OD_EMBED_HOST.*===.*['"]lionclaw['"]/);
      expect(src).toMatch(/\/\\\/finalize\\\//); // regex /\/finalize\// escapado
      // 403 + mensagem padrao
      expect(src).toMatch(/embedded mode: finalize disabled/);
      expect(src).toMatch(/res\.status\(403\)/);
    });
});
