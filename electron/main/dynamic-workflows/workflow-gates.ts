/**
 * dynamic-workflows/workflow-gates.ts
 *
 * Runner deterministico de checks de gate (SPEC-010, S06; gates 11.1/11.2,
 * validacao 15).
 *
 * Um gate `auto` (11.1) so contem checks DETERMINISTICOS, sem decisao semantica
 * aberta: typecheck/tests/build (via `command`), `containment` (protected paths
 * tocados), `schema` (resultados de node batem o contrato) e `expected-files`
 * (artefatos obrigatorios existem e, opcionalmente, batem hash). A SAIDA e
 * estruturada `{ ok, checks[] }` (11.2: a decisao do runner NUNCA depende de
 * Markdown; precisa de dados - status, checks, outputs, hashes, findings).
 *
 * Regra 15 (gate auto exige check deterministico): um check de tipo
 * desconhecido / sem implementacao deterministica num gate `auto` e RECUSADO -
 * o check vira `{ ok: false, kind, reason: 'no-deterministic-impl' }` e o gate
 * inteiro reprova. Isso impede que um gate `auto` "passe" por nao saber avaliar
 * um criterio (o builder/validator da S09 ja barra na validacao do pacote; aqui
 * e a segunda barreira, em runtime).
 *
 * Este e o runner de CHECKS (folha). O gate como NODE (modo human/orchestrator,
 * bloqueio do run, persistencia em gate_decisions) e do host-api/runner da S11;
 * aqui so se produz o veredito mecanico que a S11 consome.
 *
 * ABI/containment: nenhum import de db.ts/electron. O `command` check usa
 * `child_process.spawnSync` (builtin) por um runner INJETAVEL (default real),
 * para os testes nao spawnar processo de verdade. fs builtin para expected-files.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { createLogger } from '../logger';
import { nonInteractiveGitEnv } from './workflow-git-env';
import type { DynamicWorkflowGateMode } from './types';

const logger = createLogger('dynamic-workflow-gates');

// ---------------------------------------------------------------------------
// Especificacao dos checks (subset deterministico)
// ---------------------------------------------------------------------------

/**
 * `command`: roda um comando (typecheck/tests/build) e compara a contagem de
 * erros/exit com um baseline. `maxErrors`/`baselineRef` vem do context bundle (5).
 */
export interface CommandCheckSpec {
  kind: 'command';
  id: string;
  command: string;
  args?: string[];
  cwd?: string;
  /**
   * Maximo de erros tolerados (baseline). Ex: typecheck baseline 123 -> a
   * contagem do run nao pode passar de 123. Quando ausente, exige exit 0.
   */
  maxErrors?: number;
  /**
   * Regex que conta ocorrencias de erro na saida (default: linhas com 'error').
   * Determinista: mesma saida, mesma contagem.
   */
  errorPattern?: string;
  /** Timeout do comando em ms (kill por timeout vira check reprovado). */
  timeoutMs?: number;
}

/**
 * `containment`: nenhum protected path pode ter sido tocado. Recebe a lista de
 * arquivos tocados (da S05, `touched-files.json`) + os protected paths (do bundle
 * 5). Match por prefixo de segmento (um protected dir cobre tudo abaixo).
 */
export interface ContainmentCheckSpec {
  kind: 'containment';
  id: string;
  touchedFiles: string[];
  protectedPaths: string[];
  /** Raiz para resolver paths relativos antes do match (default: cwd-agnostic). */
  baseDir?: string;
}

/**
 * `schema`: os resultados de node esperados existem e tem o shape minimo. Aqui o
 * check e a PRESENCA de chaves obrigatorias num objeto ja parseado (a validacao
 * de schema completa por node e do adapter S08; este check e o "resultado X foi
 * produzido e tem verdict/findings").
 */
export interface SchemaCheckSpec {
  kind: 'schema';
  id: string;
  /** Objeto ja parseado (resultado do node). */
  value: unknown;
  /** Chaves obrigatorias no topo do objeto. */
  requiredKeys: string[];
}

/**
 * `expected-files`: artefatos obrigatorios existem (e, se `sha256` dado, batem).
 */
export interface ExpectedFilesCheckSpec {
  kind: 'expected-files';
  id: string;
  files: Array<{ path: string; sha256?: string }>;
  baseDir?: string;
}

export type GateCheckSpec =
  | CommandCheckSpec
  | ContainmentCheckSpec
  | SchemaCheckSpec
  | ExpectedFilesCheckSpec
  // Marcador explicito de check sem implementacao deterministica: usado quando o
  // manifest declara um criterio que o runner de gate nao sabe avaliar
  // mecanicamente. Em gate `auto` isto REPROVA (regra 15).
  | { kind: string; id: string; [extra: string]: unknown };

// ---------------------------------------------------------------------------
// Resultado
// ---------------------------------------------------------------------------

export interface GateCheckResult {
  id: string;
  kind: string;
  ok: boolean;
  /** Motivo legivel quando !ok (ou observacao quando ok). */
  reason?: string;
  /** Detalhe estruturado (exit code, contagem de erros, paths violados, etc). */
  detail?: Record<string, unknown>;
  /**
   * Trecho TRUNCADO da saida real (stdout+stderr) quando o check de comando FALHA.
   * E a evidencia dura que o refuter do dev-loop (F2) ancora para CONFIRMAR um
   * finding de validador (uma linha de erro de typecheck, um teste vermelho nomeado).
   * So preenchido em check de comando !ok, e limitado para nao inchar a decisao.
   */
  output?: string;
}

/** Trunca a saida combinada de um comando para caber numa evidencia (refuter/auditoria). */
function truncateOutput(combined: string, maxLines = 40, maxChars = 2000): string {
  const lines = combined.split('\n');
  let out = lines.length > maxLines ? lines.slice(0, maxLines).join('\n') + '\n... (truncado)' : combined;
  if (out.length > maxChars) out = out.slice(0, maxChars) + '... (truncado)';
  return out.trim();
}

export interface GateRunResult {
  ok: boolean;
  checks: GateCheckResult[];
}

/**
 * Runner de comando injetavel (default: spawnSync real).
 *
 * O veredito do command-check (evalCommand) distingue "rodou de fato" de "nem
 * rodou": por isso o retorno expoe `error` (spawn-fail tipo ENOENT, vindo de
 * `res.error?.message`) e `signal` (`res.signal`, ex SIGKILL) crus, alem de
 * `status`/`timedOut`. Um comando que crashou/morreu por sinal/falhou no spawn
 * NUNCA pode contar como verde, mesmo com `maxErrors` definido (o furo antigo era
 * tratar `errorCount 0` de um processo que nem rodou como baseline atingido).
 */
export interface CommandRunner {
  (
    command: string,
    args: string[],
    opts: { cwd?: string; timeoutMs?: number },
  ): {
    status: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    /** Mensagem de erro de spawn (ex: ENOENT quando o binario nao existe). */
    error?: string;
    /** Sinal que matou o processo (ex: SIGKILL/SIGTERM), se houver. */
    signal?: string;
  };
}

const defaultCommandRunner: CommandRunner = (command, args, opts) => {
  const res = spawnSync(command, args, {
    cwd: opts.cwd,
    timeout: opts.timeoutMs,
    encoding: 'utf8',
    shell: false,
    // SM-28: um gate `command` pode rodar git (ex: `git status`/`git fetch`); o env
    // nao-interativo garante que ele FALHE RAPIDO em vez de pendurar num prompt de
    // host-key/credencial. Para checks nao-git e inofensivo (so adiciona vars git).
    env: nonInteractiveGitEnv(),
  });
  const errno = res.error as NodeJS.ErrnoException | undefined;
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    // spawnSync sinaliza timeout via signal === 'SIGTERM' + error ETIMEDOUT.
    timedOut: res.signal === 'SIGTERM' || errno?.code === 'ETIMEDOUT',
    // Propaga o erro de spawn cru (ENOENT/EACCES/...) para o veredito distinguir
    // "nem rodou" de "rodou e bateu o baseline".
    error: errno?.message,
    // Propaga o sinal cru (SIGKILL etc): processo morto por sinal nao e verde.
    signal: res.signal ?? undefined,
  };
};

export interface RunGateChecksDeps {
  runCommand?: CommandRunner;
}

// ---------------------------------------------------------------------------
// Avaliacao por tipo de check
// ---------------------------------------------------------------------------

function countMatches(text: string, pattern: string): number {
  let re: RegExp;
  try {
    re = new RegExp(pattern, 'gim');
  } catch {
    // Pattern invalido degrada para contagem zero (nao quebra o gate).
    return 0;
  }
  const matches = text.match(re);
  return matches ? matches.length : 0;
}

function evalCommand(spec: CommandCheckSpec, runner: CommandRunner): GateCheckResult {
  const result = runner(spec.command, spec.args ?? [], {
    cwd: spec.cwd,
    timeoutMs: spec.timeoutMs,
  });
  if (result.timedOut) {
    return {
      id: spec.id,
      kind: 'command',
      ok: false,
      reason: 'comando excedeu o timeout',
      detail: { command: spec.command, timeoutMs: spec.timeoutMs ?? null },
    };
  }

  // Veredito endurecido (F1-S1): um comando so pode ser VERDE se RODOU DE FATO.
  // "Rodou de fato" = terminou com um exit code real (`status !== null`), sem
  // erro de spawn (ENOENT/EACCES), sem ter sido morto por sinal (SIGKILL etc) e
  // sem timeout. Crash/spawn-fail/sinal NUNCA e verde - nem mesmo com `maxErrors`
  // definido (o furo antigo: um spawn-fail dava stdout/stderr vazios -> errorCount
  // 0 -> "<= baseline" -> verde, escondendo que o check nem rodou).
  const ranForReal =
    result.status !== null &&
    !result.error &&
    !result.signal &&
    !result.timedOut;

  if (!ranForReal) {
    const reason = result.error
      ? `comando nao executou (${result.error})`
      : result.signal
        ? `comando morto por sinal ${result.signal}`
        : 'comando nao executou (sem exit code)';
    return {
      id: spec.id,
      kind: 'command',
      ok: false,
      reason,
      detail: {
        command: spec.command,
        exitCode: result.status,
        error: result.error ?? null,
        signal: result.signal ?? null,
      },
    };
  }

  const combined = `${result.stdout}\n${result.stderr}`;

  if (spec.maxErrors !== undefined) {
    const pattern = spec.errorPattern ?? 'error';
    const errorCount = countMatches(combined, pattern);
    const ok = errorCount <= spec.maxErrors;
    return {
      id: spec.id,
      kind: 'command',
      ok,
      reason: ok
        ? `erros ${errorCount} <= baseline ${spec.maxErrors}`
        : `erros ${errorCount} acima do baseline ${spec.maxErrors}`,
      detail: { errorCount, maxErrors: spec.maxErrors, exitCode: result.status },
      ...(ok ? {} : { output: truncateOutput(combined) }),
    };
  }

  // Sem maxErrors: exige exit 0 (ja sabemos que rodou de fato aqui).
  const ok = result.status === 0;
  return {
    id: spec.id,
    kind: 'command',
    ok,
    reason: ok ? 'exit 0' : `exit ${result.status}`,
    detail: { exitCode: result.status },
    ...(ok ? {} : { output: truncateOutput(combined) }),
  };
}

/** Normaliza um path para match de containment (absoluto, sem `./`). */
function normalizeForMatch(p: string, baseDir?: string): string {
  if (isAbsolute(p)) return resolve(p);
  return baseDir ? resolve(baseDir, p) : resolve(p);
}

/** True se `file` esta sob `protectedPath` (mesmo arquivo ou abaixo). */
function pathCoveredBy(file: string, protectedPath: string, baseDir?: string): boolean {
  const f = normalizeForMatch(file, baseDir);
  const p = normalizeForMatch(protectedPath, baseDir);
  if (f === p) return true;
  const rel = relative(p, f);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function evalContainment(spec: ContainmentCheckSpec): GateCheckResult {
  const violations: string[] = [];
  for (const touched of spec.touchedFiles) {
    for (const prot of spec.protectedPaths) {
      if (pathCoveredBy(touched, prot, spec.baseDir)) {
        violations.push(touched);
        break;
      }
    }
  }
  const ok = violations.length === 0;
  return {
    id: spec.id,
    kind: 'containment',
    ok,
    reason: ok
      ? 'nenhum protected path tocado'
      : `${violations.length} protected path(s) tocado(s)`,
    detail: { violations },
  };
}

function evalSchema(spec: SchemaCheckSpec): GateCheckResult {
  if (!spec.value || typeof spec.value !== 'object') {
    return {
      id: spec.id,
      kind: 'schema',
      ok: false,
      reason: 'resultado ausente ou nao e objeto',
      detail: { requiredKeys: spec.requiredKeys },
    };
  }
  const obj = spec.value as Record<string, unknown>;
  const missing = spec.requiredKeys.filter((k) => !(k in obj));
  const ok = missing.length === 0;
  return {
    id: spec.id,
    kind: 'schema',
    ok,
    reason: ok ? 'chaves obrigatorias presentes' : `faltam chaves: ${missing.join(', ')}`,
    detail: { missing },
  };
}

function evalExpectedFiles(spec: ExpectedFilesCheckSpec): GateCheckResult {
  const missing: string[] = [];
  const hashMismatch: string[] = [];
  for (const f of spec.files) {
    const abs = normalizeForMatch(f.path, spec.baseDir);
    if (!existsSync(abs)) {
      missing.push(f.path);
      continue;
    }
    if (f.sha256) {
      try {
        const actual = createHash('sha256')
          .update(readFileSync(abs))
          .digest('hex');
        if (actual !== f.sha256) hashMismatch.push(f.path);
      } catch {
        hashMismatch.push(f.path);
      }
    }
  }
  const ok = missing.length === 0 && hashMismatch.length === 0;
  return {
    id: spec.id,
    kind: 'expected-files',
    ok,
    reason: ok
      ? 'todos os arquivos esperados presentes'
      : `faltando: ${missing.length}, hash divergente: ${hashMismatch.length}`,
    detail: { missing, hashMismatch },
  };
}

// ---------------------------------------------------------------------------
// Runner do gate
// ---------------------------------------------------------------------------

const DETERMINISTIC_KINDS = new Set([
  'command',
  'containment',
  'schema',
  'expected-files',
]);

/**
 * Roda todos os checks de um gate e retorna o veredito estruturado (11.2).
 *
 * `mode` controla a regra 15: em gate `auto`, um check de tipo SEM implementacao
 * deterministica REPROVA (ok=false, reason 'no-deterministic-impl'). Em
 * `orchestrator`/`human`, o check desconhecido e marcado mas nao reprova
 * sozinho (a decisao semantica e do orquestrador/humano); ainda assim aparece
 * no resultado para auditoria.
 *
 * O gate inteiro `ok` = todos os checks `ok` (AND). Ordem preservada.
 */
export function runGateChecks(
  checks: GateCheckSpec[],
  mode: DynamicWorkflowGateMode,
  deps: RunGateChecksDeps = {},
): GateRunResult {
  const runCommand = deps.runCommand ?? defaultCommandRunner;
  const results: GateCheckResult[] = [];

  for (const check of checks) {
    if (!DETERMINISTIC_KINDS.has(check.kind)) {
      // Regra 15: check sem impl deterministica.
      const refusedInAuto = mode === 'auto';
      results.push({
        id: check.id,
        kind: check.kind,
        ok: !refusedInAuto,
        reason: refusedInAuto
          ? 'no-deterministic-impl'
          : 'check nao-deterministico (decisao semantica do gate ' + mode + ')',
        detail: { mode },
      });
      if (refusedInAuto) {
        logger.warn(
          { checkId: check.id, kind: check.kind },
          'gate auto com check sem implementacao deterministica (reprovado, regra 15)',
        );
      }
      continue;
    }

    switch (check.kind) {
      case 'command':
        results.push(evalCommand(check as CommandCheckSpec, runCommand));
        break;
      case 'containment':
        results.push(evalContainment(check as ContainmentCheckSpec));
        break;
      case 'schema':
        results.push(evalSchema(check as SchemaCheckSpec));
        break;
      case 'expected-files':
        results.push(evalExpectedFiles(check as ExpectedFilesCheckSpec));
        break;
      /* c8 ignore next 3 -- guardado por DETERMINISTIC_KINDS acima */
      default:
        results.push({ id: check.id, kind: check.kind, ok: false, reason: 'unreachable' });
    }
  }

  const ok = results.every((r) => r.ok);
  // SM-6: log ESTRUTURADO do veredito do gate (auditoria). Por check: id/kind/ok/
  // reason; agregado: ok + contagem de reprovados. O dono audita PORQUE um gate
  // passou ou reprovou direto do log, sem depender de Markdown (11.2).
  const failed = results.filter((r) => !r.ok);
  logger.info(
    {
      phase: 'gate-checks',
      mode,
      ok,
      checkCount: results.length,
      failedCount: failed.length,
      checks: results.map((r) => ({ id: r.id, kind: r.kind, ok: r.ok, reason: r.reason })),
    },
    ok ? 'gate aprovado (todos os checks ok)' : 'gate reprovado (ha checks falhando)',
  );

  return { ok, checks: results };
}
