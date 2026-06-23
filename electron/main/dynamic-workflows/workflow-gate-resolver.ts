/**
 * dynamic-workflows/workflow-gate-resolver.ts (SPEC-010 S11/S06 plumbing)
 *
 * Resolucao SIMBOLICO -> CONCRETO de `GateCheckSpec` (11.1/11.2), o elo que o
 * bundle do template promete ("a resolucao simbolico->concreto de GateCheckSpec
 * antes do runGateChecks e plumbing do host-api/gate runner S11/S06").
 *
 * O `workflow.js` do template (7.1) emite checks de gate em forma SIMBOLICA, pois
 * o coordinator roda no sandbox sem acesso a fs/git/DB/bundle:
 *
 *   { kind: 'schema',      nodeIds: ['validator-correctness-r0', ...] }
 *   { kind: 'command',     command: 'npm run typecheck', maxErrors: 123 }
 *   { kind: 'command',     command: 'npm run test', baselineRef: 'context-bundle.baselineResults' }
 *   { kind: 'containment', protectedPaths: 'context-bundle.protectedPaths' }
 *
 * O runner de checks (`runGateChecks`, workflow-gates.ts) consome a forma
 * CONCRETA tipada (`CommandCheckSpec`/`ContainmentCheckSpec`/`SchemaCheckSpec`):
 *
 *   - command:     { command: 'npm', args: ['run','typecheck'], cwd, maxErrors }
 *   - containment: { protectedPaths: string[], touchedFiles: string[], baseDir }
 *   - schema:      { value: <output parseado do node>, requiredKeys: [...] }
 *
 * Sem esta camada (o que o painel pegou): o host-api repassava `arg.checks` CRU
 * ao runGateChecks, e (a) `command:'npm run typecheck'` com shell:false dava
 * ENOENT mas como `maxErrors` esta setado contava 0 'error' em saida vazia e
 * retornava ok:true (FALSO-POSITIVO); (b) `containment` recebia `protectedPaths`
 * STRING + `touchedFiles` ausente e lancava TypeError ("touchedFiles is not
 * iterable"); (c) `schema` recebia `nodeIds` em vez de `value`/`requiredKeys` e
 * `value` undefined retornava ok:false. Em gate `auto`/`orchestrator` (a) e (c)
 * mentem o veredito e (b) derruba o gate; em gate `human` o veredito e advisory
 * mas a telemetria gravada em gate_decisions vira lixo (11.2: a decisao precisa
 * de dados estruturados confiaveis).
 *
 * Esta funcao e PURA e testavel (sem fs/git/DB/electron). Os DADOS dinamicos
 * (protectedPaths reais, touched-files do run, outputs dos node_runs, baseline)
 * entram via `GateCheckResolutionContext`, que o RUNNER (S11) monta com acesso a
 * git/CRUD/workspace e passa ao host-api por `ctx.resolveGateChecks`. O host-api
 * chama a resolucao ANTES de `runGateChecks`. Checks ja CONCRETOS passam intactos
 * (idempotente): um command com `args` ja definido, um containment com
 * `touchedFiles` array, um schema com `value` presente nao sao reescritos.
 *
 * specRefs: 7.1, 7.5, 8.6.2, 11.1, 11.2; AC-9.
 */

import { isAbsolute } from 'node:path';
import type { GateCheckSpec } from './workflow-gates';

/**
 * Dados dinamicos do run que so o runner conhece, usados para concretizar os
 * checks simbolicos. Tudo opcional: um campo ausente degrada o check
 * correspondente para um veredito honesto (containment sem touched-files = sem
 * violacao por nada-tocado; schema sem output = presenca falha; command sem
 * baseline mantem o maxErrors literal do check).
 */
export interface GateCheckResolutionContext {
  /** cwd onde rodar os comandos (typecheck/test): repoRoot do workspace do run. */
  repoRoot: string;
  /** Protected paths reais do bundle (8.5). Resolve `'context-bundle.protectedPaths'`. */
  protectedPaths?: string[];
  /**
   * Arquivos tocados pelo run (relativos ao repo). Resolve o `touchedFiles` do
   * containment. Vem do diff acumulado dos commits de node (computeTouchedFiles).
   */
  touchedFiles?: string[];
  /**
   * Outputs JA PARSEADOS dos node_runs por id (o objeto retornado pelo agent()).
   * Resolve `schema.nodeIds` -> `value`. Ausencia de um id = output ausente.
   */
  nodeOutputs?: Record<string, unknown>;
  /**
   * Chaves obrigatorias por node para o check de schema (default: nenhuma ->
   * exige apenas "resultado existe e e objeto"). O runner pode popular a partir
   * do schemaRef do node; o template usa FINDINGS_SCHEMA (verdict/findings).
   */
  schemaRequiredKeysByNode?: Record<string, string[]>;
  /** Chaves obrigatorias default quando o node nao tem entrada especifica. */
  defaultSchemaRequiredKeys?: string[];
  /**
   * Baseline de maxErrors por comando resolvido (ex.: { 'npm run test': 63 }).
   * Resolve `baselineRef: 'context-bundle.baselineResults'` em um `maxErrors`
   * concreto. Sem entrada, um command com baselineRef simbolico cai para exit 0.
   */
  baselineMaxErrorsByCommand?: Record<string, number>;
  /** Timeout default dos comandos de gate em ms (quando o check nao traz um). */
  commandTimeoutMs?: number;
}

/** Quebra um command string ('npm run typecheck') em [bin, ...args] (shell:false). */
export function splitCommand(command: string): { bin: string; args: string[] } {
  const parts = command
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0);
  const [bin, ...args] = parts;
  return { bin: bin ?? '', args };
}

/** True se o check command JA esta concreto (bin sem espaco + args resolvidos). */
function isConcreteCommand(check: Record<string, unknown>): boolean {
  const command = typeof check.command === 'string' ? check.command : '';
  const hasArgs = Array.isArray(check.args);
  const baselineSymbolic = typeof check.baselineRef === 'string';
  // Concreto: comando sem espaco (bin puro) E args ja definidos E sem baselineRef
  // simbolico pendente. Qualquer um desses faltando exige resolucao.
  return hasArgs && !command.includes(' ') && !baselineSymbolic;
}

function resolveCommand(
  check: Record<string, unknown>,
  rc: GateCheckResolutionContext,
): GateCheckSpec {
  if (isConcreteCommand(check)) return check as unknown as GateCheckSpec;

  const rawCommand = typeof check.command === 'string' ? check.command : '';
  const { bin, args } = splitCommand(rawCommand);

  // baselineRef simbolico -> maxErrors concreto (por chave do comando original).
  let maxErrors: number | undefined =
    typeof check.maxErrors === 'number' ? check.maxErrors : undefined;
  if (maxErrors === undefined && typeof check.baselineRef === 'string') {
    const fromBaseline = rc.baselineMaxErrorsByCommand?.[rawCommand];
    if (typeof fromBaseline === 'number') maxErrors = fromBaseline;
  }

  const resolved: Record<string, unknown> = {
    kind: 'command',
    id: typeof check.id === 'string' ? check.id : `cmd:${rawCommand}`,
    command: bin,
    args: Array.isArray(check.args) ? (check.args as string[]) : args,
    cwd: typeof check.cwd === 'string' ? check.cwd : rc.repoRoot,
  };
  if (maxErrors !== undefined) resolved.maxErrors = maxErrors;
  if (typeof check.errorPattern === 'string') resolved.errorPattern = check.errorPattern;
  const timeoutMs =
    typeof check.timeoutMs === 'number' ? check.timeoutMs : rc.commandTimeoutMs;
  if (typeof timeoutMs === 'number') resolved.timeoutMs = timeoutMs;
  return resolved as unknown as GateCheckSpec;
}

function resolveContainment(
  check: Record<string, unknown>,
  rc: GateCheckResolutionContext,
): GateCheckSpec {
  // protectedPaths pode chegar como STRING simbolica ('context-bundle.protectedPaths')
  // ou ja como array concreto. touchedFiles pode estar ausente (sandbox nao sabe).
  const protectedPaths = Array.isArray(check.protectedPaths)
    ? (check.protectedPaths as string[])
    : rc.protectedPaths ?? [];
  const touchedFiles = Array.isArray(check.touchedFiles)
    ? (check.touchedFiles as string[])
    : rc.touchedFiles ?? [];
  const baseDir =
    typeof check.baseDir === 'string'
      ? check.baseDir
      : // touched-files vem relativo ao repo; resolve contra repoRoot pro match.
        rc.repoRoot;
  return {
    kind: 'containment',
    id: typeof check.id === 'string' ? check.id : 'containment',
    protectedPaths,
    touchedFiles,
    baseDir,
  } as unknown as GateCheckSpec;
}

/**
 * `schema.nodeIds: [...]` -> UM check de schema por node (presenca + chaves
 * obrigatorias do output parseado). Se o check ja traz `value` concreto, passa
 * intacto. Se `nodeIds` esta vazio/ausente e nao ha value, emite um check que
 * sempre passa (nada a validar) para nao reprovar por engano.
 */
function resolveSchema(
  check: Record<string, unknown>,
  rc: GateCheckResolutionContext,
): GateCheckSpec[] {
  if ('value' in check && check.value !== undefined) {
    return [check as unknown as GateCheckSpec];
  }
  const nodeIds = Array.isArray(check.nodeIds) ? (check.nodeIds as string[]) : [];
  if (nodeIds.length === 0) {
    // Sem nodeIds e sem value: nada a checar mecanicamente. Marca presente.
    return [
      {
        kind: 'schema',
        id: typeof check.id === 'string' ? check.id : 'schema',
        value: {},
        requiredKeys: [],
      } as unknown as GateCheckSpec,
    ];
  }
  const defaults = rc.defaultSchemaRequiredKeys ?? [];
  return nodeIds.map((nodeId) => {
    const value = rc.nodeOutputs?.[nodeId];
    const requiredKeys = rc.schemaRequiredKeysByNode?.[nodeId] ?? defaults;
    return {
      kind: 'schema',
      id: `schema:${nodeId}`,
      // Output ausente -> value undefined -> evalSchema reprova ("resultado
      // ausente"), que e o veredito CORRETO (o node nao produziu resultado).
      value,
      requiredKeys,
    } as unknown as GateCheckSpec;
  });
}

/**
 * Resolve uma lista de checks simbolicos para a forma concreta que
 * `runGateChecks` consome. Idempotente sobre checks ja concretos. Tipos
 * desconhecidos (sem impl deterministica) passam intactos para o runGateChecks
 * aplicar a regra 15 (reprova em gate auto, advisory em human/orchestrator).
 */
export function resolveGateChecks(
  checks: ReadonlyArray<GateCheckSpec>,
  rc: GateCheckResolutionContext,
): GateCheckSpec[] {
  const out: GateCheckSpec[] = [];
  for (const raw of checks) {
    const check = raw as unknown as Record<string, unknown>;
    const kind = typeof check.kind === 'string' ? check.kind : '';
    switch (kind) {
      case 'command':
        out.push(resolveCommand(check, rc));
        break;
      case 'containment':
        out.push(resolveContainment(check, rc));
        break;
      case 'schema':
        out.push(...resolveSchema(check, rc));
        break;
      default:
        // expected-files e tipos desconhecidos: passa intacto.
        out.push(raw as GateCheckSpec);
    }
  }
  return out;
}

/** Normaliza um caminho protegido para exibicao/log (sem efeito de resolucao). */
export function isAbsoluteProtectedPath(p: string): boolean {
  return isAbsolute(p);
}
