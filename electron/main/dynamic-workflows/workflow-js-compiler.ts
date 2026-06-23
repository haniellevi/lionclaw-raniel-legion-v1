/**
 * Compiler do subset ESM de `workflow.js` (SPEC 7.2 / 15).
 *
 * Responsabilidades:
 *  1. Validacao estatica do subset (SPEC 15): so `export const meta = <literal>`
 *     e `export default async function run(ctx) {...}`; proibido
 *     import/require/process/fs/rede/eval/new Function/Date.now/Math.random/
 *     new Date() sem argumento; fases declaradas devem bater com meta.phases.
 *  2. Extracao ESTATICA de `meta` (literal puro) SEM executar o script, para o
 *     preview do manifest (SPEC 7.1 "O runner extrai meta estaticamente").
 *  3. Transform MECANICO do subset ESM para uma fonte executavel por `vm.Script`
 *     no processo filho (SPEC 7.2: "transforma mecanicamente o subset ESM para
 *     uma funcao executavel pelo vm").
 *
 * Decisao de dependencia (SPEC 7.2 + nota da S03 no SPRINTS.md): nem `typescript`
 * nem `acorn` estao em `dependencies` (so devDependencies / ausentes). Builds
 * empacotados podrian o devDeps, entao um parser de terceiro NAO esta garantido
 * em runtime. Por isso este compiler e um validador/transformador PROPRIO do
 * subset, sem AST de biblioteca externa: tokeniza respeitando strings/comentarios
 * (para nao gerar falso-positivo de API proibida dentro de string/comentario) e
 * opera sobre a estrutura textual fixa do subset.
 *
 * Limite honesto: a protecao REAL e o processo filho + a host API + a policy por
 * node (SPEC 15 "Observacao de seguranca: analise estatica nao basta"). A
 * validacao estatica fecha os erros obvios e os determinismos exigidos por
 * resume; o blast radius e contido pelo filho descartavel.
 */

export interface WorkflowCompileSuccess {
  ok: true;
  /** `meta` literal extraido estaticamente (SPEC 7.1). */
  meta: WorkflowMeta;
  /** Fonte transformada, pronta para `new vm.Script(...)` no filho. */
  transformedSource: string;
}

export interface WorkflowCompileFailure {
  ok: false;
  /** Codigos estaveis para teste/telemetria (espelham as clausulas da SPEC 15). */
  errors: WorkflowCompileError[];
}

export type WorkflowCompileResult = WorkflowCompileSuccess | WorkflowCompileFailure;

export interface WorkflowCompileError {
  code: WorkflowCompileErrorCode;
  message: string;
}

export type WorkflowCompileErrorCode =
  | 'forbidden-api'
  | 'missing-meta'
  | 'invalid-meta'
  | 'missing-run'
  | 'forbidden-import'
  | 'forbidden-export'
  | 'nondeterministic'
  | 'empty-source';

/** `meta` do workflow.js (SPEC 7.1: literal puro com name + phases). */
export interface WorkflowMeta {
  name: string;
  phases: string[];
  /** Campos extras literais sao preservados sem interpretacao. */
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// APIs proibidas (SPEC 7.2 / 15). Identificadores e padroes detectados no
// codigo "vivo" (fora de strings e comentarios).
// ---------------------------------------------------------------------------

/**
 * Identificadores globais cuja simples MENCAO no codigo e proibida. O contexto
 * vm ja nao os injeta (capability vazia), mas rejeitar estaticamente da erro
 * claro no preview em vez de um ReferenceError opaco em runtime (SPEC 15).
 */
const FORBIDDEN_IDENTIFIERS = [
  'require',
  'process',
  'global',
  'globalThis',
  'Buffer',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'eval',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'import', // import() dinamico
] as const;

/**
 * Padroes proibidos por quebrarem o determinismo exigido por resume (SPEC 7.2/
 * 15: "Date.now/Math.random/new Date() sem argumento") ou por serem rota de
 * escape (new Function). Cada um e checado com regex ancorada em limite de
 * palavra, sobre o codigo sem strings/comentarios.
 */
interface ForbiddenPattern {
  code: WorkflowCompileErrorCode;
  re: RegExp;
  label: string;
}

const FORBIDDEN_PATTERNS: ForbiddenPattern[] = [
  { code: 'nondeterministic', re: /\bDate\s*\.\s*now\b/, label: 'Date.now()' },
  { code: 'nondeterministic', re: /\bMath\s*\.\s*random\b/, label: 'Math.random()' },
  { code: 'forbidden-api', re: /\bnew\s+Function\b/, label: 'new Function(...)' },
];

/** Modulos de Node nunca importaveis (reforco; o import ja e barrado). */
const NODE_MODULE_HINTS = ['fs', 'child_process', 'net', 'http', 'https', 'os', 'path', 'vm', 'worker_threads', 'dns', 'tls', 'cluster'];

// ---------------------------------------------------------------------------
// Tokenizacao leve: remove strings, templates e comentarios, preservando o
// comprimento (substitui por espacos) para nao desalinhar regex de deteccao.
// ---------------------------------------------------------------------------

/**
 * Retorna uma copia do fonte onde todo conteudo de string/template/comentario
 * vira espaco. Assim, uma API proibida MENCIONADA dentro de uma string de
 * prompt (ex: prompt: 'rode process...') nao dispara falso-positivo, mas o uso
 * REAL no codigo (process.cwd()) dispara.
 */
export function stripStringsAndComments(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  type Mode = 'code' | 'line-comment' | 'block-comment' | 'single' | 'double' | 'template';
  let mode: Mode = 'code';
  // Profundidade de `${ ... }` dentro de template: dentro da expressao voltamos
  // a tratar como codigo (simplificacao: nao aninhamos templates dentro de expr).
  while (i < n) {
    const c = source[i];
    const c2 = i + 1 < n ? source[i + 1] : '';
    if (mode === 'code') {
      if (c === '/' && c2 === '/') {
        mode = 'line-comment';
        out.push('  ');
        i += 2;
        continue;
      }
      if (c === '/' && c2 === '*') {
        mode = 'block-comment';
        out.push('  ');
        i += 2;
        continue;
      }
      if (c === "'") {
        mode = 'single';
        out.push(' ');
        i += 1;
        continue;
      }
      if (c === '"') {
        mode = 'double';
        out.push(' ');
        i += 1;
        continue;
      }
      if (c === '`') {
        mode = 'template';
        out.push(' ');
        i += 1;
        continue;
      }
      out.push(c);
      i += 1;
      continue;
    }
    if (mode === 'line-comment') {
      if (c === '\n') {
        mode = 'code';
        out.push('\n');
      } else {
        out.push(' ');
      }
      i += 1;
      continue;
    }
    if (mode === 'block-comment') {
      if (c === '*' && c2 === '/') {
        mode = 'code';
        out.push('  ');
        i += 2;
      } else {
        out.push(c === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }
    // string/template
    if (c === '\\') {
      // Escape: consome o proximo char tambem (preserva quebras de linha).
      out.push(' ');
      out.push(c2 === '\n' ? '\n' : ' ');
      i += 2;
      continue;
    }
    if (mode === 'single' && c === "'") {
      mode = 'code';
      out.push(' ');
      i += 1;
      continue;
    }
    if (mode === 'double' && c === '"') {
      mode = 'code';
      out.push(' ');
      i += 1;
      continue;
    }
    if (mode === 'template' && c === '`') {
      mode = 'code';
      out.push(' ');
      i += 1;
      continue;
    }
    out.push(c === '\n' ? '\n' : ' ');
    i += 1;
  }
  return out.join('');
}

// ---------------------------------------------------------------------------
// Deteccao de `new Date()` SEM argumento (permite `new Date(0)`, `new Date(ts)`).
// ---------------------------------------------------------------------------

function hasBareNewDate(code: string): boolean {
  const re = /\bnew\s+Date\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    // Posicao logo apos o '(' aberto.
    let j = m.index + m[0].length;
    // Pula espacos em branco.
    while (j < code.length && /\s/.test(code[j])) j += 1;
    if (code[j] === ')') return true; // new Date() puro = nao deterministico
  }
  return false;
}

// ---------------------------------------------------------------------------
// Extracao do bloco { ... } balanceado a partir de um indice de '{'.
// ---------------------------------------------------------------------------

function extractBalanced(source: string, openIndex: number, open: string, close: string): { text: string; end: number } | null {
  if (source[openIndex] !== open) return null;
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    const c = source[i];
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return { text: source.slice(openIndex, i + 1), end: i };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Conversao do literal de meta para JSON parseavel (literal PURO, SPEC 7.1).
// Aceita chaves sem aspas e aspas simples; rejeita qualquer coisa nao-literal.
// ---------------------------------------------------------------------------

function metaLiteralToJson(literal: string): string {
  // 1. Aspas simples -> duplas (cuidando de escapes ja resolvidos pelo strip).
  // 2. Chaves identificadoras -> com aspas.
  // 3. Remove virgula final.
  // O literal aqui ja passou por stripStringsAndComments? NAO - precisamos do
  // conteudo real das strings. Entao convertendo manualmente:
  let s = literal.trim();
  // Troca aspas simples por duplas apenas quando delimitam string (heuristica
  // segura para literal puro: pares de aspas simples sem aspas duplas dentro).
  s = s.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_match, inner: string) => {
    const escaped = inner.replace(/"/g, '\\"');
    return '"' + escaped + '"';
  });
  // Chaves sem aspas: identificador seguido de ':' -> "identificador":
  s = s.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":');
  // Remove virgulas finais antes de } ou ].
  s = s.replace(/,\s*([}\]])/g, '$1');
  return s;
}

/**
 * Verifica que o literal de meta nao contem nada alem de tokens de objeto/array/
 * string/numero/booleano/null (literal PURO, SPEC 7.1: "sem variaveis, sem calls,
 * sem interpolacao"). Rejeita identificadores soltos, chamadas, operadores.
 */
function isPureLiteral(literal: string): boolean {
  const stripped = stripStringsAndComments(literal);
  // No codigo "vivo" do literal nao pode haver '(' (call), '`' (template) ou
  // operadores aritmeticos de concatenacao/computacao.
  if (/[()`]/.test(stripped)) return false;
  if (/\+|\?|=>|\bfunction\b|\bnew\b/.test(stripped)) return false;
  // Identificadores nao-keyword soltos (variavel) sao proibidos. Permitimos
  // somente true/false/null como palavras.
  const wordRe = /[A-Za-z_$][\w$]*/g;
  let m: RegExpExecArray | null;
  while ((m = wordRe.exec(stripped)) !== null) {
    const w = m[0];
    if (w === 'true' || w === 'false' || w === 'null') continue;
    // Uma palavra seguida (apos espacos) de ':' e uma CHAVE de objeto: ok.
    let k = m.index + w.length;
    while (k < stripped.length && /\s/.test(stripped[k])) k += 1;
    if (stripped[k] === ':') continue;
    return false; // identificador/variavel solto no literal
  }
  return true;
}

// ---------------------------------------------------------------------------
// API publica
// ---------------------------------------------------------------------------

/**
 * Extrai `meta` literal SEM executar o script (SPEC 7.1). Falha se meta ausente
 * ou nao for literal puro. Usada pelo preview do manifest e pela validacao.
 */
export function extractWorkflowMeta(source: string): { ok: true; meta: WorkflowMeta } | { ok: false; error: WorkflowCompileError } {
  const code = stripStringsAndComments(source);
  // Localiza `export const meta` (apenas no codigo vivo).
  const metaDecl = /export\s+const\s+meta\s*=\s*\{/.exec(code);
  if (!metaDecl) {
    return { ok: false, error: { code: 'missing-meta', message: 'export const meta literal ausente' } };
  }
  const braceIndex = metaDecl.index + metaDecl[0].length - 1; // posicao do '{'
  const block = extractBalanced(source, braceIndex, '{', '}');
  if (!block) {
    return { ok: false, error: { code: 'invalid-meta', message: 'literal de meta nao balanceado' } };
  }
  if (!isPureLiteral(block.text)) {
    return { ok: false, error: { code: 'invalid-meta', message: 'meta deve ser literal puro (sem variaveis, calls ou interpolacao)' } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(metaLiteralToJson(block.text));
  } catch {
    return { ok: false, error: { code: 'invalid-meta', message: 'meta nao pode ser convertido para literal JSON' } };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { ok: false, error: { code: 'invalid-meta', message: 'meta nao e objeto' } };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.name !== 'string' || obj.name.length === 0) {
    return { ok: false, error: { code: 'invalid-meta', message: 'meta.name ausente ou vazio' } };
  }
  if (!Array.isArray(obj.phases) || obj.phases.length === 0 || !obj.phases.every((p) => typeof p === 'string')) {
    return { ok: false, error: { code: 'invalid-meta', message: 'meta.phases deve ser array nao-vazio de strings' } };
  }
  return { ok: true, meta: obj as WorkflowMeta };
}

/**
 * Normaliza fim de linha para LF (SPEC 6.2.4, cross-platform): `\r\n` (CRLF,
 * Windows) e `\r` solto (CR, Mac classico) viram `\n`. O compile do JS editado
 * roda no mesmo host independente do OS de origem do conteudo; um JS gerado/
 * editado no Windows chegaria com CRLF e desalinharia o transform mecanico (que
 * casa tokens pelo codigo limpo e reaplica offsets no fonte) e o `vm.Script`.
 * Normalizar aqui garante fonte LF unica para ambos os caminhos de compile
 * (leitura original e edicao-ao-vivo do Maestro). Funcao pura/idempotente.
 */
export function normalizeLineEndings(source: string): string {
  return source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Valida o subset (SPEC 15) e, se valido, extrai meta e transforma para vm.
 * NUNCA executa o script.
 */
export function compileWorkflowJs(rawSource: string): WorkflowCompileResult {
  const errors: WorkflowCompileError[] = [];
  if (typeof rawSource !== 'string' || rawSource.trim().length === 0) {
    return { ok: false, errors: [{ code: 'empty-source', message: 'workflow.js vazio' }] };
  }

  // CRLF/LF -> LF (SPEC 6.2.4): tudo a jusante (strip, regexes, transform, vm)
  // opera sobre o fonte normalizado. O transformedSource tambem sai em LF.
  const source = normalizeLineEndings(rawSource);

  const code = stripStringsAndComments(source);

  // 1. Imports/require/import() proibidos. O subset NAO permite import algum
  //    (statement `import x ...` nem dinamico `import(...)`).
  if (/\bimport\s+[\w{*'"]/.test(code) || /\bimport\s*\(/.test(code)) {
    errors.push({ code: 'forbidden-import', message: 'import nao permitido no subset ESM (SPEC 7.2)' });
  }
  if (/\brequire\s*\(/.test(code)) {
    errors.push({ code: 'forbidden-import', message: 'require(...) nao permitido (SPEC 7.2)' });
  }

  // 2. Exports fora do subset: so `export const meta` e `export default`.
  const exportRe = /\bexport\b\s+([A-Za-z]+)/g;
  let em: RegExpExecArray | null;
  while ((em = exportRe.exec(code)) !== null) {
    const kw = em[1];
    if (kw === 'default') continue;
    if (kw === 'const') {
      // Aceita somente `export const meta`.
      const after = code.slice(em.index, em.index + 40);
      if (!/export\s+const\s+meta\b/.test(after)) {
        errors.push({ code: 'forbidden-export', message: 'unico export const permitido e meta (SPEC 7.2)' });
      }
      continue;
    }
    errors.push({ code: 'forbidden-export', message: `export ${kw} fora do subset (so meta + default)` });
  }

  // 3. Identificadores globais proibidos (no codigo vivo).
  for (const id of FORBIDDEN_IDENTIFIERS) {
    const re = new RegExp(`\\b${id}\\b`);
    if (re.test(code)) {
      // `import` ja reportado como import; evita duplicar.
      if (id === 'import') continue;
      errors.push({ code: 'forbidden-api', message: `identificador proibido: ${id} (SPEC 7.2)` });
    }
  }

  // 4. Padroes proibidos (process.*, require(, new Function, Date.now, Math.random).
  for (const p of FORBIDDEN_PATTERNS) {
    if (p.re.test(code)) {
      errors.push({ code: p.code, message: `uso proibido: ${p.label} (SPEC 7.2/15)` });
    }
  }

  // 5. new Date() sem argumento (nao deterministico; resume - SPEC 15).
  if (hasBareNewDate(code)) {
    errors.push({ code: 'nondeterministic', message: 'new Date() sem argumento quebra resume (SPEC 15)' });
  }

  // 6. Hints de modulo Node em string de import (defensivo; import ja barrado).
  for (const mod of NODE_MODULE_HINTS) {
    const re = new RegExp(`from\\s+['"\`]${mod}['"\`]`);
    if (re.test(source)) {
      errors.push({ code: 'forbidden-import', message: `modulo Node nao importavel: ${mod} (SPEC 7.2)` });
    }
  }

  // 7. `export default async function run(ctx)` obrigatorio.
  const runRe = /export\s+default\s+async\s+function\s+run\s*\(/;
  if (!runRe.test(code)) {
    errors.push({ code: 'missing-run', message: 'export default async function run(ctx) ausente (SPEC 7.2)' });
  }

  // 8. meta literal valido (reaproveita extractor; agrega erro se falhar).
  const metaResult = extractWorkflowMeta(source);
  if (!metaResult.ok) {
    errors.push(metaResult.error);
  }

  if (errors.length > 0 || !metaResult.ok) {
    // Dedup por code+message para nao repetir o mesmo erro.
    const seen = new Set<string>();
    const deduped = errors.filter((e) => {
      const key = `${e.code}:${e.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { ok: false, errors: deduped };
  }

  return {
    ok: true,
    meta: metaResult.meta,
    transformedSource: transformToVmSource(source),
  };
}

/**
 * Transform MECANICO do subset ESM para fonte executavel por `vm.Script` (SPEC
 * 7.2). A estrategia e textual e conservadora: troca `export const meta =` por
 * `const meta =` e `export default async function run` por
 * `globalThis.__run = async function run`, sem reescrever o corpo. O contexto vm
 * do filho le `__run` apos compilar (ver workflow-sandbox-child).
 *
 * Reescrita feita sobre o codigo "vivo" para nao tocar ocorrencias dentro de
 * strings/comentarios: localizamos os tokens no codigo limpo e aplicamos o mesmo
 * offset no fonte original (offsets sao identicos pois o strip preserva
 * comprimento).
 */
export function transformToVmSource(source: string): string {
  const code = stripStringsAndComments(source);
  let result = source;

  // export default async function run(  ->  __run = async function run(
  const defRe = /export\s+default\s+async\s+function\s+run\s*\(/;
  const defMatch = defRe.exec(code);
  if (defMatch) {
    const original = source.slice(defMatch.index, defMatch.index + defMatch[0].length);
    // Reconstroi mantendo os mesmos espacos: substitui o prefixo `export default`.
    const replaced = original.replace(/export\s+default\s+/, 'globalThis.__run = ');
    result = result.slice(0, defMatch.index) + replaced + result.slice(defMatch.index + original.length);
  }

  // export const meta =  ->  const meta =
  // Reaplica sobre o RESULT (offsets do meta sao antes do run em geral, mas para
  // robustez recomputamos no result limpo).
  const code2 = stripStringsAndComments(result);
  const metaRe = /export\s+const\s+meta\b/;
  const metaMatch = metaRe.exec(code2);
  if (metaMatch) {
    const original = result.slice(metaMatch.index, metaMatch.index + metaMatch[0].length);
    const replaced = original.replace(/export\s+/, '');
    result = result.slice(0, metaMatch.index) + replaced + result.slice(metaMatch.index + original.length);
  }

  return result;
}
