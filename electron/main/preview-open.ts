/**
 * preview-open.ts
 *
 * SPEC drive-ux-pack I8 - handler main-side da tool `preview_open` do drive do
 * orquestrador. A logica de validacao/acao vive AQUI (nao em
 * pipeline-control-core, que so ganha a entrada 'preview_open' no Set de WRITE
 * actions): abre um HTML local ou uma URL http(s) de localhost no browser
 * default do usuario, para aprovacao visual de artefatos (ex: artifact do Open
 * Design pos Design Lock, index.html buildado pelo coder).
 *
 * Validacao de seguranca (W5, obrigatoria):
 *  - arquivo: precisa existir, ter extensao .html/.htm e estar sob uma raiz
 *    permitida. As raizes sao os project_paths de `harness_projects` (via
 *    db.ts) e `getLionClawHome()` (nunca o literal ~/.lionclaw). A comparacao
 *    canonicaliza com fs.realpathSync TANTO o target QUANTO as raizes, e o
 *    check de prefixo so acontece DEPOIS do realpath - isso bloqueia `../` e
 *    symlinks que escapem da raiz.
 *  - url: apenas http(s)://localhost|127.0.0.1[:porta]; qualquer outro host e
 *    recusado (HTML de modelo e nao-confiavel; nao viramos open-redirect).
 *
 * Erro em fluxo normal = `{ ok: false, error }` (os adaptadores traduzem),
 * nunca throw daqui.
 */

import fs from 'fs';
import path from 'path';
import { shell } from 'electron';
import { listHarnessProjects } from './db';
import { getLionClawHome } from './paths';
import { createLogger } from './logger';

const logger = createLogger('preview-open');

/** Mesmo shape do ControlResult do pipeline-control-core (estrutural). */
export type PreviewOpenResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

const ALLOWED_EXTENSIONS = new Set(['.html', '.htm']);
const ALLOWED_URL_HOSTS = new Set(['localhost', '127.0.0.1']);

function fail(error: string): PreviewOpenResult {
  return { ok: false, error };
}

function isHttpUrl(target: string): boolean {
  return /^https?:\/\//i.test(target);
}

/**
 * Raizes permitidas, ja canonicalizadas com fs.realpathSync (W5). Fontes:
 * project_paths de harness_projects (funcoes do db.ts) + getLionClawHome().
 * Raizes inexistentes (projeto apagado do disco) sao ignoradas em silencio.
 */
export function resolveAllowedRealRoots(): string[] {
  const candidates: string[] = [getLionClawHome()];
  try {
    for (const project of listHarnessProjects()) {
      if (project.projectPath) candidates.push(project.projectPath);
    }
  } catch (err) {
    logger.warn(
      { error: (err as Error).message },
      'preview_open: falha ao listar project_paths; seguindo so com o home do LionClaw',
    );
  }
  const roots: string[] = [];
  for (const candidate of candidates) {
    try {
      roots.push(fs.realpathSync(candidate));
    } catch {
      // raiz inexistente no disco: fora da lista (nao e erro do preview)
    }
  }
  return roots;
}

/** Prefix check pos-realpath: igual a raiz ou descendente dela. */
function isUnderRoot(realTarget: string, realRoot: string): boolean {
  return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
}

async function openLocalUrl(raw: string): Promise<PreviewOpenResult> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail(`preview_open: url invalida "${raw}".`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return fail(`preview_open: protocolo nao permitido "${url.protocol}". Apenas http(s).`);
  }
  if (!ALLOWED_URL_HOSTS.has(url.hostname)) {
    return fail(
      `preview_open: host nao permitido "${url.hostname}". Apenas http(s)://localhost ou http(s)://127.0.0.1 (com porta opcional).`,
    );
  }
  try {
    await shell.openExternal(url.toString());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ url: url.toString(), error: msg }, 'preview_open: openExternal falhou');
    return fail(`preview_open: falha ao abrir a url "${url.toString()}": ${msg}`);
  }
  logger.info({ url: url.toString() }, 'preview_open: url local aberta no browser');
  return { ok: true, value: { opened: true, kind: 'url', target: url.toString() } };
}

async function openLocalHtmlFile(raw: string): Promise<PreviewOpenResult> {
  if (!path.isAbsolute(raw)) {
    return fail(`preview_open: o caminho deve ser absoluto (recebido "${raw}").`);
  }
  if (!fs.existsSync(raw)) {
    return fail(`preview_open: arquivo nao encontrado: ${raw}`);
  }

  // (W5) Canonicaliza o TARGET antes de qualquer check de prefixo: resolve
  // `../` e symlinks. Um symlink dentro da raiz apontando pra fora resolve pro
  // caminho real externo e cai no check de raiz abaixo.
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return fail(`preview_open: nao foi possivel resolver o caminho "${raw}": ${msg}`);
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realTarget);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return fail(`preview_open: nao foi possivel ler "${realTarget}": ${msg}`);
  }
  if (!stat.isFile()) {
    return fail(`preview_open: "${realTarget}" nao e um arquivo.`);
  }

  const ext = path.extname(realTarget).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return fail(
      `preview_open: apenas arquivos .html/.htm podem ser abertos (recebido "${ext || 'sem extensao'}").`,
    );
  }

  const realRoots = resolveAllowedRealRoots();
  const allowed = realRoots.some((root) => isUnderRoot(realTarget, root));
  if (!allowed) {
    return fail(
      'preview_open: caminho fora das raizes permitidas (project paths dos pipelines e a pasta de dados do LionClaw).',
    );
  }

  let openError = '';
  try {
    openError = await shell.openPath(realTarget);
  } catch (err) {
    openError = err instanceof Error ? err.message : String(err);
  }
  if (openError) {
    logger.error({ target: realTarget, error: openError }, 'preview_open: openPath falhou');
    return fail(`preview_open: falha ao abrir "${realTarget}": ${openError}`);
  }
  logger.info({ target: realTarget }, 'preview_open: arquivo HTML aberto no browser');
  return { ok: true, value: { opened: true, kind: 'file', target: realTarget } };
}

/**
 * Core do `preview_open` (I8). `target` e um caminho absoluto de arquivo
 * .html/.htm OU uma url http(s) local. Toda validacao acontece aqui; os
 * adaptadores (jsonrpc/subprocess MCP) so repassam.
 */
export async function previewOpenCore(target: string): Promise<PreviewOpenResult> {
  if (typeof target !== 'string' || !target.trim()) {
    return fail(
      'preview_open: target obrigatorio (caminho absoluto de um arquivo .html/.htm ou url http(s) de localhost).',
    );
  }
  const trimmed = target.trim();
  if (isHttpUrl(trimmed)) {
    return openLocalUrl(trimmed);
  }
  return openLocalHtmlFile(trimmed);
}
