/**
 * dynamic-workflows/workflow-host-api.ts (SPEC-010 S11)
 *
 * Implementacao PAI das primitivas do `workflow.js` (SPEC 7.3). O coordinator
 * roda no filho com capability vazia (8.0) e so consegue causar efeito chamando
 * estas primitivas, cada uma policiada AQUI no pai. Este modulo e o coracao
 * operacional do `agent()/parallel()/pipeline()/gate()/artifact()/checkpoint()/
 * log()/phase()` + `budget` injetado.
 *
 * Contrato de falha do `agent()` (7.3, EXATO):
 *  - falha RECUPERAVEL do node (schema invalido apos retries, timeout do agente,
 *    erro do runtime) -> marca o node `failed` e RETORNA `null`;
 *  - falha ESTRUTURAL/fatal (node fora do manifest, policy invalida, budget
 *    global estourado sem override, abort do run, erro do Host API) -> bloqueia o
 *    run e REJEITA com erro tipado (`WorkflowHostFatalError`).
 *  Dentro de `parallel()`/`pipeline()`: recuperavel vira `null` no array; fatal
 *  cancela o grupo.
 *
 * Gate bloqueante (8.6.2/11.1/AC-9): gate `auto` roda os checks deterministicos
 * (S06) e resolve na hora; gate `orchestrator`/`human` persiste a decisao
 * pendente, transiciona o run para `blocked` (+ pendingDecision) e ESPERA: a
 * primitiva devolve uma Promise que o runner resolve quando a IPC
 * `approve-gate`/`intervene` chega. O fechamento AUTOMATICO pos-aprovacao
 * (merge no worktree / aceite no fresh-project -> `delivered` + openCloserSession)
 * e do RUNNER (R4-F2), nao desta camada; aqui o gate so devolve o veredito.
 *
 * Budget (sec 7, redesign): budget e METRICA, nunca bloqueio. `budget` exposto ao
 * script segue `{ total, spent(), remaining() }` como leitura informativa, mas
 * NENHUMA chamada de `agent()`/`gate()` falha por custo: o run nunca entra em
 * `blocked` por budget. O teto sempre nasce 0 (sem teto) e nada o estoura.
 *
 * Modulo testavel: nao importa db.ts/electron. Toda CRUD/efeito entra por injecao
 * (`HostApiDeps`); o adapter (`runNodeAgent`), os servicos de artifact/checkpoint/
 * gate-checks e o emissor de eventos sao injetados. O runner (S11) liga os reais;
 * os testes injetam fakes (sandbox/adapter/git fakes).
 *
 * specRefs: 7.3, 7.4, 7.5, 8.6.2, 9, 10.1, 11.1, 11.2, 14.1.1; AC-5, AC-8, AC-9,
 *           AC-16, AC-17.
 */

import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { createLogger } from '../logger';
import type {
  DynamicWorkflowManifest,
  DynamicWorkflowManifestNode,
  DynamicWorkflowManifestGate,
  DynamicWorkflowNodeAccess,
  DynamicWorkflowGateMode,
  DynamicWorkflowGateDecisionValue,
  DynamicWorkflowEvent,
  DynamicWorkflowEventInsertInput,
  DynamicWorkflowNodeRun,
  DynamicWorkflowNodeRunUpsertInput,
  DynamicWorkflowNodeRunPatch,
  DynamicWorkflowGateDecision,
  DynamicWorkflowGateDecisionInsertInput,
  DynamicWorkflowArtifact,
  DynamicWorkflowArtifactInsertInput,
  DynamicWorkflowNodeCreateInput,
  DynamicWorkflowNodeSprintPatch,
  DynamicWorkflowSprintUpsertInput,
  DynamicWorkflowDefinitionPatch,
  MaterializeDynamicWorkflowSprintPlanInput,
  DynamicWorkflowPriorMaterialization,
  PlannedSprint,
  PlannedSprintFeature,
  DynamicWorkflowSprintPlan,
  PlanValidationError,
  DynamicWorkflowJournalEntry,
  DynamicWorkflowJournalAppendInput,
  DynamicWorkflowJournalCallKey,
  DynamicWorkflowJournalPrimitive,
  DynamicWorkflowFailureClass,
} from './types';
import type { DynamicWorkflowStreamChunk } from '../../../src/types/dynamic-workflow';
import {
  validateWorkflowPackage,
  type ValidateWorkflowPackageInput,
} from './workflow-validator';
import { DEV_DEFAULT_VALIDATOR_AGENT_IDS } from './templates/adversarial-feature-delivery';
// SM-25: coder fallback do dominio quando o plano traz um agentId fora do catalogo.
import { DYNAMIC_WORKFLOW_CODER_ID } from '../seed-agents/dynamic-workflow-coder';
import {
  runNodeAgent,
  type NodeRunResult,
  type WorkflowAdapterDeps,
  type RunNodeAgentInput,
} from './workflow-agent-adapter';
import {
  computeNodeGrantsHash,
  type NodePolicyGrants,
  type PolicyWorkspace,
} from './workflow-policy';
import {
  runGateChecks,
  type GateCheckSpec,
  type GateCheckResult,
  type GateRunResult,
} from './workflow-gates';
import { writeArtifact, type WorkflowArtifactsDeps } from './workflow-artifacts';
import {
  saveNodeCheckpoint,
  readNodeCheckpoint,
  lookupJournalReplay,
  type WorkflowCheckpointsDeps,
  type DynamicWorkflowNodeCheckpointFile,
} from './workflow-checkpoints';
import { computeBudgetView } from './workflow-cost';
import {
  classifyFailureByRuntime,
  type WorkflowFailureRuntime,
} from './workflow-failure';
import type {
  SchemaValidator,
  WorkflowOutputSchema,
} from './workflow-schema';

const logger = createLogger('dynamic-workflow-host-api');

/**
 * F3 (SPEC 3.3): runtimes que o classificador de falha conhece. Espelha
 * `AdapterRuntime`/`AgentConfig['runtime']`; coerce defensivo para `cloud` quando
 * vier algo fora do universo (nunca deve, mas o classificador exige um valor do
 * union). Usado SO para montar o `FailureClassificationInput` da classe canonica.
 */
const FAILURE_RUNTIME_VALUES: ReadonlySet<WorkflowFailureRuntime> = new Set<WorkflowFailureRuntime>([
  'cloud',
  'local',
  'external',
  'codex',
  'zai',
  'minimax-tp',
]);

function coerceFailureRuntime(runtime: string): WorkflowFailureRuntime {
  return FAILURE_RUNTIME_VALUES.has(runtime as WorkflowFailureRuntime)
    ? (runtime as WorkflowFailureRuntime)
    : 'cloud';
}

// ---------------------------------------------------------------------------
// F5b: checagem DETERMINISTICA de overlap dos write-sets (SPEC-010 sec 3.4 / D-2)
//
// Antes de paralelizar sprints, o host decide se elas tocam arquivos disjuntos.
// A regra e CONSERVADORA: disjuncao COMPROVADA paraleliza; qualquer AMBIGUIDADE
// (overlap possivel, ou glob que NAO da pra provar disjunto) forca sequencial.
// Cap 3 (D-2). Tudo puro/deterministico (zero relogio/random): mesma entrada ->
// mesma decisao, idempotente no resume. Glob-vs-glob (nao path-vs-glob, que e o
// matchWriteSet do git): dois write-sets de globs sao DISJUNTOS quando NENHUM par
// (gA, gB) pode casar um mesmo path concreto.
// ---------------------------------------------------------------------------

/** Cap de sprints paralelas por batch (SPEC D-2: "cap 3 sprints paralelas"). */
export const WORKFLOW_PARALLEL_SPRINT_CAP = 3;

/** Normaliza um glob/path para `/`, sem `./`, sem barra dupla/inicial (igual ao git). */
function normalizeGlob(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/')
    .replace(/^\//, '')
    .trim();
}

/**
 * Decide se DOIS globs (ja normalizados) podem casar um MESMO path concreto.
 * CONSERVADOR: retorna `true` (overlap possivel) sempre que nao consegue PROVAR
 * disjuncao. Segmenta por `/` e compara segmento a segmento; `**` casa qualquer
 * numero de segmentos (entao a partir de um `**` o resto e ambiguo -> overlap);
 * dentro de um segmento, dois tokens sao compativeis a menos que ambos sejam
 * literais distintos (`*`/`?` tornam o segmento ambiguo). Esta funcao NUNCA
 * subestima overlap (seguranca), so pode super-estimar (forca sequencial a mais).
 */
export function globsCanOverlap(globA: string, globB: string): boolean {
  const a = normalizeGlob(globA);
  const b = normalizeGlob(globB);
  if (a === b) return true;
  // Glob vazio = "nada"; nao casa path nenhum, entao nao overlapa com nada.
  if (a.length === 0 || b.length === 0) return false;
  return segmentsCanOverlap(a.split('/'), b.split('/'));
}

/** Recursao por segmento: prova disjuncao ou desiste (conservador -> overlap). */
function segmentsCanOverlap(a: string[], b: string[]): boolean {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const segA = a[i];
    const segB = b[j];
    // `**` consome zero+ segmentos: a partir daqui nao da pra PROVAR disjuncao
    // sem busca exponencial; conservador -> assume overlap possivel.
    if (segA === '**' || segB === '**') return true;
    if (!segmentTokensCanOverlap(segA, segB)) return false; // literais distintos: disjunto
    i++;
    j++;
  }
  // Um terminou e o outro nao: o que sobrou precisa poder casar "fim de path".
  // Se o que sobra e SO `**`, casa zero segmentos -> ainda pode overlapar.
  // Qualquer outro segmento sobrando exige mais path -> NAO casa o mesmo path -> disjunto.
  const rest = i < a.length ? a.slice(i) : b.slice(j);
  if (rest.length === 0) return true; // ambos terminaram juntos: mesmo path possivel
  return rest.every((s) => s === '**');
}

/**
 * Dois SEGMENTOS (sem `/`) podem casar o mesmo texto? Disjuncao so e PROVAVEL
 * quando ambos sao literais puros e diferentes. Qualquer curinga (`*`/`?`) no meio
 * torna ambiguo -> conservador (overlap). Literal vs literal igual = overlap.
 */
function segmentTokensCanOverlap(segA: string, segB: string): boolean {
  const wildA = segA.includes('*') || segA.includes('?');
  const wildB = segB.includes('*') || segB.includes('?');
  if (!wildA && !wildB) return segA === segB; // ambos literais: so casam se iguais
  return true; // pelo menos um curinga: conservador, pode overlapar
}

/**
 * Os write-sets de DUAS sprints sao DISJUNTOS (comprovado)? Disjunto = NENHUM par
 * de globs (um de cada lado) pode casar o mesmo path. Write-set vazio/ausente =
 * AMBIGUO por definicao (o writer pode tocar qualquer coisa, factory expande pra
 * `['**']`) -> NAO disjunto -> forca sequencial (SPEC 3.4: "ambiguidade -> sequencial").
 */
export function sprintWriteSetsDisjoint(
  writeSetA: readonly string[] | undefined,
  writeSetB: readonly string[] | undefined,
): boolean {
  const a = (writeSetA ?? []).map(normalizeGlob).filter((g) => g.length > 0);
  const b = (writeSetB ?? []).map(normalizeGlob).filter((g) => g.length > 0);
  // Write-set vazio = sem contencao comprovada => ambiguo => nao disjunto.
  if (a.length === 0 || b.length === 0) return false;
  // `**` em qualquer lado = pode tocar tudo => nao disjunto.
  if (a.includes('**') || b.includes('**')) return false;
  for (const gA of a) {
    for (const gB of b) {
      if (globsCanOverlap(gA, gB)) return false; // achou par que pode overlapar
    }
  }
  return true; // nenhum par pode overlapar: disjunto comprovado
}

/** Sprint candidata ao agrupamento paralelo (subset do PlannedSprint relevante). */
export interface ParallelGroupSprint {
  /** `'s0'`,`'s1'`... (devSprintId). */
  sprintId: string;
  /** 0-based (PlannedSprint.index), ORDEM canonica do plano. */
  index: number;
  /** Globs de escrita (writeSetHint do plano); vazio = ambiguo (sequencial). */
  writeSet: readonly string[];
  /** Ids de sprints das quais esta depende (PlannedSprint.dependencies). */
  dependencies: readonly string[];
}

/**
 * Particiona as sprints em BATCHES paralelos DETERMINISTICOS (SPEC 3.4 / D-2).
 * Regras:
 *  - respeita a ORDEM do plano e as DEPENDENCIAS (uma sprint so entra num batch
 *    quando todas as suas deps ja foram batcheadas em batches anteriores);
 *  - dentro de um batch, todas as sprints tem write-sets DISJUNTOS comprovados
 *    entre si (e com as ja no batch); qualquer ambiguidade vai para um proximo
 *    batch (vira sequencial de fato);
 *  - cap de `WORKFLOW_PARALLEL_SPRINT_CAP` (3) sprints por batch.
 * Cada batch e uma "leva" que o `.js` roda em paralelo; batches sao sequenciais
 * entre si. Determinismo: itera na ordem do index, sem relogio/random.
 */
export function partitionSprintsForParallel(
  sprints: readonly ParallelGroupSprint[],
  cap: number = WORKFLOW_PARALLEL_SPRINT_CAP,
): Array<{ sprintIds: string[] }> {
  // SEQUENCIAL-ONLY (a pedido): worktree-por-sprint REMOVIDA. Batch paralelo criava
  // uma git worktree DEDICADA por sprint SEM node_modules/dist -> green-check (typecheck/
  // test) dava exit 254 e a sprint NUNCA convergia. Forcando 1 sprint por batch, toda
  // sprint cai na worktree UNICA do run (ja instalada, com deps) -> o verde funciona.
  // Mantem a ordem por dependencia. (cap segue na assinatura por compat; forcado a 1.)
  const SEQUENTIAL_ONLY = true;
  const limit = SEQUENTIAL_ONLY
    ? 1
    : Math.max(1, Math.min(WORKFLOW_PARALLEL_SPRINT_CAP, Math.floor(cap)));
  // Ordena por index (ordem canonica do plano) para determinismo total.
  const ordered = [...sprints].sort((x, y) => x.index - y.index);
  const remaining = new Set(ordered.map((s) => s.sprintId));
  const batched = new Set<string>();
  const byId = new Map(ordered.map((s) => [s.sprintId, s]));
  const batches: Array<{ sprintIds: string[] }> = [];

  while (remaining.size > 0) {
    const batch: ParallelGroupSprint[] = [];
    for (const s of ordered) {
      if (!remaining.has(s.sprintId)) continue;
      if (batch.length >= limit) break;
      // (1) deps satisfeitas? todas as deps ja batcheadas em levas anteriores.
      const depsReady = s.dependencies.every((d) => batched.has(d) || !byId.has(d));
      if (!depsReady) continue;
      // (2) disjunto de TODOS os ja no batch corrente? senao, fica para depois.
      const disjointFromBatch = batch.every((other) =>
        sprintWriteSetsDisjoint(s.writeSet, other.writeSet),
      );
      if (!disjointFromBatch) continue;
      batch.push(s);
    }
    if (batch.length === 0) {
      // Nenhuma sprint elegivel (ciclo de deps inesperado): degrada para sequencial
      // pegando a PRIMEIRA remanescente na ordem do plano (nunca trava o loop).
      const next = ordered.find((s) => remaining.has(s.sprintId));
      if (!next) break;
      batch.push(next);
    }
    for (const s of batch) {
      remaining.delete(s.sprintId);
      batched.add(s.sprintId);
    }
    batches.push({ sprintIds: batch.map((s) => s.sprintId) });
  }
  return batches;
}

/**
 * F3 (SPEC 1.3/3.3): computa a classe de falha CANONICA de uma attempt UMA UNICA
 * vez, no ponto de node-failed do host. Esta e a unica reclassificacao do dominio:
 * o host emite `node-failed`, persiste o node_run E avisa o runner com ESTA mesma
 * classe; o runner so PROPAGA (sem chamar `classifyFailureByRuntime` de novo) para
 * o run-block e o banner. Resultado: a mesma falha mostra a MESMA classe em
 * node-failed, run-blocked-provider, narrador e barra de atividade.
 *
 * Usa o classificador FINO por runtime (10.4) - o mesmo que o runner usava antes,
 * agora centralizado aqui. Semeia com os sinais que o host tem no momento da
 * falha: runtime da attempt + erro cru (Error original quando o adapter lancou,
 * senao a mensagem) + flags de schema/timeout/http. NAO altera o enum
 * (`DYNAMIC_WORKFLOW_FAILURE_CLASSES` fica intacto).
 *
 * `schemaExhausted`: quando o adapter ja decidiu `schema` (a camada de structured
 * output esgotou os retries), propagamos o sinal para o classificador manter
 * `schema` sem depender da heuristica de mensagem.
 */
export function computeCanonicalFailureClass(input: {
  runtime: string;
  error: unknown;
  errorMessage: string | null;
  adapterFailureClass: DynamicWorkflowNodeRunFailureClass | null;
  timedOut?: boolean;
  httpStatus?: number;
}): DynamicWorkflowFailureClass {
  return classifyFailureByRuntime({
    runtime: coerceFailureRuntime(input.runtime),
    error: input.error ?? input.errorMessage ?? input.adapterFailureClass ?? 'falha de node',
    schemaExhausted: input.adapterFailureClass === 'schema',
    timedOut: input.timedOut,
    httpStatus: input.httpStatus,
  });
}

// ---------------------------------------------------------------------------
// Erros tipados do Host API.
// ---------------------------------------------------------------------------

/** Erro FATAL/estrutural que bloqueia o run (7.3). O runner o transforma em failed/blocked. */
export class WorkflowHostFatalError extends Error {
  /**
   * Marcador estavel de fatalidade. O transporte do sandbox (workflow-sandbox)
   * detecta este flag por duck-type (sem importar esta classe) para sinalizar
   * `fatal: true` no `primitive-error` e fazer o filho cancelar o grupo de
   * parallel()/pipeline() e RE-LANCAR em vez de virar `null` (SPEC 7.3).
   */
  readonly isWorkflowHostFatal = true as const;
  readonly code: WorkflowHostFatalCode;
  /** Quando a fatalidade e um bloqueio de decisao (budget), nao um defeito. */
  readonly blocking?: boolean;
  constructor(code: WorkflowHostFatalCode, message: string, blocking = false) {
    super(message);
    this.name = 'WorkflowHostFatalError';
    this.code = code;
    this.blocking = blocking;
  }
}

export type WorkflowHostFatalCode =
  | 'node-not-in-manifest'
  | 'gate-not-in-manifest'
  | 'duplicate-node-id'
  | 'phase-not-in-meta'
  | 'run-aborted'
  | 'policy-invalid'
  | 'gate-rejected';

// ---------------------------------------------------------------------------
// Argumentos das primitivas (o que o script passa). Espelham 7.1/7.3.
// ---------------------------------------------------------------------------

/** Argumento da primitiva `agent(node)` (7.1/7.3). */
export interface AgentPrimitiveArg {
  id: string;
  agentId: string;
  label?: string;
  access?: DynamicWorkflowNodeAccess;
  allowedTools?: string[];
  allowedMcpServers?: string[];
  allowedMcpTools?: string[];
  allowedCommands?: string[];
  allowBash?: boolean;
  allowNetwork?: boolean;
  writeSet?: string[];
  isolation?: string;
  schema?: string;
  timeoutMs?: number;
  costCeilingUsd?: number;
  prompt: string;
  /**
   * F5b (SPEC 3.4 / D-3): indice 0-based da sprint a que este node pertence. Quando
   * presente E o host tem `resolveSprintCwd`, o cwd do writer e amarrado a worktree
   * DEDICADA da sprint (paralelismo); ausente => `workspaceRoot` (sequencial). O
   * `.js` so passa o INDICE; o caminho real vem do seam HOST-controlado (o `.js`
   * nao dita cwd cru).
   */
  sprintIndex?: number;
}

/** Argumento de `gate(node)` (7.1/7.3). */
export interface GatePrimitiveArg {
  id: string;
  mode: DynamicWorkflowGateMode;
  checks?: unknown[];
  /**
   * Natureza do gate (SPEC-010 redesign sec 4). OPCIONAL e aditivo. Quando o
   * script declara `kind:'delivery'`, `isFinalGate` o reconhece como gate de
   * ENTREGA por NATUREZA (em vez de posicao/id). `plan-review` e a pausa
   * humano-estrita opcional apos o plano e NUNCA conta como gate final. Espelha
   * `DynamicWorkflowManifestGate.kind` (so o manifest e fonte de verdade do modo;
   * este campo so classifica a natureza para o hook de fechamento).
   */
  kind?: DynamicWorkflowManifestGate['kind'];
  /**
   * BACKSTOP DE ENTREGA: por padrao, um gate `kind:'delivery'` com checks
   * deterministicos VERMELHOS volta pro dev automaticamente (redev) em vez de virar
   * entrega aprovavel - o codigo quebrado nunca chega ao humano como "pronto". O `.js`
   * seta `escalateIfRed:true` na ULTIMA rodada de redev (redevRound >= MAX_DEV_ROUNDS):
   * ai, se ainda vermelho, o host NAO auto-redev de novo - BLOQUEIA pro humano decidir
   * (liveness: nao loopa pra sempre nem entrega quebrado em silencio). Ausente/false =
   * auto-redev (comportamento default das rodadas iniciais).
   */
  escalateIfRed?: boolean;
}

/** Resultado de `gate()` devolvido ao script (7.3). */
export interface GatePrimitiveResult {
  ok: boolean;
  mode: DynamicWorkflowGateMode;
  findings: unknown[];
  approvedBy?: string;
  checks?: GateRunResult['checks'];
  /**
   * SM-2 (gate humano leve): motivo textual da decisao humana/orquestrador (quando
   * houver). O `.js` pode ler para narrar/auditar; NUNCA muda topologia por isso.
   */
  reason?: string;
  /**
   * SM-2: payload livre da decisao do gate humano/orquestrador (do
   * `approve-gate`/`intervene`). O coordenador le campos CONHECIDOS para decidir o
   * proximo passo dentro do contrato (ex.: `{ action: 'replan' }` no plan-review
   * faz o `.js` rodar mais uma rodada de planner com os findings, em vez de
   * materializar). Aditivo: ausente = comportamento legado (aprova as-is).
   */
  decisionPayload?: Record<string, unknown>;
}

/**
 * Argumento de `greenCheck(arg)` (F1-S3). O `.js` gerado chama isto apos
 * coder+fix de cada rodada de dev. O HOST roda a verificacao do projeto
 * (typecheck/test, + build na rodada candidata a convergencia) e devolve os
 * checks vermelhos como findings, SEM abortar o run.
 *
 * Os `checks` chegam em forma SIMBOLICA (igual aos checks de gate): o `.js` no
 * sandbox nao conhece o repoRoot/baseline; o host resolve simbolico->concreto via
 * `ctx.resolveGateChecks` antes de rodar. AUSENTE/vazio => o host usa o conjunto
 * default (typecheck + test, + build quando aplicavel).
 */
export interface GreenCheckPrimitiveArg {
  /**
   * Checks simbolicos a rodar. Tipicamente comandos (`{ kind:'command',
   * command:'npm run typecheck', ... }`). Ausente/vazio => default do host
   * (typecheck + test + build condicional).
   */
  checks?: unknown[];
  /**
   * Rodada CANDIDATA a convergencia (typecheck+test ja verdes): habilita o `build`
   * quando o projeto tem build script (`ctx.hasBuildScript`). Q1 da SPEC: build NAO
   * roda toda rodada (caro em monorepo) - so na rodada final. Ausente/false => sem
   * build (so typecheck+test).
   */
  final?: boolean;
  /**
   * Indice da sprint cujo CODIGO o green-check deve verificar. Em batch PARALELO o
   * coder escreve numa worktree DEDICADA (`ctx.resolveSprintCwd(sprintIndex)`); sem
   * isto o green-check rodaria no repoRoot (codigo errado) e validaria a arvore
   * errada. Ausente / worktree nao resolvida => cai no repoRoot (caminho sequencial).
   */
  sprintIndex?: number;
}

/**
 * Resultado de `greenCheck()` devolvido ao script (F1-S3). NUNCA throw: o `.js`
 * decide a convergencia (vermelho vira finding P1 no set do `devBlockersOf`).
 */
export interface GreenCheckResult {
  /** true quando TODOS os checks rodados passaram (veredito endurecido F1-S1). */
  ok: boolean;
  /**
   * Checks vermelhos mapeados para o FINDINGS_SCHEMA (`severity/where/problem/fix`)
   * que o set de convergencia consome. Vazio quando ok.
   */
  findings: GreenCheckFinding[];
  /** Veredito mecanico cru por check (auditoria), espelhando o gate. */
  checks: GateRunResult['checks'];
}

/** Finding determinístico de um check vermelho do green-check (FINDINGS_SCHEMA). */
export interface GreenCheckFinding {
  severity: 'P1';
  where: string;
  problem: string;
  fix: string;
}

/** Argumento de `artifact(node)` (7.3). */
export interface ArtifactPrimitiveArg {
  id?: string;
  type?: string;
  path: string;
  data?: unknown;
  /** Conteudo cru opcional; quando ausente, serializa `data` (JSON ou markdown). */
  content?: string;
}

/** Argumento de `checkpoint({ id, state })` (7.3). */
export interface CheckpointPrimitiveArg {
  id: string;
  state?: unknown;
}

/** Opcoes de `parallel(thunks, options)` (7.3). */
export interface ParallelOptions {
  id?: string;
  maxConcurrency?: number;
  failFast?: boolean;
}

/** Um thunk de `parallel()`/`pipeline()`: funcao preguicosa que devolve a promise. */
export type WorkflowThunk = () => Promise<unknown> | unknown;

// ---------------------------------------------------------------------------
// Controle externo do gate bloqueante (resolvido pelo runner via IPC).
// ---------------------------------------------------------------------------

/** Decisao humana/orquestrador de um gate bloqueante (resolve a Promise pendente). */
export interface PendingGateResolution {
  decision: 'approve' | 'reject';
  approvedBy: string;
  reason?: string;
  /**
   * SM-2 (gate humano leve): payload livre da decisao (ex.: `{ action: 'replan' }`
   * num plan-review). Chega do `approve-gate`/`intervene`; o host-api o devolve ao
   * `.js` em `GatePrimitiveResult.decisionPayload`. Aditivo/opcional.
   */
  payload?: Record<string, unknown>;
}

/**
 * Ponte do gate bloqueante. O host-api, ao bloquear, registra a decisao pendente
 * via `register` e devolve a Promise; a IPC `approve-gate`/`intervene` chama
 * `resolve(gateId, ...)` no runner, que cumpre a Promise. Injetada pelo runner;
 * nos testes, um controlador em memoria.
 */
export interface GateGate {
  /**
   * Registra um gate aguardando decisao e devolve a Promise resolvida quando o
   * humano/orquestrador decidir. O runner guarda o resolver por (runId, gateId).
   */
  awaitDecision: (gateId: string, mode: DynamicWorkflowGateMode) => Promise<PendingGateResolution>;
}

// ---------------------------------------------------------------------------
// Dependencias injetadas (CRUD + servicos + controle). Nenhuma toca db.ts/electron.
// ---------------------------------------------------------------------------

export interface HostApiCrud {
  upsertNodeRun: (input: DynamicWorkflowNodeRunUpsertInput) => DynamicWorkflowNodeRun;
  updateNodeRun: (id: string, patch: DynamicWorkflowNodeRunPatch) => void;
  insertEvent: (input: DynamicWorkflowEventInsertInput) => DynamicWorkflowEvent;
  insertGateDecision: (
    input: DynamicWorkflowGateDecisionInsertInput,
  ) => DynamicWorkflowGateDecision;
  registerArtifact: (
    input: DynamicWorkflowArtifactInsertInput,
  ) => DynamicWorkflowArtifact;
  /** Le o checkpoint_json cru do run (resume/cache 10.1). */
  getRunCheckpoint: (runId: string) => string | null;
  /** Persiste o checkpoint_json do run (read-merge-write). */
  persistRunCheckpoint: (runId: string, checkpointJson: string) => void;
  /** Custo total acumulado do run (para o budget view 7.3/9). */
  runSpentUsd: (runId: string) => number;
  /** Soma um delta de custo ao total do run (apos cada attempt). */
  addRunCost: (runId: string, addUsd: number, addDurationMs: number) => void;
  /** Transicao composta do run (status + currentPhase/currentNode + pendingDecision). */
  patchRun: (runId: string, patch: HostRunPatch) => void;
  // --- CRUD de RUNTIME (SPEC-010 redesign sec 5.1, ADITIVO/OPCIONAL) ---------
  // OPCIONAIS por containment aditivo: os consumidores legados do host-api
  // (testes/fakes pre-redesign, fluxos sem sprints) nao os fornecem; a
  // materializacao so roda quando o `.js` chama `materializeSprintPlan`, caminho
  // em que o runner concreto injeta as 3. Ausentes => materializeSprintPlan falha
  // controlada (FATAL "host nao configurado", nunca silenciosa).
  /**
   * Persiste os nodes de DEV materializados no `dynamic_workflow_nodes` da
   * definition (`createDynamicWorkflowNode` por node). Idempotente no resume: o
   * runner concreto so insere os que ainda nao existem (por (definitionId,
   * nodeId)). Materializa o grafo JA validado como pacote runtime (sec 5.1).
   */
  createNodes?: (definitionId: string, nodes: DynamicWorkflowNodeCreateInput[]) => void;
  /**
   * Atualiza a definition com o manifest expandido (manifest_json/manifest_hash).
   * So as chaves do patch mudam (12.1, decisao 22.7).
   */
  updateDefinition?: (definitionId: string, patch: DynamicWorkflowDefinitionPatch) => void;
  /**
   * Upsert das linhas de `dynamic_workflow_sprints` do plano corrente (uma por
   * PlannedSprint). Idempotente: mesma (run_id, sprint_id) atualiza os campos
   * derivados do plano e NUNCA reverte o `status` (preserva progresso). A UI
   * re-hidrata do DB no mount (sec 10).
   */
  persistSprints?: (sprints: DynamicWorkflowSprintUpsertInput[]) => void;
  /**
   * Patch da metadata de sprint de um node ja materializado (sprint_id/round_index
   * da V87). Opcional: o `createNodes` pode ja gravar a metadata; este e o gancho
   * para atualizar nodes pre-expandidos (planner-rN) que ganham sprint depois.
   */
  setNodeSprintMeta?: (
    definitionId: string,
    nodeId: string,
    patch: DynamicWorkflowNodeSprintPatch,
  ) => void;
  /**
   * Materializacao TRANSACIONAL (SPEC-010 redesign sec 5.1, FIX-F1b). Roda os 4
   * passos (createNodes -> updateDefinition -> setNodeSprintMeta -> persistSprints)
   * num UNICO `db.transaction()` (tudo-ou-nada). PREFERIDO sobre as 4 callbacks
   * soltas: quando presente, `materializeSprintPlan` o usa e os 4 passos viram
   * atomicos (uma falha parcial nao deixa o DB meio-gravado). Ausente (testes
   * antigos que so injetam as 4 soltas) => fallback para a sequencia nao-atomica
   * legada. O runner concreto liga via `materializeDynamicWorkflowSprintPlan` (db.ts).
   */
  materializeSprintPlan?: (input: MaterializeDynamicWorkflowSprintPlanInput) => void;
  // --- Journal ORDENADO de chamadas (SPEC-010 F2 sec 3.2/D-8, ADITIVO/OPCIONAL) -
  // Ausentes => o host nao journala (o resume cai no cache per-node de output real,
  // sem reuso por prefixo - correto, so menos eficiente). Producao liga as 3 reais
  // (db.ts via runner deps). Append-only por (runId, callIndex).
  /** APPEND-ONLY: grava UMA entrada do journal por (runId, callIndex). */
  appendJournalEntry?: (input: DynamicWorkflowJournalAppendInput) => void;
  /** Le o journal ORDENADO de um run (call_index crescente). */
  listJournalEntries?: (runId: string) => DynamicWorkflowJournalEntry[];
  /** Invalida o SUFIXO: remove entradas com call_index >= fromIndex (1o desvio). */
  truncateJournalFrom?: (runId: string, fromIndex: number) => void;
}

/** Subset do patch do run que o host-api aplica (status/fase/node/pendingDecision). */
export interface HostRunPatch {
  status?: DynamicWorkflowNodeStatusRunSubset;
  currentPhaseId?: string | null;
  currentNodeId?: string | null;
  /** Serializa em input_json.pendingDecision (lido pelo snapshot 13.3.2). */
  pendingDecisionJson?: string;
  error?: string | null;
}

/** Status de RUN que o host-api seta (subset; o runner cobre o resto). */
export type DynamicWorkflowNodeStatusRunSubset =
  | 'running'
  | 'blocked'
  | 'failed';

export interface HostApiDeps {
  crud: HostApiCrud;
  /** Adapter de execucao de node (default: runNodeAgent real). Testes injetam fake. */
  runNodeAgent?: typeof runNodeAgent;
  /** Deps do adapter (backends/resolver injetaveis). */
  adapterDeps?: WorkflowAdapterDeps;
  /** Runner de checks de gate (default: runGateChecks real). */
  runGateChecks?: typeof runGateChecks;
  /** Controle do gate bloqueante (resolvido pelo runner via IPC). */
  gateGate: GateGate;
  /** Emite eventos via emissor unico do dominio (events.ts). */
  emit: (input: { runId: string; type: string; nodeId?: string | null; phaseId?: string | null; payload?: unknown }) => void;
  /**
   * Broadcast de chunk de stream CRU (kind 'node'), SEM persistir como evento.
   * Usado pelo stream ao vivo do node (texto/tool do agente). O runner liga ao
   * `dynamic-workflow:stream`; ausente = sem stream ao vivo (testes omitem).
   */
  emitStreamChunk?: (chunk: DynamicWorkflowStreamChunk) => void;
  /** Gera ids de row de node_run/gate/artifact (default: hex). */
  generateId?: (prefix: string) => string;
  /** Relogio ISO (default Date). */
  now?: () => string;
}

// ---------------------------------------------------------------------------
// Contexto de execucao de UM run (estado mutavel durante o run()).
// ---------------------------------------------------------------------------

export interface HostApiRunContext {
  runId: string;
  manifest: DynamicWorkflowManifest;
  /** Workspace de WRITE dos nodes (worktree ou repo fresh) - cwd dos writers. */
  workspaceRoot: string;
  /**
   * F5b (SPEC 3.4 / D-3): resolve o cwd da worktree DEDICADA de uma sprint
   * paralela, amarrando os writers da sprint a ela. O RUNNER injeta este seam
   * apos preparar a worktree da sprint (`prepareSprintWorktree`) e a registra; o
   * host VALIDA o retorno (deve ser absoluto e existir) antes de usar como cwd.
   * Ausente OU retorno nulo => o host cai no `workspaceRoot` (modo sequencial /
   * sprint sem worktree). NUNCA deixa o `.js` ditar um cwd cru: o `.js` so passa
   * `sprintIndex`; o caminho real vem deste seam HOST-controlado.
   */
  resolveSprintCwd?: (sprintIndex: number) => string | null;
  /**
   * F5b (SPEC 3.4 / D-3): prepara EAGER as worktrees DEDICADAS das sprints que vao
   * paralelizar (batches com mais de 1 sprint), ANTES dos writers correrem. O host
   * chama isto dentro de `materializeSprintPlan` (apos computar `parallelGroups`)
   * e AGUARDA: assim, quando o writer da sprint chega e o host consulta
   * `resolveSprintCwd`, a worktree ja existe e o cwd e amarrado. O RUNNER prepara +
   * persiste via F5a (idempotente no resume). Ausente => sequencial (sem worktree
   * dedicada). Best-effort no runner: falha de prep degrada para `workspaceRoot`.
   */
  prepareSprintWorktrees?: (sprintIndexes: number[]) => Promise<void>;
  /**
   * Definition do run. SPEC-010 redesign sec 5.1: a materializacao precisa do
   * definitionId para gravar os nodes de DEV e atualizar o manifest expandido.
   * Opcional: testes do host-api sem materializacao podem omitir (so as
   * primitivas de plano dependem dele).
   */
  definitionId?: string;
  /** Raiz do projeto (containment do writeSetHint na materializacao, sec 5.1). */
  projectPath?: string;
  /**
   * Build-detection (F1-S2/F1-S3): `true` quando o `package.json` do projeto tem
   * script `build` (lido no context bundle, `bundle.hasBuildScript`). O `greenCheck`
   * so adiciona o check de `build` quando isto e `true` E o `.js` pede a rodada
   * final (`arg.final===true`) - Q1 da SPEC: build NAO roda toda rodada. O RUNNER
   * injeta do bundle persistido; ausente => sem build (so typecheck+test).
   */
  hasBuildScript?: boolean;
  /**
   * Config do plano de sprints (SPEC-010 redesign). `maxDevRounds` e o default do
   * `PlannedSprint.maxRounds` quando o Planner omite (sec 3.1); vem do manifest/
   * config do run (sec 6). Ausente = 3 (piso conservador).
   */
  sprintPlanConfig?: {
    maxDevRounds?: number;
    /** Limite de re-plan; usado so para diagnostico das primitivas de plano. */
    maxPlanRounds?: number;
  };
  /**
   * Estado DURAVEL da ultima materializacao do run (SPEC-010 redesign sec 5.1,
   * FIX-F1a). O Map `materialized` do host-api nasce VAZIO a cada `execute()`; no
   * RESUME o `.js` re-roda do topo, re-valida o MESMO plano e chama
   * `materializeSprintPlan` de novo - sem hidratar este estado, o `prior` seria
   * undefined e a materializacao re-rodaria (duplica nodes / escolhe o ramo de
   * hash-diferente errado). O RUNNER hidrata isto do DB
   * (`getDynamicWorkflowPriorMaterialization`) na construcao do ctx; o host-api
   * semeia o Map `materialized` + o `planVersionCounter`/`lastValidatedHash` para
   * que o re-validate produza a MESMA versao+hash e o no-op idempotente acerte
   * contra o estado persistido. Ausente = run nunca materializou (start fresco).
   */
  priorMaterialized?: DynamicWorkflowPriorMaterialization;
  /**
   * Catalogo de agentes ATIVOS (ids) para o `validateSprintPlan` checar
   * coderAgentId/validatorAgentIds e o `materializeSprintPlan` revalidar o grafo
   * (equivalente do validateWorkflowPackage, sec 5.1). Ausente = checagem de
   * existencia de agente PULADA (warning, nao reprova - igual ao validator).
   */
  catalogAgentIds?: string[];
  /** Nomes de schema presentes no pacote (para a revalidacao do grafo, sec 5.1). */
  schemaFileNames?: string[];
  /**
   * Resolve o `schemaRef` de um node (basename do arquivo em `schemas/`) para o
   * `WorkflowOutputSchema` que o validador de structured output consome (SPEC-010
   * sec 3/5.1, S08). O RUNNER injeta o leitor concreto (le o JSON Schema do pacote
   * e extrai `{ name, type, required }`). AUSENTE (testes do host-api isolado, ou
   * pacote sem schemas) => o node NAO passa pela validacao de structured output e
   * segue com texto cru, exatamente como antes (caminho legado). Retornar
   * `null`/`undefined` para um ref nao encontrado tem o mesmo efeito (sem trava).
   */
  resolveSchemaRef?: (schemaRef: string) => WorkflowOutputSchema | null | undefined;
  /**
   * Validador de schema injetavel para a validacao de structured output (S08).
   * Opcional: ausente usa o `minimalShapeValidator` (shape minimo: objeto + chaves
   * required). Schemas mais ricos (ex: PLAN_FINDINGS) podem injetar um validador
   * dedicado aqui.
   */
  schemaValidator?: SchemaValidator;
  /**
   * Constroi os nodes de DEV (manifest + create input) a partir do plano JA
   * normalizado/validado. O RUNNER injeta a fabrica concreta (mapeia PlannedSprint
   * -> coder/validator/gate nodes do template, com sprintId/roundIndex). Ausente
   * (testes do host-api isolado): a materializacao falha controlada (sem fabrica
   * nao ha como expandir; retorna erro estrutural). Retorna os nodes do manifest
   * (com `sprintId`/`roundIndex`) E o create-input por node, mais o mapa
   * sprint->nodeIds que o `.js` usa para orquestrar.
   */
  buildSprintNodes?: (
    plan: DynamicWorkflowSprintPlan,
    config: { maxDevRounds: number },
  ) => {
    manifestNodes: DynamicWorkflowManifestNode[];
    createInputs: DynamicWorkflowNodeCreateInput[];
    sprintNodeIds: Array<{ sprintId: string; nodeIds: string[] }>;
  };
  /**
   * Recalcula o wall timeout proporcional aos nodes materializados (sec 5.1:
   * senao o run estoura no meio do dev). O RUNNER injeta (o wall timer vive no
   * sandbox). Ausente = no-op (sem recalculo). Recebe o manifest EXPANDIDO.
   */
  recalcWallTimeout?: (expandedManifest: DynamicWorkflowManifest) => void;
  /** Run dir dos artefatos/checkpoints (`<project>/.lionclaw/workflows/<runId>/`). */
  runDir: string;
  /**
   * Le o checkpoint de UM node (arquivo `checkpoints/<nodeId>.json`) para o cache de
   * resume devolver o OUTPUT REAL (SPEC-010 F2 sec 3.2: cache devolve output real via
   * `workflow-checkpoints.ts:readNodeCheckpoint`, nao mais o marcador `{cached:true}`).
   * O RUNNER injeta o leitor real (le do `runDir`); AUSENTE (testes do host-api isolado
   * sem disco) => o cache nao reusa por journal (executa do zero, nunca incorreto). O
   * default real e `readNodeCheckpoint(ctx.runDir, nodeId)`; este seam permite o teste
   * injetar um leitor em memoria sem tocar disco.
   */
  readNodeCheckpoint?: (
    nodeId: string,
  ) => DynamicWorkflowNodeCheckpointFile | null;
  /**
   * Revisao corrente do WORKFLOW (manifest_hash da definition). Entra na chave do
   * journal (SPEC-010 F2 sec 3.2): editar o JS/topologia ao vivo muda a revisao -> o
   * prefixo do journal invalida a partir do 1o node afetado e re-roda o novo. Ausente
   * = sem revisao (o campo fica null na chave; nao invalida sozinho).
   */
  workflowRevision?: string;
  /** Paths protegidos do bundle (containment dos writers, 8.5). */
  protectedPaths?: string[];
  /**
   * Resolve os checks SIMBOLICOS do gate (do workflow.js) para a forma CONCRETA
   * que `runGateChecks` consome (S11/S06 plumbing, ver workflow-gate-resolver):
   * `command:'npm run typecheck'` -> `{command:'npm', args:['run','typecheck'], cwd}`;
   * `containment.protectedPaths:'context-bundle.protectedPaths'` -> protectedPaths
   * reais + touched-files do run; `schema.nodeIds:[...]` -> `value`/`requiredKeys`
   * dos outputs dos node_runs. O RUNNER (S11) monta a closure com acesso a
   * git/CRUD/workspace; o host chama ANTES de runGateChecks. AUSENTE (testes do
   * host-api isolado): os checks sao usados como vierem (ja concretos nos testes).
   * Idempotente sobre checks ja concretos.
   */
  resolveGateChecks?: (checks: GateCheckSpec[], gateId: string) => GateCheckSpec[];
  /** Teto global de budget do run (USD). 0 = sem teto. */
  budgetTotalUsd: number;
  /** Sinal de abort do run inteiro (pause/abort do runner). */
  abortSignal: AbortSignal;
  /**
   * Hook chamado quando um gate humano/orquestrador APROVA o gate FINAL (o que
   * tem `blocks` cobrindo a entrega): o runner faz merge/aceite + delivered +
   * openCloserSession (R4-F2). Recebe o gateId e a decisao; retorna quando o
   * fechamento terminou. Opcional (testes do host-api isolado nao precisam).
   */
  onFinalGateApproved?: (gateId: string, approvedBy: string) => Promise<void>;
  /**
   * Hook chamado pelo host APOS um node writer (`workspace-write`) concluir com
   * sucesso: o RUNNER faz o commit do host na worktree/repo (8.6.1, autor proprio),
   * valida touched-files contra o writeSet e devolve o `worktreeCommitSha` (que o
   * host amarra no checkpoint do node, 8.6.1). Devolve null em read-only ou quando
   * nada mudou. AC-5 (write fora do writeSet falha o node): se o commit detectar
   * arquivo fora do writeSet, o hook LANCA - o host transforma a attempt em failed
   * e devolve null ao script (falha recuperavel do node). Opcional.
   */
  onWriterNodeCompleted?: (input: {
    nodeId: string;
    attempt: number;
    access: DynamicWorkflowNodeAccess;
    writeSet: string[];
  }) => Promise<string | null>;
  /**
   * Hook chamado pelo host APOS persistir o `failure_class` de uma attempt que
   * falhou (S08) e ANTES de devolver o resultado ao script. O RUNNER (S17) roteia
   * para `handleProviderFailure`: classifica fino por runtime (10.4), decide
   * auto-retry com backoff ou bloqueia o run com `pendingDecision: 'provider'`
   * (AC-22: limite de provedor NUNCA mata o run). Cobre o caminho RECUPERAVEL
   * (node `failed` -> `return null`); o ramo FATAL/estrutural NAO chama (vira
   * `WorkflowHostFatalError` e bloqueia o run por outro caminho).
   *
   * NAO altera a semantica de retorno do `agent()` ao script: a chamada continua
   * devolvendo `null` no recuperavel; o hook so registra a decisao de retry/bloqueio
   * como efeito colateral (o loop fix-rN do script segue vendo `null`). Opcional
   * (testes do host-api isolado nao precisam). O payload carrega o sinal cru de
   * falha (runtime + error + timedOut/httpStatus/schemaExhausted) para o runner
   * remontar o `FailureClassificationInput` (10.4), mais a `failureClass` que o
   * adapter ja decidiu e o numero da attempt.
   */
  onNodeFailed?: (input: {
    nodeId: string;
    attempt: number;
    /** failure_class ja persistida pelo adapter (S08); null quando o adapter nao classificou. */
    failureClass: DynamicWorkflowNodeRunFailureClass | null;
    /** Runtime que executou a attempt (despacho do classificador fino por runtime, 10.4). */
    runtime: string;
    /** Erro cru do executor/bridge (Error/string/objeto) para a heuristica de mensagem. */
    error: unknown;
    /** Mensagem do erro (quando o adapter so expoe texto). */
    errorMessage?: string | null;
    /** Discriminador: ramo recuperavel (true) vs violacao de writeSet (false, AC-5). */
    recoverable: boolean;
  }) => void;
}

/** failure_class de uma attempt (espelha o subset do node_run; reexposto para o hook). */
export type DynamicWorkflowNodeRunFailureClass = NonNullable<DynamicWorkflowNodeRunPatch['failureClass']>;

// ---------------------------------------------------------------------------
// A host API plugavel no sandbox (um handler por primitiva).
// ---------------------------------------------------------------------------

/**
 * Map de handlers no formato que `runWorkflowSandbox` espera (arg cru -> valor).
 *
 * NOTA (DEFECT-1): com o filho REAL, `parallel`/`pipeline` rodam LOCALMENTE no
 * processo filho (control-flow; ver workflow-sandbox-child) e NUNCA cruzam o
 * canal como `call` - o protocolo so roteia `PROXIED_PRIMITIVES`. Logo, estes
 * dois handlers sao CAMINHO MORTO para o child real; permanecem expostos apenas
 * para uso DIRETO in-process (testes do host-api chamam `api.parallel({thunks})`
 * com funcoes JS reais, sem a casca de processo). `budget` e objeto via ctx.
 */
export interface WorkflowHostApi {
  phase: (arg: unknown) => Promise<unknown>;
  agent: (arg: unknown) => Promise<unknown>;
  /** Caminho MORTO para o child real (roda local no filho); so testes in-process. */
  parallel: (arg: unknown) => Promise<unknown>;
  /** Caminho MORTO para o child real (roda local no filho); so testes in-process. */
  pipeline: (arg: unknown) => Promise<unknown>;
  gate: (arg: unknown) => Promise<unknown>;
  artifact: (arg: unknown) => Promise<unknown>;
  checkpoint: (arg: unknown) => Promise<unknown>;
  log: (arg: unknown) => Promise<unknown>;
  budget: (arg: unknown) => Promise<unknown>;
  /** SPEC-010 redesign sec 5.1: check deterministico + normalizacao do plano. NUNCA throw. */
  validateSprintPlan: (arg: unknown) => Promise<unknown>;
  /** SPEC-010 redesign sec 5.1: materializa os nodes de DEV (transacional + idempotente). */
  materializeSprintPlan: (arg: unknown) => Promise<unknown>;
  /**
   * F1-S3: green-check objetivo por rodada. Roda a verificacao do projeto no HOST
   * (reusa a EXECUCAO de runGateChecks) e devolve os checks vermelhos como findings,
   * SEM dar throw (ao contrario de gate(auto)). Auditavel + idempotente no resume.
   */
  greenCheck: (arg: unknown) => Promise<unknown>;
}

function defaultNow(): string {
  return new Date().toISOString();
}

function defaultGenerateId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

// ---------------------------------------------------------------------------
// Semaforo global de agentes (SPEC 7.3 secao 9: teto do host).
// ---------------------------------------------------------------------------

/** Semaforo async FIFO: gate de quantos `agent()` correm ao mesmo tempo. */
export interface AgentSemaphore {
  /** Roda `fn` respeitando o teto; libera o slot ao terminar (sucesso OU erro). */
  run<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * Teto cross-surface da Fase A (SPEC 4.6 A5.2 / secao 6). O cap global de
 * app-servers oficiais e MAX_LIVE_OFFICIAL_APP_SERVERS=6, compartilhado por
 * chat/harness/pipeline/agent-scoped e CADA no do workflow. Clampar o
 * paralelismo do dynamic-workflow a este teto conservador deixa folga real
 * abaixo de 6 para as outras surfaces, sem tocar o lifecycle-registry nem o
 * cap global. NAO mexer no cap global aqui.
 */
export const CODEX_NODE_CONCURRENCY_CEILING = 3;

/**
 * `maxConcurrentAgents` efetivo do run: valor BASE do manifest clampado ao teto
 * cross-surface (SPEC 4.6 A5.2). Ponto unico de clamp usado nos tres call-sites
 * (semaforo de agent(), globalCap de parallel() e de pipeline()). Cada call-site
 * preserva seu proprio fallback. Exportado (aditivo) para o unit test do clamp.
 */
export function effectiveMaxConcurrentAgents(ctx: HostApiRunContext): number {
  return Math.min(
    ctx.manifest.parallelism.maxConcurrentAgents,
    CODEX_NODE_CONCURRENCY_CEILING,
  );
}

/**
 * Cria o semaforo global de agentes para um run. `max` vem de
 * `manifest.parallelism.maxConcurrentAgents` (SPEC 7.3, "teto por chamada
 * parallel()" / secao 9 "teto do host"). Como `parallel()`/`pipeline()` rodam
 * LOCAL no processo filho (DEFECT-1) e o filho nao conhece o manifest, este
 * semaforo no PAI e o que de fato limita o numero de agentes vivos: cada
 * `agent()` chega como `call` e e serializado por aqui, independente de o script
 * ter passado `maxConcurrency`.
 *
 * `max <= 0` e tratado como 1 (serializacao total; nunca "sem teto" - 0 viraria
 * ilimitado, o oposto do desejado). Libera o slot em sucesso E em erro (finally),
 * e despacha o proximo da fila em ordem (FIFO, mantem determinismo do coordinator).
 */
export function createAgentSemaphore(max: number): AgentSemaphore {
  const limit = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 1;
  let active = 0;
  const queue: Array<() => void> = [];

  function release(): void {
    active -= 1;
    const next = queue.shift();
    if (next) next();
  }

  function acquire(): Promise<void> {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      queue.push(() => {
        active += 1;
        resolve();
      });
    });
  }

  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

/** Hash estavel de um input de node (10.1: input hash da unidade de resume). */
export function computeNodeInputHash(input: {
  agentId: string;
  prompt: string;
  access?: string;
  schemaRef?: string;
  writeSet?: string[];
}): string {
  const canonical = {
    agentId: input.agentId,
    prompt: input.prompt,
    access: input.access ?? 'read-only',
    schemaRef: input.schemaRef ?? null,
    writeSet: [...(input.writeSet ?? [])].sort(),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Inc2/question-pending: nome do MCP server de pergunta ao humano. O nome de tool
 * que o SDK expoe segue `mcp__<server>__<tool>` (aqui
 * `mcp__lionclaw-user-question__ask_user_question`). Casamos pelo SUBSTRING do
 * server para sermos robustos a variacao do namespacing entre runtimes.
 */
const USER_QUESTION_MCP_SERVER = 'lionclaw-user-question';

/** True quando a tool e a de pergunta ao humano (server lionclaw-user-question). */
export function isUserQuestionTool(toolName: string | undefined): boolean {
  return typeof toolName === 'string' && toolName.includes(USER_QUESTION_MCP_SERVER);
}

// ---------------------------------------------------------------------------
// Construcao da host API para um run.
// ---------------------------------------------------------------------------

/**
 * Constroi a host API (os 9 handlers) para um run. O retorno e plugado em
 * `runWorkflowSandbox({ handlers })` pelo runner. Cada handler valida o node
 * contra o MANIFEST (nunca confia no que o script mandou), aplica policy/preflight
 * via adapter, persiste node_run/eventos/custo e respeita o contrato de falha.
 */
export function createWorkflowHostApi(
  ctx: HostApiRunContext,
  deps: HostApiDeps,
): WorkflowHostApi {
  const now = deps.now ?? defaultNow;
  const generateId = deps.generateId ?? defaultGenerateId;
  const adapterRun = deps.runNodeAgent ?? runNodeAgent;
  const gateChecks = deps.runGateChecks ?? runGateChecks;

  // Indices do manifest para validacao O(1) (nunca derivado do AST, 22.3).
  const nodeById = new Map<string, DynamicWorkflowManifestNode>();
  for (const n of ctx.manifest.nodes) nodeById.set(n.id, n);
  const gateById = new Map<string, DynamicWorkflowManifestGate>();
  for (const g of ctx.manifest.gates) gateById.set(g.id, g);
  const phaseIds = new Set(ctx.manifest.phases.map((p) => p.id));

  // attempt corrente por nodeId (a primeira e 1; resume pode comecar maior).
  const attemptByNode = new Map<string, number>();
  // ids de node ja vistos NESTA execucao (detecta id duplicado em runtime).
  const seenNodeIds = new Set<string>();
  // fase corrente (para nodeRun.phaseId quando o node nao declara - usa a do manifest).
  let currentPhaseId: string | null = null;

  // --- Estado do plano de sprints (SPEC-010 redesign sec 3.1/5.1) ----------
  // planVersion 1-based, incrementa a cada validacao de um plano de CONTEUDO
  // diferente (host-computed). Materializacao guarda a versao+hash ja efetivada
  // para idempotencia no resume (mesma versao+hash = no-op; hash diferente na
  // mesma versao = inconsistencia FATAL, sec 5.1).
  let planVersionCounter = 0;
  let lastValidatedHash: string | null = null;
  const materialized = new Map<
    number,
    { planHash: string; sprintNodeIds: Array<{ sprintId: string; nodeIds: string[] }> }
  >();

  // FIX-F1a (BLOCKER): hidrata o estado da idempotencia a partir do DURAVEL no
  // RESUME. Sem isto o Map acima nasce vazio e o resume re-materializa (duplica
  // nodes). O runner injeta `priorMaterialized` (plan_version/plan_hash +
  // sprintNodeIds reconstruidos de dynamic_workflow_sprints/_nodes). Semeamos:
  //  - o Map `materialized` com a entrada ja efetivada (no-op idempotente acerta);
  //  - `planVersionCounter`/`lastValidatedHash` com a versao+hash persistidos, para
  //    que o re-validate do MESMO plano (mesmo hash) NAO incremente a versao e
  //    reuse a versao corrente - mantendo a relacao planVersion<->planHash estavel
  //    contra o estado gravado (senao o validate daria planVersion=1 e o
  //    materialize nao encontraria o `prior` pela versao certa).
  if (ctx.priorMaterialized) {
    materialized.set(ctx.priorMaterialized.planVersion, {
      planHash: ctx.priorMaterialized.planHash,
      sprintNodeIds: ctx.priorMaterialized.sprintNodeIds,
    });
    planVersionCounter = ctx.priorMaterialized.planVersion;
    lastValidatedHash = ctx.priorMaterialized.planHash;
  }

  // --- Journal ORDENADO de chamadas (SPEC-010 F2 sec 3.2/D-8) ----------------
  // Substitui o cache per-node (que devolvia o marcador {cached:true}) por um
  // journal ORDENADO por chamada de primitiva. O cursor `journalCursor` numera
  // cada chamada que chega ao host (agent/gate/artifact/checkpoint/materialize) na
  // ORDEM em que o `.js` as emite. No resume, o `.js` re-roda do topo e re-emite as
  // chamadas; enquanto a chave de cada uma bater com a entrada journalada na MESMA
  // posicao (prefixo intacto), reusamos o efeito (output real / side-effect ja
  // aplicado); no 1o desvio (`journalPrefixIntact=false`) invalidamos o sufixo
  // (truncate >= aquela posicao) e dali pra frente TUDO e execucao nova + append.
  //
  // parallel()/pipeline() rodam LOCAL no filho (DEFECT-1): as chamadas que chegam
  // ao host ja vem SERIALIZADAS pelo canal, entao o cursor reflete a ordem real de
  // chegada (deterministica o suficiente para o resume re-emitir na mesma ordem).
  let journalCursor = 0;
  let journalPrefixIntact = true;
  const journalEntries: DynamicWorkflowJournalEntry[] = (() => {
    try {
      return deps.crud.listJournalEntries?.(ctx.runId) ?? [];
    } catch (err) {
      logger.warn({ err, runId: ctx.runId }, 'falha ao ler journal (resume degrada para sem-reuso)');
      return [];
    }
  })();

  /** planHash corrente do run (denormalizado nas linhas de sprint do prior). */
  function currentPlanHash(): string | null {
    return ctx.priorMaterialized?.planHash ?? lastValidatedHash ?? null;
  }

  interface JournalClaim {
    callIndex: number;
    /** 'reuse' = prefixo intacto e a entrada bate; 'fresh' = executa+append. */
    decision: 'reuse' | 'fresh';
    /** Entrada journalada na posicao (so em 'reuse'). */
    entry?: DynamicWorkflowJournalEntry;
  }

  /**
   * Reivindica o proximo `callIndex` para uma chamada de primitiva e decide reuso
   * pelo journal (SPEC-010 F2 sec 3.2). Enquanto o prefixo esta intacto, consulta a
   * entrada na posicao: bate -> 'reuse'; nao bate -> DIVERGENCIA (invalida o sufixo
   * via truncate, marca o prefixo quebrado, devolve 'fresh'). Depois do 1o desvio,
   * todas as chamadas sao 'fresh' (sem consultar). Append-only: o truncate descarta
   * o sufixo obsoleto, nunca muta a linha concluida.
   */
  function claimJournalCall(
    key: Omit<DynamicWorkflowJournalCallKey, 'model' | 'runtime'> & {
      model?: string | null;
      runtime?: string | null;
    },
  ): JournalClaim {
    const callIndex = ++journalCursor;
    if (!journalPrefixIntact) return { callIndex, decision: 'fresh' };
    const incoming: DynamicWorkflowJournalCallKey = {
      callPath: key.callPath,
      primitive: key.primitive,
      nodeId: key.nodeId,
      argHash: key.argHash,
      schemaRef: key.schemaRef,
      policyHash: key.policyHash,
      agentId: key.agentId,
      model: key.model ?? null,
      runtime: key.runtime ?? null,
      planHash: key.planHash,
      workflowRevision: key.workflowRevision,
    };
    const lookup = lookupJournalReplay(journalEntries, callIndex, incoming);
    if (lookup.kind === 'reuse' && lookup.entry) {
      return { callIndex, decision: 'reuse', entry: lookup.entry };
    }
    // 1o desvio (diverge) OU passou do fim do journal (fresh): o prefixo deixou de
    // estar intacto. Se HAVIA sufixo journalado a partir daqui (diverge ou journal
    // antigo mais longo), descarta-o (append-only: nunca muta o concluido).
    journalPrefixIntact = false;
    if (lookup.kind === 'diverge') {
      try {
        deps.crud.truncateJournalFrom?.(ctx.runId, callIndex);
      } catch (err) {
        logger.warn({ err, runId: ctx.runId, callIndex }, 'falha ao truncar sufixo do journal');
      }
    }
    return { callIndex, decision: 'fresh' };
  }

  /** Append APPEND-ONLY de uma entrada do journal (best-effort; nao derruba o run). */
  function recordJournalCall(
    callIndex: number,
    key: DynamicWorkflowJournalCallKey,
    extra: { outputRef?: string | null; sideEffectKey?: string | null },
  ): void {
    if (!deps.crud.appendJournalEntry) return;
    try {
      deps.crud.appendJournalEntry({
        runId: ctx.runId,
        callIndex,
        ...key,
        outputRef: extra.outputRef ?? null,
        sideEffectKey: extra.sideEffectKey ?? null,
      });
    } catch (err) {
      logger.warn({ err, runId: ctx.runId, callIndex }, 'falha ao gravar entrada do journal (ignorado)');
    }
  }

  /**
   * Le o OUTPUT REAL de um node reusado a partir do checkpoint (SPEC-010 F2 sec 3.2:
   * cache devolve output real via readNodeCheckpoint, nao o marcador {cached:true}).
   * Usa o leitor injetado quando presente; senao o real (le do runDir). null quando
   * nao ha checkpoint legivel (o caller executa o node como fresh).
   */
  function readRealNodeOutput(nodeId: string): unknown | undefined {
    const reader =
      ctx.readNodeCheckpoint ?? ((id: string) => readNodeCheckpoint(ctx.runDir, id));
    const file = reader(nodeId);
    if (!file) return undefined;
    return file.state;
  }

  /** Hash canonico de um arg de primitiva de efeito lateral (gate/artifact/materialize). */
  function argHashOf(value: unknown): string {
    let serialized: string;
    try {
      serialized = JSON.stringify(value ?? null);
    } catch {
      serialized = 'null';
    }
    return createHash('sha256').update(serialized).digest('hex');
  }

  /**
   * Monta a chave de journal de uma primitiva de EFEITO LATERAL (nao-agent). O
   * `policyHash`/`agentId`/`model`/`runtime` ficam null (nao ha agente); a chave e
   * `callPath` + `primitive` + `nodeId` + `argHash` + `schemaRef` + plano/revisao.
   */
  function sideEffectJournalKey(
    primitive: DynamicWorkflowJournalPrimitive,
    nodeId: string | null,
    arg: unknown,
  ): DynamicWorkflowJournalCallKey {
    return {
      callPath: `${nodeId ?? primitive}:${primitive}`,
      primitive,
      nodeId,
      argHash: argHashOf(arg),
      schemaRef: null,
      policyHash: null,
      agentId: null,
      model: null,
      runtime: null,
      planHash: currentPlanHash(),
      workflowRevision: ctx.workflowRevision ?? null,
    };
  }

  // Teto GLOBAL de agentes vivos (SPEC 7.3 secao 9, "teto do host"). Como
  // parallel()/pipeline() rodam LOCAL no processo filho (DEFECT-1) e o filho nao
  // conhece o manifest, o teto e enforced AQUI no pai, no caminho que o filho de
  // fato exercita: cada `agent()` chega como `call` e passa por este semaforo.
  // Um script que omita `maxConcurrency` e dependa do teto do host fica limitado;
  // <=0 (ou 1) serializa por completo. Gate/artifact/checkpoint/log nao contam.
  const agentSemaphore = createAgentSemaphore(effectiveMaxConcurrentAgents(ctx));

  // --- Helpers internos --------------------------------------------------

  function assertNotAborted(): void {
    if (ctx.abortSignal.aborted) {
      throw new WorkflowHostFatalError('run-aborted', 'run abortado/pausado durante a execucao');
    }
  }

  function budgetView() {
    return computeBudgetView(ctx.budgetTotalUsd, deps.crud.runSpentUsd(ctx.runId));
  }

  /**
   * Dispara o hook `onNodeFailed` (S17) de forma DEFENSIVA: uma falha no hook do
   * runner (que faz classificacao/retry/bloqueio) NUNCA pode derrubar a host API
   * nem mudar o retorno do `agent()` ao script. Sem hook injetado (testes
   * isolados), no-op. Best-effort.
   */
  function notifyNodeFailed(input: {
    nodeId: string;
    attempt: number;
    failureClass: DynamicWorkflowNodeRunFailureClass | null;
    runtime: string;
    error: unknown;
    errorMessage?: string | null;
    recoverable: boolean;
  }): void {
    if (!ctx.onNodeFailed) return;
    try {
      ctx.onNodeFailed(input);
    } catch (err) {
      logger.warn({ err, nodeId: input.nodeId }, 'onNodeFailed hook lancou (ignorado)');
    }
  }

  // SPEC-010 redesign sec 7: budget e METRICA, nunca bloqueio. Nao ha trava de
  // budget no caminho de agent()/gate(): o run NUNCA entra em `blocked` por custo.
  // O `budget` exposto ao script (total/spent/remaining via budgetView) segue como
  // leitura informativa; o teto sempre nasce 0 (sem teto) e nada estoura o run.

  // --- phase -------------------------------------------------------------

  async function phase(arg: unknown): Promise<unknown> {
    const name = typeof arg === 'string' ? arg : (arg as { name?: string })?.name;
    if (typeof name !== 'string' || !phaseIds.has(name)) {
      throw new WorkflowHostFatalError(
        'phase-not-in-meta',
        `phase('${String(name)}') nao declarada em meta.phases`,
      );
    }
    currentPhaseId = name;
    deps.emit({ runId: ctx.runId, type: 'phase-changed', phaseId: name, payload: { phase: name } });
    deps.crud.patchRun(ctx.runId, { currentPhaseId: name });
    return undefined;
  }

  // --- agent -------------------------------------------------------------

  /**
   * Executa UMA chamada `agent(node)` (7.3). Valida o node contra o manifest,
   * monta os grants, persiste a attempt (running -> completed/failed) com
   * policy_hash/snapshot (AC-16), normaliza custo (via adapter) e respeita o
   * contrato de falha. Retorna o output PARSEADO (objeto) ou `null` (recuperavel).
   */
  async function runAgentNode(arg: AgentPrimitiveArg): Promise<unknown> {
    assertNotAborted();

    if (!arg || typeof arg.id !== 'string' || arg.id.length === 0) {
      throw new WorkflowHostFatalError('node-not-in-manifest', 'agent() sem id valido');
    }
    const manifestNode = nodeById.get(arg.id);
    if (!manifestNode) {
      // node fora do manifest = erro ESTRUTURAL (7.3/7.5: id em runtime fora do
      // conjunto pre-expandido nao e "node novo").
      throw new WorkflowHostFatalError(
        'node-not-in-manifest',
        `node '${arg.id}' nao existe no manifest (id em runtime fora do conjunto pre-expandido)`,
      );
    }
    if (seenNodeIds.has(arg.id)) {
      throw new WorkflowHostFatalError(
        'duplicate-node-id',
        `node id '${arg.id}' usado mais de uma vez na execucao`,
      );
    }
    seenNodeIds.add(arg.id);

    const phaseId = manifestNode.phaseId || currentPhaseId || 'unknown';
    // SEGURANCA (8.3 / DEFECT-6 ITEM 2): o `arg` vem do `workflow.js`, codigo
    // NAO-CONFIAVEL no vm. O manifest e o TETO (clamp), nunca um default: o script
    // so pode ESTREITAR o que o manifest concedeu, nunca ampliar. `access` jamais
    // sobe read-only(manifest) -> workspace-write(arg); listas so intersectam; flags
    // so caem (AND); resource ceilings (timeout/cost) so encolhem (min). "O node nao
    // escolhe" (L740): o teto e do manifest pre-expandido, nao do que o script pediu.
    const access: DynamicWorkflowNodeAccess = clampAccess(arg.access, manifestNode.access);
    // agentId NAO e grant de permissao (e identidade de quem executa); mantem o do
    // manifest como fonte da verdade e so usa o do arg quando o manifest nao traz.
    const agentId = manifestNode.agentId ?? arg.agentId ?? '';
    const writeSet = clampList(arg.writeSet, manifestNode.writeSet);

    // F1 HOTFIX (SPEC-010 sec 3.1 / D-7): schema CANONICO = SO o do manifestNode.
    // O `arg.schema` vindo do `workflow.js` (codigo NAO-confiavel no vm) e
    // IGNORADO por completo - o script nunca manda schema efetivo. Isso mata o
    // hang do coder DE VERDADE: writer (workspace-write) nao tem schemaRef no
    // manifest (a fabrica/template nao o declaram), entao roda livre; a regra de
    // policy do validator (writer-schema-forbidden) trava qualquer reintroducao
    // via edicao do manifest. inputHash/cache/checkpoint usam o ref canonico.
    const canonicalSchemaRef = manifestNode.schemaRef ?? null;

    const inputHash = computeNodeInputHash({
      agentId,
      prompt: arg.prompt,
      access,
      schemaRef: canonicalSchemaRef ?? undefined,
      writeSet,
    });
    // Clamp INCONDICIONAL dos grants contra o manifest (teto). Cada lista do arg
    // so pode INTERSECTAR a do manifest (nunca introduzir item novo); cada flag so
    // pode cair (manifest && arg); cada teto de recurso so pode encolher (min). Se o
    // manifest nao concedeu um grant (campo ausente = deny-by-default), o arg nao o
    // ressuscita. O `access` ja foi clampado acima. Construido ANTES do journal para
    // a chave incluir o policy_hash dos grants (SPEC-010 F2 sec 3.2): mudanca de
    // grants invalida o node no resume (consistente com cache-invalidated:policy).
    const grants: NodePolicyGrants = {
      nodeId: arg.id,
      agentId,
      access,
      allowedTools: clampList(arg.allowedTools, manifestNode.allowedTools),
      allowedMcpServers: clampList(arg.allowedMcpServers, manifestNode.allowedMcpServers),
      allowedMcpTools: clampList(arg.allowedMcpTools, manifestNode.allowedMcpTools),
      allowedCommands: clampList(arg.allowedCommands, manifestNode.allowedCommands),
      allowBash: clampFlag(arg.allowBash, manifestNode.allowBash),
      allowNetwork: clampFlag(arg.allowNetwork, manifestNode.allowNetwork),
      timeoutMs: clampCeiling(arg.timeoutMs, manifestNode.timeoutMs),
      costCeilingUsd: clampCeiling(arg.costCeilingUsd, manifestNode.costCeilingUsd),
    };
    const policyHash = computeNodeGrantsHash(grants);

    // RESUME por JOURNAL ORDENADO (SPEC-010 F2 sec 3.2/D-8): reivindica a posicao
    // desta chamada no journal. Enquanto o prefixo bate, REUSA o OUTPUT REAL do node
    // (lido do checkpoint via readNodeCheckpoint), nao o marcador {cached:true}. No
    // 1o desvio (prompt/grants/schema/agent/model/runtime/planHash/workflowRevision
    // mudaram) o sufixo e invalidado e este node re-executa. model/runtime so
    // existem POS-exec; o claim os deixa null aqui (a entrada journalada os carrega
    // e detecta drift via journalKeyMatches quando o runner injeta o resolvido).
    const journalKey: DynamicWorkflowJournalCallKey = {
      callPath: `${arg.id}:agent`,
      primitive: 'agent',
      nodeId: arg.id,
      argHash: inputHash,
      schemaRef: canonicalSchemaRef,
      policyHash,
      agentId,
      model: null,
      runtime: null,
      planHash: currentPlanHash(),
      workflowRevision: ctx.workflowRevision ?? null,
    };
    const claim = claimJournalCall(journalKey);
    if (claim.decision === 'reuse') {
      // Prefixo intacto: devolve o OUTPUT REAL do checkpoint (nao re-roda o agente,
      // nao re-aplica efeito lateral). Se o checkpoint sumiu (raro), cai para fresh.
      const realOutput = readRealNodeOutput(arg.id);
      if (realOutput !== undefined) {
        deps.emit({
          runId: ctx.runId,
          type: 'node-cache-hit',
          nodeId: arg.id,
          phaseId,
          payload: { inputHash, callIndex: claim.callIndex, replay: 'journal' },
        });
        return realOutput;
      }
      // Sem checkpoint legivel: o prefixo nao tem output reusavel. Trata como desvio
      // (invalida o sufixo a partir daqui) e re-executa o node.
      journalPrefixIntact = false;
      try {
        deps.crud.truncateJournalFrom?.(ctx.runId, claim.callIndex);
      } catch {
        // best-effort: re-executa de qualquer forma.
      }
    }

    const attempt = nextAttempt(arg.id);
    // F5b (SPEC 3.4 / D-3): cwd amarrado POR SPRINT quando o node declara
    // `sprintIndex` E o host expoe o seam de resolucao (writer paralelo na worktree
    // dedicada da sprint). O seam e HOST-controlado e validado (absoluto); retorno
    // nulo/relativo cai no `workspaceRoot` (sequencial / sprint sem worktree). O
    // `.js` so passa o indice, nunca o caminho cru.
    let sprintCwd: string | null = null;
    if (typeof arg.sprintIndex === 'number' && ctx.resolveSprintCwd) {
      const resolved = ctx.resolveSprintCwd(arg.sprintIndex);
      if (resolved && isAbsolute(resolved)) {
        sprintCwd = resolved;
      }
    }
    const writerCwd = sprintCwd ?? ctx.workspaceRoot;
    const workspace: PolicyWorkspace = {
      runId: ctx.runId,
      workspaceRoot: writerCwd,
      cwd: writerCwd,
    };
    const grantsUserQuestion =
      (grants.allowedMcpServers ?? []).includes('lionclaw-user-question');

    const nodeRowId = generateId('dwfnr');
    // Persiste a attempt em 'running' ANTES de chamar o agente (auditoria/UI).
    deps.crud.upsertNodeRun({
      id: nodeRowId,
      runId: ctx.runId,
      nodeId: arg.id,
      phaseId,
      type: 'agent',
      agentId,
      status: 'running',
      attempt,
      inputHash,
      inputJson: JSON.stringify({ prompt: arg.prompt, schema: canonicalSchemaRef }),
      startedAt: now(),
    });
    deps.crud.patchRun(ctx.runId, { status: 'running', currentNodeId: arg.id });
    const nodeStartedAt = now();
    deps.emit({
      runId: ctx.runId,
      type: 'node-started',
      nodeId: arg.id,
      phaseId,
      // timeoutMs: o runner deriva o limite do watchdog de stall (13.8) do deadline
      // do PROPRIO node (net de seguranca acima do timeout, nunca antes). Sem ele o
      // watchdog caia num teto fixo de 3min e auto-pausava nodes legitimos longos.
      // SM-14: startedAt no payload -> o renderer deriva o node_run com startedAt e
      // o rail mostra o RELOGINHO andando (Date.now() - startedAt) enquanto roda.
      payload: { attempt, agentId, access, timeoutMs: grants.timeoutMs, startedAt: nodeStartedAt },
    });

    // FORCED structured output (SPEC-010 sec 3/5.1/3.1, S08): se o node declara
    // schemaRef CANONICO (do manifest, NUNCA o arg.schema do script) E o runner
    // injetou o resolver do pacote, resolvemos o schema e o passamos ao adapter,
    // que valida a saida (forced-tool cloud/claude-compat; parse-repair
    // codex/local), repromptando bounded no mismatch. Sem schemaRef canonico ou
    // sem resolver => undefined: o node segue com texto cru (caminho do writer,
    // F1 HOTFIX: writer roda livre sem schema = mata o hang do coder).
    const outputSchema =
      canonicalSchemaRef && ctx.resolveSchemaRef
        ? ctx.resolveSchemaRef(canonicalSchemaRef) ?? undefined
        : undefined;

    const adapterInput: RunNodeAgentInput = {
      runId: ctx.runId,
      agentId,
      grants,
      workspace,
      prompt: arg.prompt,
      writeSet,
      protectedPaths: ctx.protectedPaths,
      abortSignal: ctx.abortSignal,
      grantsUserQuestion,
      role: 'node',
      ...(outputSchema ? { outputSchema } : {}),
      ...(outputSchema && ctx.schemaValidator
        ? { schemaValidator: ctx.schemaValidator }
        : {}),
      // Stream ao vivo do node (kind 'node'): embrulha o partial do executor com
      // runId/nodeId/attempt e faz broadcast direto (NAO persiste como evento).
      // Inc2/question-pending: quando o node concede lionclaw-user-question, o
      // INICIO (`tool_call_start`) da tool de pergunta -> evento `question-pending`
      // (ANTES de o agente bloquear esperando o humano); o FIM (`tool_call`) ->
      // `question-resolved`. O `tool_call_start` NAO vira chunk de node (o stream
      // do renderer so conhece text/tool_call/done); so alimenta a deteccao.
      onStreamChunk: deps.emitStreamChunk
        ? (partial) => {
            if (grantsUserQuestion && isUserQuestionTool(partial.toolName)) {
              if (partial.type === 'tool_call_start') {
                deps.emit({
                  runId: ctx.runId,
                  type: 'question-pending',
                  nodeId: arg.id,
                  phaseId,
                  payload: { nodeId: arg.id, prompt: arg.prompt },
                });
              } else if (partial.type === 'tool_call') {
                deps.emit({
                  runId: ctx.runId,
                  type: 'question-resolved',
                  nodeId: arg.id,
                  phaseId,
                  payload: { nodeId: arg.id },
                });
              }
            }
            // `tool_call_start` e so sinal interno (deteccao da pergunta); nao vira
            // chunk de node para o renderer.
            if (partial.type === 'tool_call_start') return;
            deps.emitStreamChunk?.({
              kind: 'node',
              runId: ctx.runId,
              nodeId: arg.id,
              attempt,
              type: partial.type,
              content: partial.content,
              toolName: partial.toolName,
            });
          }
        : undefined,
    };

    let result: NodeRunResult;
    // Erro CRU do adapter quando ele lanca (contrato dele e nao lancar): preservado
    // para o hook onNodeFailed alimentar o classificador fino por runtime (10.4),
    // que prefere o Error original a so a mensagem. null no caminho feliz.
    let adapterError: unknown = null;
    try {
      result = await adapterRun(adapterInput, deps.adapterDeps ?? {});
    } catch (err) {
      adapterError = err;
      // O adapter NAO deveria lancar (contrato dele); se lancar, e erro
      // estrutural do host (bug). Trata como recuperavel para nao matar o run.
      logger.error({ err, nodeId: arg.id }, 'adapter lancou (inesperado); marcando node failed');
      result = {
        ok: false,
        output: '',
        runtime: 'cloud',
        family: 'claude-compatible',
        failureClass: 'logic',
        errorMessage: err instanceof Error ? err.message : String(err),
        policy: {
          runId: ctx.runId,
          nodeId: arg.id,
          workspaceRoot: ctx.workspaceRoot,
          cwd: ctx.workspaceRoot,
          access,
          allowedTools: [],
          deniedTools: [],
          allowedMcpServers: [],
          allowedMcpTools: [],
          allowedCommands: [],
          effectiveTools: [],
          effectiveMcpServers: [],
          policyHash: '',
          allowBash: false,
          allowNetwork: false,
          timeoutMs: 0,
          idleTimeoutMs: 0,
          costCeilingUsd: 0,
        },
        mechanism: 'none',
        durationMs: 0,
      };
    }

    // Commit do host por node writer (8.6.1) + validacao touched-files vs
    // writeSet (AC-5). Roda ANTES de marcar 'completed': se o writer tocou fora
    // do writeSet, o hook LANCA e a attempt vira falha recuperavel (node failed,
    // retorna null). So roda quando o node teve sucesso E e writer.
    let worktreeCommitSha: string | null = null;
    if (result.ok && access === 'workspace-write' && ctx.onWriterNodeCompleted) {
      try {
        worktreeCommitSha = await ctx.onWriterNodeCompleted({
          nodeId: arg.id,
          attempt,
          access,
          writeSet,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        deps.crud.updateNodeRun(nodeRowId, {
          status: 'failed',
          policyHash: result.policy.policyHash,
          policySnapshotJson: JSON.stringify(result.policy),
          error: message,
          failureClass: 'logic',
          runtime: result.runtime,
          durationMs: result.durationMs,
          completedAt: now(),
          ...(result.cost
            ? {
                inputTokens: result.cost.inputTokens,
                outputTokens: result.cost.outputTokens,
                cacheReadTokens: result.cost.cacheReadTokens,
                cacheCreationTokens: result.cost.cacheCreationTokens,
                costUsd: result.cost.costUsd,
                costStatus: result.cost.costStatus,
                tokenStatus: result.cost.tokenStatus,
                costUnknownReason: result.cost.costUnknownReason,
                // SM-16: o writer chamou a API mesmo tendo violado o writeSet.
                apiRequests: result.cost.apiRequests,
                toolUses: result.cost.toolUses,
              }
            : {}),
        });
        deps.crud.addRunCost(ctx.runId, result.cost?.costUsd ?? 0, result.durationMs);
        // F3: violacao de writeSet e SEMPRE `logic` (AC-5) - nao e falha de
        // runtime/provedor, entao NAO passa pelo classificador por runtime. A
        // mesma classe (`logic`) vai para o node_run, este evento e o hook ->
        // consistente em node-failed, banner e atividade.
        deps.emit({
          runId: ctx.runId,
          type: 'node-failed',
          nodeId: arg.id,
          phaseId,
          payload: {
            attempt,
            reason: 'writeset-violation',
            failureClass: 'logic',
            error: message,
          },
        });
        // Hook de falha (S17): violacao de writeSet e `logic` (AC-5), fora de
        // retryOn (10.4) - o runner registra a falha mas nao auto-retenta. Chamado
        // mesmo assim para uniformidade do caminho de falha (e auditoria); o
        // retorno ao script continua null.
        notifyNodeFailed({
          nodeId: arg.id,
          attempt,
          failureClass: 'logic',
          runtime: result.runtime,
          error: message,
          errorMessage: message,
          recoverable: false,
        });
        return null;
      }
    }

    // F3 (SPEC 1.3/3.3): a classe de falha CANONICA da attempt e computada UMA
    // vez aqui (classifyFailureByRuntime), no ponto de node-failed. O adapter ja
    // entrega uma classe coarse em `result.failureClass`; o host refina por
    // runtime (10.4) e usa o MESMO valor para persistir, emitir node-failed e
    // avisar o runner - que so propaga, sem reclassificar. Caminho feliz = null.
    const canonicalFailureClass = result.ok
      ? null
      : computeCanonicalFailureClass({
          runtime: result.runtime,
          error: adapterError,
          errorMessage: result.errorMessage ?? null,
          adapterFailureClass: result.failureClass ?? null,
        });

    // Persiste metricas + policy snapshot (AC-7/AC-16) e soma custo ao run.
    const cost = result.cost;
    const patch: DynamicWorkflowNodeRunPatch = {
      status: result.ok ? 'completed' : 'failed',
      policyHash: result.policy.policyHash,
      policySnapshotJson: JSON.stringify(result.policy),
      outputJson: result.output ? JSON.stringify({ output: result.output }) : null,
      error: result.ok ? null : result.errorMessage ?? null,
      failureClass: canonicalFailureClass,
      runtime: result.runtime,
      durationMs: result.durationMs,
      completedAt: now(),
    };
    if (cost) {
      patch.inputTokens = cost.inputTokens;
      patch.outputTokens = cost.outputTokens;
      patch.cacheReadTokens = cost.cacheReadTokens;
      patch.cacheCreationTokens = cost.cacheCreationTokens;
      patch.costUsd = cost.costUsd;
      patch.costStatus = cost.costStatus;
      patch.tokenStatus = cost.tokenStatus;
      patch.costUnknownReason = cost.costUnknownReason;
      // SM-16: popula api_requests/tool_uses do node_run (eram sempre 0). O
      // cockpit (rail) ja sabia mostrar toolUses; faltava a fonte preenchida.
      patch.apiRequests = cost.apiRequests;
      patch.toolUses = cost.toolUses;
    }
    deps.crud.updateNodeRun(nodeRowId, patch);
    deps.crud.addRunCost(ctx.runId, cost?.costUsd ?? 0, result.durationMs);

    // Metricas no PAYLOAD do evento (nao so no DB): o renderer deriva node_runs
    // dos eventos (sem getNodeRuns IPC), entao sem isto o Custo/footer mostravam
    // tokens/duracao/modelo = 0 durante todo o run. Espelha o patch do DB.
    const metricsPayload: Record<string, unknown> = {
      durationMs: result.durationMs,
      runtime: result.runtime,
      completedAt: patch.completedAt,
      ...(cost
        ? {
            inputTokens: cost.inputTokens,
            outputTokens: cost.outputTokens,
            cacheReadTokens: cost.cacheReadTokens,
            cacheCreationTokens: cost.cacheCreationTokens,
            costUsd: cost.costUsd,
            costStatus: cost.costStatus,
            tokenStatus: cost.tokenStatus,
            costUnknownReason: cost.costUnknownReason,
            // SM-16: contadores no payload do evento -> o renderer deriva node_runs
            // dos eventos (sem getNodeRuns IPC), entao o rail mostra api/tool reais.
            apiRequests: cost.apiRequests,
            toolUses: cost.toolUses,
          }
        : {}),
    };

    // Output devolvido ao script: quando o node declara schemaRef (forced structured
    // output, S08), o adapter ja validou contra o schema e entrega o OBJETO
    // estruturado em `structuredOutput` - devolvemos ele DIRETO (sem re-parse do
    // texto). Nodes SEM schemaRef seguem com `parseNodeOutput(text)` exatamente como
    // antes (texto livre vira envelope `{ output }`; texto JSON vira o objeto).
    const parsed =
      result.structuredOutput !== undefined
        ? result.structuredOutput
        : parseNodeOutput(result.output);

    // SM-6: log ESTRUTURADO do VERDICT de validador e do que o CODER tocou. Os
    // validadores devolvem `{ verdict: pass|fail|needs-work, findings[] }`
    // (estrutura do VALIDATOR_SCHEMA); o writer devolve um worktreeCommitSha + o
    // writeSet que delimitou o que pode tocar. So loga no caminho de sucesso (o de
    // falha ja sai no node-end do adapter). Extracao DEFENSIVA (parsed e unknown).
    if (result.ok) {
      const verdict = extractValidatorVerdict(parsed);
      if (verdict) {
        logger.info(
          {
            phase: 'validator-verdict',
            runId: ctx.runId,
            nodeId: arg.id,
            agentId,
            verdict: verdict.verdict,
            findingsTotal: verdict.findingsTotal,
            blockers: verdict.blockers,
          },
          `validador ${arg.id}: ${verdict.verdict} (${verdict.blockers} bloqueadores de ${verdict.findingsTotal} findings)`,
        );
      }
      if (access === 'workspace-write') {
        logger.info(
          {
            phase: 'coder-touched',
            runId: ctx.runId,
            nodeId: arg.id,
            agentId,
            writeSet,
            worktreeCommitSha,
          },
          `writer ${arg.id} concluido (writeSet declarado + commit do host na worktree)`,
        );
      }
    }

    if (!result.ok) {
      // Falha RECUPERAVEL (7.3): node 'failed', retorna null. O loop do script
      // (fix-rN) ou o gate decide o que fazer. NUNCA derruba o run aqui.
      deps.emit({
        runId: ctx.runId,
        type: 'node-failed',
        nodeId: arg.id,
        phaseId,
        // F3: emite a classe CANONICA (a mesma que foi persistida no node_run e
        // que vai para o runner). Banner/run-block/narrador/atividade consomem
        // este valor SEM reclassificar -> classe consistente em todo lugar.
        payload: {
          attempt,
          failureClass: canonicalFailureClass,
          error: result.errorMessage,
          ...metricsPayload,
        },
      });
      // Hook de falha (S17/AC-22): APOS persistir o failure_class (acima) e ANTES
      // de devolver null, avisa o runner. F3: o runner NAO reclassifica mais - ele
      // recebe a classe canonica ja decidida aqui e a PROPAGA para o run-block e o
      // banner. Decide auto-retry com backoff OU bloqueia com pendingDecision
      // provider quando esgota/auth. Limite de provedor NUNCA mata o run. O
      // retorno ao script segue null (a semantica do agent() nao muda).
      notifyNodeFailed({
        nodeId: arg.id,
        attempt,
        failureClass: canonicalFailureClass,
        runtime: result.runtime,
        error: adapterError ?? result.errorMessage ?? null,
        errorMessage: result.errorMessage ?? null,
        recoverable: true,
      });
      return null;
    }

    // Sucesso: checkpoint do node (10.1) amarrado ao estado parseado. O
    // worktreeCommitSha e amarrado pelo RUNNER (8.6.1) apos o commit; aqui
    // gravamos o output hash e o schemaRef para a regra de cache.
    deps.emit({
      runId: ctx.runId,
      type: 'node-completed',
      nodeId: arg.id,
      phaseId,
      payload: { attempt, costUsd: cost?.costUsd ?? 0, ...metricsPayload },
    });
    persistNodeCheckpoint(deps, ctx, {
      nodeId: arg.id,
      attempt,
      state: parsed,
      inputHash,
      schemaRef: canonicalSchemaRef,
      agentId,
      worktreeCommitSha,
    });
    // APPEND no journal ORDENADO (SPEC-010 F2 sec 3.2/D-8): o node CONCLUIDO entra no
    // journal com o `runtime` resolvido (drift de runtime invalida o node no resume)
    // e o `outputRef` (nodeId/attempt -> arquivo de checkpoint, de onde o reuso le o
    // OUTPUT REAL). Append-only: so o node concluido e reusavel (partial nunca entra,
    // alinhado a quiescence da edicao ao vivo, sec 4.3). `model` fica null no host
    // (nao exposto pelo adapter); a identidade ja e coberta por agentId+policyHash.
    recordJournalCall(
      claim.callIndex,
      { ...journalKey, runtime: result.runtime },
      { outputRef: `${arg.id}#${attempt}` },
    );
    return parsed;
  }

  function nextAttempt(nodeId: string): number {
    const prev = attemptByNode.get(nodeId) ?? 0;
    const next = prev + 1;
    attemptByNode.set(nodeId, next);
    return next;
  }

  // --- parallel ----------------------------------------------------------

  /**
   * `parallel(thunks, options)` (7.3): thunks preguicosos, concorrencia limitada
   * por maxConcurrency E pelo teto global do host, BARRIER (espera todos),
   * recuperavel -> null no array, fatal cancela o grupo, failFast opt-in.
   */
  async function runParallel(
    thunks: WorkflowThunk[],
    options: ParallelOptions,
  ): Promise<unknown[]> {
    assertNotAborted();
    const globalCap = effectiveMaxConcurrentAgents(ctx) || thunks.length || 1;
    const localCap = options.maxConcurrency ?? globalCap;
    const concurrency = Math.max(1, Math.min(globalCap, localCap, thunks.length || 1));
    const failFast = options.failFast === true;
    if (options.id) {
      deps.emit({
        runId: ctx.runId,
        type: 'parallel-started',
        payload: { groupId: options.id, size: thunks.length, concurrency },
      });
    }

    const results = new Array<unknown>(thunks.length);
    let nextIndex = 0;
    let fatal: WorkflowHostFatalError | null = null;
    let aborted = false;
    const abortController = new AbortController();

    async function worker(): Promise<void> {
      while (true) {
        if (aborted || fatal) return;
        const idx = nextIndex++;
        if (idx >= thunks.length) return;
        try {
          // Recuperavel ja vem como null do proprio agent(); aqui so propagamos.
          results[idx] = await thunks[idx]();
        } catch (err) {
          if (err instanceof WorkflowHostFatalError) {
            // Fatal cancela o grupo (7.3).
            fatal = err;
            abortController.abort();
            return;
          }
          // Erro nao-tipado dentro do thunk: trata como recuperavel (null).
          results[idx] = null;
          if (failFast) {
            aborted = true;
            abortController.abort();
            return;
          }
        }
      }
    }

    const workers: Promise<void>[] = [];
    for (let i = 0; i < concurrency; i++) workers.push(worker());
    await Promise.all(workers);

    if (fatal) {
      if (options.id) {
        deps.emit({ runId: ctx.runId, type: 'parallel-cancelled', payload: { groupId: options.id } });
      }
      throw fatal;
    }
    if (options.id) {
      deps.emit({
        runId: ctx.runId,
        type: 'parallel-completed',
        payload: { groupId: options.id, results: results.length },
      });
    }
    return results;
  }

  // --- pipeline ----------------------------------------------------------

  /**
   * `pipeline(items, ...stages)` (7.3): cada item passa por TODAS as stages
   * independentemente, SEM barrier entre stages (item A pode estar na stage 3
   * enquanto B esta na stage 1). Concorrencia limitada pelo teto global do host.
   * Recuperavel -> null para aquele item; fatal cancela tudo.
   *
   * Cada stage e uma funcao `(item, index) => thunk-result`. A ausencia de
   * barrier e o que diferencia de `parallel`: lancamos um "pipeline de item" por
   * item e deixamos cada um correr suas stages em sequencia, todos concorrentes
   * sob o teto.
   */
  async function runPipeline(
    items: unknown[],
    stages: Array<(item: unknown, index: number) => Promise<unknown> | unknown>,
  ): Promise<unknown[]> {
    assertNotAborted();
    const globalCap = effectiveMaxConcurrentAgents(ctx) || items.length || 1;
    const concurrency = Math.max(1, Math.min(globalCap, items.length || 1));
    deps.emit({
      runId: ctx.runId,
      type: 'pipeline-started',
      payload: { size: items.length, stages: stages.length, concurrency },
    });

    const results = new Array<unknown>(items.length);
    let nextIndex = 0;
    let fatal: WorkflowHostFatalError | null = null;

    /** Roda TODAS as stages de UM item em sequencia (sem barrier entre stages). */
    async function runItem(item: unknown, index: number): Promise<unknown> {
      let acc: unknown = item;
      for (const stage of stages) {
        if (fatal) return null;
        acc = await stage(acc, index);
      }
      return acc;
    }

    async function worker(): Promise<void> {
      while (true) {
        if (fatal) return;
        const idx = nextIndex++;
        if (idx >= items.length) return;
        try {
          results[idx] = await runItem(items[idx], idx);
        } catch (err) {
          if (err instanceof WorkflowHostFatalError) {
            fatal = err;
            return;
          }
          results[idx] = null;
        }
      }
    }

    const workers: Promise<void>[] = [];
    for (let i = 0; i < concurrency; i++) workers.push(worker());
    await Promise.all(workers);

    if (fatal) {
      deps.emit({ runId: ctx.runId, type: 'pipeline-cancelled', payload: {} });
      throw fatal;
    }
    deps.emit({ runId: ctx.runId, type: 'pipeline-completed', payload: { results: results.length } });
    return results;
  }

  // --- gate --------------------------------------------------------------

  /**
   * `gate(node)` (7.3/11.1): roda os checks deterministicos (S06). Modo `auto`
   * resolve na hora. Modo `orchestrator`/`human` persiste a decisao pendente,
   * bloqueia o run e ESPERA a decisao (Promise resolvida pelo runner via IPC).
   * Aprovado: se for o gate FINAL (blocks cobre a entrega), o runner faz
   * merge/aceite + delivered + closer (R4-F2). Rejeitado: erro fatal de gate.
   */
  async function runGate(arg: GatePrimitiveArg): Promise<GatePrimitiveResult> {
    assertNotAborted();

    if (!arg || typeof arg.id !== 'string' || arg.id.length === 0) {
      throw new WorkflowHostFatalError('gate-not-in-manifest', 'gate() sem id valido');
    }
    const manifestGate = gateById.get(arg.id);
    if (!manifestGate) {
      throw new WorkflowHostFatalError(
        'gate-not-in-manifest',
        `gate '${arg.id}' nao existe no manifest`,
      );
    }
    // FIX-F3b (sec 6, rodada 4): o modo do gate e fonte de verdade do MANIFEST,
    // NUNCA do arg do `.js` (codigo nao-confiavel no vm). Se o script pudesse
    // sobrescrever o modo, um gate human do manifest viraria orchestrator/auto e
    // furaria o invariante de autonomia. Resolvemos SO de manifestGate.mode; se o
    // arg trouxer um mode, ele tem que BATER com o manifest, senao e policy-invalid.
    const mode = manifestGate.mode;
    if (arg.mode !== undefined && arg.mode !== mode) {
      throw new WorkflowHostFatalError(
        'policy-invalid',
        `gate '${arg.id}': mode '${arg.mode}' do script diverge do manifest '${mode}' (o modo e fonte de verdade do manifest)`,
      );
    }

    // JOURNAL ORDENADO (SPEC-010 F2 sec 3.2/D-8): reivindica a posicao. Se o prefixo
    // bate, o gate JA foi decidido (aprovado) numa execucao anterior: NAO re-persiste
    // a decisao nem RE-BLOQUEIA (efeito lateral idempotente, sec 3.2). So gates
    // CONCLUIDOS-aprovados entram no journal (rejeitado/pendente nunca; partial fora
    // do journal, sec 4.3). O `onFinalGateApproved` (merge/closer) NAO re-dispara no
    // reuso - o fechamento ja aconteceu no prefixo intacto.
    const gateKey = sideEffectJournalKey('gate', arg.id, { id: arg.id, mode, checks: arg.checks ?? [] });
    const gateClaim = claimJournalCall(gateKey);
    if (gateClaim.decision === 'reuse' && gateClaim.entry?.sideEffectKey) {
      deps.emit({
        runId: ctx.runId,
        type: 'gate-replayed',
        payload: { gateId: arg.id, mode, callIndex: gateClaim.callIndex },
      });
      // SM-49: se este gate foi aprovado CARREGANDO um redev (sideEffectKey termina
      // em `#redev:<action>`), o resume precisa reconstruir o decisionPayload.action
      // para o `.js` re-tomar o ramo de redev na MESMA ordem (senao o controle de
      // fluxo diverge do journal). Sem a tag de redev = approve as-is (legado).
      const replayedRedev = parseGateRedevAction(gateClaim.entry.sideEffectKey);
      if (replayedRedev) {
        return { ok: true, mode, findings: [], decisionPayload: { action: replayedRedev } };
      }
      return { ok: true, mode, findings: [] };
    }

    // Checks deterministicos (11.2): o veredito mecanico que a decisao usa.
    // Os checks chegam do workflow.js em forma SIMBOLICA (nodeIds/baselineRef/
    // protectedPaths como string); o runner injeta a resolucao simbolico->concreto
    // (S11/S06) que o runGateChecks consome. Sem o resolver (testes isolados), usa
    // os checks como vieram. Idempotente sobre checks ja concretos.
    const rawSpecs = (arg.checks ?? []) as GateCheckSpec[];
    const specs = ctx.resolveGateChecks ? ctx.resolveGateChecks(rawSpecs, arg.id) : rawSpecs;
    const checkResult = gateChecks(specs, mode);
    const findings = checkResult.checks.filter((c) => !c.ok);

    deps.emit({
      runId: ctx.runId,
      type: 'gate-checks',
      payload: { gateId: arg.id, mode, ok: checkResult.ok, failed: findings.length },
    });

    if (mode === 'auto') {
      // Gate auto: o veredito mecanico E a decisao (sem aprovacao humana).
      const decision: DynamicWorkflowGateDecisionValue = checkResult.ok ? 'approved' : 'rejected';
      // SM-6: log ESTRUTURADO da DECISAO de gate (qual gate, como resolveu, por que).
      logger.info(
        {
          phase: 'gate-decision',
          runId: ctx.runId,
          gateId: arg.id,
          mode,
          decision,
          decidedBy: 'auto',
          reason: checkResult.ok
            ? 'todos os checks deterministicos passaram'
            : `checks reprovados: ${findings.map((f) => f.id).join(', ')}`,
          failedChecks: findings.map((f) => ({ id: f.id, kind: f.kind, reason: f.reason })),
        },
        checkResult.ok ? 'gate auto aprovado' : 'gate auto reprovado',
      );
      persistGateDecision(deps, ctx, {
        gateId: arg.id,
        mode,
        decision,
        decidedBy: 'auto',
        payload: { checks: checkResult.checks },
      });
      if (!checkResult.ok) {
        throw new WorkflowHostFatalError('gate-rejected', `gate auto '${arg.id}' reprovou nos checks`);
      }
      // APPEND no journal: gate auto APROVADO e estado concluido reusavel.
      recordJournalCall(gateClaim.callIndex, gateKey, {
        sideEffectKey: `gate#${arg.id}#approved#auto`,
      });
      return { ok: true, mode, findings, checks: checkResult.checks };
    }

    // BACKSTOP DE ENTREGA (identico a um dev de verdade): um gate de ENTREGA com
    // checks DETERMINISTICOS VERMELHOS (typecheck/test/build reprovados) NAO vira uma
    // entrega aprovavel - VOLTA PRO DEV (redev) automaticamente, levando as falhas
    // reais como direcao pro coder, igual eu rodo o teste, vejo vermelho e conserto.
    // Antes, em mode human, o vermelho era so ADVISORY: dava pra aprovar codigo que
    // nem buildava/testava. Agora codigo quebrado nunca chega ao humano como "pronto":
    // o `.js` le decisionPayload.action==='redev', re-roda as sprints com a direcao e
    // RE-ABRE o gate. O humano so e chamado quando VERDE (entrega real) ou quando o
    // `.js` esgota as rodadas de redev (MAX_DEV_ROUNDS) e ESCALA (liveness, builder).
    // Vale para human E orchestrator; o gate `auto` ja rejeita acima (linha 2073).
    // `escalateIfRed` (setado pelo `.js` na ultima rodada de redev) corta o auto-redev
    // e cai no bloqueio humano abaixo (escalacao apos esgotar MAX_DEV_ROUNDS de redev).
    if (manifestGate.kind === 'delivery' && !checkResult.ok && arg.escalateIfRed !== true) {
      const failureDirection =
        'A entrega reprovou nos checks deterministicos - conserte ate TODOS passarem (verde) e nao declare pronto antes disso. Falhas: ' +
        findings.map((f) => `${f.kind}/${f.id}: ${f.reason}`).join(' | ');
      logger.info(
        {
          phase: 'gate-decision',
          runId: ctx.runId,
          gateId: arg.id,
          mode,
          decision: 'redev-auto',
          decidedBy: 'auto-checks',
          reason: failureDirection,
          failedChecks: findings.map((f) => ({ id: f.id, kind: f.kind, reason: f.reason })),
        },
        'gate de entrega reprovou nos checks -> redev automatico (volta pro dev com as falhas)',
      );
      // Auditavel: a entrega foi REPROVADA pelos checks (decisao automatica). NAO
      // journala como aprovado (redev nao e estado concluido reusavel) e NAO dispara
      // merge/closer (o ramo redev do `.js` segura a worktree viva). Idempotente no
      // resume: re-roda os checks (deterministicos) e re-decide igual.
      persistGateDecision(deps, ctx, {
        gateId: arg.id,
        mode,
        decision: 'rejected',
        decidedBy: 'auto-checks',
        reason: failureDirection,
        payload: { checks: checkResult.checks },
      });
      deps.emit({
        runId: ctx.runId,
        type: 'gate-redev-auto',
        payload: { gateId: arg.id, mode, failed: findings.length },
      });
      return {
        ok: true,
        mode,
        findings,
        checks: checkResult.checks,
        reason: failureDirection,
        decisionPayload: { action: 'redev' },
      };
    }

    // Gate orchestrator/human: bloqueia e espera a decisao.
    // SM-4: o prompt do gate humano e KIND-AWARE (fonte de verdade = manifestGate.kind,
    // nao posicao/id). Um `plan-review` pede revisao do PLANO de sprints; os demais
    // gates humanos (delivery/legado) sao merge/aceite da ENTREGA. Sem isso o banner/
    // modal sempre dizia "(merge/aceite da entrega)" mesmo no gate de plano.
    const humanGatePrompt =
      manifestGate.kind === 'plan-review'
        ? `gate humano '${arg.id}' aguardando aprovacao (revise o plano de sprints)`
        : `gate humano '${arg.id}' aguardando aprovacao (merge/aceite da entrega)`;
    const pendingDecision = {
      type: 'gate' as const,
      id: arg.id,
      prompt:
        mode === 'human'
          ? humanGatePrompt
          : `gate '${arg.id}' aguardando aprovacao do orquestrador`,
    };
    deps.crud.patchRun(ctx.runId, {
      status: 'blocked',
      pendingDecisionJson: JSON.stringify({ pendingDecision }),
    });
    deps.emit({
      runId: ctx.runId,
      type: 'gate-blocked',
      payload: { gateId: arg.id, mode },
    });

    const resolution = await deps.gateGate.awaitDecision(arg.id, mode);

    // SM-6: log ESTRUTURADO da DECISAO de gate human/orchestrator (qual gate, como
    // resolveu, quem decidiu, por que). Complementa o veredito mecanico ja logado.
    logger.info(
      {
        phase: 'gate-decision',
        runId: ctx.runId,
        gateId: arg.id,
        mode,
        decision: resolution.decision === 'approve' ? 'approved' : 'rejected',
        decidedBy: resolution.approvedBy,
        reason: resolution.reason,
        mechanicalChecksOk: checkResult.ok,
        failedChecks: findings.map((f) => ({ id: f.id, kind: f.kind, reason: f.reason })),
      },
      `gate ${mode} resolvido por ${resolution.approvedBy}: ${resolution.decision}`,
    );

    persistGateDecision(deps, ctx, {
      gateId: arg.id,
      mode,
      decision: resolution.decision === 'approve' ? 'approved' : 'rejected',
      decidedBy: resolution.approvedBy,
      reason: resolution.reason,
      payload: { checks: checkResult.checks },
    });

    if (resolution.decision === 'reject') {
      throw new WorkflowHostFatalError(
        'gate-rejected',
        `gate '${arg.id}' rejeitado por ${resolution.approvedBy}`,
      );
    }

    // Aprovado: limpa o bloqueio e volta para running.
    deps.crud.patchRun(ctx.runId, { status: 'running', pendingDecisionJson: JSON.stringify({}) });
    deps.emit({
      runId: ctx.runId,
      type: 'gate-approved',
      payload: { gateId: arg.id, approvedBy: resolution.approvedBy },
    });

    // SM-49 (entrega: reject volta pro dev / redev): um approve do gate de ENTREGA
    // pode CARREGAR `{ action: 'redev' }` (o runner converte um reject de entrega em
    // approve+action:'redev', espelho do SM-20 no plano). Nesse caso NAO disparamos o
    // fechamento (merge/delivered/closer): a worktree fica VIVA para o `.js` re-rodar
    // a(s) sprint(s) e RE-ABRIR o gate de entrega. So um approve SEM action de redev
    // e a entrega de verdade -> aciona o gate final. O `.js` recebe o decisionPayload
    // e decide voltar pro dev ou materializar.
    const decisionAction =
      resolution.payload && typeof resolution.payload['action'] === 'string'
        ? (resolution.payload['action'] as string)
        : null;
    const isRedevApprove = decisionAction === 'redev' || decisionAction === 'replan';

    // Gate FINAL (blocks cobre a entrega): o runner faz merge/aceite + delivered
    // + openCloserSession (R4-F2). O host so dispara o hook; o runner conduz. SM-49:
    // pula o hook quando a decisao e um redev (entrega ainda nao aceita).
    if (
      !isRedevApprove &&
      isFinalGate(manifestGate, ctx.manifest) &&
      ctx.onFinalGateApproved
    ) {
      await ctx.onFinalGateApproved(arg.id, resolution.approvedBy);
    }

    // APPEND no journal: gate humano/orquestrador APROVADO e estado concluido
    // reusavel. No resume com prefixo intacto, o ramo 'reuse' acima curto-circuita
    // (nao re-bloqueia nem re-dispara merge/closer). SM-49: quando o approve carrega
    // um redev (entrega rejeitada -> volta pro dev), grava a tag `#redev:<action>` no
    // sideEffectKey para o resume reconstruir o decisionPayload.action.
    recordJournalCall(gateClaim.callIndex, gateKey, {
      sideEffectKey: isRedevApprove
        ? `gate#${arg.id}#approved#${resolution.approvedBy}#redev:${decisionAction}`
        : `gate#${arg.id}#approved#${resolution.approvedBy}`,
    });

    return {
      ok: true,
      mode,
      findings,
      approvedBy: resolution.approvedBy,
      checks: checkResult.checks,
      // SM-2: devolve motivo + payload da decisao ao `.js`. O coordenador pode ler
      // `decisionPayload.action === 'replan'` num plan-review para rodar mais uma
      // rodada de planner com os findings (gate humano leve), em vez de materializar.
      reason: resolution.reason,
      decisionPayload: resolution.payload,
    };
  }

  // --- artifact ----------------------------------------------------------

  async function runArtifact(arg: ArtifactPrimitiveArg): Promise<unknown> {
    assertNotAborted();
    if (!arg || typeof arg.path !== 'string' || arg.path.length === 0) {
      throw new WorkflowHostFatalError('policy-invalid', 'artifact() sem path valido');
    }
    const content =
      typeof arg.content === 'string'
        ? arg.content
        : arg.data !== undefined
          ? serializeArtifactData(arg.type, arg.data)
          : '';

    // JOURNAL ORDENADO (SPEC-010 F2 sec 3.2/D-8): reivindica a posicao. No reuso
    // (prefixo intacto, mesmo path+content), NAO re-registra o artifact no DB
    // (efeito lateral idempotente, sec 3.2): o file write em si e idempotente
    // (mesmos bytes), mas a LINHA do dynamic_workflow_artifacts nao deve duplicar.
    // Passamos um registerArtifact NO-OP no reuso para nao criar 2a linha.
    const artifactKey = sideEffectJournalKey('artifact', arg.id ?? null, {
      path: arg.path,
      type: arg.type ?? 'artifact',
      content,
    });
    const artifactClaim = claimJournalCall(artifactKey);
    const reusing = artifactClaim.decision === 'reuse' && !!artifactClaim.entry?.sideEffectKey;

    const artDeps: WorkflowArtifactsDeps = {
      // No reuso, register vira no-op (idempotente): nao duplica a linha do DB.
      registerArtifact: reusing
        ? ((input) => ({
            id: 'replayed',
            runId: input.runId,
            nodeId: input.nodeId ?? null,
            kind: input.kind,
            path: input.path,
            sha256: input.sha256,
            metadataJson: input.metadataJson ?? '{}',
            createdAt: now(),
          }))
        : deps.crud.registerArtifact,
      generateId: () => generateId('dwfa'),
    };
    const written = writeArtifact(artDeps, {
      runId: ctx.runId,
      runDir: ctx.runDir,
      relativePath: arg.path,
      content,
      kind: arg.type ?? 'artifact',
      nodeId: arg.id ?? null,
      metadata: { artifactNodeId: arg.id ?? null },
    });
    deps.emit({
      runId: ctx.runId,
      type: reusing ? 'artifact-replayed' : 'artifact-written',
      payload: { path: written.absolutePath, sha256: written.sha256, kind: arg.type ?? 'artifact' },
    });
    if (!reusing) {
      // APPEND no journal: artifact escrito+registrado e estado concluido reusavel.
      recordJournalCall(artifactClaim.callIndex, artifactKey, {
        sideEffectKey: `artifact#${arg.path}#${written.sha256}`,
        outputRef: written.sha256,
      });
    }
    return { ok: true, path: written.absolutePath, sha256: written.sha256 };
  }

  // --- checkpoint --------------------------------------------------------

  async function runCheckpoint(arg: CheckpointPrimitiveArg): Promise<unknown> {
    assertNotAborted();
    if (!arg || typeof arg.id !== 'string' || arg.id.length === 0) {
      throw new WorkflowHostFatalError('policy-invalid', 'checkpoint() sem id valido');
    }
    // JOURNAL ORDENADO (SPEC-010 F2 sec 3.2/D-8): reivindica a posicao. No reuso
    // (prefixo intacto, mesmo id+state) NAO re-grava o checkpoint (o save em si e
    // idempotente, mas evitamos o I/O e mantemos o efeito append-only consistente).
    const checkpointKey = sideEffectJournalKey('checkpoint', arg.id, {
      id: arg.id,
      state: arg.state ?? null,
    });
    const checkpointClaim = claimJournalCall(checkpointKey);
    if (checkpointClaim.decision === 'reuse' && checkpointClaim.entry?.sideEffectKey) {
      deps.emit({ runId: ctx.runId, type: 'checkpoint-replayed', nodeId: arg.id, payload: { callIndex: checkpointClaim.callIndex } });
      return { ok: true };
    }
    const cpDeps: WorkflowCheckpointsDeps = {
      getRunCheckpoint: deps.crud.getRunCheckpoint,
      persistRunCheckpoint: deps.crud.persistRunCheckpoint,
      now: () => new Date(now()),
    };
    const saved = saveNodeCheckpoint(cpDeps, {
      runId: ctx.runId,
      runDir: ctx.runDir,
      nodeId: arg.id,
      attempt: attemptByNode.get(arg.id) ?? 0,
      state: arg.state ?? null,
    });
    deps.emit({ runId: ctx.runId, type: 'checkpoint-saved', nodeId: arg.id, payload: { path: saved.absolutePath } });
    recordJournalCall(checkpointClaim.callIndex, checkpointKey, {
      sideEffectKey: `checkpoint#${arg.id}`,
    });
    return { ok: true };
  }

  // --- log ---------------------------------------------------------------

  async function runLog(arg: unknown): Promise<unknown> {
    const message =
      typeof arg === 'string'
        ? arg
        : (arg as { message?: string })?.message ?? '';
    const data = (arg as { data?: unknown })?.data;
    deps.emit({ runId: ctx.runId, type: 'log', payload: { message, data } });
    return undefined;
  }

  // --- budget ------------------------------------------------------------

  async function runBudget(_arg: unknown): Promise<unknown> {
    const view = budgetView();
    // O ctx do script usa `budget.spent()` / `budget.remaining()`; como as
    // primitivas cruzam o IPC do sandbox como chamadas, o filho expoe os getters
    // sobre este snapshot (o child re-pede o snapshot quando precisa de valor
    // fresco). Aqui devolvemos o snapshot atual.
    return { total: view.total, spent: view.spent, remaining: view.remaining };
  }

  // --- validateSprintPlan (SPEC-010 redesign sec 5.1) --------------------

  /**
   * Check DETERMINISTICO + normalizacao do plano gerado pelo Planner (sec 5.1).
   * O Planner (LLM) retorna SO `{ sprints }` cru. Aqui:
   *  1. valida o schema (sec 3.1), ids unicos, dependencias (existencia + ciclo),
   *     agentes ativos no catalogo, features com acceptanceCriteria, maxRounds no
   *     limite, writeSetHint contido no projeto;
   *  2. NORMALIZA (aplica defaults: writeSetHint=[], maxRounds=maxDevRounds,
   *     dependencies=[]), atribui planVersion (1-based, host-computed) e calcula o
   *     planHash canonico sobre o plano normalizado EXCLUINDO o proprio planHash
   *     (nao auto-referencial - finding rodada 4);
   *  3. retorna `{ ok, plan, errors }`. NUNCA throw: ok=false -> o `.js` manda os
   *     `errors` pro Planner re-rodar; ok=true -> o `plan` normalizado segue pra
   *     materializacao.
   *
   * A versao SO incrementa quando o plano de CONTEUDO muda (hash diferente do
   * ultimo validado): um re-validate do MESMO plano (ex: idempotencia) reusa a
   * versao corrente, mantendo a relacao planVersion<->planHash estavel.
   */
  async function runValidateSprintPlan(arg: unknown): Promise<{
    ok: boolean;
    plan: DynamicWorkflowSprintPlan;
    errors: PlanValidationError[];
  }> {
    const rawSprints = extractRawSprints(arg);
    const maxDevRounds = effectiveMaxDevRounds(ctx);
    const { normalized, errors } = normalizeAndValidatePlan(rawSprints, {
      maxDevRounds,
      catalogAgentIds: ctx.catalogAgentIds ?? null,
      projectPath: ctx.projectPath,
    });

    // planHash canonico sobre o NORMALIZADO, EXCLUINDO o proprio planHash (a
    // funcao recebe so { sprints } normalizado). Self-excluded por construcao.
    const planHash = computeCanonicalPlanHash(normalized);
    // planVersion host-computed: incrementa SO quando o conteudo muda.
    if (planHash !== lastValidatedHash) {
      planVersionCounter += 1;
      lastValidatedHash = planHash;
    }
    const planVersion = planVersionCounter;

    const plan: DynamicWorkflowSprintPlan = {
      planVersion,
      planHash,
      sprints: normalized,
    };

    deps.emit({
      runId: ctx.runId,
      type: 'sprint-plan-validated',
      payload: {
        ok: errors.length === 0,
        planVersion,
        planHash,
        sprints: normalized.length,
        errorCount: errors.length,
      },
    });

    return { ok: errors.length === 0, plan, errors };
  }

  // --- greenCheck (F1-S3: green-check objetivo por rodada) ---------------

  /**
   * Green-check NAO-BLOQUEANTE por rodada (SPEC 4.1, F1-S3). Roda a verificacao do
   * projeto NO HOST (runtime-agnostico: o `.js`/agente nao precisa de shell) e
   * devolve os checks vermelhos como findings P1 para o set de convergencia do
   * dev-loop, SEM dar throw - ao contrario de `gate(mode:'auto')`, que aborta o run
   * com `WorkflowHostFatalError('gate-rejected')`. Quem converge/escala e o `.js`
   * (o vermelho vira P1 que o `devBlockersOf` consome), nunca um throw daqui.
   *
   * REUSA so a EXECUCAO de comando do gate:
   *  - `ctx.resolveGateChecks` concretiza os checks SIMBOLICOS (split do comando,
   *    cwd=repoRoot, baselineRef->maxErrors) - o MESMO resolver do gate;
   *  - `gateChecks(specs, 'auto')` roda os comandos e aplica o VEREDITO ENDURECIDO
   *    (F1-S1): crash/spawn-fail/sinal/timeout NUNCA e verde, mesmo com baseline.
   * NAO reusa o controle de fluxo do gate (sem decisao persistida, sem throw).
   *
   * Conjunto de checks: `typecheck` + `test` SEMPRE; `build` SO quando o projeto
   * tem build script (`ctx.hasBuildScript`) E o `.js` pede a rodada candidata a
   * convergencia (`arg.final===true`) - Q1 da SPEC (build caro nao roda toda rodada).
   * O `.js` pode passar `arg.checks` proprios; ausente => o default do host.
   *
   * AUDITAVEL + IDEMPOTENTE NO RESUME (P2 do validador): emite um evento de
   * auditoria (`green-check`, como `validateSprintPlan` via `deps.emit`) e e
   * re-rodavel deterministicamente no resume - read-only/idempotente. NAO entra no
   * journal ORDENADO de side-effect (roda varias vezes por sprint; uma entrada por
   * callIndex arriscaria a ordem do journal sem ganho - so gate/agent journalam).
   */
  async function runGreenCheck(arg: GreenCheckPrimitiveArg): Promise<GreenCheckResult> {
    assertNotAborted();

    const wantsBuild = arg?.final === true && ctx.hasBuildScript === true;
    const provided = Array.isArray(arg?.checks) ? (arg!.checks as GateCheckSpec[]) : null;
    // Default do host: typecheck + test SEMPRE; build so na rodada final com script.
    // Comandos SIMBOLICOS (igual ao gate): o resolver injetado concretiza cwd/baseline.
    const symbolicChecks: GateCheckSpec[] =
      provided && provided.length > 0
        ? provided
        : defaultGreenCheckSpecs(wantsBuild);

    // Resolucao simbolico->concreto: o MESMO resolver do gate (cwd=repoRoot,
    // baselineRef->maxErrors). Sem resolver injetado (testes isolados): usa cru.
    const specs = ctx.resolveGateChecks
      ? ctx.resolveGateChecks(symbolicChecks, GREEN_CHECK_PSEUDO_GATE_ID)
      : symbolicChecks;

    // cwd da SPRINT (correcao do validador, P1): em batch PARALELO o coder escreve numa
    // worktree DEDICADA (resolveSprintCwd(sprintIndex)). O resolver do gate concretiza
    // cwd=repoRoot; aqui sobrescrevemos o cwd dos command checks para a worktree da
    // sprint, senao o green-check valida o repoRoot (codigo ERRADO) e a garantia central
    // se perde. Sem sprintIndex ou worktree nao resolvida (sequencial) => fica no repoRoot.
    let resolvedSpecs = specs;
    if (typeof arg?.sprintIndex === 'number' && ctx.resolveSprintCwd) {
      const sprintCwd = ctx.resolveSprintCwd(arg.sprintIndex);
      if (sprintCwd) {
        resolvedSpecs = specs.map((s) => (s.kind === 'command' ? { ...s, cwd: sprintCwd } : s));
      }
    }

    // EXECUCAO reusada do gate em modo 'auto' (veredito endurecido F1-S1 aplica:
    // crash/spawn-fail/sinal/timeout nunca e verde). NUNCA decide fluxo do run.
    const result = gateChecks(resolvedSpecs, 'auto');
    const redChecks = result.checks.filter((c) => !c.ok);
    const findings: GreenCheckFinding[] = redChecks.map((c) => greenCheckFindingOf(c));

    // Evento de AUDITORIA (espelha sprint-plan-validated): durabilidade leve sem
    // tocar o journal ordenado. O resume re-roda determinismo e re-emite.
    deps.emit({
      runId: ctx.runId,
      type: 'green-check',
      payload: {
        ok: result.ok,
        final: wantsBuild,
        checkCount: result.checks.length,
        redCount: redChecks.length,
        redChecks: redChecks.map((c) => ({ id: c.id, kind: c.kind, reason: c.reason })),
      },
    });

    // RETORNA sem throw: o vermelho e finding P1 no set de convergencia do `.js`.
    return { ok: result.ok, findings, checks: result.checks };
  }

  // --- materializeSprintPlan (SPEC-010 redesign sec 5.1) -----------------

  /**
   * Materializa os nodes de DEV no manifest a partir do plano JA validado (sec 5.1):
   *  1. VALIDA o grafo gerado como PACOTE RUNTIME (equivalente do
   *     validateWorkflowPackage): ids unicos, agentIds ATIVOS, schemaRefs
   *     existentes, phases validas, writeSet sem protected paths,
   *     parallelWritersAllowed=false. Falhou -> throw FATAL (plano invalido NUNCA
   *     vira nodes; senao fura o modelo de permissao).
   *  2. efeito TRANSACIONAL (tudo-ou-nada): manifest em memoria (nodeById +
   *     manifest.nodes), DB (nodes + definition + planHash/planVersion), tabela
   *     dynamic_workflow_sprints, RECALCULA o wall timeout, emite evento pra UI.
   *  3. IDEMPOTENTE no resume: mesma planVersion+planHash ja materializada ->
   *     retorna os nodes EXISTENTES (no-op). throw FATAL SO se a mesma planVersion
   *     vier com planHash DIFERENTE (inconsistencia real).
   *
   * Retorna `{ sprints: [{sprintId, nodeIds[]}], planVersion }` (o `.js` usa pra
   * orquestrar os agent() de dev).
   */
  async function runMaterializeSprintPlan(arg: unknown): Promise<{
    sprints: Array<{ sprintId: string; nodeIds: string[] }>;
    planVersion: number;
    /**
     * F5b (SPEC 3.4 / D-2): batches paralelos DETERMINISTICOS calculados pelo HOST
     * a partir dos write-sets do plano (disjunto comprovado paraleliza, cap 3;
     * ambiguidade -> sequencial). Autoritativo do host (o `.js` editavel NAO pode
     * burlar a checagem); o `.js` itera estes batches em vez do `for` sequencial.
     */
    parallelGroups: Array<{ sprintIds: string[] }>;
  }> {
    assertNotAborted();
    const plan = arg as DynamicWorkflowSprintPlan | null;
    if (
      !plan ||
      typeof plan !== 'object' ||
      typeof plan.planVersion !== 'number' ||
      typeof plan.planHash !== 'string' ||
      !Array.isArray(plan.sprints)
    ) {
      throw new WorkflowHostFatalError(
        'policy-invalid',
        'materializeSprintPlan: plano invalido (esperado { planVersion, planHash, sprints[] } do validateSprintPlan)',
      );
    }

    // SM-25 (REGRA MAXIMA: erro recuperavel NUNCA crasha o run): o Sprint Planner
    // as vezes emite um `coderAgentId` que nao existe no catalogo (ex 'general-purpose').
    // Antes, o grafo expandido reprovava em materialize (agent-missing risco 10) e o
    // run MORRIA num crash. Aqui faz a checagem ESTRUTURAL DETERMINISTICA (codigo, nao
    // LLM) ANTES de virar node e REMAPEIA pro coder fallback do dominio
    // (dynamic-workflow-coder) + avisa, em vez de crashar. O materializador vira so a
    // rede de seguranca final. Catalogo ausente = sem checagem (mesmo criterio do
    // validator, que so checa quando o catalogSet existe).
    const catalogIds = ctx.catalogAgentIds;
    if (Array.isArray(catalogIds) && catalogIds.length > 0) {
      const catalog = new Set(catalogIds);
      const fallbackCoder = catalog.has(DYNAMIC_WORKFLOW_CODER_ID)
        ? DYNAMIC_WORKFLOW_CODER_ID
        : catalogIds[0]!;
      for (const sprint of plan.sprints) {
        if (!sprint) continue;
        if (typeof sprint.coderAgentId !== 'string' || !catalog.has(sprint.coderAgentId)) {
          logger.warn(
            {
              runId: ctx.runId,
              sprintIndex: sprint.index,
              badAgent: sprint.coderAgentId,
              fallback: fallbackCoder,
            },
            'SM-25: coderAgentId fora do catalogo; remapeado pro coder fallback (run nao crasha)',
          );
          sprint.coderAgentId = fallbackCoder;
        }
        // SM-50 (mesmo principio do SM-25, agora pros validadores): o Sprint Planner
        // as vezes inventa um validatorAgentId que NAO existe no catalogo (ex
        // 'typescript-validator', '<stack>-validator'). A stack escolhe SO o coder;
        // os validadores sao FIXOS por eixo (regressao/spec/testes) e a fabrica os
        // aplica sozinha quando a lista esta VAZIA (sprint-node-factory
        // effectiveValidatorAgentIds). Antes, esse id fantasma virava UM node de
        // validador e validateWorkflowPackage reprovava com agent-missing -> crash.
        // Aqui filtra pros ids REAIS do catalogo; se a filtragem mudou a lista, avisa
        // e atribui a filtrada. Vazia => a fabrica usa os 3 validadores default por
        // eixo (run nao crasha). Guard Array.isArray defensivo (normalizeAndValidatePlan
        // ja garante string[], mas o host nao confia no formato cego).
        if (Array.isArray(sprint.validatorAgentIds)) {
          const before = sprint.validatorAgentIds;
          const filtered = before.filter((v) => typeof v === 'string' && catalog.has(v));
          if (filtered.length !== before.length) {
            logger.warn(
              {
                runId: ctx.runId,
                sprintIndex: sprint.index,
                dropped: before.filter((v) => typeof v !== 'string' || !catalog.has(v)),
              },
              'SM-50: validatorAgentId fora do catalogo (ex typescript-validator); removido -> fabrica usa os 3 validadores default por eixo (run nao crasha)',
            );
            sprint.validatorAgentIds = filtered;
          }
        }
      }
    }

    // JOURNAL ORDENADO (SPEC-010 F2 sec 3.2/D-8): reivindica a posicao desta chamada.
    // O efeito lateral (inserir nodes/sprints) e IDEMPOTENTE no replay: se o prefixo
    // bate (mesmo plano), NAO re-insere (o `materialized` map abaixo + a chave de
    // replay garantem o no-op). A chave inclui o planHash (argHash do plano) e a
    // workflowRevision, entao editar o plano/JS ao vivo invalida o sufixo e
    // re-materializa o novo.
    const materializeKey = sideEffectJournalKey('materializeSprintPlan', null, plan);
    const materializeClaim = claimJournalCall(materializeKey);

    // F5b (SPEC 3.4 / D-2): batches paralelos a partir dos write-sets do plano.
    // DETERMINISTICO e autoritativo do HOST (nao do `.js` editavel). Vazio/ausente
    // de write-set vira sequencial (ambiguidade). Calculado aqui para que tanto o
    // ramo idempotente (prior) quanto o fresh devolvam a MESMA particao.
    const parallelGroups = partitionSprintsForParallel(
      plan.sprints.map((s) => ({
        sprintId: `s${s.index}`,
        index: s.index,
        writeSet: Array.isArray(s.writeSetHint) ? s.writeSetHint : [],
        dependencies: Array.isArray(s.dependencies) ? s.dependencies : [],
      })),
    );

    // SM-26 (REGRA MAXIMA: nunca perder trabalho): grava plan.md + sprints.json no
    // run dir AGORA, ANTES de qualquer passo que possa lancar (buildSprintNodes,
    // validacao do pacote runtime, transacao do DB). O `.js` chama materializeSprintPlan
    // logo APOS o gate de plano ser aprovado, entao este e o primeiro efeito visivel
    // pos-aprovacao: se a materializacao crashar depois (agent invalido, protected path,
    // CRUD), o plano JA esta legivel em arquivo e o run continua recuperavel. Best-effort
    // (emitPlanArtifacts engole erro de escrita) e idempotente no resume (re-grava o
    // mesmo conteudo; muda so quando o plano muda em replan). parallelGroups e PURO
    // (partitionSprintsForParallel), entao chega aqui sem risco de throw.
    emitPlanArtifacts(
      { registerArtifact: deps.crud.registerArtifact, generateId: () => generateId('dwfa') },
      { runId: ctx.runId, runDir: ctx.runDir, plan, parallelGroups },
    );

    // F5b: prepara EAGER as worktrees das sprints que vao PARALELIZAR (batches com
    // mais de 1 sprint), antes dos writers correrem; o runner persiste via F5a.
    // Sprints em batch de 1 ficam na worktree unica do run (sequencial). AGUARDA
    // para garantir que `resolveSprintCwd` ache a worktree quando o writer chegar.
    if (ctx.prepareSprintWorktrees) {
      const parallelIdxs: number[] = [];
      for (const g of parallelGroups) {
        if (g.sprintIds.length <= 1) continue;
        for (const sid of g.sprintIds) {
          const idx = Number(/^s(\d+)$/.exec(sid)?.[1]);
          if (Number.isInteger(idx)) parallelIdxs.push(idx);
        }
      }
      if (parallelIdxs.length > 0) {
        try {
          await ctx.prepareSprintWorktrees(parallelIdxs);
        } catch (err) {
          logger.warn(
            { err, runId: ctx.runId, parallelIdxs },
            'falha ao preparar worktrees de sprint (degrada para sequencial)',
          );
        }
      }
    }

    // 3. IDEMPOTENCIA (resume): mesma versao+hash = no-op; hash diferente na
    // mesma versao = inconsistencia FATAL (sec 5.1). Esta e a guarda interna que,
    // junto com a chave de replay do journal, garante "materialize NAO insere nodes
    // 2x" (sec 3.2): hidratada de `priorMaterialized`, o resume re-valida o MESMO
    // plano, cai aqui e devolve o resultado sem re-tocar o DB.
    const prior = materialized.get(plan.planVersion);
    if (prior) {
      if (prior.planHash !== plan.planHash) {
        throw new WorkflowHostFatalError(
          'policy-invalid',
          `materializeSprintPlan: planVersion ${plan.planVersion} ja materializada com hash diferente (esperado ${prior.planHash}, recebido ${plan.planHash}) - inconsistencia`,
        );
      }
      // Re-grava a entrada de journal desta posicao (idempotente por callIndex) para
      // manter o prefixo coerente quando o resume reusa via map sem re-executar.
      recordJournalCall(materializeClaim.callIndex, materializeKey, {
        sideEffectKey: `materialize#${plan.planVersion}#${plan.planHash}`,
      });
      return { sprints: prior.sprintNodeIds, planVersion: plan.planVersion, parallelGroups };
    }

    // Pre-condicoes do fluxo de sprints: sem a fabrica de nodes ou a CRUD de
    // runtime, a materializacao nao tem como expandir/persistir o grafo. Erro
    // estrutural controlado (plano valido, host nao montado pro fluxo de sprints).
    if (!ctx.buildSprintNodes) {
      throw new WorkflowHostFatalError(
        'policy-invalid',
        'materializeSprintPlan: buildSprintNodes nao injetado (host nao configurado para o fluxo de sprints)',
      );
    }
    // FIX-F1b: PREFERE o helper combinado TRANSACIONAL quando presente (db.ts roda
    // os 4 passos num unico db.transaction() = tudo-ou-nada). Fallback para as 4
    // callbacks soltas legadas (testes antigos que so as injetam): mesma ordem,
    // mas sem atomicidade entre passos.
    const crudMaterialize = deps.crud.materializeSprintPlan;
    const crudCreateNodes = deps.crud.createNodes;
    const crudUpdateDefinition = deps.crud.updateDefinition;
    const crudPersistSprints = deps.crud.persistSprints;
    if (
      !crudMaterialize &&
      (!crudCreateNodes || !crudUpdateDefinition || !crudPersistSprints)
    ) {
      throw new WorkflowHostFatalError(
        'policy-invalid',
        'materializeSprintPlan: CRUD de runtime (materializeSprintPlan combinada OU createNodes/updateDefinition/persistSprints) nao injetada (host nao configurado para o fluxo de sprints)',
      );
    }
    const definitionId = ctx.definitionId;
    if (!definitionId) {
      throw new WorkflowHostFatalError(
        'policy-invalid',
        'materializeSprintPlan: ctx.definitionId ausente (sem definition nao ha onde gravar os nodes de dev)',
      );
    }

    const maxDevRounds = effectiveMaxDevRounds(ctx);
    const { manifestNodes, createInputs, sprintNodeIds } = ctx.buildSprintNodes(plan, {
      maxDevRounds,
    });

    // 1. VALIDA o grafo expandido como PACOTE RUNTIME (sec 5.1). Monta um manifest
    // candidato (manifest atual + nodes novos) e roda o validador estatico. Plano
    // invalido NUNCA vira nodes (senao fura o modelo de permissao).
    const candidateManifest: DynamicWorkflowManifest = {
      ...ctx.manifest,
      nodes: [...ctx.manifest.nodes, ...manifestNodes],
    };
    const validationInput: ValidateWorkflowPackageInput = {
      // O grafo dinamico nao passa pelo compiler do .js (o .js ja foi validado no
      // build); validamos o MANIFEST como contrato + os grants. workflowJsSource
      // vazio so exercita as regras de manifest/node (o compiler reporta o vazio,
      // mas filtramos os codigos de compiler abaixo).
      workflowJsSource: '',
      manifest: candidateManifest,
      catalogAgentIds: ctx.catalogAgentIds,
      schemaFileNames: ctx.schemaFileNames,
    };
    const report = validateWorkflowPackage(validationInput);
    // Filtra issues que sao do COMPILER do .js (nao aplicaveis ao grafo dinamico,
    // que nao tem fonte aqui) e os warnings; so erros de MANIFEST/NODE bloqueiam.
    const blocking = report.issues.filter(
      (i) => i.severity === 'error' && !COMPILER_ONLY_ISSUE_CODES.has(i.code),
    );
    if (blocking.length > 0) {
      const detail = blocking.map((i) => `${i.code}: ${i.message}`).join('; ');
      throw new WorkflowHostFatalError(
        'policy-invalid',
        `materializeSprintPlan: grafo expandido invalido como pacote runtime (${detail})`,
      );
    }

    // Containment EXTRA (sec 5.1): writeSetHint/writeSet dos nodes novos nao podem
    // tocar protected paths do run (defesa alem do validateWorkflowPackage, que
    // nao conhece os protectedPaths do bundle). Plano invalido NUNCA vira nodes.
    const protectedHit = findProtectedWriteSetHit(manifestNodes, ctx.protectedPaths ?? []);
    if (protectedHit) {
      throw new WorkflowHostFatalError(
        'policy-invalid',
        `materializeSprintPlan: node '${protectedHit.nodeId}' escreve em path protegido '${protectedHit.path}' (sec 5.1)`,
      );
    }

    // 2. Efeito TRANSACIONAL (FIX-F1b: tudo-ou-nada de verdade). Ordem: (a) manifest
    // em memoria, (b) DB nodes + definition + sprint-meta + sprints num UNICO
    // db.transaction() (helper combinado), (d) plan ref no run, (e) wall timeout +
    // evento UI. Se a CRUD lancar, propaga FATAL (o runner trata; o manifest-memoria
    // ja refletiu, mas o resume re-roda o .js do topo e a idempotencia hidratada do
    // DB reusa o cache - nada de meio-gravado no DB porque a transacao faz rollback).
    // (a) manifest em memoria: nodeById + manifest.nodes (o agent() de dev clampa
    // contra o manifest expandido - regra de :634 intacta).
    for (const node of manifestNodes) {
      ctx.manifest.nodes.push(node);
      nodeById.set(node.id, node);
    }
    // (b) DB: nodes + definition + sprint-meta + sprints. Monta o payload comum.
    const definitionPatch: DynamicWorkflowDefinitionPatch = {
      manifestJson: JSON.stringify(ctx.manifest),
      manifestHash: createHash('sha256')
        .update(JSON.stringify(ctx.manifest))
        .digest('hex'),
    };
    const nodeSprintMeta = manifestNodes
      .filter((node) => node.sprintId !== undefined)
      .map((node) => ({
        nodeId: node.id,
        patch: { sprintId: node.sprintId, roundIndex: node.roundIndex ?? null },
      }));
    const sprintUpserts: DynamicWorkflowSprintUpsertInput[] = plan.sprints.map((s) => ({
      runId: ctx.runId,
      sprintId: s.id,
      planVersion: plan.planVersion,
      planHash: plan.planHash,
      sprintIndex: s.index,
      name: s.name,
      coderAgentId: s.coderAgentId ?? null,
      validatorAgentIds: s.validatorAgentIds,
      features: s.features,
      writeSetHint: s.writeSetHint,
      dependencies: s.dependencies,
      maxRounds: s.maxRounds,
    }));
    if (crudMaterialize) {
      // Caminho TRANSACIONAL: os 4 passos num unico db.transaction() (rollback em
      // falha parcial). FIX-F1b: corrige o DB meio-gravado.
      crudMaterialize({
        definitionId,
        nodes: createInputs,
        definitionPatch,
        nodeSprintMeta,
        sprints: sprintUpserts,
      });
    } else {
      // Fallback legado (sem atomicidade): so quando o host nao recebeu a combinada
      // (testes antigos com as 4 soltas). Mesma ordem do contrato.
      crudCreateNodes!(definitionId, createInputs);
      crudUpdateDefinition!(definitionId, definitionPatch);
      const setNodeSprintMeta = deps.crud.setNodeSprintMeta;
      if (setNodeSprintMeta) {
        for (const meta of nodeSprintMeta) {
          setNodeSprintMeta(definitionId, meta.nodeId, meta.patch);
        }
      }
      crudPersistSprints!(sprintUpserts);
    }
    // (d) plan_hash/plan_version do run corrente no input_json (nivel de run).
    persistPlanRefOnRun(deps, ctx, plan.planVersion, plan.planHash);
    // (e) recalcula o wall timeout proporcional aos nodes materializados (sec 5.1).
    ctx.recalcWallTimeout?.(ctx.manifest);

    materialized.set(plan.planVersion, {
      planHash: plan.planHash,
      sprintNodeIds,
    });

    deps.emit({
      runId: ctx.runId,
      type: 'sprint-plan-materialized',
      payload: {
        planVersion: plan.planVersion,
        planHash: plan.planHash,
        sprints: sprintNodeIds.length,
        nodes: manifestNodes.length,
      },
    });

    // P0-RECOVERY (SM-22 task 2) / SM-26: plan.md + sprints.json JA foram gravados no
    // INICIO desta funcao (antes de buildSprintNodes/validacao/transacao), exatamente
    // para sobreviver a um crash da materializacao. Aqui nao re-gravamos: o estado
    // autoritativo agora esta no DB e os arquivos legiveis ja estao em disco desde a
    // entrada (REGRA MAXIMA: o trabalho do plano nunca se perde).

    // APPEND no journal: efeito lateral aplicado (nodes inseridos). A `sideEffectKey`
    // amarra a chave de idempotencia (versao+hash); no resume com prefixo intacto o
    // ramo `prior` acima ja faz o no-op (nao insere 2x).
    recordJournalCall(materializeClaim.callIndex, materializeKey, {
      sideEffectKey: `materialize#${plan.planVersion}#${plan.planHash}`,
    });

    return { sprints: sprintNodeIds, planVersion: plan.planVersion, parallelGroups };
  }

  // --- wrappers que decodificam o arg cru do protocolo do sandbox --------

  return {
    phase: (arg) => phase(arg),
    // O `agent()` real (caminho do child) passa pelo semaforo global do host:
    // enforca `manifest.parallelism.maxConcurrentAgents` mesmo quando o script
    // nao passa `maxConcurrency` a `parallel()` (SPEC 7.3 secao 9 - DEFECT-1).
    agent: (arg) => agentSemaphore.run(() => runAgentNode(arg as AgentPrimitiveArg)),
    // CAMINHO MORTO para o child REAL (DEFECT-1): parallel/pipeline rodam local
    // no processo filho e nunca chegam aqui como `call`. Mantidos so para uso
    // DIRETO in-process (testes do host-api passam thunks/stages que sao funcoes
    // JS reais - structured clone os descartaria se cruzassem o IPC).
    parallel: (arg) => {
      const a = arg as { thunks?: WorkflowThunk[]; options?: ParallelOptions };
      if (Array.isArray((arg as { thunks?: unknown }).thunks)) {
        return runParallel(a.thunks ?? [], a.options ?? {});
      }
      return runParallel([], a?.options ?? {});
    },
    pipeline: (arg) => {
      const a = arg as {
        items?: unknown[];
        stages?: Array<(item: unknown, index: number) => Promise<unknown> | unknown>;
      };
      return runPipeline(a?.items ?? [], a?.stages ?? []);
    },
    gate: (arg) => runGate(arg as GatePrimitiveArg),
    artifact: (arg) => runArtifact(arg as ArtifactPrimitiveArg),
    checkpoint: (arg) => runCheckpoint(arg as CheckpointPrimitiveArg),
    log: (arg) => runLog(arg),
    budget: (arg) => runBudget(arg),
    // SPEC-010 redesign sec 5.1: plano de sprints (manifest dinamico).
    validateSprintPlan: (arg) => runValidateSprintPlan(arg),
    materializeSprintPlan: (arg) => runMaterializeSprintPlan(arg),
    // F1-S3: green-check objetivo por rodada (host, NAO-BLOQUEANTE).
    greenCheck: (arg) => runGreenCheck(arg as GreenCheckPrimitiveArg),
  };
}

// ---------------------------------------------------------------------------
// Helpers livres (puros / com deps) - exportados para teste direto.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Plano de sprints (SPEC-010 redesign sec 3.1/5.1) - helpers PUROS.
// ---------------------------------------------------------------------------

/** Piso conservador de maxDevRounds quando o config do run nao informa (sec 6). */
const DEFAULT_MAX_DEV_ROUNDS = 3;
/** Teto duro de maxRounds por sprint (liveness: loop nao-convergente penduraria o run). */
export const MAX_DEV_ROUNDS_CEILING = 12;

/**
 * Codigos de issue que SO o compiler do `.js` emite (workflow-js-compiler). Na
 * materializacao o `.js` ja foi validado no build; validamos o MANIFEST como
 * pacote runtime sem re-rodar o compiler, entao filtramos estes codigos do
 * relatorio. Inclui o erro de "fonte vazia" e os do subset ESM/determinismo.
 */
const COMPILER_ONLY_ISSUE_CODES: ReadonlySet<string> = new Set([
  'subset-esm',
  'meta-literal',
  'run-export',
  'forbidden-api',
  'determinism',
  'empty-source',
  'parse-error',
  'compiler-error',
]);

/**
 * P0-RECOVERY (SM-22 task 2): renderiza o plano de sprints como MARKDOWN legivel
 * (plan.md), para o dono ler o plano fora do DB e para a aba Artefatos/Plano da UI.
 * E o ESPELHO humano do que foi materializado (autoritativo continua o DB); nunca
 * altera estado. PURA, exportada para teste.
 */
export function renderPlanMarkdown(
  plan: DynamicWorkflowSprintPlan,
  parallelGroups: Array<{ sprintIds: string[] }>,
): string {
  const lines: string[] = [];
  lines.push(`# Plano de sprints (versao ${plan.planVersion})`);
  lines.push('');
  lines.push(`- planVersion: ${plan.planVersion}`);
  lines.push(`- planHash: ${plan.planHash}`);
  lines.push(`- sprints: ${plan.sprints.length}`);
  const parallel = parallelGroups.filter((g) => g.sprintIds.length > 1);
  if (parallel.length > 0) {
    lines.push(
      `- batches paralelos: ${parallel.map((g) => `[${g.sprintIds.join(', ')}]`).join(' ')}`,
    );
  } else {
    lines.push('- execucao: sequencial (sem batches paralelos)');
  }
  lines.push('');
  for (const s of plan.sprints) {
    lines.push(`## ${s.id} - ${s.name}`);
    lines.push('');
    if (s.description) {
      lines.push(s.description);
      lines.push('');
    }
    lines.push(`- index: ${s.index}`);
    if (s.stack.length > 0) lines.push(`- stack: ${s.stack.join(', ')}`);
    lines.push(`- coder: ${s.coderAgentId}`);
    if (s.validatorAgentIds.length > 0) {
      lines.push(`- validadores: ${s.validatorAgentIds.join(', ')}`);
    }
    if (s.dependencies.length > 0) {
      lines.push(`- depende de: ${s.dependencies.join(', ')}`);
    }
    if (s.writeSetHint.length > 0) {
      lines.push(`- write set: ${s.writeSetHint.join(', ')}`);
    }
    lines.push(`- maxRounds: ${s.maxRounds}`);
    if (s.features.length > 0) {
      lines.push('');
      lines.push('### Features');
      lines.push('');
      for (const f of s.features) {
        lines.push(`- ${f.id}: ${f.name}`);
        for (const ac of f.acceptanceCriteria) {
          lines.push(`  - [ ] ${ac}`);
        }
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * P0-RECOVERY (SM-22 task 2): grava plan.md + sprints.json no run dir e registra
 * como artefatos (aparecem na aba Artefatos da UI). Best-effort: falha de escrita
 * NUNCA derruba a materializacao (o estado autoritativo ja foi para o DB). Reusa
 * `writeArtifact` (mesmo guard de path do run dir + registro em
 * dynamic_workflow_artifacts). Idempotente o suficiente: re-grava o mesmo conteudo
 * com novo id no resume; o conteudo so muda quando o plano muda (replan).
 */
export function emitPlanArtifacts(
  artDeps: WorkflowArtifactsDeps,
  input: {
    runId: string;
    runDir: string;
    plan: DynamicWorkflowSprintPlan;
    parallelGroups: Array<{ sprintIds: string[] }>;
  },
): void {
  const meta = { planVersion: input.plan.planVersion, planHash: input.plan.planHash };
  try {
    writeArtifact(artDeps, {
      runId: input.runId,
      runDir: input.runDir,
      relativePath: 'plan.md',
      content: renderPlanMarkdown(input.plan, input.parallelGroups),
      kind: 'plan',
      metadata: meta,
    });
  } catch (err) {
    logger.warn({ err, runId: input.runId }, 'falha ao gravar plan.md (ignorado)');
  }
  try {
    writeArtifact(artDeps, {
      runId: input.runId,
      runDir: input.runDir,
      relativePath: 'sprints.json',
      content: JSON.stringify(
        {
          planVersion: input.plan.planVersion,
          planHash: input.plan.planHash,
          parallelGroups: input.parallelGroups,
          sprints: input.plan.sprints,
        },
        null,
        2,
      ),
      kind: 'sprints',
      metadata: meta,
    });
  } catch (err) {
    logger.warn({ err, runId: input.runId }, 'falha ao gravar sprints.json (ignorado)');
  }
}

// ---------------------------------------------------------------------------
// Green-check (F1-S3) - helpers PUROS.
// ---------------------------------------------------------------------------

/**
 * Id simbolico do "pseudo-gate" do green-check usado SO na chamada de
 * `ctx.resolveGateChecks` (o resolver assina `(checks, gateId)`). NAO existe gate
 * com este id no manifest; o green-check nunca chama o runGate nem persiste decisao.
 */
export const GREEN_CHECK_PSEUDO_GATE_ID = '__green-check__';

/**
 * Conjunto DEFAULT de checks do green-check (F1-S3) quando o `.js` nao passa os
 * seus. Comandos SIMBOLICOS no MESMO formato dos checks de gate (o resolver os
 * concretiza com cwd/baseline). `typecheck`+`test` sempre; `build` so na rodada
 * candidata a convergencia COM build script (Q1 da SPEC). O `baselineRef` deixa o
 * resolver puxar o maxErrors do bundle (typecheck/test sao vermelhos por design no
 * baseline; o veredito e por DELTA, nao zero). O `build` exige exit 0 (sem baseline).
 */
export function defaultGreenCheckSpecs(wantsBuild: boolean): GateCheckSpec[] {
  const specs: GateCheckSpec[] = [
    {
      kind: 'command',
      id: 'green-check:typecheck',
      command: 'npm run typecheck',
      baselineRef: 'context-bundle.baselineResults',
    } as unknown as GateCheckSpec,
    {
      kind: 'command',
      id: 'green-check:test',
      command: 'npm run test',
      baselineRef: 'context-bundle.baselineResults',
    } as unknown as GateCheckSpec,
  ];
  if (wantsBuild) {
    specs.push({
      kind: 'command',
      id: 'green-check:build',
      command: 'npm run build',
    } as unknown as GateCheckSpec);
  }
  return specs;
}

/**
 * Mapeia UM check vermelho do green-check para o FINDINGS_SCHEMA (`severity/where/
 * problem/fix`) que o set de convergencia do dev-loop (`devBlockersOf`) consome.
 * Sempre P1 deterministico (typecheck X / test Y vermelho), espelhando como o
 * `validateSprintPlan` injeta erro deterministico como finding P1.
 */
export function greenCheckFindingOf(check: GateCheckResult): GreenCheckFinding {
  const where =
    typeof check.detail?.command === 'string'
      ? (check.detail.command as string)
      : check.id;
  return {
    severity: 'P1',
    where,
    problem: `green-check: ${check.kind} '${check.id}' vermelho${
      check.reason ? ` (${check.reason})` : ''
    }`,
    fix: 'rode o comando de verificacao localmente e conserte ate ficar verde (o host re-roda a cada rodada)',
  };
}

/** maxDevRounds efetivo do run (config -> piso), clampado ao teto duro. */
function effectiveMaxDevRounds(ctx: HostApiRunContext): number {
  const raw = ctx.sprintPlanConfig?.maxDevRounds;
  const v =
    typeof raw === 'number' && Number.isFinite(raw) && raw >= 1
      ? Math.floor(raw)
      : DEFAULT_MAX_DEV_ROUNDS;
  return Math.min(v, MAX_DEV_ROUNDS_CEILING);
}

/** Extrai o array cru de sprints do arg da primitiva (aceita `[...]` ou `{ sprints }`). */
function extractRawSprints(arg: unknown): unknown[] {
  if (Array.isArray(arg)) return arg;
  if (arg && typeof arg === 'object' && Array.isArray((arg as { sprints?: unknown }).sprints)) {
    return (arg as { sprints: unknown[] }).sprints;
  }
  return [];
}

function planError(code: string, message: string, sprintId?: string): PlanValidationError {
  return sprintId ? { sprintId, code, message } : { code, message };
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

/**
 * Normaliza e valida o plano CRU do Planner (sec 3.1/5.1). PURO, NUNCA throw.
 * Aplica defaults (writeSetHint=[], maxRounds=maxDevRounds, dependencies=[]),
 * coage tipos e acumula erros legiveis. O planVersion/planHash sao atribuidos
 * pelo chamador (host-computed). Retorna os `PlannedSprint` normalizados E os
 * erros; o chamador decide ok/errors.
 */
export function normalizeAndValidatePlan(
  rawSprints: unknown[],
  opts: {
    maxDevRounds: number;
    catalogAgentIds: string[] | null;
    projectPath?: string;
  },
): { normalized: PlannedSprint[]; errors: PlanValidationError[] } {
  const errors: PlanValidationError[] = [];
  const normalized: PlannedSprint[] = [];
  const catalog = opts.catalogAgentIds ? new Set(opts.catalogAgentIds) : null;

  if (!Array.isArray(rawSprints) || rawSprints.length === 0) {
    errors.push(planError('plan-empty', 'plano sem sprints (esperado ao menos uma sprint)'));
    return { normalized, errors };
  }

  const seenIds = new Set<string>();
  rawSprints.forEach((raw, idx) => {
    const s = (raw ?? {}) as Record<string, unknown>;
    const id = typeof s.id === 'string' && s.id.length > 0 ? s.id : `s${idx}`;
    if (seenIds.has(id)) {
      errors.push(planError('sprint-id-duplicate', `id de sprint duplicado: '${id}'`, id));
    }
    seenIds.add(id);

    if (typeof s.name !== 'string' || s.name.length === 0) {
      errors.push(planError('sprint-name-missing', `sprint '${id}' sem name`, id));
    }
    if (typeof s.description !== 'string' || s.description.length === 0) {
      errors.push(planError('sprint-description-missing', `sprint '${id}' sem description`, id));
    }
    const coderAgentId = typeof s.coderAgentId === 'string' ? s.coderAgentId : '';
    if (!coderAgentId) {
      errors.push(planError('coder-missing', `sprint '${id}' sem coderAgentId`, id));
    } else if (catalog && !catalog.has(coderAgentId)) {
      errors.push(
        planError('coder-not-in-catalog', `coderAgentId '${coderAgentId}' da sprint '${id}' nao esta ativo no catalogo`, id),
      );
    }

    // validatorAgentIds: default = os 3 validadores de codigo (sec 3.1/4.1) quando
    // o Planner nao especifica; trocaveis por sprint (D-3). A fabrica materializa UM
    // node por agente desta lista (sec 5.1), por isso o default precisa ser nao-vazio.
    const rawValidatorAgentIds = asStringArray(s.validatorAgentIds);
    const validatorAgentIds =
      rawValidatorAgentIds.length > 0
        ? rawValidatorAgentIds
        : [...DEV_DEFAULT_VALIDATOR_AGENT_IDS];
    if (catalog) {
      for (const v of validatorAgentIds) {
        if (!catalog.has(v)) {
          errors.push(
            planError('validator-not-in-catalog', `validatorAgentId '${v}' da sprint '${id}' nao esta ativo no catalogo`, id),
          );
        }
      }
    }

    // features: cada uma com acceptanceCriteria NAO-VAZIO (sec 3.1).
    const featuresRaw = Array.isArray(s.features) ? s.features : [];
    if (featuresRaw.length === 0) {
      errors.push(planError('features-empty', `sprint '${id}' sem features`, id));
    }
    const features: PlannedSprintFeature[] = featuresRaw.map((f, fi) => {
      const fr = (f ?? {}) as Record<string, unknown>;
      const fid = typeof fr.id === 'string' && fr.id.length > 0 ? fr.id : `${id}-f${fi}`;
      const fname = typeof fr.name === 'string' ? fr.name : '';
      const ac = asStringArray(fr.acceptanceCriteria).filter((c) => c.trim().length > 0);
      if (ac.length === 0) {
        errors.push(
          planError('acceptance-criteria-missing', `feature '${fid}' da sprint '${id}' sem acceptanceCriteria verificavel`, id),
        );
      }
      return { id: fid, name: fname, acceptanceCriteria: ac };
    });

    // maxRounds: default = maxDevRounds; fora do limite [1, teto] reprova.
    let maxRounds = opts.maxDevRounds;
    if (s.maxRounds !== undefined) {
      const m = Number(s.maxRounds);
      if (!Number.isFinite(m) || m < 1 || m > MAX_DEV_ROUNDS_CEILING) {
        errors.push(
          planError('max-rounds-out-of-range', `sprint '${id}' com maxRounds fora do limite [1, ${MAX_DEV_ROUNDS_CEILING}]: ${String(s.maxRounds)}`, id),
        );
      } else {
        maxRounds = Math.floor(m);
      }
    }

    const writeSetHint = asStringArray(s.writeSetHint);
    // writeSetHint contido no projeto: nada absoluto nem `..` (sec 5.1).
    for (const w of writeSetHint) {
      if (w.startsWith('/') || w.startsWith('~') || w.split(/[\\/]+/).includes('..')) {
        errors.push(
          planError('writeset-hint-escape', `sprint '${id}' com writeSetHint fora do projeto: '${w}'`, id),
        );
      }
    }

    normalized.push({
      id,
      index: typeof s.index === 'number' ? s.index : idx,
      name: typeof s.name === 'string' ? s.name : '',
      description: typeof s.description === 'string' ? s.description : '',
      stack: asStringArray(s.stack),
      coderAgentId,
      validatorAgentIds,
      features,
      writeSetHint,
      dependencies: asStringArray(s.dependencies),
      maxRounds,
    });
  });

  // dependencias: existencia + sem ciclo (sec 5.1). Roda sobre o conjunto de ids.
  const idSet = new Set(normalized.map((s) => s.id));
  for (const s of normalized) {
    for (const dep of s.dependencies) {
      if (!idSet.has(dep)) {
        errors.push(planError('dependency-unknown', `sprint '${s.id}' depende de '${dep}' inexistente`, s.id));
      }
    }
  }
  const cycle = findDependencyCycle(normalized);
  if (cycle) {
    errors.push(planError('dependency-cycle', `ciclo de dependencia entre sprints: ${cycle.join(' -> ')}`));
  }

  return { normalized, errors };
}

/** DFS de ciclo no grafo de dependencias de sprints; devolve o ciclo ou null. */
function findDependencyCycle(sprints: PlannedSprint[]): string[] | null {
  const byId = new Map(sprints.map((s) => [s.id, s]));
  const WHITE = 0,
    GRAY = 1,
    BLACK = 2;
  const color = new Map<string, number>();
  for (const s of sprints) color.set(s.id, WHITE);
  const stack: string[] = [];

  function visit(id: string): string[] | null {
    color.set(id, GRAY);
    stack.push(id);
    const node = byId.get(id);
    for (const dep of node?.dependencies ?? []) {
      if (!byId.has(dep)) continue; // dependencia inexistente ja reportada
      const c = color.get(dep) ?? WHITE;
      if (c === GRAY) {
        const from = stack.indexOf(dep);
        return [...stack.slice(from), dep];
      }
      if (c === WHITE) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(id, BLACK);
    return null;
  }

  for (const s of sprints) {
    if ((color.get(s.id) ?? WHITE) === WHITE) {
      const found = visit(s.id);
      if (found) return found;
    }
  }
  return null;
}

/**
 * planHash CANONICO sobre o plano NORMALIZADO, EXCLUINDO o proprio planHash
 * (recebe so `{ sprints }`, sec 3.1: nao auto-referencial). Ordena chaves para
 * estabilidade independente da ordem de serializacao do modelo.
 */
export function computeCanonicalPlanHash(sprints: PlannedSprint[]): string {
  const canonical = sprints
    .map((s) => ({
      id: s.id,
      index: s.index,
      name: s.name,
      description: s.description,
      stack: [...s.stack],
      coderAgentId: s.coderAgentId,
      validatorAgentIds: [...s.validatorAgentIds],
      features: s.features.map((f) => ({
        id: f.id,
        name: f.name,
        acceptanceCriteria: [...f.acceptanceCriteria],
      })),
      writeSetHint: [...s.writeSetHint].sort(),
      dependencies: [...s.dependencies].sort(),
      maxRounds: s.maxRounds,
    }))
    .sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
  return createHash('sha256').update(JSON.stringify({ sprints: canonical })).digest('hex');
}

/**
 * Detecta um node novo cujo writeSet toca um path protegido do run (containment
 * extra alem do validateWorkflowPackage, sec 5.1). Match por prefixo de segmento
 * (igual a politica de containment dos writers). Devolve o primeiro hit ou null.
 */
export function findProtectedWriteSetHit(
  nodes: DynamicWorkflowManifestNode[],
  protectedPaths: string[],
): { nodeId: string; path: string } | null {
  if (protectedPaths.length === 0) return null;
  for (const node of nodes) {
    for (const w of node.writeSet ?? []) {
      for (const p of protectedPaths) {
        if (w === p || w.startsWith(`${p}/`) || p.startsWith(`${w}/`)) {
          return { nodeId: node.id, path: w };
        }
      }
    }
  }
  return null;
}

/**
 * Registra plan_hash/plan_version do run corrente (nivel de run, sec 10). A
 * definition ja carrega o manifest expandido + manifest_hash; aqui emitimos o
 * evento `sprint-plan-ref` para o snapshot/UI/activity acompanharem a versao
 * corrente. A persistencia denormalizada por linha vive na tabela
 * dynamic_workflow_sprints (plan_hash/plan_version por sprint, sec 5.1). Ver
 * openConcerns para a gravacao do plan-ref no input_json do run, se desejada.
 */
function persistPlanRefOnRun(
  deps: HostApiDeps,
  ctx: HostApiRunContext,
  planVersion: number,
  planHash: string,
): void {
  deps.emit({
    runId: ctx.runId,
    type: 'sprint-plan-ref',
    payload: { planVersion, planHash },
  });
}

// ---------------------------------------------------------------------------
// Clamp dos grants contra o manifest (TETO) - SPEC 8.3 / DEFECT-6 ITEM 2.
//
// O `workflow.js` (coordinator) roda no vm como codigo NAO-CONFIAVEL e pode
// passar `arg.X` arbitrario para `agent()`. O manifest pre-expandido e a unica
// fonte de autoridade: o script SO pode estreitar, nunca ampliar. Estas funcoes
// sao PURAS e exportadas para teste direto (um arg malicioso contra um manifest
// read-only tem de resultar em policy efetiva read-only/negada, nunca escalada).
// ---------------------------------------------------------------------------

/**
 * `access` clampado: read-only e o piso. So vira workspace-write se o MANIFEST
 * concedeu workspace-write. Um `arg.access = 'workspace-write'` contra um
 * manifest read-only (ou sem access) permanece read-only. Manifest sem access =
 * default da plataforma read-only (8.3).
 */
export function clampAccess(
  argAccess: DynamicWorkflowNodeAccess | undefined,
  manifestAccess: DynamicWorkflowNodeAccess | undefined,
): DynamicWorkflowNodeAccess {
  const ceiling: DynamicWorkflowNodeAccess = manifestAccess ?? 'read-only';
  // So existe uma escalada possivel (read-only -> workspace-write). O teto so
  // libera write quando o manifest tem write E o arg tambem quer write.
  if (ceiling === 'workspace-write' && argAccess === 'workspace-write') {
    return 'workspace-write';
  }
  return 'read-only';
}

/**
 * Lista clampada: intersecao do que o arg pediu com o que o manifest concedeu
 * (ordem do MANIFEST, dedup). O arg so pode ESTREITAR; itens fora do teto sao
 * descartados. Manifest sem a lista (undefined) = nenhum grant concedido =
 * resultado vazio (deny-by-default 8.3), independente do que o arg trouxe. Quando
 * o arg nao refina (undefined), herda o teto do manifest na integra.
 */
export function clampList(
  argList: string[] | undefined,
  manifestList: string[] | undefined,
): string[] {
  const ceiling = manifestList ?? [];
  if (ceiling.length === 0) return [];
  if (argList === undefined) return [...ceiling];
  const requested = new Set(argList);
  // Intersecao mantendo a ordem do teto (manifest); dedup natural pela lista do
  // manifest ja ser o universo permitido.
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of ceiling) {
    if (requested.has(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Flag booleana clampada (AND): so fica `true` se o MANIFEST concedeu E o arg
 * pediu. `arg.allowBash = true` contra um manifest sem allowBash continua false.
 * Quando o arg nao opina (undefined), herda o teto do manifest.
 */
export function clampFlag(
  argFlag: boolean | undefined,
  manifestFlag: boolean | undefined,
): boolean {
  const ceiling = manifestFlag === true;
  if (!ceiling) return false;
  // teto permite; o arg pode manter (default herda o teto) ou rebaixar para false.
  return argFlag !== false;
}

/**
 * Teto de recurso (timeoutMs/costCeilingUsd) clampado: o arg so pode ENCOLHER o
 * limite do manifest, nunca estende-lo. Sem limite no manifest (undefined) =
 * herda o que o arg pediu (o manifest nao impos teto). Valores <=0 do arg sao
 * ignorados (nao "destravam" o teto). undefined no arg = usa o do manifest.
 */
export function clampCeiling(
  argValue: number | undefined,
  manifestValue: number | undefined,
): number | undefined {
  const argOk = typeof argValue === 'number' && Number.isFinite(argValue) && argValue > 0;
  const manifestOk =
    typeof manifestValue === 'number' && Number.isFinite(manifestValue) && manifestValue > 0;
  if (manifestOk && argOk) return Math.min(argValue, manifestValue);
  if (manifestOk) return manifestValue;
  // Sem teto no manifest: o arg pode propor o seu (nao ha o que estourar). Mantem
  // o comportamento legado (arg ?? manifest) para limites nao declarados.
  return argOk ? argValue : manifestValue;
}

/**
 * SM-49: extrai a action de redev de um `sideEffectKey` de gate journalado
 * (`gate#<id>#approved#<by>#redev:<action>`). Devolve a action (`redev`/`replan`)
 * quando o approve carregava um redev, ou null caso contrario. Usado no resume para
 * reconstruir o decisionPayload.action e o `.js` re-tomar o ramo de redev na mesma
 * ordem (determinismo do journal). PURA.
 */
export function parseGateRedevAction(sideEffectKey: string): string | null {
  const marker = '#redev:';
  const at = sideEffectKey.lastIndexOf(marker);
  if (at < 0) return null;
  const action = sideEffectKey.slice(at + marker.length);
  return action.length > 0 ? action : null;
}

/** true se o gate cobre a entrega (kind:'delivery', ou heuristica de posicao/id legada). */
export function isFinalGate(
  gate: DynamicWorkflowManifestGate,
  manifest: DynamicWorkflowManifest,
): boolean {
  if (gate.mode !== 'human' && gate.mode !== 'orchestrator') return false;
  // SPEC-010 redesign sec 4: o gate de ENTREGA passa a ser reconhecido por
  // NATUREZA (`kind:'delivery'`), nao por posicao. Um `plan-review` NUNCA conta
  // como gate final (mesmo sendo humano), pois e a pausa opcional pos-plano.
  if (gate.kind === 'delivery') return true;
  if (gate.kind === 'plan-review') return false;
  // Heuristica LEGADA (gates sem `kind`, templates pre-redesign): o gate final e
  // o que bloqueia 'merge'/'delivery' ou cujo id e 'gate-global'/'gate-final',
  // OU o ultimo gate humano declarado. Ignora gates `kind:'plan-review'` ao
  // computar "o ultimo" (eles nunca sao final).
  if (gate.id === 'gate-global' || gate.id === 'gate-final') return true;
  const finalCandidates = manifest.gates.filter(
    (g) =>
      (g.mode === 'human' || g.mode === 'orchestrator') &&
      g.kind !== 'plan-review',
  );
  return (
    finalCandidates.length > 0 &&
    finalCandidates[finalCandidates.length - 1].id === gate.id
  );
}

/** Parseia o output textual do agente em objeto (FINDINGS/impl schema); cru se nao for JSON. */
export function parseNodeOutput(output: string): unknown {
  if (!output || output.trim().length === 0) return { output: '' };
  try {
    return JSON.parse(output);
  } catch {
    // Output nao-JSON: o adapter ja validou schema quando exigido; aqui o node
    // pode ser texto livre. Devolve um envelope com o texto.
    return { output };
  }
}

/**
 * SM-6: extrai o VERDICT de um output de validador (shape VALIDATOR_SCHEMA:
 * `{ verdict: pass|fail|needs-work, findings: [{severity,...}] }`) para o log
 * estruturado de auditoria. DEFENSIVA: `value` e unknown (pode ser texto livre de
 * um node sem schema); retorna null quando nao tem o shape de validador, para o
 * caller nao logar verdict de quem nao e validador. `blockers` = findings P1/P2
 * (os acionaveis que alimentam o fix loop, mesma regra de actionableOf no template).
 */
function extractValidatorVerdict(
  value: unknown,
): { verdict: string; findingsTotal: number; blockers: number } | null {
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.verdict !== 'string' || !Array.isArray(obj.findings)) return null;
  const findings = obj.findings as Array<unknown>;
  const blockers = findings.filter((f) => {
    if (!f || typeof f !== 'object') return false;
    const sev = (f as Record<string, unknown>).severity;
    return sev === 'P1' || sev === 'P2';
  }).length;
  return { verdict: obj.verdict, findingsTotal: findings.length, blockers };
}

/** Serializa o `data` do artifact conforme o type (markdown = string; default JSON). */
function serializeArtifactData(type: string | undefined, data: unknown): string {
  if (type === 'markdown' || type === 'md' || type === 'text') {
    return typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  }
  return JSON.stringify(data, null, 2);
}

/** Persiste uma decisao de gate via CRUD injetada (AC-17). */
function persistGateDecision(
  deps: HostApiDeps,
  ctx: HostApiRunContext,
  input: {
    gateId: string;
    mode: DynamicWorkflowGateMode;
    decision: DynamicWorkflowGateDecisionValue;
    decidedBy: string;
    reason?: string;
    payload?: unknown;
  },
): void {
  const generateId = deps.generateId ?? defaultGenerateId;
  deps.crud.insertGateDecision({
    id: generateId('dwfg'),
    runId: ctx.runId,
    gateId: input.gateId,
    mode: input.mode,
    decision: input.decision,
    decidedBy: input.decidedBy,
    reason: input.reason ?? null,
    payloadJson: JSON.stringify(input.payload ?? {}),
  });
}

/** Persiste um checkpoint de node via o servico de checkpoints (com deps do host). */
function persistNodeCheckpoint(
  deps: HostApiDeps,
  ctx: HostApiRunContext,
  input: {
    nodeId: string;
    attempt: number;
    state: unknown;
    inputHash: string;
    schemaRef: string | null;
    agentId: string;
    worktreeCommitSha: string | null;
  },
): void {
  const cpDeps: WorkflowCheckpointsDeps = {
    getRunCheckpoint: deps.crud.getRunCheckpoint,
    persistRunCheckpoint: deps.crud.persistRunCheckpoint,
    now: () => new Date((deps.now ?? defaultNow)()),
  };
  saveNodeCheckpoint(cpDeps, {
    runId: ctx.runId,
    runDir: ctx.runDir,
    nodeId: input.nodeId,
    attempt: input.attempt,
    state: input.state,
    inputHash: input.inputHash,
    schemaRef: input.schemaRef,
    agentId: input.agentId,
    worktreeCommitSha: input.worktreeCommitSha,
  });
}
