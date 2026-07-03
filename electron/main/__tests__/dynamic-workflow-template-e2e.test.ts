/**
 * SPEC-010 redesign (FASE 4a) - e2e do PRIMEIRO TEMPLATE OFICIAL PLAN-DRIVEN
 * (adversarial-feature-delivery v2).
 *
 * Prova ponta-a-ponta o fluxo plan-driven (SPEC-010 redesign sec 2/4/5/5.1/6):
 *   Planejamento: planner -> validateSprintPlan -> 3 plan-validators paralelos ->
 *                 re-plan bounded -> materializeSprintPlan
 *   Desenvolvimento: por sprint -> coder -> validadores paralelos -> fix loop bounded
 *   Entrega: gate de entrega (humano OU orquestrador por autonomia) -> delivery.md
 *
 * O template CANONICO e semeado em disco (tmpdir injetado) por
 * `ensureWorkflowTemplatesSeeded`, lido de volta, COMPILADO pelo
 * workflow-js-compiler (provando o subset ESM da secao 15) e TRANSFORMADO para o
 * vm. Roda no SANDBOX REAL (child_process.fork via `createNodeForkFactory`, o
 * mesmo harness de fork dos demais e2e) com `parallel()` LOCAL no filho e as duas
 * primitivas novas (`validateSprintPlan`/`materializeSprintPlan`) proxiadas ao PAI.
 * O PAI stuba as primitivas para dirigir os cenarios:
 *
 *  (A) CONVERGENCIA do PLANO + DEV: planner devolve { sprints }, validateSprintPlan
 *      normaliza/valida (ok), os 3 plan-validators convergem na r0 (so P3),
 *      materialize devolve os nodes por sprint, e o dev de cada sprint converge na
 *      r0 (validadores sem P1/P2). Gate de entrega humano (autonomia ausente =
 *      fallback). delivery.md gerado com hash.
 *
 *  (B) MAX_PLAN_ROUNDS: os plan-validators devolvem P1 em TODAS as rodadas -> o
 *      loop de planejamento roda as 3 rodadas e materializa o ultimo plano.
 *
 * Mais: contrato de ids dos nodes de dev (coder-s{S}-r{R}/validator-{axis}-s{S}-r{R}/
 * fix-s{S}-r{R}); manifest pre-expande SO planejamento (dev NAO entra no build);
 * 3 gates declarados (plan-review humano-estrito + 2 de entrega); fases FIXAS;
 * validadores read-only (AC-4); zero toque em pipes existentes (AC-1); seeder
 * idempotente.
 *
 * ABI-safe: nenhum import de better-sqlite3 / db.ts.
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  runWorkflowSandbox,
  createNodeForkFactory,
  type WorkflowSandboxResult,
} from '../dynamic-workflows/workflow-sandbox';
import {
  PROXIED_PRIMITIVES,
  type SandboxBudgetSnapshot,
} from '../dynamic-workflows/sandbox-protocol';
import {
  compileWorkflowJs,
  transformToVmSource,
} from '../dynamic-workflows/workflow-js-compiler';
import {
  ensureWorkflowTemplatesSeeded,
  loadSeededTemplate,
  workflowTemplateDir,
  computeTemplateContentHash,
  TEMPLATE_META_FILE,
  TEMPLATE_WORKFLOW_JS_FILE,
} from '../dynamic-workflows/templates';
import {
  ADVERSARIAL_FEATURE_DELIVERY_NAME,
  ADVERSARIAL_FEATURE_DELIVERY_VERSION,
  ADVERSARIAL_FEATURE_DELIVERY_MAX_PLAN_ROUNDS,
  ADVERSARIAL_FEATURE_DELIVERY_MAX_DEV_ROUNDS,
  ADVERSARIAL_FEATURE_DELIVERY_PHASES,
  WORKFLOW_JS_SOURCE,
  WORKFLOW_MANIFEST,
  WORKFLOW_SCHEMAS,
  plannerNodeId,
  planValidatorNodeId,
  planRoundValidatorNodeIds,
  planValidatorGroupId,
  plannerReplanNodeId,
  planReplanValidatorNodeIds,
  planValidatorReplanGroupId,
  devCoderNodeId,
  devValidatorNodeId,
  devRoundValidatorNodeIds,
  devFixNodeId,
  devRefuterNodeId,
  devValidatorGroupId,
  devSprintId,
  PLAN_VALIDATOR_AXES,
  GATE_PLAN_REVIEW_ID,
  GATE_DELIVERY_HUMAN_ID,
  GATE_DELIVERY_ORCHESTRATOR_ID,
  type TemplateManifest,
} from '../dynamic-workflows/templates/adversarial-feature-delivery';
import { validateWorkflowPackage } from '../dynamic-workflows/workflow-validator';
import {
  runBuilder,
  buildBuilderPrompt,
  seededTemplateToPackage,
} from '../dynamic-workflows/workflow-builder';
import type { DynamicWorkflowContextBundle } from '../dynamic-workflows/types';
import type { AgentExecutionResult } from '../agent-runtime/types';
import { DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID } from '../seed-agents/dynamic-workflow-sprint-planner';
import { DYNAMIC_WORKFLOW_PLAN_VALIDATOR_COVERAGE_ID } from '../seed-agents/dynamic-workflow-plan-validator-coverage';
import { DYNAMIC_WORKFLOW_PLAN_VALIDATOR_TOPOLOGY_ID } from '../seed-agents/dynamic-workflow-plan-validator-topology';
import { DYNAMIC_WORKFLOW_PLAN_VALIDATOR_CRITERIA_ID } from '../seed-agents/dynamic-workflow-plan-validator-criteria';
import { DYNAMIC_WORKFLOW_CODER_ID } from '../seed-agents/dynamic-workflow-coder';
import { DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID } from '../seed-agents/dynamic-workflow-validator-spec';
import { DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID } from '../seed-agents/dynamic-workflow-validator-regression';
import { DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID } from '../seed-agents/dynamic-workflow-validator-tests';

const BUDGET: SandboxBudgetSnapshot = { totalUsd: 50, spentUsd: 0 };

// ---------------------------------------------------------------------------
// tmp helpers
// ---------------------------------------------------------------------------

const tmpDirs: string[] = [];

function mkTmpRoot(prefix = 'lc-wf-tpl-e2e-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeTmpChild(name: string, contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-wf-tpl-child-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, contents);
  tmpDirs.push(dir);
  return file;
}

afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop();
    try {
      if (d) fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

// ---------------------------------------------------------------------------
// Child .cjs FIEL ao child real (proxy loop sobre PROXIED_PRIMITIVES, que JA
// inclui validateSprintPlan/materializeSprintPlan, + parallel/pipeline LOCAIS).
// ---------------------------------------------------------------------------

const NEW_DESIGN_GLOBALS = `
  for (const primitive of PROXIED) {
    g[primitive] = (arg) => callPrimitive(primitive, arg);
  }
  g.parallel = async (thunks, options) => {
    const list = Array.isArray(thunks) ? thunks.filter((t) => typeof t === 'function') : [];
    const opt = options && typeof options === 'object' ? options : {};
    const requested = typeof opt.maxConcurrency === 'number' && opt.maxConcurrency > 0
      ? Math.floor(opt.maxConcurrency) : (list.length || 1);
    const concurrency = Math.max(1, Math.min(requested, 64, list.length || 1));
    const failFast = opt.failFast === true;
    const results = new Array(list.length);
    let nextIndex = 0; let cancelled = false;
    async function worker() {
      while (true) {
        if (cancelled) return;
        const idx = nextIndex++;
        if (idx >= list.length) return;
        try { results[idx] = await list[idx](); }
        catch { results[idx] = null; if (failFast) { cancelled = true; return; } }
      }
    }
    const ws = [];
    for (let i = 0; i < concurrency; i++) ws.push(worker());
    await Promise.all(ws);
    return results;
  };
  g.pipeline = async (items, ...stages) => {
    const list = Array.isArray(items) ? items : [];
    const st = stages.filter((s) => typeof s === 'function');
    const concurrency = Math.max(1, Math.min(64, list.length || 1));
    const results = new Array(list.length);
    let nextIndex = 0;
    async function runItem(item, index) {
      let acc = item;
      for (const stage of st) acc = await stage(acc, item, index);
      return acc;
    }
    async function worker() {
      while (true) {
        const idx = nextIndex++;
        if (idx >= list.length) return;
        try { results[idx] = await runItem(list[idx], idx); }
        catch { results[idx] = null; }
      }
    }
    const ws = [];
    for (let i = 0; i < concurrency; i++) ws.push(worker());
    await Promise.all(ws);
    return results;
  };
`;

function childRuntimeSource(buildExtra: string): string {
  return `
const vm = require('node:vm');
const PROXIED = ${JSON.stringify([...PROXIED_PRIMITIVES])};
let nextCallId = 1;
const pending = new Map();

function send(msg) { process.send(msg); }
function callPrimitive(primitive, arg) {
  return new Promise((resolve, reject) => {
    const callId = nextCallId++;
    pending.set(callId, { resolve, reject });
    send({ t: 'call', callId, primitive, arg });
  });
}

function buildGlobals(ctxState) {
  const g = {};
  ${buildExtra}
  g.console = { log: () => {}, error: () => {}, warn: () => {} };
  g.budget = { total: 50, spent: () => 0, remaining: () => 50 };
  // FIX-F2a: tetos dos loops (FONTE UNICA = manifest.sprintPlan) viram
  // ctx.maxPlanRounds/ctx.maxDevRounds, exatamente como o child real faz.
  if (ctxState && ctxState.maxPlanRounds !== undefined) g.maxPlanRounds = ctxState.maxPlanRounds;
  if (ctxState && ctxState.maxDevRounds !== undefined) g.maxDevRounds = ctxState.maxDevRounds;
  // SM-46: o snapshot read-only do input do run vira ctx.input no filho (ex:
  // pauseAfterPlan), exatamente como o child real faz; ausente => o .js ve {}.
  if (ctxState && ctxState.input !== undefined) g.input = ctxState.input;
  // Catalogo-fix: o catalogo de agentes vira ctx.agentCatalog (default [], igual
  // ao child real); o .js o injeta no prompt do Sprint Planner.
  g.agentCatalog = (ctxState && ctxState.agentCatalog) || [];
  return g;
}

async function runWorkflow(payload) {
  const transformedSource = payload.transformedSource;
  const sandbox = buildGlobals({
    maxPlanRounds: payload.maxPlanRounds,
    maxDevRounds: payload.maxDevRounds,
    input: payload.input,
    agentCatalog: payload.agentCatalog,
  });
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  const script = new vm.Script(transformedSource, { filename: 'workflow.js' });
  script.runInContext(context);
  const runFn = sandbox.__run;
  if (typeof runFn !== 'function') { send({ t: 'fatal', message: 'no __run' }); return; }
  try {
    const value = await runFn(sandbox);
    send({ t: 'result', value: JSON.parse(JSON.stringify(value == null ? null : value)) });
  } catch (e) {
    send({ t: 'fatal', message: String(e && e.message ? e.message : e) });
  }
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'run') { void runWorkflow(msg); return; }
  if (msg.t === 'primitive-result') {
    const p = pending.get(msg.callId);
    if (p) { pending.delete(msg.callId); p.resolve(msg.value); }
    return;
  }
  if (msg.t === 'primitive-error') {
    const p = pending.get(msg.callId);
    if (p) { pending.delete(msg.callId); p.reject(new Error(msg.message)); }
    return;
  }
});

const hb = setInterval(() => send({ t: 'heartbeat', uptimeMs: 1 }), 200);
if (hb.unref) hb.unref();
send({ t: 'hello', protocol: 1 });
`;
}

// ---------------------------------------------------------------------------
// Plano fixo de 2 sprints que o "planner" devolve (cru). validateSprintPlan
// normaliza/atribui planVersion/planHash (stub). materializeSprintPlan devolve os
// nodeIds de dev por sprint conforme o CONTRATO DE IDS do template.
// ---------------------------------------------------------------------------

type Finding = {
  severity: 'P1' | 'P2' | 'P3';
  where: string;
  problem: string;
  fix?: string;
};

const PLAN_SPRINTS = [
  {
    id: devSprintId(0),
    index: 0,
    name: 'Fundacao',
    description: 'O QUE entregar na sprint 0',
    stack: ['typescript'],
    coderAgentId: DYNAMIC_WORKFLOW_CODER_ID,
    validatorAgentIds: [
      DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID,
      DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID,
      DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID,
    ],
    features: [
      { id: 'f0', name: 'feature 0', acceptanceCriteria: ['AC-0'] },
    ],
    writeSetHint: ['src/**'],
    dependencies: [] as string[],
    maxRounds: ADVERSARIAL_FEATURE_DELIVERY_MAX_DEV_ROUNDS,
  },
  {
    id: devSprintId(1),
    index: 1,
    name: 'UI',
    description: 'O QUE entregar na sprint 1',
    stack: ['react'],
    coderAgentId: DYNAMIC_WORKFLOW_CODER_ID,
    validatorAgentIds: [
      DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID,
      DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID,
      DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID,
    ],
    features: [
      { id: 'f1', name: 'feature 1', acceptanceCriteria: ['AC-1'] },
    ],
    writeSetHint: ['src/**'],
    dependencies: [devSprintId(0)],
    maxRounds: ADVERSARIAL_FEATURE_DELIVERY_MAX_DEV_ROUNDS,
  },
];

// ---------------------------------------------------------------------------
// Host stub que dirige o fluxo plan-driven e CAPTURA o que importa.
// ---------------------------------------------------------------------------

interface TemplateHostStub {
  handlers: Record<string, (arg: unknown) => Promise<unknown> | unknown>;
  phases: string[];
  agentIdsByNode: Map<string, string>;
  plannerRoundsRun: Set<number>;
  planValidatorRoundsRun: Set<number>;
  validateCalls: number;
  materializeCalls: number;
  /** F1-S4: quantas vezes o dev-loop chamou greenCheck() (uma por rodada de dev). */
  greenCheckCalls: number;
  devCoderNodesRun: string[];
  devValidatorNodesRun: string[];
  /** F2-S7: ids dos nodes refuter (refuter-s{S}-r{R}) que rodaram no fix loop auto. */
  devRefuterNodesRun: string[];
  devFixNodesRun: string[];
  gateCalls: Array<{ id: string; mode: string; kind?: string; checks: unknown }>;
  artifacts: Array<{ id: string; path: string; hash: string; data: unknown }>;
  logs: string[];
  /** SM-2: rodadas EXTRA de re-plan dirigidas pelo humano que de fato rodaram. */
  planReplanPlannerRun: Set<number>;
  planReplanValidatorRun: Set<number>;
  /** SM-49: ids dos nodes de RE-DEV (coder/validator/fix com tag -redev{N}) que rodaram. */
  devRedevCoderNodesRun: string[];
  devRedevValidatorNodesRun: string[];
  devRedevFixNodesRun: string[];
  /** SM-49: instrucoes do humano (decision.reason) que chegaram ao prompt do redev coder. */
  redevCoderInstructions: string[];
  /** Catalogo-fix: prompts FRESH do Sprint Planner (planner-r{N}) capturados. */
  plannerPrompts: string[];
}

/**
 * SM-2 (gate humano leve): config OPCIONAL do stub para dirigir o re-plan EXTRA.
 * - planReviewDecisions: a fila de decisoes do gate-plan-review (cada chamada
 *   consome a proxima; vazia/esgotada => approve as-is sem payload). Permite simular
 *   o humano respondendo `{ action: 'replan' }` N vezes, depois approve.
 * - replanFindingsForExtra: findings de UM plan-validator numa rodada extra/eixo
 *   (default: sem findings => o re-plan converge na 1a rodada extra).
 */
interface TemplateReplanConfig {
  planReviewDecisions?: Array<{ decision: 'approve' | 'reject'; payload?: Record<string, unknown> }>;
  replanFindingsForExtra?: (extra: number, axisIndex: number) => Finding[];
  // SM-49 (entrega: reject volta pro dev): fila de decisoes do gate de ENTREGA. Cada
  // chamada consome a proxima; vazia/esgotada => approve as-is (entrega aceita). Um
  // `{ decision:'approve', payload:{ action:'redev' }, reason }` faz o `.js` voltar
  // pro DEV (runSprint com ids -redev{N}) e RE-ABRIR o gate. Espelha o runner: o
  // host real converte um reject de entrega em approve+action:'redev'; aqui o stub
  // ja entrega o approve+payload (o caminho que o `.js` ve).
  deliveryDecisions?: Array<{ decision: 'approve'; payload?: Record<string, unknown>; reason?: string }>;
  // F2-S7 (refute por evidencia): mapeia UM finding cru recebido pelo refuter numa
  // refutacao { verdict, severityConfirmada }. Default (ausente): CONFIRMA tudo como
  // 'real' com a severidade REPORTADA (severityConfirmada = severity do finding cru),
  // espelhando "todo finding cru e real" - assim os cenarios herdados (P1 cru trava,
  // P3 cru advisory) seguem identicos. Sobrescrever permite simular o refuter
  // DESCARTANDO ruido (verdict 'ruido' -> nao trava).
  refuteVerdictFor?: (raw: Finding) => { verdict: 'real' | 'ruido'; severityConfirmada: 'P1' | 'P2' | 'P3' };
}

/**
 * @param planFindingsForRound findings de UM plan-validator numa rodada/eixo.
 * @param devFindingsForRound findings de UM validador de dev numa sprint/rodada/eixo.
 */
function makeTemplateHostStub(
  planFindingsForRound: (round: number, axisIndex: number) => Finding[],
  devFindingsForRound: (
    sprintIndex: number,
    round: number,
    axisIndex: number,
  ) => Finding[],
  replanConfig?: TemplateReplanConfig,
): TemplateHostStub {
  const phases: string[] = [];
  const agentIdsByNode = new Map<string, string>();
  const plannerRoundsRun = new Set<number>();
  const planValidatorRoundsRun = new Set<number>();
  const planReplanPlannerRun = new Set<number>();
  const planReplanValidatorRun = new Set<number>();
  const devCoderNodesRun: string[] = [];
  const devValidatorNodesRun: string[] = [];
  const devRefuterNodesRun: string[] = [];
  const devFixNodesRun: string[] = [];
  const gateCalls: Array<{ id: string; mode: string; kind?: string; checks: unknown }> = [];
  const artifacts: Array<{ id: string; path: string; hash: string; data: unknown }> = [];
  const logs: string[] = [];
  const planReviewDecisions = (replanConfig?.planReviewDecisions ?? []).slice();
  const replanFindingsForExtra = replanConfig?.replanFindingsForExtra ?? (() => [] as Finding[]);
  // SM-49: fila de decisoes do gate de entrega (consumida em ordem; vazia = approve).
  const deliveryDecisions = (replanConfig?.deliveryDecisions ?? []).slice();
  // F2-S7: veredito do refuter por finding cru. Default: CONFIRMA tudo como 'real'
  // com a severidade reportada (cenarios herdados seguem identicos).
  const refuteVerdictFor =
    replanConfig?.refuteVerdictFor ??
    ((raw: Finding) => ({ verdict: 'real' as const, severityConfirmada: raw.severity }));
  const devRedevCoderNodesRun: string[] = [];
  const devRedevValidatorNodesRun: string[] = [];
  const devRedevFixNodesRun: string[] = [];
  const redevCoderInstructions: string[] = [];
  // Catalogo-fix: prompts FRESH do Sprint Planner (planner-r0) capturados para
  // provar que o catalogo (ctx.agentCatalog) chega ao prompt do node.
  const plannerPrompts: string[] = [];
  const stub = {
    validateCalls: 0,
    materializeCalls: 0,
    greenCheckCalls: 0,
  };

  function parsePlanValidator(id: string): { axis: number; round: number } | null {
    const m = /^plan-validator-(coverage|topology|criteria)-r(\d+)$/.exec(id);
    if (!m) return null;
    const axis = PLAN_VALIDATOR_AXES.indexOf(m[1] as (typeof PLAN_VALIDATOR_AXES)[number]);
    return { axis, round: parseInt(m[2], 10) };
  }
  // SM-2: re-plan EXTRA dirigido pelo humano (planner-replan-N / plan-validator-*-replan-N).
  function parsePlanReplanValidator(id: string): { axis: number; extra: number } | null {
    const m = /^plan-validator-(coverage|topology|criteria)-replan-(\d+)$/.exec(id);
    if (!m) return null;
    const axis = PLAN_VALIDATOR_AXES.indexOf(m[1] as (typeof PLAN_VALIDATOR_AXES)[number]);
    return { axis, extra: parseInt(m[2], 10) };
  }
  function parseDevValidator(
    id: string,
  ): { axis: number; sprintIndex: number; round: number } | null {
    // Id por INDICE do validador (validator-{i}-s{S}-r{R}, D-3); o "axis" e o indice.
    const m = /^validator-(\d+)-s(\d+)-r(\d+)$/.exec(id);
    if (!m) return null;
    return {
      axis: parseInt(m[1], 10),
      sprintIndex: parseInt(m[2], 10),
      round: parseInt(m[3], 10),
    };
  }
  // F2-S7: refuter do fix loop AUTOMATICO (refuter-s{S}-r{R}). O redev tem tag
  // -redev{N} e e tratado pelo matcher de redev (mais especifico, ANTES).
  function parseRefuter(id: string): { sprintIndex: number; round: number } | null {
    const m = /^refuter-s(\d+)-r(\d+)$/.exec(id);
    if (!m) return null;
    return { sprintIndex: parseInt(m[1], 10), round: parseInt(m[2], 10) };
  }
  // F2-S7: extrai os findings crus do prompt do refuter ('Findings crus: <JSON> Saida
  // do green-check...') e devolve uma refutacao por finding via refuteVerdictFor. Casa
  // o comportamento real: o refuter julga o LOTE que recebeu no prompt.
  function refuteFromPrompt(prompt: string): {
    refutations: Array<{ ref: string; verdict: string; evidencia: string; severityConfirmada: string }>;
  } {
    const m = /Findings crus: (\[.*?\]) Saida do green-check/s.exec(prompt);
    let raw: Finding[] = [];
    if (m) {
      try {
        raw = JSON.parse(m[1]) as Finding[];
      } catch {
        raw = [];
      }
    }
    return {
      refutations: raw.map((f) => {
        const v = refuteVerdictFor(f);
        return {
          // O `.js` atribui um id estavel a cada finding cru; o refuter ecoa o id no
          // ref (correlacao EXATA, nao por where). O mock espelha o contrato real.
          ref: (f as { id?: string }).id ?? f.where,
          verdict: v.verdict,
          evidencia: v.verdict === 'real' ? f.problem : 'sem evidencia reproduzivel',
          severityConfirmada: v.severityConfirmada,
        };
      }),
    };
  }

  const handlers: Record<string, (arg: unknown) => Promise<unknown> | unknown> = {
    phase: (arg) => {
      const a = (arg ?? {}) as { name?: unknown } | string;
      const name = typeof a === 'string' ? a : String((a as { name?: unknown }).name ?? '');
      phases.push(name);
      return { ok: true };
    },
    log: (arg) => {
      const a = (arg ?? {}) as { message?: unknown };
      if (typeof a.message === 'string') logs.push(a.message);
      return { ok: true };
    },
    checkpoint: () => ({ ok: true }),
    // validateSprintPlan: NUNCA throw. Normaliza (stub: ja vem normalizado) e
    // atribui planVersion/planHash deterministicos.
    validateSprintPlan: (arg) => {
      stub.validateCalls += 1;
      const a = (arg ?? {}) as { sprints?: unknown };
      const sprints = Array.isArray(a.sprints) ? a.sprints : PLAN_SPRINTS;
      return {
        ok: true,
        plan: { planVersion: 1, planHash: 'hash-v1', sprints },
        errors: [],
      };
    },
    // materializeSprintPlan: devolve os nodeIds de dev por sprint conforme o
    // CONTRATO DE IDS (coder/validators/fix por sprint+rodada).
    materializeSprintPlan: (arg) => {
      stub.materializeCalls += 1;
      const a = (arg ?? {}) as {
        sprints?: Array<{ index: number; validatorAgentIds?: string[] }>;
      };
      const sprints = Array.isArray(a.sprints) ? a.sprints : PLAN_SPRINTS;
      return {
        planVersion: 1,
        sprints: sprints.map((s) => {
          // UM validador node por agente em validatorAgentIds (D-3); id por indice.
          const vCount = Array.isArray(s.validatorAgentIds) ? s.validatorAgentIds.length : 3;
          const ids: string[] = [];
          for (let r = 0; r < ADVERSARIAL_FEATURE_DELIVERY_MAX_DEV_ROUNDS; r++) {
            ids.push(devCoderNodeId(s.index, r));
            for (const v of devRoundValidatorNodeIds(s.index, r, vCount)) ids.push(v);
            ids.push(devFixNodeId(s.index, r));
          }
          return { sprintId: devSprintId(s.index), nodeIds: ids };
        }),
      };
    },
    // F1-S4: green-check host NAO-BLOQUEANTE. Stub VERDE (sem findings) -> a sprint
    // converge normalmente; o que prova o merge e que o dev-loop CHAMA greenCheck por
    // rodada (greenCheckCalls) e mescla { findings } (vazio aqui) no set.
    greenCheck: () => {
      stub.greenCheckCalls += 1;
      return { ok: true, findings: [], checks: [] };
    },
    agent: (arg) => {
      const a = (arg ?? {}) as { id?: unknown; agentId?: unknown; prompt?: unknown };
      const id = String(a.id ?? '');
      const agentId = String(a.agentId ?? '');
      const prompt = String(a.prompt ?? '');
      if (id) agentIdsByNode.set(id, agentId);

      // SM-49: nodes de RE-DEV (tag -redev{N}). Matchers ANTES dos automaticos (o
      // redev e mais especifico). Coder de redev captura a "Direcao do humano:" do
      // prompt para provar que a instrucao chegou ao coder.
      if (/^coder-s\d+-redev\d+-r\d+$/.test(id)) {
        devRedevCoderNodesRun.push(id);
        const m = /Direcao do humano: ([^.]*)\./.exec(prompt);
        if (m) redevCoderInstructions.push(m[1]);
        return { done: true, typecheckErrors: 0, testFailedTests: 0 };
      }
      if (/^validator-\d+-s\d+-redev\d+-r\d+$/.test(id)) {
        devRedevValidatorNodesRun.push(id);
        // Redev converge (sem findings acionaveis): a 2a entrega aprova.
        return { verdict: 'pass', findings: [] };
      }
      // F2-S7: refuter do redev. Como os validadores de redev nao acham nada, o lote
      // chega vazio e o refuter devolve refutations: [] (a sprint converge).
      if (/^refuter-s\d+-redev\d+-r\d+$/.test(id)) {
        return refuteFromPrompt(prompt);
      }
      if (/^fix-s\d+-redev\d+-r\d+$/.test(id)) {
        devRedevFixNodesRun.push(id);
        return { done: true, typecheckErrors: 0, testFailedTests: 0 };
      }

      // Sprint Planner: devolve { sprints } cru.
      const pm = /^planner-r(\d+)$/.exec(id);
      if (pm) {
        plannerRoundsRun.add(parseInt(pm[1], 10));
        plannerPrompts.push(prompt);
        return { sprints: PLAN_SPRINTS };
      }
      // SM-2: Sprint Planner de uma rodada EXTRA de re-plan humano.
      const prm = /^planner-replan-(\d+)$/.exec(id);
      if (prm) {
        planReplanPlannerRun.add(parseInt(prm[1], 10));
        return { sprints: PLAN_SPRINTS };
      }
      // SM-2: plan-validators de uma rodada EXTRA de re-plan humano.
      const prv = parsePlanReplanValidator(id);
      if (prv) {
        planReplanValidatorRun.add(prv.extra);
        return { verdict: 'needs-work', findings: replanFindingsForExtra(prv.extra, prv.axis) };
      }
      // Plan-validators: findings sobre o PLANO.
      const pv = parsePlanValidator(id);
      if (pv) {
        planValidatorRoundsRun.add(pv.round);
        return { verdict: 'needs-work', findings: planFindingsForRound(pv.round, pv.axis) };
      }
      // Dev validators: findings sobre a IMPLEMENTACAO.
      const dv = parseDevValidator(id);
      if (dv) {
        devValidatorNodesRun.push(id);
        return {
          verdict: 'needs-work',
          findings: devFindingsForRound(dv.sprintIndex, dv.round, dv.axis),
        };
      }
      // F2-S7: refuter de dev (fix loop automatico). Julga o LOTE de findings crus do
      // prompt por evidencia e devolve o REFUTE_SCHEMA (refutations com verdict +
      // severityConfirmada). A convergencia do `.js` consome SO os 'real'.
      const rf = parseRefuter(id);
      if (rf) {
        devRefuterNodesRun.push(id);
        return refuteFromPrompt(prompt);
      }
      // Coder / fix de dev: contrato impl.
      if (/^coder-s\d+-r\d+$/.test(id)) {
        devCoderNodesRun.push(id);
        return { done: true, typecheckErrors: 0, testFailedTests: 0 };
      }
      if (/^fix-s\d+-r\d+$/.test(id)) {
        devFixNodesRun.push(id);
        return { done: true, typecheckErrors: 0, testFailedTests: 0 };
      }
      return { done: true };
    },
    gate: (arg) => {
      const a = (arg ?? {}) as { id?: unknown; mode?: unknown; kind?: unknown; checks?: unknown };
      const id = String(a.id ?? '');
      gateCalls.push({
        id,
        mode: String(a.mode ?? ''),
        kind: a.kind === undefined ? undefined : String(a.kind),
        checks: a.checks,
      });
      // SM-2: o plan-review pode devolver a decisao da fila (com payload
      // `{ action: 'replan' }` para dirigir o re-plan extra). Esgotada/ausente =
      // approve as-is sem payload (comportamento legado). Gate de entrega: aprova.
      if (id === GATE_PLAN_REVIEW_ID && planReviewDecisions.length > 0) {
        const next = planReviewDecisions.shift();
        return {
          ok: next?.decision !== 'reject',
          mode: String(a.mode ?? 'human'),
          findings: [],
          approvedBy: 'human',
          decisionPayload: next?.payload,
        };
      }
      // SM-49: gate de ENTREGA consome a fila de decisoes. Um approve+action:'redev'
      // faz o `.js` voltar pro DEV e re-abrir o gate; vazia => approve (entrega aceita).
      if (
        (id === GATE_DELIVERY_HUMAN_ID || id === GATE_DELIVERY_ORCHESTRATOR_ID) &&
        deliveryDecisions.length > 0
      ) {
        const next = deliveryDecisions.shift();
        return {
          ok: true,
          mode: String(a.mode ?? 'human'),
          findings: [],
          approvedBy: 'human',
          reason: next?.reason,
          decisionPayload: next?.payload,
        };
      }
      return { ok: true, mode: String(a.mode ?? 'human'), findings: [], approvedBy: 'human' };
    },
    artifact: (arg) => {
      const a = (arg ?? {}) as { id?: unknown; path?: unknown; data?: unknown };
      const id = String(a.id ?? '');
      const p = String(a.path ?? '');
      const body = JSON.stringify(a.data ?? null);
      const hash = crypto.createHash('sha256').update(body).digest('hex');
      artifacts.push({ id, path: p, hash, data: a.data });
      return { id, path: p, hash };
    },
  };

  return {
    handlers,
    phases,
    agentIdsByNode,
    plannerRoundsRun,
    planValidatorRoundsRun,
    get validateCalls() {
      return stub.validateCalls;
    },
    get materializeCalls() {
      return stub.materializeCalls;
    },
    get greenCheckCalls() {
      return stub.greenCheckCalls;
    },
    devCoderNodesRun,
    devValidatorNodesRun,
    devRefuterNodesRun,
    devFixNodesRun,
    planReplanPlannerRun,
    planReplanValidatorRun,
    devRedevCoderNodesRun,
    devRedevValidatorNodesRun,
    devRedevFixNodesRun,
    redevCoderInstructions,
    plannerPrompts,
    gateCalls,
    artifacts,
    logs,
  };
}

/** Compila + transforma a fonte do template para rodar no sandbox. */
function compileAndTransform(workflowJs: string): string {
  const compiled = compileWorkflowJs(workflowJs);
  if (!compiled.ok) {
    throw new Error(
      `template workflow.js nao compila (SPEC 15): ${compiled.errors
        .map((e) => `${e.code}:${e.message}`)
        .join('; ')}`,
    );
  }
  return transformToVmSource(workflowJs);
}

/** Roda o template (fonte ja semeada/lida) no sandbox REAL com o stub dado. */
async function runTemplate(
  workflowJs: string,
  stub: TemplateHostStub,
  ctxRounds?: {
    maxPlanRounds?: number;
    maxDevRounds?: number;
    // SM-46: snapshot read-only do input do run (ex: { pauseAfterPlan: true }) que o
    // runner encaminha como ctx.input; ausente => o `.js` ve {} (pula a pausa).
    input?: Record<string, unknown>;
    // Catalogo-fix: catalogo de agentes (FONTE = bundle persistido) que o runner
    // encaminha como ctx.agentCatalog; ausente => o `.js` ve [] (fallback generico).
    agentCatalog?: Array<{ id: string; name: string; description?: string }>;
  },
): Promise<WorkflowSandboxResult> {
  const transformed = compileAndTransform(workflowJs);
  const childFile = writeTmpChild('child-template.cjs', childRuntimeSource(NEW_DESIGN_GLOBALS));
  const factory = createNodeForkFactory(childFile);
  // FIX-F2a: os tetos chegam ao `.js` por ctx.maxPlanRounds/ctx.maxDevRounds
  // (FONTE UNICA = manifest.sprintPlan, encaminhada pelo runner). Ausentes => o
  // `.js` cai no fallback 3.
  const result = await runWorkflowSandbox({
    transformedSource: transformed,
    budget: BUDGET,
    maxPlanRounds: ctxRounds?.maxPlanRounds,
    maxDevRounds: ctxRounds?.maxDevRounds,
    input: ctxRounds?.input,
    agentCatalog: ctxRounds?.agentCatalog,
    wallTimeoutMs: 12_000,
    idleTimeoutMs: 12_000,
    factory,
    handlers: stub.handlers,
  });
  return result;
}

// ---------------------------------------------------------------------------
// Cenario A: CONVERGENCIA do plano + dev (gate de entrega humano por fallback)
// ---------------------------------------------------------------------------

describe('redesign template e2e: convergencia (plano -> materializa -> dev por sprint -> entrega)', () => {
  it('planeja, valida o plano (converge r0), materializa, desenvolve as 2 sprints e entrega com delivery.md', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Plano converge na r0 (so P3, nada acionavel). Dev converge na r0 por sprint.
    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit do plano' }],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit de codigo' }],
    );

    const result = await runTemplate(seeded.workflowJs, stub);
    expect(result.status).toBe('completed');

    // Fases FIXAS na ordem do template.
    expect(stub.phases[0]).toBe('Planejamento');
    expect(stub.phases).toContain('Desenvolvimento');
    expect(stub.phases[stub.phases.length - 1]).toBe('Entrega');

    // Planejamento convergiu na r0: rodou o planner-r0 e os 3 plan-validators r0,
    // NAO escalou para r1/r2.
    expect(stub.plannerRoundsRun.has(0)).toBe(true);
    expect(stub.plannerRoundsRun.has(1)).toBe(false);
    expect(stub.planValidatorRoundsRun.has(0)).toBe(true);
    expect(stub.planValidatorRoundsRun.has(1)).toBe(false);

    // validateSprintPlan rodou (deterministico) e materializeSprintPlan uma vez.
    expect(stub.validateCalls).toBeGreaterThanOrEqual(1);
    expect(stub.materializeCalls).toBe(1);

    // Dev: cada sprint converge na r0 -> roda coder-s{S}-r0 + 1 validador por agente
    // em validatorAgentIds (PLAN_SPRINTS declara os 3 de codigo), sem fix.
    expect(stub.devCoderNodesRun).toContain(devCoderNodeId(0, 0));
    expect(stub.devCoderNodesRun).toContain(devCoderNodeId(1, 0));
    expect(stub.devCoderNodesRun.length).toBe(2); // uma rodada por sprint
    for (let vi = 0; vi < PLAN_SPRINTS[0].validatorAgentIds.length; vi++) {
      expect(stub.devValidatorNodesRun).toContain(devValidatorNodeId(vi, 0, 0));
      expect(stub.devValidatorNodesRun).toContain(devValidatorNodeId(vi, 1, 0));
    }
    expect(stub.devFixNodesRun.length).toBe(0); // convergiu sem fix

    // F1-S4: o dev-loop chamou greenCheck() por rodada (uma rodada por sprint que
    // convergiu = 2 chamadas). O green-check VERDE (stub) nao adicionou bloqueio,
    // entao a sprint converge; o que se prova aqui e que a chamada de fato ACONTECE
    // no .js executado (nao so existe no source).
    expect(stub.greenCheckCalls).toBe(2);

    // F2-S7: o dev-loop rodou o no refuter por rodada (os validadores devolveram um P3
    // cru, entao validatorFindings nao e vazio e o refuter de fato roda). O P3
    // confirmado-real e advisory (nao trava); com green.ok do host VERDE (stub) e zero
    // P1/P2 refutado-real, a sprint converge mesmo com o refuter rodando.
    expect(stub.devRefuterNodesRun).toContain(devRefuterNodeId(0, 0));
    expect(stub.devRefuterNodesRun).toContain(devRefuterNodeId(1, 0));

    // Gate de ENTREGA: fallback humano (autonomia ausente no ctx), kind 'delivery'.
    const deliveryGate = stub.gateCalls.find((g) => g.kind === 'delivery');
    expect(deliveryGate).toBeTruthy();
    expect(deliveryGate?.id).toBe(GATE_DELIVERY_HUMAN_ID);
    expect(deliveryGate?.mode).toBe('human');
    // pauseAfterPlan off por padrao: NENHUM gate plan-review.
    expect(stub.gateCalls.some((g) => g.kind === 'plan-review')).toBe(false);

    // delivery.md gerado com hash.
    expect(stub.artifacts.length).toBe(1);
    expect(stub.artifacts[0].id).toBe('delivery-report');
    expect(stub.artifacts[0].path).toBe('artifacts/delivery.md');
    expect(stub.artifacts[0].hash).toMatch(/^[a-f0-9]{64}$/);

    if (result.status === 'completed') {
      const value = result.value as { ok?: unknown };
      expect(value.ok).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Cenario B: MAX_PLAN_ROUNDS (plano sempre acionavel -> re-plan ate o teto)
// ---------------------------------------------------------------------------

describe('redesign template e2e: MAX_PLAN_ROUNDS de re-plan, depois materializa o ultimo plano', () => {
  it('com P1 do plan-validator em todas as rodadas, roda planner r0/r1/r2 e materializa', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Plano sempre acionavel (P1 por eixo/rodada). Dev converge na r0 (so P3).
    const stub = makeTemplateHostStub(
      (round, axis) => [
        { severity: 'P1', where: `plano-r${round}-a${axis}`, problem: `lacuna r${round} a${axis}` },
      ],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
    );

    const result = await runTemplate(seeded.workflowJs, stub);
    expect(result.status).toBe('completed');

    // Esgotou MAX_PLAN_ROUNDS: rodou TODAS as rodadas de planejamento.
    for (let r = 0; r < ADVERSARIAL_FEATURE_DELIVERY_MAX_PLAN_ROUNDS; r++) {
      expect(stub.plannerRoundsRun.has(r)).toBe(true);
      expect(stub.planValidatorRoundsRun.has(r)).toBe(true);
    }
    // FIX-F3a (sec 4/6/D-6): plano nao convergiu -> o .js ESCALA pro humano via
    // gate-plan-review (humano-estrito) ANTES de materializar. Em producao isso
    // PAUSA pro humano decidir (status awaiting, nao failed); no stub o gate e
    // auto-resolvido, entao a materializacao segue depois.
    expect(
      stub.gateCalls.some((g) => g.id === GATE_PLAN_REVIEW_ID && g.kind === 'plan-review'),
    ).toBe(true);
    expect(stub.materializeCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Cenario C: FIX-F2a - o `.js` LE os tetos de ctx.maxPlanRounds/ctx.maxDevRounds
// (FONTE UNICA = manifest.sprintPlan), NAO de constantes BAKED. Provamos passando
// tetos DIFERENTES do default (2 em vez de 3) e checando que os loops respeitam.
// ---------------------------------------------------------------------------

describe('redesign template e2e FIX-F2a: tetos vem de ctx.maxPlanRounds/ctx.maxDevRounds', () => {
  it('ctx.maxPlanRounds=2 limita o re-plan a r0/r1 (NAO r2) mesmo com P1 em todas', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Plano sempre acionavel (P1). Dev converge na r0 (so P3).
    const stub = makeTemplateHostStub(
      (round, axis) => [
        { severity: 'P1', where: `plano-r${round}-a${axis}`, problem: `lacuna r${round}` },
      ],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
    );

    // ctx.maxPlanRounds=2: o `.js` deve parar no r1 (loop while planRound < 2).
    const result = await runTemplate(seeded.workflowJs, stub, { maxPlanRounds: 2 });
    expect(result.status).toBe('completed');

    expect(stub.plannerRoundsRun.has(0)).toBe(true);
    expect(stub.plannerRoundsRun.has(1)).toBe(true);
    // r2 NUNCA roda: o teto veio do ctx (2), nao da constante baked do template (3).
    expect(stub.plannerRoundsRun.has(2)).toBe(false);
    expect(stub.planValidatorRoundsRun.has(2)).toBe(false);
    expect(stub.materializeCalls).toBe(1);
  });

  it('ctx.maxDevRounds=1 limita o fix loop por sprint a r0 (NAO r1/r2) com findings sempre acionaveis', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Plano converge na r0; dev SEMPRE acionavel (P1) -> sem teto, faria fix loop.
    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      (sprintIndex, round) => [
        { severity: 'P1', where: `s${sprintIndex}-r${round}`, problem: 'defeito persistente' },
      ],
    );

    // ctx.maxDevRounds=1: cada sprint roda SO a rodada 0 (coder + validadores + fix
    // da r0) e para; r1/r2 nunca rodam (o teto veio do ctx, nao de constante baked).
    const result = await runTemplate(seeded.workflowJs, stub, { maxDevRounds: 1 });
    expect(result.status).toBe('completed');

    // r0 rodou para as 2 sprints; r1 NUNCA (devRound < maxDevRounds=1).
    expect(stub.devCoderNodesRun).toContain(devCoderNodeId(0, 0));
    expect(stub.devCoderNodesRun).toContain(devCoderNodeId(1, 0));
    expect(stub.devCoderNodesRun.some((id) => /-r1$/.test(id))).toBe(false);
    expect(stub.devFixNodesRun.some((id) => /-r1$/.test(id))).toBe(false);
    // Houve fix na r0 (findings acionaveis), mas SO na r0.
    expect(stub.devFixNodesRun).toContain(devFixNodeId(0, 0));
  });
});

// ---------------------------------------------------------------------------
// Cenario F2-S7 (refute por evidencia): a convergencia consome os REFUTADOS-REAIS.
// (a) um P2 CONFIRMADO-real (verdict 'real') trava a sprint -> roda o fix loop ate o
//     teto (devBlockersOf agora inclui P2). (b) o mesmo finding refutado como 'ruido'
//     e DESCARTADO por evidencia -> a sprint converge na r0 sem fix.
// ---------------------------------------------------------------------------

describe('redesign template e2e F2-S7: convergencia consome refutados (P1+P2 real trava; ruido descarta)', () => {
  it('P2 CONFIRMADO-real (verdict real) trava a sprint e dispara o fix loop ate o teto', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Plano converge na r0; cada validador de dev devolve UM P2. Com o refuter
    // CONFIRMANDO (default 'real' + severityConfirmada=P2), o P2 confirmado-real
    // TRAVA (devBlockersOf inclui P2) -> sem teto, faria fix loop infinito.
    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      (sprintIndex, round) => [
        { severity: 'P2', where: `s${sprintIndex}-r${round}`, problem: 'major real persistente' },
      ],
    );

    // ctx.maxDevRounds=1: a sprint roda SO a r0 (coder + validadores + refuter + fix) e
    // para no teto. Prova que o P2 confirmado-real NAO converge sozinho (rodou o fix).
    const result = await runTemplate(seeded.workflowJs, stub, { maxDevRounds: 1 });
    expect(result.status).toBe('completed');

    // O refuter rodou (julgou o lote) e o P2 confirmado-real disparou o fix na r0.
    expect(stub.devRefuterNodesRun).toContain(devRefuterNodeId(0, 0));
    expect(stub.devFixNodesRun).toContain(devFixNodeId(0, 0));
    // Teto: r1 NUNCA (maxDevRounds=1), mesmo com o P2 ainda bloqueante.
    expect(stub.devFixNodesRun.some((id) => /-r1$/.test(id))).toBe(false);
  });

  it('o MESMO P2 refutado como RUIDO e descartado por evidencia -> sprint converge na r0 sem fix', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Mesmo P2 cru dos validadores, mas o refuter o julga RUIDO (sem evidencia
    // reproduzivel): a convergencia consome SO os 'real', entao o set fica vazio e a
    // sprint CONVERGE na r0 (zero P1/P2 real). Prova que o ruido nao infla o loop.
    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      (sprintIndex, round) => [
        { severity: 'P2', where: `s${sprintIndex}-r${round}`, problem: 'major sem evidencia' },
      ],
      { refuteVerdictFor: (raw) => ({ verdict: 'ruido', severityConfirmada: raw.severity }) },
    );

    const result = await runTemplate(seeded.workflowJs, stub, { maxDevRounds: 3 });
    expect(result.status).toBe('completed');

    // O refuter rodou e descartou o P2 como ruido -> a sprint convergiu na r0 (sem fix).
    expect(stub.devRefuterNodesRun).toContain(devRefuterNodeId(0, 0));
    expect(stub.devFixNodesRun.length).toBe(0);
    // Cada sprint rodou SO a r0 (convergiu): nenhum coder de r1.
    expect(stub.devCoderNodesRun.some((id) => /-r1$/.test(id))).toBe(false);
  });

  it('FAIL-CLOSED: refuter que REBAIXA um P1 real para P3 NAO some o blocker (usa a severidade crua)', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Os validadores devolvem um P1; o refuter o CONFIRMA como real ('real') mas TENTA
    // rebaixar a severidade para P3 (severityConfirmada). O realFindingsOf e FAIL-CLOSED:
    // itera os findings CRUS e usa a severidade REPORTADA (P1), IGNORANDO o numero do LLM.
    // Logo o blocker P1 SOBREVIVE -> devBlockersOf trava -> roda o fix (NAO converge).
    // Sem o fail-closed (bug fail-OPEN), o P3 do LLM dropava o blocker e a sprint convergia.
    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      (sprintIndex, round) => [
        { severity: 'P1', where: `s${sprintIndex}-r${round}`, problem: 'blocker real' },
      ],
      { refuteVerdictFor: () => ({ verdict: 'real', severityConfirmada: 'P3' }) },
    );

    const result = await runTemplate(seeded.workflowJs, stub, { maxDevRounds: 1 });
    expect(result.status).toBe('completed');

    // O refuter rodou e tentou rebaixar; o P1 cru SOBREVIVEU (fail-closed) -> fix na r0.
    expect(stub.devRefuterNodesRun).toContain(devRefuterNodeId(0, 0));
    expect(stub.devFixNodesRun).toContain(devFixNodeId(0, 0));
  });

  it('CORRELACAO POR ID: dois findings no MESMO where, ruido no P2 NAO descarta o P1 real', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // DOIS findings DISTINTOS no MESMO where (um P1, um P2). O refuter julga o P2 como
    // 'ruido' e o P1 como 'real'. Com correlacao por ID ESTAVEL, o 'ruido' do P2
    // descarta SO o P2 (seu id), e o P1 real SOBREVIVE -> devBlockersOf trava -> fix.
    // Com a correlacao antiga (por where + shift posicional), o 'ruido' podia cair no
    // P1 e descartar o BLOCKER REAL (fail-OPEN). Este teste prova a correcao do validador.
    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      (sprintIndex, round) => [
        { severity: 'P1', where: 's' + sprintIndex + '-r' + round + ':10', problem: 'blocker real' },
        { severity: 'P2', where: 's' + sprintIndex + '-r' + round + ':10', problem: 'major ruido' },
      ],
      { refuteVerdictFor: (raw) => (raw.severity === 'P2'
        ? { verdict: 'ruido', severityConfirmada: raw.severity }
        : { verdict: 'real', severityConfirmada: raw.severity }) },
    );

    const result = await runTemplate(seeded.workflowJs, stub, { maxDevRounds: 1 });
    expect(result.status).toBe('completed');

    // O P1 real (mesmo where do P2-ruido) NAO foi descartado por engano -> fix rodou.
    expect(stub.devRefuterNodesRun).toContain(devRefuterNodeId(0, 0));
    expect(stub.devFixNodesRun).toContain(devFixNodeId(0, 0));
  });
});

// ---------------------------------------------------------------------------
// Cenario D (SM-5): convergencia do PLANO afrouxada - so BLOCKER (P1) segura. Com
// os plan-validators devolvendo SO P2/P3 (major/nit) em todas as rodadas, o plano
// CONVERGE na r0 (nao estoura MAX_PLAN_ROUNDS) e NUNCA escala pro humano.
// ---------------------------------------------------------------------------

describe('redesign template e2e SM-5: P2/P3 do plano NAO seguram convergencia (so P1)', () => {
  it('plan-validators com so major/nit -> plano converge na r0, sem re-plan, sem gate humano', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Plan-validators SEMPRE devolvem P2 (major) e P3 (nit), NUNCA P1. Antes do SM-5
    // isso estouraria MAX_PLAN_ROUNDS (P2 era acionavel); agora converge na r0.
    const stub = makeTemplateHostStub(
      (_round, axis) => [
        { severity: axis === 0 ? 'P2' : 'P3', where: 'plano', problem: 'refino opcional' },
      ],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit de codigo' }],
    );

    const result = await runTemplate(seeded.workflowJs, stub);
    expect(result.status).toBe('completed');

    // Convergiu na r0: r1/r2 NUNCA rodaram (so blocker dispara re-plan).
    expect(stub.plannerRoundsRun.has(0)).toBe(true);
    expect(stub.plannerRoundsRun.has(1)).toBe(false);
    expect(stub.plannerRoundsRun.has(2)).toBe(false);
    // NUNCA escalou pro humano (plano convergiu sem bloqueio).
    expect(stub.gateCalls.some((g) => g.kind === 'plan-review')).toBe(false);
    expect(stub.materializeCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Cenario E (SM-2 gate humano leve): apos o loop automatico esgotar com BLOCKER,
// o humano responde `{ action: 'replan' }` no plan-review -> roda UMA rodada EXTRA
// de planner+validators; se ela zerar os blockers, materializa (sem mais gate).
// ---------------------------------------------------------------------------

describe('redesign template e2e SM-2: re-plan dirigido pelo humano apos esgotar o loop', () => {
  it('humano pede replan no gate -> roda planner-replan-1, converge, materializa', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Loop automatico SEMPRE com P1 (estoura MAX_PLAN_ROUNDS sem convergir).
    const stub = makeTemplateHostStub(
      (round, axis) => [
        { severity: 'P1', where: `plano-r${round}-a${axis}`, problem: 'bloqueio persistente' },
      ],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
      {
        // Humano pede re-plan UMA vez; a rodada extra zera os blockers (sem findings).
        planReviewDecisions: [{ decision: 'approve', payload: { action: 'replan' } }],
        replanFindingsForExtra: () => [],
      },
    );

    const result = await runTemplate(seeded.workflowJs, stub);
    expect(result.status).toBe('completed');

    // O loop automatico rodou todas as rodadas (esgotou sem convergir).
    for (let r = 0; r < ADVERSARIAL_FEATURE_DELIVERY_MAX_PLAN_ROUNDS; r++) {
      expect(stub.plannerRoundsRun.has(r)).toBe(true);
    }
    // O humano pediu re-plan -> rodada EXTRA 1 rodou (planner + validators).
    expect(stub.planReplanPlannerRun.has(1)).toBe(true);
    expect(stub.planReplanValidatorRun.has(1)).toBe(true);
    // A rodada extra convergiu -> NAO houve rodada extra 2.
    expect(stub.planReplanPlannerRun.has(2)).toBe(false);
    // gate-plan-review foi chamado exatamente UMA vez (o humano resolveu com replan).
    expect(stub.gateCalls.filter((g) => g.kind === 'plan-review').length).toBe(1);
    expect(stub.materializeCalls).toBe(1);
  });

  it('humano aprova as-is no gate (sem payload) -> materializa o plano corrente, sem re-plan extra', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Loop automatico SEMPRE com P1; humano aprova as-is (sem payload de replan).
    const stub = makeTemplateHostStub(
      (round, axis) => [
        { severity: 'P1', where: `plano-r${round}-a${axis}`, problem: 'bloqueio' },
      ],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
      { planReviewDecisions: [{ decision: 'approve' }] },
    );

    const result = await runTemplate(seeded.workflowJs, stub);
    expect(result.status).toBe('completed');

    // Nenhuma rodada EXTRA de re-plan rodou (o humano aprovou as-is).
    expect(stub.planReplanPlannerRun.size).toBe(0);
    expect(stub.gateCalls.filter((g) => g.kind === 'plan-review').length).toBe(1);
    expect(stub.materializeCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Cenario F (SM-46 gate de plano CONVERGIDO honra replan): quando o plano CONVERGE
// (sem escalacao) E pauseAfterPlan=true, o gate-plan-review nao e mais um await
// PELADO que descarta a decisao. Ele reusa o MESMO loop do caminho escalado: se o
// humano responder { action: 'replan' }, roda planner-replan-1 + validators, re-abre
// o gate; aprovar as-is materializa o plano corrente. Antes do SM-46 o reject/replan
// no plano convergido era IGNORADO e caia direto pro dev.
// ---------------------------------------------------------------------------

describe('redesign template e2e SM-46: gate de plano CONVERGIDO honra replan (pauseAfterPlan)', () => {
  it('plano converge na r0 + pauseAfterPlan + humano pede replan -> roda planner-replan-1 e re-materializa', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Plano CONVERGE na r0 (so P3 = nao-acionavel) -> NAO escala pro humano. Mas
    // pauseAfterPlan=true abre o gate convergido; o humano pede replan UMA vez e a
    // rodada extra converge (sem findings).
    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit do plano' }],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
      {
        planReviewDecisions: [{ decision: 'approve', payload: { action: 'replan' } }],
        replanFindingsForExtra: () => [],
      },
    );

    const result = await runTemplate(seeded.workflowJs, stub, { input: { pauseAfterPlan: true } });
    expect(result.status).toBe('completed');

    // Convergiu na r0 (nao escalou pelo teto): planner-r0 rodou, r1/r2 NAO.
    expect(stub.plannerRoundsRun.has(0)).toBe(true);
    expect(stub.plannerRoundsRun.has(1)).toBe(false);
    // SM-46 (o coracao do fix): o gate CONVERGIDO honrou replan -> planner-replan-1
    // rodou (antes era descartado e caia direto pro dev SEM re-plan).
    expect(stub.planReplanPlannerRun.has(1)).toBe(true);
    expect(stub.planReplanValidatorRun.has(1)).toBe(true);
    // O re-plan convergiu na 1a rodada extra: NAO houve replan-2.
    expect(stub.planReplanPlannerRun.has(2)).toBe(false);
    // gate-plan-review foi chamado UMA vez (humano resolveu com replan), e depois o
    // dev seguiu normalmente. Materializacao roda DEPOIS do gate (re-materializa o
    // plano pos-replan), entao 1 vez.
    expect(stub.gateCalls.filter((g) => g.kind === 'plan-review').length).toBe(1);
    expect(stub.materializeCalls).toBe(1);
    // Dev rodou as 2 sprints (o fluxo seguiu para a entrega).
    expect(stub.devCoderNodesRun).toContain(devCoderNodeId(0, 0));
    expect(stub.devCoderNodesRun).toContain(devCoderNodeId(1, 0));
    expect(stub.phases[stub.phases.length - 1]).toBe('Entrega');
  });

  it('plano converge + pauseAfterPlan + humano aprova as-is -> SEM re-plan extra, materializa direto', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
      { planReviewDecisions: [{ decision: 'approve' }] },
    );

    const result = await runTemplate(seeded.workflowJs, stub, { input: { pauseAfterPlan: true } });
    expect(result.status).toBe('completed');

    // O gate convergido abriu (pauseAfterPlan) e o humano aprovou as-is: nenhum
    // re-plan extra rodou (comportamento legado preservado).
    expect(stub.gateCalls.filter((g) => g.kind === 'plan-review').length).toBe(1);
    expect(stub.planReplanPlannerRun.size).toBe(0);
    expect(stub.materializeCalls).toBe(1);
  });

  it('plano converge SEM pauseAfterPlan -> NENHUM gate de plano (caminho default intacto)', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
    );

    // Sem ctx.input.pauseAfterPlan: o gate convergido NAO abre (default off).
    const result = await runTemplate(seeded.workflowJs, stub);
    expect(result.status).toBe('completed');
    expect(stub.gateCalls.some((g) => g.kind === 'plan-review')).toBe(false);
    expect(stub.planReplanPlannerRun.size).toBe(0);
    expect(stub.materializeCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Cenario G (SM-49 entrega: reject volta pro dev / redev): no gate de ENTREGA, um
// reject (convertido pelo runner em approve+action:'redev') faz o `.js` VOLTAR pro
// DEV - re-roda a(s) sprint(s) com a direcao do humano e ids NOVOS (-redev{N}) - e
// RE-ABRE o gate de entrega. Aprovar de verdade (sem action de redev) materializa.
// Antes do SM-49 o `.js` ignorava decision.decision e so escrevia o artifact.
// ---------------------------------------------------------------------------

describe('redesign template e2e SM-49: entrega rejeitada volta pro DEV (redev) e re-abre o gate', () => {
  it('humano rejeita a 1a entrega com instrucao -> roda redev1 das 2 sprints e re-abre o gate; 2a entrega aprova', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Plano + dev convergem na r0. Gate de entrega: 1a chamada = redev (com instrucao
    // do humano), 2a chamada = approve (entrega aceita).
    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
      {
        deliveryDecisions: [
          { decision: 'approve', payload: { action: 'redev' }, reason: 'faltou tratar o caso vazio' },
        ],
      },
    );

    const result = await runTemplate(seeded.workflowJs, stub);
    expect(result.status).toBe('completed');

    // O gate de entrega foi chamado DUAS vezes (redev -> re-abre -> approve).
    expect(stub.gateCalls.filter((g) => g.kind === 'delivery').length).toBe(2);

    // O redev1 re-rodou as 2 sprints com ids -redev1 (NUNCA colidem com o fix loop r0).
    expect(stub.devRedevCoderNodesRun).toContain('coder-s0-redev1-r0');
    expect(stub.devRedevCoderNodesRun).toContain('coder-s1-redev1-r0');
    // E os ids automaticos do fix loop (sem tag) continuaram intactos.
    expect(stub.devCoderNodesRun).toContain(devCoderNodeId(0, 0));
    expect(stub.devCoderNodesRun).toContain(devCoderNodeId(1, 0));

    // A direcao do humano (decision.reason) chegou ao prompt do coder do redev.
    expect(stub.redevCoderInstructions).toContain('faltou tratar o caso vazio');

    // O delivery.md final carrega o decision aprovado + a contagem de redevs.
    const delivery = stub.artifacts.find((x) => x.id === 'delivery-report');
    expect(delivery).toBeTruthy();
    expect((delivery?.data as { redevRounds?: number }).redevRounds).toBe(1);
  });

  it('humano aprova a 1a entrega as-is -> NENHUM redev (caminho legado intacto)', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Sem deliveryDecisions: o gate de entrega aprova de cara (entrega aceita).
    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
    );

    const result = await runTemplate(seeded.workflowJs, stub);
    expect(result.status).toBe('completed');

    // Gate de entrega chamado UMA vez (aprovou de cara); nenhum redev.
    expect(stub.gateCalls.filter((g) => g.kind === 'delivery').length).toBe(1);
    expect(stub.devRedevCoderNodesRun.length).toBe(0);
    expect(stub.devRedevFixNodesRun.length).toBe(0);
    const delivery = stub.artifacts.find((x) => x.id === 'delivery-report');
    expect((delivery?.data as { redevRounds?: number }).redevRounds).toBe(0);
  });

  it('cap: humano rejeita a entrega MAX_DEV_ROUNDS+1 vezes -> para no teto e entrega assim mesmo', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Humano pede redev em TODAS as chamadas (mais que o teto). O `.js` clampa em
    // MAX_DEV_ROUNDS redevs e entao materializa (mesmo com redev pedido), evitando
    // loop humano infinito.
    const redev = { decision: 'approve' as const, payload: { action: 'redev' }, reason: 'de novo' };
    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
      {
        deliveryDecisions: [redev, redev, redev, redev, redev, redev],
      },
    );

    const result = await runTemplate(seeded.workflowJs, stub);
    expect(result.status).toBe('completed');

    // O gate abriu 1 (inicial) + MAX_DEV_ROUNDS (um por redev ate o teto) vezes.
    expect(stub.gateCalls.filter((g) => g.kind === 'delivery').length).toBe(
      1 + ADVERSARIAL_FEATURE_DELIVERY_MAX_DEV_ROUNDS,
    );
    const delivery = stub.artifacts.find((x) => x.id === 'delivery-report');
    expect((delivery?.data as { redevRounds?: number }).redevRounds).toBe(
      ADVERSARIAL_FEATURE_DELIVERY_MAX_DEV_ROUNDS,
    );
  });
});

// ---------------------------------------------------------------------------
// Manifest do BUILD: pre-expande SO planejamento; dev NAO entra; gates + fases.
// ---------------------------------------------------------------------------

describe('redesign template: manifest pre-expande SO planejamento (sec 5/5.1)', () => {
  const manifest: TemplateManifest = WORKFLOW_MANIFEST;
  const nodeIds = new Set(manifest.nodes.map((n) => n.id));

  it('pre-expande planner + 3 plan-validators + grupo por rodada ate MAX_PLAN_ROUNDS', () => {
    for (let r = 0; r < ADVERSARIAL_FEATURE_DELIVERY_MAX_PLAN_ROUNDS; r++) {
      expect(nodeIds.has(plannerNodeId(r))).toBe(true);
      expect(nodeIds.has(planValidatorGroupId(r))).toBe(true);
      for (const id of planRoundValidatorNodeIds(r)) expect(nodeIds.has(id)).toBe(true);
    }
    // Agentes corretos por eixo.
    expect(manifest.nodes.find((n) => n.id === plannerNodeId(0))?.agentId).toBe(
      DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID,
    );
    expect(manifest.nodes.find((n) => n.id === planValidatorNodeId('coverage', 0))?.agentId).toBe(
      DYNAMIC_WORKFLOW_PLAN_VALIDATOR_COVERAGE_ID,
    );
    expect(manifest.nodes.find((n) => n.id === planValidatorNodeId('topology', 0))?.agentId).toBe(
      DYNAMIC_WORKFLOW_PLAN_VALIDATOR_TOPOLOGY_ID,
    );
    expect(manifest.nodes.find((n) => n.id === planValidatorNodeId('criteria', 0))?.agentId).toBe(
      DYNAMIC_WORKFLOW_PLAN_VALIDATOR_CRITERIA_ID,
    );
  });

  it('SM-2: pre-expande os nodes de RE-PLAN extra (planner-replan-N + validators) ate MAX_PLAN_ROUNDS', () => {
    for (let e = 1; e <= ADVERSARIAL_FEATURE_DELIVERY_MAX_PLAN_ROUNDS; e++) {
      expect(nodeIds.has(plannerReplanNodeId(e))).toBe(true);
      expect(nodeIds.has(planValidatorReplanGroupId(e))).toBe(true);
      for (const id of planReplanValidatorNodeIds(e)) expect(nodeIds.has(id)).toBe(true);
      // Read-only, mesmo agente do planner; nada de writer.
      expect(manifest.nodes.find((n) => n.id === plannerReplanNodeId(e))?.access).toBe('read-only');
      expect(manifest.nodes.find((n) => n.id === plannerReplanNodeId(e))?.agentId).toBe(
        DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID,
      );
    }
    // Nao ha rodada extra ALEM do teto (replan-(maxPlanRounds+1) nunca existe).
    expect(nodeIds.has(plannerReplanNodeId(ADVERSARIAL_FEATURE_DELIVERY_MAX_PLAN_ROUNDS + 1))).toBe(false);
  });

  it('NAO pre-expande nenhum node de DEV (materializados em runtime)', () => {
    for (let s = 0; s < 4; s++) {
      for (let r = 0; r < ADVERSARIAL_FEATURE_DELIVERY_MAX_DEV_ROUNDS; r++) {
        expect(nodeIds.has(devCoderNodeId(s, r))).toBe(false);
        expect(nodeIds.has(devFixNodeId(s, r))).toBe(false);
        expect(nodeIds.has(devValidatorGroupId(s, r))).toBe(false);
        // Nenhum validador de dev (ate 3 = default de codigo) no manifest do build.
        for (const v of devRoundValidatorNodeIds(s, r, 3)) expect(nodeIds.has(v)).toBe(false);
      }
    }
    // Nenhum node do manifest carrega sprintId (todos sao de planejamento/entrega).
    expect(manifest.nodes.every((n) => n.sprintId === undefined)).toBe(true);
  });

  it('declara as 3 fases FIXAS na ordem do redesign', () => {
    expect(manifest.phases.map((p) => p.id)).toEqual([...ADVERSARIAL_FEATURE_DELIVERY_PHASES]);
  });

  it('declara os 3 gates: plan-review humano-estrito + 2 de entrega (humano/orquestrador)', () => {
    const byId = new Map(manifest.gates.map((g) => [g.id, g]));
    const planReview = byId.get(GATE_PLAN_REVIEW_ID);
    expect(planReview?.kind).toBe('plan-review');
    expect(planReview?.mode).toBe('human');

    const dHuman = byId.get(GATE_DELIVERY_HUMAN_ID);
    expect(dHuman?.kind).toBe('delivery');
    expect(dHuman?.mode).toBe('human');

    const dOrch = byId.get(GATE_DELIVERY_ORCHESTRATOR_ID);
    expect(dOrch?.kind).toBe('delivery');
    expect(dOrch?.mode).toBe('orchestrator');
  });

  it('plan-validators sao read-only sem Write/Edit/Bash (AC-4 do plano)', () => {
    for (let r = 0; r < ADVERSARIAL_FEATURE_DELIVERY_MAX_PLAN_ROUNDS; r++) {
      for (const id of planRoundValidatorNodeIds(r)) {
        const node = manifest.nodes.find((n) => n.id === id);
        expect(node?.access).toBe('read-only');
        expect(node?.allowBash ?? false).toBe(false);
        for (const t of node?.allowedTools ?? []) {
          expect(['Write', 'Edit', 'Bash', 'MultiEdit', 'NotebookEdit']).not.toContain(t);
        }
      }
      // O planner tambem e read-only (produz via forced structured output).
      const planner = manifest.nodes.find((n) => n.id === plannerNodeId(r));
      expect(planner?.access).toBe('read-only');
    }
  });
});

// ---------------------------------------------------------------------------
// CONTRATO DE IDS dos nodes de dev (sec 5.1): formato exato e metadata.
// ---------------------------------------------------------------------------

describe('redesign template: contrato de ids dos nodes de dev', () => {
  it('coder/validator/fix seguem coder-s{S}-r{R} / validator-{i}-s{S}-r{R} / fix-s{S}-r{R}', () => {
    expect(devSprintId(0)).toBe('s0');
    expect(devSprintId(2)).toBe('s2');
    expect(devCoderNodeId(0, 0)).toBe('coder-s0-r0');
    expect(devCoderNodeId(3, 2)).toBe('coder-s3-r2');
    // Validadores por INDICE (D-3): agnostico ao agente/eixo.
    expect(devValidatorNodeId(0, 1, 0)).toBe('validator-0-s1-r0');
    expect(devValidatorNodeId(1, 0, 1)).toBe('validator-1-s0-r1');
    expect(devValidatorNodeId(2, 2, 2)).toBe('validator-2-s2-r2');
    expect(devFixNodeId(1, 1)).toBe('fix-s1-r1');
    // UM id por validador declarado (aqui 3 = default de codigo).
    expect(devRoundValidatorNodeIds(0, 0, 3)).toEqual([
      'validator-0-s0-r0',
      'validator-1-s0-r0',
      'validator-2-s0-r0',
    ]);
    // Agnostico a quantos validadores: 2 validadores -> 2 ids.
    expect(devRoundValidatorNodeIds(1, 0, 2)).toEqual([
      'validator-0-s1-r0',
      'validator-1-s1-r0',
    ]);
    expect(devValidatorGroupId(0, 0)).toBe('dev-validators-s0-r0');
  });
});

// ---------------------------------------------------------------------------
// AC-1: o bundle do template nao toca zona protegida (isolamento - SPEC 16).
// ---------------------------------------------------------------------------

describe('redesign template: bundle nao importa zona protegida (AC-1)', () => {
  it('adversarial-feature-delivery.ts nao importa pipeline-engine/agent-runtime/harness/SDK', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'dynamic-workflows', 'templates', 'adversarial-feature-delivery.ts'),
      'utf8',
    );
    expect(src).not.toMatch(/pipeline-engine/);
    expect(src).not.toMatch(/agent-runtime/);
    expect(src).not.toMatch(/harness-engine|harness-planner|harness-evaluator/);
    expect(src).not.toMatch(/from\s+['"][^'"]*codex-bridge/);
    // O texto do workflow.js inline cita agentIds, nao imports de codigo.
    expect(src).not.toMatch(/require\(\s*['"]/);
  });

  it('o workflow.js do template compila no subset ESM (SPEC 15) e o transform e estavel', () => {
    const compiled = compileWorkflowJs(WORKFLOW_JS_SOURCE);
    expect(compiled.ok).toBe(true);
    const transformed = transformToVmSource(WORKFLOW_JS_SOURCE);
    expect(transformed).toContain('__run');
  });
});

// ---------------------------------------------------------------------------
// Seeder idempotente (R2-F1): seed-if-missing; nao sobrescreve edicao do
// usuario; re-seed com versao bundled maior + artefato intacto atualiza.
// ---------------------------------------------------------------------------

describe('redesign seeder: ensureWorkflowTemplatesSeeded idempotente e respeita edicao', () => {
  it('semeia o artefato canonico com template.json semver na raiz injetada (22.4)', () => {
    const root = mkTmpRoot();
    const results = ensureWorkflowTemplatesSeeded(root);
    expect(results.length).toBe(1);
    expect(results[0].action).toBe('seeded');

    const dir = workflowTemplateDir(ADVERSARIAL_FEATURE_DELIVERY_NAME, root);
    expect(fs.existsSync(path.join(dir, TEMPLATE_WORKFLOW_JS_FILE))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'workflow.manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'schemas', 'sprint-plan.schema.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'schemas', 'plan-findings.schema.json'))).toBe(true);

    const meta = JSON.parse(fs.readFileSync(path.join(dir, TEMPLATE_META_FILE), 'utf8')) as {
      name: string;
      version: string;
      contentHash?: string;
    };
    expect(meta.name).toBe(ADVERSARIAL_FEATURE_DELIVERY_NAME);
    expect(meta.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(meta.contentHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('re-seed na mesma versao e idempotente (up-to-date, nao reescreve)', () => {
    const root = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(root);
    const dir = workflowTemplateDir(ADVERSARIAL_FEATURE_DELIVERY_NAME, root);
    const jsPath = path.join(dir, TEMPLATE_WORKFLOW_JS_FILE);
    const mtime1 = fs.statSync(jsPath).mtimeMs;

    const results = ensureWorkflowTemplatesSeeded(root);
    expect(results[0].action).toBe('up-to-date');
    expect(fs.statSync(jsPath).mtimeMs).toBe(mtime1);
  });

  it('NAO sobrescreve template editado pelo usuario (preserva edicao)', () => {
    const root = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(root);
    const dir = workflowTemplateDir(ADVERSARIAL_FEATURE_DELIVERY_NAME, root);
    const jsPath = path.join(dir, TEMPLATE_WORKFLOW_JS_FILE);

    const edited = fs.readFileSync(jsPath, 'utf8') + '\n// editado pelo usuario\n';
    fs.writeFileSync(jsPath, edited, 'utf8');

    const results = ensureWorkflowTemplatesSeeded(root);
    expect(results[0].action).toBe('skipped-user-edited');
    expect(fs.readFileSync(jsPath, 'utf8')).toBe(edited);
  });

  it('re-seed com versao bundled maior + artefato INTACTO atualiza (upgrade)', () => {
    const root = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(root);
    const dir = workflowTemplateDir(ADVERSARIAL_FEATURE_DELIVERY_NAME, root);
    const metaPath = path.join(dir, TEMPLATE_META_FILE);

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    const jsPath = path.join(dir, TEMPLATE_WORKFLOW_JS_FILE);
    const manifestJson = fs.readFileSync(path.join(dir, 'workflow.manifest.json'), 'utf8');
    const workflowJs = fs.readFileSync(jsPath, 'utf8');
    const schemasDir = path.join(dir, 'schemas');
    const schemas: Record<string, string> = {};
    for (const f of fs.readdirSync(schemasDir)) schemas[f] = fs.readFileSync(path.join(schemasDir, f), 'utf8');

    const oldVersion = '0.0.1';
    const forgedHash = computeTemplateContentHash({
      workflowJs,
      manifestJson,
      schemas,
      name: ADVERSARIAL_FEATURE_DELIVERY_NAME,
      version: oldVersion,
    });
    meta.version = oldVersion;
    meta.contentHash = forgedHash;
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');

    const results = ensureWorkflowTemplatesSeeded(root);
    expect(results[0].action).toBe('upgraded');
    const after = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { version: string };
    expect(after.version).not.toBe(oldVersion);
    expect(after.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

// ---------------------------------------------------------------------------
// Validacao do PACOTE canonico (SPEC 15): o manifest do BUILD (so planejamento)
// + o workflow.js plan-driven. Os ids de dev sao dinamicos (concat), ignorados
// pela checagem estatica node-not-in-manifest; o runner os barra em runtime.
// ---------------------------------------------------------------------------

describe('redesign template: pacote canonico em validateWorkflowPackage (SPEC 15)', () => {
  const CATALOG = [
    DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID,
    DYNAMIC_WORKFLOW_PLAN_VALIDATOR_COVERAGE_ID,
    DYNAMIC_WORKFLOW_PLAN_VALIDATOR_TOPOLOGY_ID,
    DYNAMIC_WORKFLOW_PLAN_VALIDATOR_CRITERIA_ID,
    DYNAMIC_WORKFLOW_CODER_ID,
    DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID,
    DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID,
    DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID,
  ];

  it('WORKFLOW_MANIFEST + WORKFLOW_SCHEMAS: pacote canonico valida LIMPO (zero erros)', () => {
    const report = validateWorkflowPackage({
      workflowJsSource: WORKFLOW_JS_SOURCE,
      manifest: WORKFLOW_MANIFEST,
      catalogAgentIds: CATALOG,
      schemaFileNames: Object.keys(WORKFLOW_SCHEMAS),
    });
    const errors = report.issues.filter((i) => i.severity === 'error');
    expect(errors.map((e) => e.code)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('todo schemaRef do manifest existe em WORKFLOW_SCHEMAS (sem schema orfao)', () => {
    const schemaKeys = new Set(Object.keys(WORKFLOW_SCHEMAS));
    const basename = (ref: string): string => {
      const slash = ref.lastIndexOf('/');
      return slash >= 0 ? ref.slice(slash + 1) : ref;
    };
    for (const node of WORKFLOW_MANIFEST.nodes) {
      if (node.schemaRef) {
        expect(schemaKeys.has(basename(node.schemaRef))).toBe(true);
      }
    }
  });

  // F2-S5: REFUTE_SCHEMA + campo de evidencia. O schema de refute (Fase 2) vive no
  // template ao lado de VALIDATOR_SCHEMA e e exposto SO via WORKFLOW_SCHEMAS sob o
  // basename 'refute.schema.json' (que o no refuter de F2-S7 referencia como
  // 'schemas/refute.schema.json'). Sem essa entrada, o no refuter falharia o
  // preflight com schema-missing.
  it('REFUTE_SCHEMA registrado em WORKFLOW_SCHEMAS sob refute.schema.json (F2-S5)', () => {
    expect(Object.keys(WORKFLOW_SCHEMAS)).toContain('refute.schema.json');
    expect(WORKFLOW_SCHEMAS['refute.schema.json']).toBeDefined();
  });

  it('REFUTE_SCHEMA: wrapper de TOPO objeto com array refutations (F2-S5)', () => {
    const schema = WORKFLOW_SCHEMAS['refute.schema.json'] as {
      $schema: string;
      type: string;
      required: string[];
      additionalProperties: boolean;
      properties: {
        refutations: {
          type: string;
          items: {
            type: string;
            required: string[];
            additionalProperties: boolean;
            properties: {
              ref: { type: string };
              verdict: { type: string; enum: string[] };
              evidencia: { type: string };
              severityConfirmada: { type: string; enum: string[] };
            };
          };
        };
      };
    };

    // Topo: objeto draft-07 fechado, required no array de refutacoes (espelha
    // VALIDATOR_SCHEMA, cujo topo tem array `findings`). NAO e o item solto no topo.
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['refutations']);
    expect(schema.properties.refutations.type).toBe('array');

    // Item por-finding: ref + verdict + evidencia + severityConfirmada, fechado.
    const item = schema.properties.refutations.items;
    expect(item.type).toBe('object');
    expect(item.additionalProperties).toBe(false);
    expect(item.required).toEqual([
      'ref',
      'verdict',
      'evidencia',
      'severityConfirmada',
    ]);
    expect(item.properties.ref.type).toBe('string');
    expect(item.properties.evidencia.type).toBe('string');

    // verdict: real | ruido (sobrevive a refutacao por evidencia, ou descartado).
    expect(item.properties.verdict.enum).toEqual(['real', 'ruido']);

    // severityConfirmada: P1|P2|P3 (Q3: a severidade reportada confirmada, sem rebaixar).
    expect(item.properties.severityConfirmada.enum).toEqual(['P1', 'P2', 'P3']);
  });

  // O REFUTE_SCHEMA novo NAO substitui o VALIDATOR_SCHEMA (file validator.schema.json)
  // dos validadores de CODIGO: ambos coexistem (validadores seguem emitindo findings).
  it('VALIDATOR_SCHEMA (validator.schema.json) PERMANECE ao lado do REFUTE_SCHEMA (F2-S5)', () => {
    expect(Object.keys(WORKFLOW_SCHEMAS)).toContain('validator.schema.json');
    expect(WORKFLOW_SCHEMAS['validator.schema.json']).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Cobertura do builder (fallback deterministico para o template semeado).
// ABI-safe: workflow-builder so importa o seeder + agent-runtime types
// (executeAgent INJETADO como fake).
// ---------------------------------------------------------------------------

function loadSeededOrThrow(root: string) {
  const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, root);
  if (!seeded) throw new Error('template semeado nao encontrado (setup do teste)');
  return seeded;
}

function fakeBundle(projectPath: string): DynamicWorkflowContextBundle {
  return {
    id: 'bundle-redesign',
    projectPath,
    gitRoot: projectPath,
    commitSha: null,
    worktreeHash: null,
    specPath: null,
    specSha256: 'a'.repeat(64),
    relevantFiles: [],
    protectedPaths: [],
    baselineCommands: [],
    baselineResults: [],
    knownGates: [],
    agentCatalogSnapshot: [],
    createdBy: 'menu',
    createdAt: new Date(0).toISOString(),
  };
}

function fakeAgentResult(output: string): AgentExecutionResult {
  return {
    output,
    metrics: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      toolUses: 0,
      apiRequests: 0,
      costUsd: 0,
      durationMs: 0,
    },
    model: 'fake-model',
    runtime: 'cloud',
    provider: 'fake',
  };
}

describe('redesign builder: fallback deterministico para o template semeado', () => {
  it('(a) agente FALHA -> materializa o pacote do template semeado (pkg valido, manifestHash presente)', async () => {
    const templateRoot = mkTmpRoot('lc-wf-tpl-root-');
    const runDir = mkTmpRoot('lc-wf-run-');
    ensureWorkflowTemplatesSeeded(templateRoot);

    const out = await runBuilder(
      {
        runDir,
        specText: 'Adicionar feature X.',
        bundle: fakeBundle(runDir),
      },
      {
        templateRootDir: templateRoot,
        executeAgent: async () => {
          throw new Error('builder indisponivel (simulado)');
        },
      },
    );

    expect(out.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(out.manifestJson.length).toBeGreaterThan(0);
    expect(fs.existsSync(out.workflowJsPath)).toBe(true);
    expect(fs.existsSync(out.manifestPath)).toBe(true);
    expect(out.schemaPaths.length).toBeGreaterThan(0);
    expect(out.builderModel).toContain('template:');
    const seeded = loadSeededOrThrow(templateRoot);
    expect(fs.readFileSync(out.workflowJsPath, 'utf8')).toBe(seeded.workflowJs);
  });

  it('(b) agente devolve resposta SEM pacote parseavel -> mesmo fallback deterministico', async () => {
    const templateRoot = mkTmpRoot('lc-wf-tpl-root-');
    const runDir = mkTmpRoot('lc-wf-run-');
    ensureWorkflowTemplatesSeeded(templateRoot);

    const out = await runBuilder(
      {
        runDir,
        specText: 'Adicionar feature Y.',
        bundle: fakeBundle(runDir),
      },
      {
        templateRootDir: templateRoot,
        executeAgent: async () => fakeAgentResult('desculpe, nao consegui gerar o pacote.'),
      },
    );

    expect(out.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.existsSync(out.workflowJsPath)).toBe(true);
    const seeded = loadSeededOrThrow(templateRoot);
    expect(fs.readFileSync(out.workflowJsPath, 'utf8')).toBe(seeded.workflowJs);
  });

  it('seededTemplateToPackage(seeded) produz workflowJs + manifest + schemas NAO vazios', () => {
    const templateRoot = mkTmpRoot('lc-wf-tpl-root-');
    ensureWorkflowTemplatesSeeded(templateRoot);
    const seeded = loadSeededOrThrow(templateRoot);

    const pkg = seededTemplateToPackage(seeded);
    expect(pkg.workflowJs.length).toBeGreaterThan(0);
    expect(pkg.manifest).toBeTruthy();
    expect(typeof pkg.manifest).toBe('object');
    expect(Object.keys(pkg.schemas ?? {}).length).toBeGreaterThan(0);
    expect(pkg.builderReport ?? '').toContain('fallback deterministico');
  });

  it('(c) o esqueleto SEMEADO e injetado no prompt do builder (few-shot) quando useSeededTemplate != false', () => {
    const templateRoot = mkTmpRoot('lc-wf-tpl-root-');
    ensureWorkflowTemplatesSeeded(templateRoot);
    const seeded = loadSeededOrThrow(templateRoot);

    const runDir = mkTmpRoot('lc-wf-run-');
    const prompt = buildBuilderPrompt(
      { runDir, specText: 'Feature Z.', bundle: fakeBundle(runDir) },
      seeded,
    );
    expect(prompt).toContain('Template oficial de referencia');
    expect(prompt).toContain('### workflow.js (esqueleto plan-driven)');
    expect(prompt).toContain(
      '### workflow.manifest.json (contrato de referencia; so planejamento pre-expandido)',
    );
    expect(prompt).toContain(seeded.workflowJs);
    // O prompt orienta o modelo PLAN-DRIVEN (sec 5): Sprint Planner em runtime +
    // materializacao dos nodes de dev, nao a topologia antiga de 1-coder fixo.
    expect(prompt).toContain('PLAN-DRIVEN');
    expect(prompt).toContain('Sprint Planner');
    expect(prompt).toContain('materializeSprintPlan');

    const promptNoSkeleton = buildBuilderPrompt(
      { runDir, specText: 'Feature Z.', bundle: fakeBundle(runDir) },
      null,
    );
    expect(promptNoSkeleton).not.toContain('Template oficial de referencia');
  });
});

// ---------------------------------------------------------------------------
// F1 HOTFIX (SPEC-010 sec 3.1 / D-7): mata o hang do coder DE VERDADE. O coder/fix
// sao WRITERS e NUNCA declaram schema; forced structured output num produtor de
// codigo trava o run (re-prompt -> stall watchdog). Provamos os 3 guard-rails:
//  (1) o template NUNCA passa schema nas chamadas agent() de coder/fix (so nos
//      validadores/planner, que devolvem DATA);
//  (2) o e2e do template roda coder/fix LIVRES (sem stall) ate a entrega; e
//  (3) a regra de POLICY do validator reprova um writer com schemaRef
//      (writer-schema-forbidden) - SEM override, SEM excecao.
// ---------------------------------------------------------------------------

describe('redesign template F1 HOTFIX: writer roda LIVRE sem schema (mata o hang)', () => {
  const TEMPLATE_SRC = fs.readFileSync(
    path.join(__dirname, '..', 'dynamic-workflows', 'templates', 'adversarial-feature-delivery.ts'),
    'utf8',
  );

  it('o workflow.js do template NAO passa schema nos agent() de coder/fix (writers livres)', () => {
    // O bloco do coder e do fix (workspace-write) nao carrega `schema:`; o produtor
    // de codigo roda com texto cru. (Os validadores/planner abaixo SIM, sec 3.1.)
    const coderBlock = /id: 'coder-' \+ sid[\s\S]*?prompt: coderPrompt\s*\}\);/.exec(WORKFLOW_JS_SOURCE);
    expect(coderBlock).not.toBeNull();
    expect(coderBlock?.[0]).not.toMatch(/schema:/);

    const fixBlock = /id: 'fix-' \+ sid[\s\S]*?\}\);/.exec(WORKFLOW_JS_SOURCE);
    expect(fixBlock).not.toBeNull();
    expect(fixBlock?.[0]).not.toMatch(/schema:/);

    // O planner e os validadores (read-only, devolvem DATA) MANTEM schema.
    expect(WORKFLOW_JS_SOURCE).toMatch(/schema: 'schemas\/sprint-plan\.schema\.json'/);
    expect(WORKFLOW_JS_SOURCE).toMatch(/schema: 'schemas\/validator\.schema\.json'/);
    // Nenhuma referencia a impl.schema.json sobra no workflow.js (era so do writer).
    expect(WORKFLOW_JS_SOURCE).not.toMatch(/impl\.schema\.json/);
  });

  it('a fonte .ts do template NAO declara schema impl nos writers (so validator/plano)', () => {
    // Robustez extra: a propria fonte TypeScript do template nao tem mais o
    // schema:'schemas/impl.schema.json' que travava o coder/fix.
    expect(TEMPLATE_SRC).not.toMatch(/schema: 'schemas\/impl\.schema\.json'/);
  });

  it('e2e: coder/fix de TODAS as sprints rodam ate o fim sem stall (writer livre)', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    // Plano converge r0; dev pede 1 fix (P1 na r0, P3 na r1) -> coder + fix rodam.
    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      (_sprintIndex, round) =>
        round === 0
          ? [{ severity: 'P1', where: 'src/x.ts', problem: 'defeito da r0' }]
          : [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
    );

    const result = await runTemplate(seeded.workflowJs, stub);
    // Completou ponta a ponta: o run NAO travou (sem stall por schema no writer).
    expect(result.status).toBe('completed');
    // Os WRITERS rodaram (coder r0 + fix r0 + coder r1 por sprint), livres.
    expect(stub.devCoderNodesRun).toContain(devCoderNodeId(0, 0));
    expect(stub.devCoderNodesRun).toContain(devCoderNodeId(0, 1));
    expect(stub.devFixNodesRun).toContain(devFixNodeId(0, 0));
    expect(stub.devFixNodesRun).toContain(devFixNodeId(1, 0));
  });

  it('validateWorkflowPackage REPROVA writer com schemaRef (writer-schema-forbidden, SEM excecao)', () => {
    // Forja um manifest derivado do canonico, INJETANDO schemaRef num node writer
    // (workspace-write). A regra de policy (sec 3.1/D-7) deve emitir um erro
    // writer-schema-forbidden. Isso trava a reintroducao do hang via edicao.
    const offenderWriter = {
      id: 'forged-writer',
      type: 'agent' as const,
      phaseId: WORKFLOW_MANIFEST.phases[0].id,
      agentId: DYNAMIC_WORKFLOW_CODER_ID,
      access: 'workspace-write' as const,
      writeSet: ['src/**'],
      isolation: 'run-workspace' as const,
      allowedTools: ['Read', 'Write', 'Edit', 'Bash'],
      allowBash: true,
      schemaRef: 'schemas/impl.schema.json', // PROIBIDO num writer (F1 HOTFIX)
      canResume: true,
    };
    const forged: TemplateManifest = {
      ...WORKFLOW_MANIFEST,
      nodes: [...WORKFLOW_MANIFEST.nodes, offenderWriter as unknown as TemplateManifest['nodes'][number]],
    };

    const report = validateWorkflowPackage({
      workflowJsSource: WORKFLOW_JS_SOURCE,
      manifest: forged,
      catalogAgentIds: [
        DYNAMIC_WORKFLOW_SPRINT_PLANNER_ID,
        DYNAMIC_WORKFLOW_PLAN_VALIDATOR_COVERAGE_ID,
        DYNAMIC_WORKFLOW_PLAN_VALIDATOR_TOPOLOGY_ID,
        DYNAMIC_WORKFLOW_PLAN_VALIDATOR_CRITERIA_ID,
        DYNAMIC_WORKFLOW_CODER_ID,
        DYNAMIC_WORKFLOW_VALIDATOR_SPEC_ID,
        DYNAMIC_WORKFLOW_VALIDATOR_REGRESSION_ID,
        DYNAMIC_WORKFLOW_VALIDATOR_TESTS_ID,
      ],
      schemaFileNames: Object.keys(WORKFLOW_SCHEMAS),
    });

    const offendingIssue = report.issues.find(
      (i) => i.code === 'writer-schema-forbidden' && i.nodeId === 'forged-writer',
    );
    expect(offendingIssue).toBeTruthy();
    expect(offendingIssue?.severity).toBe('error');
    expect(report.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Catalogo-fix: o Sprint Planner ESCOLHE o coder especialista do catalogo completo
// por stack (espelha harness-planner). O catalogo (agentCatalogSnapshot do bundle
// PERSISTIDO) viaja ate ctx.agentCatalog no sandbox e o `.js` o injeta no prompt do
// node de planejamento; o generico (dynamic-workflow-coder) vira fallback. Tambem
// injeta a disciplina CURTA do coder (CODER_CONTRACT) no prompt de coder/fix para o
// especialista geral honrar continuation/writeSet/no-deps.
// ---------------------------------------------------------------------------

describe('catalogo-fix: planner recebe o catalogo de coders no prompt + contrato do coder', () => {
  it('bump de versao do template seed (comportamento novo do .js)', () => {
    // O conteudo/comportamento do .js muda -> argHash do node muda -> subir SEMVER.
    // 2.6.0: greenCheck recebe sprintIndex (worktree da sprint paralela) + correlacao
    // do refuter por ID ESTAVEL do finding (nao por where). Fix 2x P1 da revisao externa.
    // 2.5.0: dev-loop roda o no refuter por rodada (julga SO os validadores) e a
    // convergencia e o AND de green-check do host VERDE (green.ok, gate deterministico
    // nao-refutavel) E zero P1/P2 confirmado-real do refuter; refuter null e FAIL-CLOSED
    // (F2-S7). 2.4.0: dev-loop chama greenCheck() por rodada (green-check objetivo, F1-S4).
    // 2.3.0: dev-loop converge por P1-only (devBlockersOf, espelho do SM-5 do plano)
    // + coder de rodada >0 recebe os findings da rodada anterior (feedback). 2.2.0:
    // writeSetHint integracao/entry + tie-breaker assimetrico (fix B / V108).
    expect(ADVERSARIAL_FEATURE_DELIVERY_VERSION).toBe('2.6.0');
  });

  it('F1-S4 + FIX P1 #1: greenCheck e gate DETERMINISTICO SEPARADO (green.ok), nao refutavel', () => {
    // O green-check OBJETIVO do host (typecheck/test/build, NAO-BLOQUEANTE) e a REALIDADE
    // do build: green.ok tem que ser uma condicao INDEPENDENTE da convergencia (AND),
    // nunca roteada pelo refuter (um LLM nao pode descartar typecheck/test VERMELHO como
    // 'ruido'). greenCheck() e desestruturado do ctx e chamado por rodada.
    expect(WORKFLOW_JS_SOURCE).toContain('greenCheck');
    expect(WORKFLOW_JS_SOURCE).toMatch(/const \{[^}]*greenCheck[^}]*\} = ctx;/);
    expect(WORKFLOW_JS_SOURCE).toContain('await greenCheck(');

    // Os greenCheckFindings sao extraidos DIRETO de green.findings (nao embrulhados num
    // dedupeFindings com os validadores): a regressao da rodada anterior (mesclar no
    // refuter) foi removida. O finding do host nao passa por dedupe-com-validadores.
    expect(WORKFLOW_JS_SOURCE).toContain('const greenCheckFindings = (green && green.findings) || []');
    // A REGRESSAO (mesclar o host no set do refuter) NAO pode mais existir no source.
    expect(WORKFLOW_JS_SOURCE).not.toContain(
      'dedupeFindings([...validators, { findings: greenCheckFindings }])',
    );

    // green.ok e o GATE deterministico: extraido como greenOk e usado na condicao de break.
    expect(WORKFLOW_JS_SOURCE).toContain('const greenOk = !!(green && green.ok === true)');
    // ORDEM: greenCheck roda ANTES da decisao de convergencia (converged_).
    const greenIdx = WORKFLOW_JS_SOURCE.indexOf('await greenCheck(');
    const greenOkIdx = WORKFLOW_JS_SOURCE.indexOf('const greenOk = !!(green && green.ok === true)');
    const convergedIdx = WORKFLOW_JS_SOURCE.indexOf('let converged_ =');
    expect(greenIdx).toBeGreaterThan(-1);
    expect(greenOkIdx).toBeGreaterThan(-1);
    expect(convergedIdx).toBeGreaterThan(-1);
    expect(greenIdx).toBeLessThan(greenOkIdx);
    expect(greenOkIdx).toBeLessThan(convergedIdx);

    // Q1 da SPEC: build caro nao roda toda rodada - arg.final habilita o build SO na
    // rodada candidata a convergencia (validadores read-only ja sem bloqueio). candidate
    // usa a severidade CRUA dos validadores (o refuter ainda nao rodou), entao filtra
    // f.severity P1/P2 direto - NAO devBlockersOf (que le severityConfirmada).
    expect(WORKFLOW_JS_SOURCE).toContain(
      "const candidate = validatorFindings.filter((f) => f.severity === 'P1' || f.severity === 'P2').length === 0",
    );
    // FIX P1 (revisao externa) - cwd da sprint paralela: o greenCheck recebe sprintIndex
    // para rodar na worktree DEDICADA da sprint (resolveSprintCwd), nao no repoRoot.
    expect(WORKFLOW_JS_SOURCE).toContain('greenCheck({ final: candidate, sprintIndex: sprintIndex })');
    expect(WORKFLOW_JS_SOURCE).toContain('greenCheck({ final: true, sprintIndex: sprintIndex })');
    // FIX P1 (revisao externa) - correlacao por ID ESTAVEL: cada finding cru recebe um id
    // antes do refuter; realFindingsOf correlaciona por id exato (nao por where, que colide).
    expect(WORKFLOW_JS_SOURCE).toContain("validatorFindings[fi].id = 'f' + fi");
    expect(WORKFLOW_JS_SOURCE).toContain('const r = refById[String(f.id)]');
    expect(WORKFLOW_JS_SOURCE).not.toContain('refByWhere'); // a correlacao por where (ambigua) saiu
  });

  it('F2-S7: convergencia = AND de green.ok E zero P1/P2 refutado-real E refuter-ok (fail-closed)', () => {
    // devBlockersOf passa a ler severityConfirmada em {P1,P2} (P2-bloqueante volta JUNTO
    // com o refute, SEQUENCIA OBRIGATORIA). A convergencia consome SO os refutados-reais
    // dos VALIDADORES (realFindingsOf), nunca o green-check (gate separado acima).
    expect(WORKFLOW_JS_SOURCE).toContain('function devBlockersOf(findings)');
    expect(WORKFLOW_JS_SOURCE).toContain(
      "f.severityConfirmada === 'P1' || f.severityConfirmada === 'P2'",
    );
    expect(WORKFLOW_JS_SOURCE).toContain('function realFindingsOf(refute, rawFindings)');
    // FIX (varredura adversarial P1 - severidade fail-OPEN): realFindingsOf e FAIL-CLOSED.
    // ITERA os findings CRUS dos validadores (fonte da severidade) e descarta um finding
    // SO quando ha refutacao correlata (por where, 1:1) com verdict==='ruido'. Sem
    // refutacao correlata (ref nao casou / colisao / nao julgado) o finding e MANTIDO com
    // a severidade CRUA (f.severity), NUNCA o numero do refuter (LLM). Assim um refuter
    // que rebaixa um P1 real ou erra o ref NAO some o blocker (fail-OPEN fechado).
    expect(WORKFLOW_JS_SOURCE).toContain('realFindings = realFindingsOf(refute, validatorFindings)');
    expect(WORKFLOW_JS_SOURCE).toContain("if (r && r.verdict === 'ruido') continue;");
    expect(WORKFLOW_JS_SOURCE).toContain('severity: f.severity,');
    // a severidade do refuter (LLM) NUNCA decide o numero: nao ha fallback para severityConfirmada.
    expect(WORKFLOW_JS_SOURCE).not.toContain('orig ? orig.severity : r.severityConfirmada');
    // refutedBlockers = devBlockersOf SO dos refutados-reais (nao do green-check).
    expect(WORKFLOW_JS_SOURCE).toContain('const refutedBlockers = devBlockersOf(realFindings)');
    // CONVERGENCIA = AND de DUAS condicoes INDEPENDENTES (SPEC §4.3) + fail-closed.
    expect(WORKFLOW_JS_SOURCE).toContain(
      'let converged_ = greenOk && refutedBlockers.length === 0 && !refuteFailed',
    );
    expect(WORKFLOW_JS_SOURCE).toContain('if (converged_) { converged = true; break; }');
    // FIX (varredura adversarial P2 - build pulado na convergencia): candidate (que
    // habilita o build) usa a severidade CRUA; a convergencia usa os refutados. Antes
    // de convergir numa rodada que NAO rodou build, exige um green-check FINAL verde.
    expect(WORKFLOW_JS_SOURCE).toContain('if (converged_ && !candidate) {');
    expect(WORKFLOW_JS_SOURCE).toContain('const greenFinal = await greenCheck({ final: true, sprintIndex: sprintIndex })');
    expect(WORKFLOW_JS_SOURCE).toContain('if (!(greenFinal && greenFinal.ok === true)) {');
  });

  it('FIX P1 #2: refuter null/ausente e FAIL-CLOSED (nunca auto-converge a sprint)', () => {
    // O refuter so e chamado quando ha findings de VALIDADOR (sem eles nao ha o que
    // refutar). Um refuter null (agent() falhou) com validatorFindings pendentes NAO
    // pode auto-convergir: refuteFailed trava o break e os findings crus dos validadores
    // seguem pro fix (fail-closed, nao fail-open).
    expect(WORKFLOW_JS_SOURCE).toContain('if (validatorFindings.length > 0) {');
    expect(WORKFLOW_JS_SOURCE).toContain('if (!refute) {');
    expect(WORKFLOW_JS_SOURCE).toContain('refuteFailed = true');
    // refuteFailed entra na condicao de convergencia (negado): se o refuter falhou, NAO converge.
    expect(WORKFLOW_JS_SOURCE).toContain('&& !refuteFailed');
    // Quando refuteFailed, o fix recebe os findings CRUS dos validadores (nao perde o bloqueio).
    expect(WORKFLOW_JS_SOURCE).toContain('const fixSourceFindings = refuteFailed ? validatorFindings : realFindings');
  });

  it('F2-S7: o dev-loop roda o no refuter (read-only, schema refute) julgando SO os validadores', () => {
    // O .js DEVE chamar 1 no refuter por sprint/rodada, APOS os validadores + greenCheck,
    // passando os findings dos VALIDADORES (palpite) + a saida do green-check como
    // contexto-prova. O id segue o contrato (refuter-s{S}-r{R}); o schema e
    // schemas/refute.schema.json (F2-S5).
    expect(WORKFLOW_JS_SOURCE).toContain("'refuter-' + sid + redevTag + '-r' + devRound");
    expect(WORKFLOW_JS_SOURCE).toContain('dynamic-workflow-refuter');
    expect(WORKFLOW_JS_SOURCE).toContain('schemas/refute.schema.json');
    // O refuter recebe os findings dos VALIDADORES (validatorFindings) - nao um rawFindings
    // que mistura greenCheck. A saida do green-check vai SO como contexto no prompt.
    expect(WORKFLOW_JS_SOURCE).toContain('Findings crus: \' + JSON.stringify(validatorFindings)');
    // ORDEM: o refuter roda DEPOIS do greenCheck e ANTES da convergencia (converged_).
    const greenIdx = WORKFLOW_JS_SOURCE.indexOf('await greenCheck(');
    const refuteIdx = WORKFLOW_JS_SOURCE.indexOf('realFindings = realFindingsOf(refute, validatorFindings)');
    const convergedIdx = WORKFLOW_JS_SOURCE.indexOf('let converged_ =');
    expect(greenIdx).toBeGreaterThan(-1);
    expect(refuteIdx).toBeGreaterThan(-1);
    expect(greenIdx).toBeLessThan(refuteIdx);
    expect(refuteIdx).toBeLessThan(convergedIdx);
  });

  it('dev-loop: coder de rodada >0 recebe os findings da rodada anterior (feedback)', () => {
    // O coder "continue" deixava de ser cego: injeta actionableOf(lastFindings) no
    // prompt para enderecar o que a validacao anterior apontou.
    expect(WORKFLOW_JS_SOURCE).toContain('actionableOf(lastFindings)');
    expect(WORKFLOW_JS_SOURCE).toContain('ultima rodada de validacao apontou');
  });

  it('WORKFLOW_JS_SOURCE define formatAgentCatalog excluindo o squad de infra por prefixo', () => {
    // O helper filtra fora QUALQUER id com prefixo 'dynamic-workflow-' (planner,
    // builder, plan/dev validators, scout/maestro/narrator/closer/fixer e o coder
    // GENERICO), deixando so os especialistas reais.
    expect(WORKFLOW_JS_SOURCE).toMatch(/function formatAgentCatalog/);
    expect(WORKFLOW_JS_SOURCE).toContain("a.id.indexOf('dynamic-workflow-') !== 0");
    // Lido UMA vez de ctx.agentCatalog (read-only).
    expect(WORKFLOW_JS_SOURCE).toMatch(/const AGENT_CATALOG_TEXT = formatAgentCatalog\(ctx\.agentCatalog\)/);
  });

  it('o prompt do planner (fresh + re-plan automatico) injeta AGENT_CATALOG_TEXT e as regras de selecao', () => {
    // Bloco do planner (planner-r{N}) referencia o catalogo e instrui a escolha por stack.
    const plannerBlock = /const plannerPrompt =[\s\S]*?;\n/.exec(WORKFLOW_JS_SOURCE);
    expect(plannerBlock).not.toBeNull();
    const block = plannerBlock?.[0] ?? '';
    expect(block).toContain('AGENT_CATALOG_TEXT');
    expect(block).toContain('Coders disponiveis');
    expect(block).toContain('coderAgentId DEVE ser o ID EXATO');
    expect(block).toContain('coder generico dynamic-workflow-coder quando NENHUM especialista');
    expect(block).toContain('validatorAgentIds: DEIXE []');
    // Fix B (par do system prompt / V108): o user-message tambem ecoa a regra de
    // writeSetHint - inclua os pontos de integracao/entry; tie-breaker assimetrico
    // (caminho literal, nunca ** /vazio que forca sequencial).
    expect(block).toContain('## writeSetHint');
    expect(block).toContain('ENTRY do pacote');
    expect(block).toContain('CAMINHO LITERAL');
  });

  it('CODER_CONTRACT esta nos prompts de coder e fix (disciplina do especialista geral)', () => {
    expect(WORKFLOW_JS_SOURCE).toMatch(/var CODER_CONTRACT =/);
    expect(WORKFLOW_JS_SOURCE).toContain('Disciplina do coder (obrigatoria)');
    // coderPrompt (ambas as variantes) e fix concatenam CODER_CONTRACT.
    expect(WORKFLOW_JS_SOURCE).toMatch(/coderPrompt = devRound === 0[\s\S]*?\+ CODER_CONTRACT;/);
    expect(WORKFLOW_JS_SOURCE).toMatch(/JSON\.stringify\(actionable\) \+ CODER_CONTRACT/);
  });

  it('e2e: o catalogo de ctx.agentCatalog chega ao prompt FRESH do Sprint Planner (planner-r0)', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
    );

    const result = await runTemplate(seeded.workflowJs, stub, {
      agentCatalog: [
        { id: 'typescript-pro', name: 'TypeScript Pro', description: 'Especialista TS/Node' },
        { id: 'electron-pro', name: 'Electron Pro', description: 'Desktop Electron' },
        // Agente de INFRA (prefixo dynamic-workflow-): NAO deve aparecer na lista de escolha.
        { id: 'dynamic-workflow-coder', name: 'Coder Generico', description: 'fallback' },
      ],
    });
    expect(result.status).toBe('completed');

    expect(stub.plannerPrompts.length).toBeGreaterThanOrEqual(1);
    const freshPrompt = stub.plannerPrompts[0];
    // Os especialistas reais aparecem (id + name + description).
    expect(freshPrompt).toContain('typescript-pro');
    expect(freshPrompt).toContain('TypeScript Pro');
    expect(freshPrompt).toContain('electron-pro');
    // O coder GENERICO (prefixo dynamic-workflow-) e EXCLUIDO da lista escolhivel.
    expect(freshPrompt).not.toContain('(ID: dynamic-workflow-coder)');
    // As regras de selecao estao no prompt.
    expect(freshPrompt).toContain('coderAgentId DEVE ser o ID EXATO');
  });

  it('e2e: sem catalogo (bundle legado) o prompt do planner cai no fallback do generico (sem crash)', async () => {
    const tmpRoot = mkTmpRoot();
    ensureWorkflowTemplatesSeeded(tmpRoot);
    const seeded = loadSeededTemplate(ADVERSARIAL_FEATURE_DELIVERY_NAME, tmpRoot);
    expect(seeded).not.toBeNull();
    if (!seeded) return;

    const stub = makeTemplateHostStub(
      () => [{ severity: 'P3', where: 'plano', problem: 'nit' }],
      () => [{ severity: 'P3', where: 'src/x.ts', problem: 'nit' }],
    );

    // agentCatalog ausente => ctx.agentCatalog = [] => texto de fallback.
    const result = await runTemplate(seeded.workflowJs, stub);
    expect(result.status).toBe('completed');
    expect(stub.plannerPrompts.length).toBeGreaterThanOrEqual(1);
    expect(stub.plannerPrompts[0]).toContain('catalogo vazio');
  });
});
