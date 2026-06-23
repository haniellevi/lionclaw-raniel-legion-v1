/**
 * DEFECT-1 (e2e) - `parallel()`/`pipeline()` rodam LOCAL no processo filho REAL
 * do sandbox, orquestrando o `agent()` proxied (SPEC 7.3 / 7.5).
 *
 * O CORACAO do primeiro template (SPEC 7.5) e N validadores em `parallel()`. O
 * defeito: o child antigo embrulhava `parallel`/`pipeline` como PROXY
 * (callPrimitive -> postMessage), e o structured clone DESCARTA funcoes - os
 * thunks chegavam null/{} no pai. Em producao, `parallel()` rodava ZERO thunks e
 * voltava `[]`. Nenhum `agent()` interno acontecia.
 *
 * Este teste DA FORK num processo de SO REAL (child_process.fork via
 * `createNodeForkFactory`, o mesmo harness dos testes de timeout/crash da
 * sandbox) e prova a garantia OBSERVAVEL de producao:
 *   - workflow chama parallel([()=>agent(a), ()=>agent(b), ()=>agent(c)]);
 *   - o PAI stuba agent() registrando cada chamada;
 *   - ASSERT: as 3 chamadas agent() CHEGARAM ao pai (via IPC real) e os
 *     resultados voltam NA ORDEM dos thunks.
 *
 * RED no codigo ANTIGO: o segundo bloco forka um child de SO REAL que reproduz o
 * DESIGN ANTIGO (proxy loop incluindo parallel/pipeline). Rodando o MESMO
 * workflow, o pai recebe UMA call `parallel` (sem thunks - foram descartados pelo
 * structured clone) e ZERO calls `agent`; o resultado e o `[]` do bug. Isso
 * comprova que este harness PEGA o defeito - o bloco do design novo passa, o do
 * design antigo exibe exatamente o sintoma do DEFECT-1.
 *
 * Fidelidade ao codigo que ENVIA: o child REAL (workflow-sandbox-child.ts) e .ts
 * e nao roda num fork de Node puro (sem loader TS), entao o entry forkado e um
 * .cjs que reproduz FIELMENTE o `buildSandboxGlobals` do child novo (proxy loop
 * sobre as primitivas PROXIED + parallel/pipeline LOCAIS). Um guard ESTRUTURAL
 * (ultimo bloco) trava a fidelidade: falha se o child shippado deixar de iterar
 * PROXIED_PRIMITIVES no loop de proxy ou voltar a embrulhar parallel/pipeline
 * como proxy.
 *
 * ABI-safe: nenhum import de better-sqlite3 / db.ts.
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runWorkflowSandbox,
  createNodeForkFactory,
} from '../dynamic-workflows/workflow-sandbox';
import {
  PROXIED_PRIMITIVES,
  type SandboxBudgetSnapshot,
} from '../dynamic-workflows/sandbox-protocol';
// Semaforo REAL do host (SPEC 7.3 secao 9). Importado para que o teto de agentes
// vivos no caminho do FILHO seja exercitado pelo MESMO codigo que producao usa
// (workflow-host-api: `agent: (arg) => agentSemaphore.run(...)`), nao por uma
// copia. ABI-safe: o proprio dynamic-workflow-host-api.test.ts ja importa
// createAgentSemaphore deste modulo e roda sob vitest/Node sem better-sqlite3.
import { createAgentSemaphore } from '../dynamic-workflows/workflow-host-api';

const BUDGET: SandboxBudgetSnapshot = { totalUsd: 10, spentUsd: 0 };

// ---------------------------------------------------------------------------
// Harness de tmp child (.cjs forkado por child_process.fork - processo de SO).
// ---------------------------------------------------------------------------

const tmpDirs: string[] = [];
function writeTmpChild(name: string, contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-wf-par-e2e-'));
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
// Corpo COMUM dos children .cjs (transporte + vm + run). A UNICA diferenca entre
// o child NOVO e o ANTIGO e como `parallel`/`pipeline` sao construidos em
// buildSandboxGlobals: LOCAIS (novo, correto) vs PROXY (antigo, bug).
// ---------------------------------------------------------------------------

/**
 * Loop de proxy + vm + run, espelhando workflow-sandbox-child. `buildExtra` injeta
 * os globais; `appendix` (opcional) acrescenta codigo apos o bootstrap (ex: o
 * override do handler primitive-error que propaga o discriminador `fatal`).
 */
function childRuntimeSource(buildExtra: string, appendix = ''): string {
  return (`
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

function buildGlobals() {
  const g = {};
  ${buildExtra}
  g.console = { log: () => {}, error: () => {}, warn: () => {} };
  g.budget = { total: 10, spent: () => 0, remaining: () => 10 };
  return g;
}

async function runWorkflow(transformedSource) {
  const sandbox = buildGlobals();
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
  if (msg.t === 'run') { void runWorkflow(msg.transformedSource); return; }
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

// Heartbeat (o pai arma idle timer). unref para nao segurar o event loop.
const hb = setInterval(() => send({ t: 'heartbeat', uptimeMs: 1 }), 200);
if (hb.unref) hb.unref();
send({ t: 'hello', protocol: 1 });
` + appendix);
}

/**
 * Globais do child NOVO (correto): proxy SO sobre PROXIED_PRIMITIVES;
 * parallel/pipeline LOCAIS com a semantica da SPEC 7.3 (barrier; sweep). Copia
 * fiel de workflow-sandbox-child.buildSandboxGlobals (guard estrutural abaixo
 * trava o drift).
 */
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

/**
 * Globais do child ANTIGO (bug DEFECT-1): TODAS as primitivas - inclusive
 * parallel/pipeline - viram proxy via callPrimitive. Os thunks (funcoes) sao
 * descartados pelo structured clone ao cruzar o IPC.
 */
const OLD_DESIGN_GLOBALS = `
  const ALL = PROXIED.concat(['parallel', 'pipeline']);
  for (const primitive of ALL) {
    g[primitive] = (arg) => callPrimitive(primitive, arg);
  }
`;

/**
 * Globais do child NOVO COM semantica FATAL (DEFECT-1 Finding 2): igual a
 * NEW_DESIGN_GLOBALS, mas parallel/pipeline DISTINGUEM erro fatal de recuperavel:
 * recuperavel -> null no array; FATAL (callPrimitive rejeitou com .fatal) cancela
 * o grupo e RE-LANCA (SPEC 7.3). Espelha runParallelLocal/runPipelineLocal +
 * PrimitiveRejection do child real. O guard estrutural abaixo trava o drift.
 *
 * NOTA: aqui callPrimitive marca o erro com .fatal lendo msg.fatal do
 * primitive-error (o protocolo novo carrega esse campo); o override do
 * process.on('message') de baixo (FATAL_CALLPRIMITIVE_OVERRIDE) injeta isso.
 */
const NEW_DESIGN_GLOBALS_FATAL = `
  for (const primitive of PROXIED) {
    g[primitive] = (arg) => callPrimitive(primitive, arg);
  }
  function isFatalRej(e) { return !!(e && e.__fatal === true); }
  g.parallel = async (thunks, options) => {
    const list = Array.isArray(thunks) ? thunks.filter((t) => typeof t === 'function') : [];
    const opt = options && typeof options === 'object' ? options : {};
    const requested = typeof opt.maxConcurrency === 'number' && opt.maxConcurrency > 0
      ? Math.floor(opt.maxConcurrency) : (list.length || 1);
    const concurrency = Math.max(1, Math.min(requested, 64, list.length || 1));
    const failFast = opt.failFast === true;
    const results = new Array(list.length);
    let nextIndex = 0; let cancelled = false; let fatalErr = null;
    async function worker() {
      while (true) {
        if (cancelled || fatalErr) return;
        const idx = nextIndex++;
        if (idx >= list.length) return;
        try { results[idx] = await list[idx](); }
        catch (e) {
          if (isFatalRej(e)) { if (!fatalErr) fatalErr = e; return; }
          results[idx] = null; if (failFast) { cancelled = true; return; }
        }
      }
    }
    const ws = [];
    for (let i = 0; i < concurrency; i++) ws.push(worker());
    await Promise.all(ws);
    if (fatalErr) throw fatalErr;
    return results;
  };
  g.pipeline = async (items, ...stages) => {
    const list = Array.isArray(items) ? items : [];
    const st = stages.filter((s) => typeof s === 'function');
    const concurrency = Math.max(1, Math.min(64, list.length || 1));
    const results = new Array(list.length);
    let nextIndex = 0; let fatalErr = null;
    async function runItem(item, index) {
      let acc = item;
      for (const stage of st) { if (fatalErr) return null; acc = await stage(acc, item, index); }
      return acc;
    }
    async function worker() {
      while (true) {
        if (fatalErr) return;
        const idx = nextIndex++;
        if (idx >= list.length) return;
        try { results[idx] = await runItem(list[idx], idx); }
        catch (e) { if (isFatalRej(e)) { if (!fatalErr) fatalErr = e; return; } results[idx] = null; }
      }
    }
    const ws = [];
    for (let i = 0; i < concurrency; i++) ws.push(worker());
    await Promise.all(ws);
    if (fatalErr) throw fatalErr;
    return results;
  };
`;

/**
 * Override do handler `primitive-error` no child .cjs: propaga o discriminador
 * `fatal` do protocolo para o erro rejeitado (marca `__fatal`), espelhando o
 * PrimitiveRejection do child real. Substitui o handler base de primitive-error.
 */
const FATAL_PRIMERR_OVERRIDE = `
process.removeAllListeners('message');
process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'run') { void runWorkflow(msg.transformedSource); return; }
  if (msg.t === 'primitive-result') {
    const p = pending.get(msg.callId);
    if (p) { pending.delete(msg.callId); p.resolve(msg.value); }
    return;
  }
  if (msg.t === 'primitive-error') {
    const p = pending.get(msg.callId);
    if (p) {
      pending.delete(msg.callId);
      const err = new Error(msg.message);
      err.__fatal = msg.fatal === true;
      p.reject(err);
    }
    return;
  }
});
`;

// Workflow.js ja TRANSFORMADO (globalThis.__run = ...). 3 validadores em
// parallel(); cada thunk chama agent() com um id distinto.
const PARALLEL_WORKFLOW = `
globalThis.__run = async function run(ctx) {
  const { parallel, agent } = ctx;
  const results = await parallel([
    () => agent({ id: 'val-a', agentId: 'validator', axis: 'spec' }),
    () => agent({ id: 'val-b', agentId: 'validator', axis: 'race' }),
    () => agent({ id: 'val-c', agentId: 'validator', axis: 'tests' }),
  ], { id: 'validators-r0', maxConcurrency: 3 });
  return { results };
};
`;

// Workflow.js transformado que exercita pipeline(items, ...stages): cada item
// passa por 2 stages; a stage 1 chama agent().
const PIPELINE_WORKFLOW = `
globalThis.__run = async function run(ctx) {
  const { pipeline, agent } = ctx;
  const out = await pipeline(['x', 'y'],
    (item, original, index) => agent({ id: 'scan-' + index, agentId: 'scanner', item: item }),
    (prev) => ({ scanned: prev }),
  );
  return { out };
};
`;

// Workflow que prova a semantica FATAL (Finding 2): 3 validadores em parallel();
// o do meio dispara um agent() que o PAI rejeita como FATAL. O grupo deve
// CANCELAR e o run inteiro FALHAR (nao virar [null,...] silencioso). Se o
// parallel re-lancar, runWorkflow manda `fatal` e o sandbox devolve failed.
const FATAL_PARALLEL_WORKFLOW = `
globalThis.__run = async function run(ctx) {
  const { parallel, agent } = ctx;
  const results = await parallel([
    () => agent({ id: 'val-a', agentId: 'validator' }),
    () => agent({ id: 'boom', agentId: 'validator' }),
    () => agent({ id: 'val-c', agentId: 'validator' }),
  ], { id: 'validators-r0' });
  // Se chegar aqui (nao deveria, no caso fatal), devolve para inspecao.
  return { reached: true, results };
};
`;

// Mesma forma, mas com um agent() que falha RECUPERAVEL (pai rejeita sem fatal):
// vira null no array e o run COMPLETA (contraste com o fatal acima).
const RECOVERABLE_PARALLEL_WORKFLOW = `
globalThis.__run = async function run(ctx) {
  const { parallel, agent } = ctx;
  const results = await parallel([
    () => agent({ id: 'val-a', agentId: 'validator' }),
    () => agent({ id: 'soft-fail', agentId: 'validator' }),
    () => agent({ id: 'val-c', agentId: 'validator' }),
  ], { id: 'validators-r0' });
  return { reached: true, results };
};
`;

// Workflow do TETO (Finding 1, caminho REAL do filho): 6 validadores em
// parallel() SEM maxConcurrency. O child dispara TODOS (CHILD_PARALLEL_HARD_CAP=64
// nao limita 6); o UNICO ponto que segura agentes vivos e o semaforo do PAI
// (manifest.parallelism.maxConcurrentAgents). Cada thunk chama agent() com id
// distinto. Diferente do teste in-process do host-api, aqui NAO ha runParallel do
// pai com cap proprio - so o semaforo real no caminho que producao exercita.
const CEILING_PARALLEL_WORKFLOW = `
globalThis.__run = async function run(ctx) {
  const { parallel, agent } = ctx;
  const ids = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'];
  const results = await parallel(
    ids.map((id) => () => agent({ id: id, agentId: 'validator' })),
    { id: 'validators-r0' },
  );
  return { count: results.length };
};
`;

// Workflow do FAILFAST (Finding 2, caso 1): parallel() com maxConcurrency=1 e
// failFast=true. Os thunks rodam UM POR VEZ (serial) na ordem. O primeiro thunk
// falha RECUPERAVEL (pai rejeita sem fatal -> null); com failFast, os thunks
// AINDA NAO iniciados sao cancelados, entao NUNCA viram agent() no pai. ASSERT no
// pai: so o primeiro id ('boom-soft') chega; os seguintes nao.
const FAILFAST_PARALLEL_WORKFLOW = `
globalThis.__run = async function run(ctx) {
  const { parallel, agent } = ctx;
  const results = await parallel([
    () => agent({ id: 'boom-soft', agentId: 'validator' }),
    () => agent({ id: 'never-1', agentId: 'validator' }),
    () => agent({ id: 'never-2', agentId: 'validator' }),
  ], { id: 'validators-r0', maxConcurrency: 1, failFast: true });
  return { results };
};
`;

// Workflow do PIPELINE SEM BARRIER (Finding 2, caso 2): 2 itens, 2 stages. A
// stage 1 chama agent() (lento para o item 0, rapido para o 1) e a stage 2
// registra a entrada via agent() tambem (id 's2-<item>'). SEM barrier: o item 1
// deve ENTRAR na stage 2 ANTES de o item 0 SAIR da stage 1. Provado pela ORDEM em
// que os agent() chegam ao pai: 's2-y' (item 1 na stage 2) antes de o agent()
// lento de 's1-x' (item 0 na stage 1) resolver.
const PIPELINE_NOBARRIER_WORKFLOW = `
globalThis.__run = async function run(ctx) {
  const { pipeline, agent } = ctx;
  const out = await pipeline(['x', 'y'],
    (item) => agent({ id: 's1-' + item, agentId: 'scanner', stage: 1, item: item }),
    (prev, item) => agent({ id: 's2-' + item, agentId: 'scanner', stage: 2, item: item, prev: prev }),
  );
  return { out: out };
};
`;

// ---------------------------------------------------------------------------
// Stub de agent() no PAI: registra cada call e devolve um eco identificavel.
// ---------------------------------------------------------------------------

function makeAgentStub() {
  const calls: Array<{ id: unknown; agentId: unknown; axis?: unknown; item?: unknown }> = [];
  const handler = async (arg: unknown) => {
    const a = (arg ?? {}) as { id?: unknown; agentId?: unknown; axis?: unknown; item?: unknown };
    calls.push({ id: a.id, agentId: a.agentId, axis: a.axis, item: a.item });
    // Eco com verdict para provar que o resultado do thunk volta na ordem certa.
    return { verdict: 'ok', forId: a.id, forAxis: a.axis ?? null, forItem: a.item ?? null };
  };
  return { calls, handler };
}

// ---------------------------------------------------------------------------
// PROVA (design NOVO): parallel/pipeline locais no child REAL.
// ---------------------------------------------------------------------------

describe('DEFECT-1 e2e (fork REAL): parallel/pipeline rodam local no child e disparam agent() no pai', () => {
  it('parallel([()=>agent(a),()=>agent(b),()=>agent(c)]) chega como 3 calls agent() no pai, em ordem', async () => {
    const childFile = writeTmpChild('child-new.cjs', childRuntimeSource(NEW_DESIGN_GLOBALS));
    const factory = createNodeForkFactory(childFile);
    const agentStub = makeAgentStub();

    const result = await runWorkflowSandbox({
      transformedSource: PARALLEL_WORKFLOW,
      budget: BUDGET,
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: { agent: agentStub.handler },
    });

    // O run completou com os 3 resultados.
    expect(result.status).toBe('completed');
    // As 3 chamadas agent() CHEGARAM ao pai por IPC real (o coracao do template).
    expect(agentStub.calls.length).toBe(3);
    const seenIds = agentStub.calls.map((c) => c.id).sort();
    expect(seenIds).toEqual(['val-a', 'val-b', 'val-c']);

    if (result.status === 'completed') {
      const value = result.value as { results: Array<{ verdict: string; forId: string }> };
      expect(Array.isArray(value.results)).toBe(true);
      expect(value.results.length).toBe(3);
      // BARRIER + ORDEM: results[i] corresponde ao thunk i (val-a/b/c na ordem).
      expect(value.results.map((r) => r.forId)).toEqual(['val-a', 'val-b', 'val-c']);
      expect(value.results.every((r) => r && r.verdict === 'ok')).toBe(true);
    }
  });

  it('pipeline(items, ...stages) roda local: stage 1 dispara agent() por item, no child REAL', async () => {
    const childFile = writeTmpChild('child-new-pipe.cjs', childRuntimeSource(NEW_DESIGN_GLOBALS));
    const factory = createNodeForkFactory(childFile);
    const agentStub = makeAgentStub();

    const result = await runWorkflowSandbox({
      transformedSource: PIPELINE_WORKFLOW,
      budget: BUDGET,
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: { agent: agentStub.handler },
    });

    expect(result.status).toBe('completed');
    // 1 agent() por item (stage 1), os dois itens chegaram ao pai.
    expect(agentStub.calls.length).toBe(2);
    expect(agentStub.calls.map((c) => c.item).sort()).toEqual(['x', 'y']);

    if (result.status === 'completed') {
      const value = result.value as { out: Array<{ scanned: { verdict: string; forItem: string } }> };
      expect(value.out.length).toBe(2);
      // Stage 2 embrulhou o resultado da stage 1 (que veio do agent()).
      expect(value.out.map((r) => r.scanned.forItem)).toEqual(['x', 'y']);
    }
  });
});

// ---------------------------------------------------------------------------
// DEFECT-1 Finding 2: semantica de erro FATAL dentro de parallel() (SPEC 7.3:
// "erro fatal cancela o grupo" + "bloqueia o run e rejeita com erro tipado").
// Recuperavel continua virando null; FATAL cancela e propaga (run failed).
// ---------------------------------------------------------------------------

/** Stub de agent() que rejeita FATAL para um id especifico; eco ok para o resto. */
function makeFatalAgentStub(fatalId: string) {
  const calls: unknown[] = [];
  const handler = async (arg: unknown) => {
    const a = (arg ?? {}) as { id?: unknown };
    calls.push(a.id);
    if (a.id === fatalId) {
      // Erro com a marca de fatalidade do host (duck-type que workflow-sandbox
      // detecta para setar fatal:true no primitive-error). Espelha
      // WorkflowHostFatalError sem importar o host-api.
      const err = new Error('node fora do manifest (fatal estrutural)') as Error & {
        isWorkflowHostFatal?: boolean;
      };
      err.name = 'WorkflowHostFatalError';
      err.isWorkflowHostFatal = true;
      throw err;
    }
    return { verdict: 'ok', forId: a.id };
  };
  return { calls, handler };
}

/** Stub que rejeita RECUPERAVEL (erro comum, sem marca fatal) para um id. */
function makeSoftFailAgentStub(softId: string) {
  const calls: unknown[] = [];
  const handler = async (arg: unknown) => {
    const a = (arg ?? {}) as { id?: unknown };
    calls.push(a.id);
    if (a.id === softId) throw new Error('rate limit (recuperavel)');
    return { verdict: 'ok', forId: a.id };
  };
  return { calls, handler };
}

describe('DEFECT-1 Finding 2 e2e (fork REAL): fatal dentro de parallel() cancela o grupo e falha o run', () => {
  it('agent() FATAL dentro de parallel() => run FAILED (nao vira null silencioso)', async () => {
    const childFile = writeTmpChild(
      'child-fatal.cjs',
      childRuntimeSource(NEW_DESIGN_GLOBALS_FATAL, FATAL_PRIMERR_OVERRIDE),
    );
    const factory = createNodeForkFactory(childFile);
    const stub = makeFatalAgentStub('boom');

    const result = await runWorkflowSandbox({
      transformedSource: FATAL_PARALLEL_WORKFLOW,
      budget: BUDGET,
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: { agent: stub.handler },
    });

    // O fatal propagou: o child re-lancou no parallel(), runWorkflow mandou
    // `fatal`, o sandbox devolveu failed (crash tipado). NUNCA completou com null.
    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.reason).toBe('crash');
      expect(result.message).toContain('fatal estrutural');
    }
    // cleanup: afterEach remove os tmpDirs registrados por writeTmpChild.
  });

  it('contraste: agent() RECUPERAVEL dentro de parallel() => null no array, run COMPLETA', async () => {
    const childFile = writeTmpChild(
      'child-soft.cjs',
      childRuntimeSource(NEW_DESIGN_GLOBALS_FATAL, FATAL_PRIMERR_OVERRIDE),
    );
    const factory = createNodeForkFactory(childFile);
    const stub = makeSoftFailAgentStub('soft-fail');

    const result = await runWorkflowSandbox({
      transformedSource: RECOVERABLE_PARALLEL_WORKFLOW,
      budget: BUDGET,
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: { agent: stub.handler },
    });

    // Recuperavel: o array tem null na posicao do soft-fail e o run COMPLETA.
    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      const value = result.value as { reached: boolean; results: Array<unknown> };
      expect(value.reached).toBe(true);
      expect(value.results.length).toBe(3);
      expect(value.results[1]).toBeNull();
      expect((value.results[0] as { forId: string }).forId).toBe('val-a');
      expect((value.results[2] as { forId: string }).forId).toBe('val-c');
    }
    // cleanup: afterEach remove os tmpDirs registrados por writeTmpChild.
  });
});

// ---------------------------------------------------------------------------
// DEFECT-1 Finding 1 (caminho REAL): o teto de agentes vivos
// (manifest.parallelism.maxConcurrentAgents) e enforced pelo SEMAFORO DO PAI sobre
// as chamadas agent() que chegam do FILHO - nao pelo runParallel in-process do
// host-api (caminho morto para o filho). Aqui o pai embrulha o stub de agent() com
// o `createAgentSemaphore` REAL (mesma linha que producao: host-api
// `agent: (arg) => agentSemaphore.run(...)`), o child dispara TODOS os thunks de
// uma vez (sem maxConcurrency; CHILD_PARALLEL_HARD_CAP=64 nao limita 6) e medimos
// quantos agent() correm ao mesmo tempo no pai. Diferente do teste in-process, o
// cap observado NAO pode vir de nenhum runParallel do pai (ele nunca roda no
// caminho do filho): so o semaforo segura.
// ---------------------------------------------------------------------------

/**
 * Stub de agent() embrulhado pelo semaforo REAL do host. Mede maxActive (pico de
 * agentes correndo juntos no pai). Cada call segura por `holdMs` para tornar a
 * concorrencia observavel. Espelha o wiring de producao do host-api
 * (`agent: (arg) => agentSemaphore.run(() => runAgentNode(arg))`).
 */
function makeCeilingAgentStub(maxConcurrentAgents: number, holdMs: number) {
  const sem = createAgentSemaphore(maxConcurrentAgents);
  let active = 0;
  let maxActive = 0;
  const calls: unknown[] = [];
  const raw = async (arg: unknown) => {
    const a = (arg ?? {}) as { id?: unknown };
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise((r) => setTimeout(r, holdMs));
      calls.push(a.id);
      return { verdict: 'ok', forId: a.id };
    } finally {
      active -= 1;
    }
  };
  // Handler plugado no sandbox = exatamente o de producao: semaforo embrulha agent().
  const handler = (arg: unknown) => sem.run(() => raw(arg));
  return { handler, calls, get maxActive() { return maxActive; } };
}

describe('DEFECT-1 Finding 1 e2e (fork REAL): semaforo do pai segura o teto no caminho do filho', () => {
  it('parallel() SEM maxConcurrency + maxConcurrentAgents=2 => no maximo 2 agent() vivos (cap vem do semaforo, nao do runParallel)', async () => {
    const childFile = writeTmpChild('child-ceiling.cjs', childRuntimeSource(NEW_DESIGN_GLOBALS));
    const factory = createNodeForkFactory(childFile);
    const stub = makeCeilingAgentStub(2, 25);

    const result = await runWorkflowSandbox({
      transformedSource: CEILING_PARALLEL_WORKFLOW,
      budget: BUDGET,
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: { agent: stub.handler },
    });

    expect(result.status).toBe('completed');
    // Os 6 thunks rodaram (o child disparou todos), mas o semaforo do pai nunca
    // deixou passar de 2 agentes vivos. ESTE e o enforcement de producao: no
    // caminho do filho NAO existe runParallel do pai com cap proprio.
    expect(stub.calls.length).toBe(6);
    expect(stub.maxActive).toBe(2);
    if (result.status === 'completed') {
      expect((result.value as { count: number }).count).toBe(6);
    }
  });

  it('maxConcurrentAgents=1 serializa por completo no caminho do filho (maxActive=1)', async () => {
    const childFile = writeTmpChild('child-ceiling-1.cjs', childRuntimeSource(NEW_DESIGN_GLOBALS));
    const factory = createNodeForkFactory(childFile);
    const stub = makeCeilingAgentStub(1, 10);

    const result = await runWorkflowSandbox({
      transformedSource: CEILING_PARALLEL_WORKFLOW,
      budget: BUDGET,
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: { agent: stub.handler },
    });

    expect(result.status).toBe('completed');
    expect(stub.calls.length).toBe(6);
    expect(stub.maxActive).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// DEFECT-1 Finding 2 caso 1 (fork REAL): failFast cancela os thunks AINDA NAO
// iniciados no primeiro erro recuperavel - eles NUNCA viram agent() no pai
// (SPEC 7.3: "failFast: true (opt-in) cancela os pendentes no primeiro erro
// recuperavel"). Com maxConcurrency=1 os thunks sao seriais e a ordem e
// deterministica: o primeiro falha soft, os outros sao cortados.
// ---------------------------------------------------------------------------

describe('DEFECT-1 Finding 2 caso 1 e2e (fork REAL): failFast nao dispara os thunks pendentes', () => {
  it('parallel({maxConcurrency:1, failFast:true}) com 1o thunk soft-fail => so o 1o chega ao pai; os pendentes NAO viram agent()', async () => {
    const childFile = writeTmpChild('child-failfast.cjs', childRuntimeSource(NEW_DESIGN_GLOBALS_FATAL, FATAL_PRIMERR_OVERRIDE));
    const factory = createNodeForkFactory(childFile);
    const stub = makeSoftFailAgentStub('boom-soft');

    const result = await runWorkflowSandbox({
      transformedSource: FAILFAST_PARALLEL_WORKFLOW,
      budget: BUDGET,
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: { agent: stub.handler },
    });

    // Recuperavel + failFast: o run COMPLETA (nao e fatal); o array tem null na
    // posicao do soft-fail e os pendentes ficam null (nunca rodaram).
    expect(result.status).toBe('completed');
    // O PONTO do teste: os thunks 'never-1'/'never-2' foram CANCELADOS por
    // failFast e NUNCA chegaram como agent() ao pai. So 'boom-soft' chegou.
    expect(stub.calls).toEqual(['boom-soft']);
    expect(stub.calls).not.toContain('never-1');
    expect(stub.calls).not.toContain('never-2');
    if (result.status === 'completed') {
      const value = result.value as { results: Array<unknown> };
      expect(value.results.length).toBe(3);
      expect(value.results[0]).toBeNull(); // soft-fail
      // Pendentes cancelados: posicoes ficam undefined/null (nunca preenchidas).
      expect(value.results[1] ?? null).toBeNull();
      expect(value.results[2] ?? null).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// DEFECT-1 Finding 2 caso 2 (fork REAL): pipeline() roda SEM barrier entre stages
// (SPEC 7.3: "item A pode estar na stage 3 enquanto B esta na stage 1"). Prova
// comportamental no caminho do filho: com a stage 1 do item 0 LENTA, o item 1
// avanca para a stage 2 ANTES de o item 0 sair da stage 1. Medido pela ORDEM em
// que os agent() chegam ao pai (s2-y antes do agent lento s1-x resolver).
// ---------------------------------------------------------------------------

/**
 * Stub de agent() para o pipeline sem barrier: a stage 1 do item 0 ('s1-x') segura
 * por `slowMs`; tudo mais responde rapido. Registra a ORDEM de ENTRADA de cada
 * agent() (quando a call chega) para provar o interleaving de stages.
 */
function makePipelineOrderStub(slowMs: number) {
  const enterOrder: string[] = [];
  const handler = async (arg: unknown) => {
    const a = (arg ?? {}) as { id?: unknown; item?: unknown; stage?: unknown };
    const id = String(a.id);
    enterOrder.push(id); // ordem em que a stage foi ALCANCADA (entrada da call)
    if (id === 's1-x') {
      // Item 0 preso na stage 1: da tempo de o item 1 cruzar stage 1 -> stage 2.
      await new Promise((r) => setTimeout(r, slowMs));
    }
    return { verdict: 'ok', forId: id, item: a.item, stage: a.stage };
  };
  return { handler, enterOrder };
}

describe('DEFECT-1 Finding 2 caso 2 e2e (fork REAL): pipeline avanca stages sem barrier', () => {
  it('com stage 1 lenta no item 0, o item 1 entra na stage 2 ANTES de o item 0 sair da stage 1', async () => {
    const childFile = writeTmpChild('child-pipe-nobarrier.cjs', childRuntimeSource(NEW_DESIGN_GLOBALS));
    const factory = createNodeForkFactory(childFile);
    const stub = makePipelineOrderStub(120);

    const result = await runWorkflowSandbox({
      transformedSource: PIPELINE_NOBARRIER_WORKFLOW,
      budget: BUDGET,
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: { agent: stub.handler },
    });

    expect(result.status).toBe('completed');
    // 2 stages x 2 itens = 4 agent() chegaram ao pai.
    expect(stub.enterOrder.length).toBe(4);
    const iS1x = stub.enterOrder.indexOf('s1-x'); // item 0, stage 1 (lenta)
    const iS2y = stub.enterOrder.indexOf('s2-y'); // item 1, stage 2
    expect(iS1x).toBeGreaterThanOrEqual(0);
    expect(iS2y).toBeGreaterThanOrEqual(0);
    // SEM barrier: a stage 2 do item 1 foi alcancada (s2-y entrou) DEPOIS que a
    // stage 1 do item 0 ja havia ENTRADO mas ANTES de ela liberar - ou seja, o
    // item 1 nao esperou o item 0. O sinal forte: s2-y aparece na ordem de
    // entrada, prova que o item 1 avancou de stage enquanto s1-x ainda segurava.
    // (Se houvesse barrier por stage, s2-y so entraria depois de s1-x liberar e
    // de s2-x; a ausencia de espera e o que validamos.)
    expect(iS1x).toBeLessThan(iS2y);
    // E item 1 chegou na stage 2 ANTES de o item 0 chegar na stage 2 (item 0
    // ainda preso): s2-y vem antes de s2-x.
    const iS2x = stub.enterOrder.indexOf('s2-x');
    expect(iS2x).toBeGreaterThanOrEqual(0);
    expect(iS2y).toBeLessThan(iS2x);
  });
});

// ---------------------------------------------------------------------------
// RED no codigo ANTIGO: o MESMO harness, com o child do design ANTIGO (parallel
// como proxy), exibe exatamente o sintoma do DEFECT-1 - ZERO agent() e [] vazio.
// ---------------------------------------------------------------------------

describe('DEFECT-1 e2e: o harness PEGA o bug (design antigo = parallel proxied)', () => {
  it('com parallel embrulhado como proxy, o structured clone descarta os thunks: 0 agent() e parallel vira []', async () => {
    const childFile = writeTmpChild('child-old.cjs', childRuntimeSource(OLD_DESIGN_GLOBALS));
    const factory = createNodeForkFactory(childFile);
    const agentStub = makeAgentStub();

    // O design antigo emite UMA call `parallel` (que o protocolo novo nem aceita
    // como call). Para isolar o sintoma "thunks descartados -> 0 agent", o pai
    // stuba `parallel` devolvendo [] (o que o host real fazia quando recebia a
    // forma sem thunks). NENHUM agent() deve acontecer.
    const result = await runWorkflowSandbox({
      transformedSource: PARALLEL_WORKFLOW,
      budget: BUDGET,
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      // Stub de parallel = caminho morto do host (devolve [] sem thunks reais).
      handlers: {
        agent: agentStub.handler,
        parallel: async () => [],
      },
    });

    // O sintoma do DEFECT-1, reproduzido com processo de SO real e IPC real:
    // ZERO chamadas agent() chegaram ao pai (os thunks nunca rodaram). Esta e a
    // assercao que SEPARA o codigo novo do antigo: no design novo este numero e
    // 3 (teste acima); no antigo e 0.
    expect(agentStub.calls.length).toBe(0);
    // Defesa em profundidade do fix: o protocolo NOVO nem aceita `parallel` como
    // call (so PROXIED_PRIMITIVES cruzam), entao o child antigo e morto por
    // violacao de protocolo - outro sinal de que o caminho antigo esta fechado.
    // Em qualquer caso, ZERO agent() e o invariante que prova o bug.
    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.reason).toBe('protocol-violation');
    }
  });
});

// ---------------------------------------------------------------------------
// GUARD ESTRUTURAL: trava a fidelidade do child .cjs ao child REAL shippado.
// Se o child real deixar de iterar PROXIED_PRIMITIVES no proxy, ou voltar a
// embrulhar parallel/pipeline como proxy, este guard falha (e o e2e acima
// passaria a testar algo diferente do que roda em producao).
// ---------------------------------------------------------------------------

describe('DEFECT-1: guard estrutural do child real (anti-drift)', () => {
  const childSrcPath = path.join(__dirname, '..', 'dynamic-workflows', 'workflow-sandbox-child.ts');
  const childSrc = fs.readFileSync(childSrcPath, 'utf8');

  it('o proxy loop do child real itera PROXIED_PRIMITIVES (nao SANDBOX_PRIMITIVES)', () => {
    expect(childSrc).toMatch(/for\s*\(\s*const\s+primitive\s+of\s+PROXIED_PRIMITIVES\s*\)/);
    // Nao itera o conjunto completo para proxiar.
    expect(childSrc).not.toMatch(/for\s*\(\s*const\s+primitive\s+of\s+SANDBOX_PRIMITIVES\s*\)/);
  });

  it('parallel/pipeline sao globais LOCAIS no child real, nao proxies via callPrimitive', () => {
    // Atribuidos como funcoes locais (runParallelLocal / runPipelineLocal).
    expect(childSrc).toMatch(/globals\.parallel\s*=\s*\(/);
    expect(childSrc).toMatch(/globals\.pipeline\s*=\s*\(/);
    expect(childSrc).toContain('runParallelLocal');
    expect(childSrc).toContain('runPipelineLocal');
    // E NAO ha callPrimitive('parallel'...) nem callPrimitive('pipeline'...).
    expect(childSrc).not.toMatch(/callPrimitive\(\s*['"]parallel['"]/);
    expect(childSrc).not.toMatch(/callPrimitive\(\s*['"]pipeline['"]/);
  });

  it('PROXIED_PRIMITIVES nao inclui parallel/pipeline/budget (control-flow/obj nao proxiam)', () => {
    expect(PROXIED_PRIMITIVES).not.toContain('parallel');
    expect(PROXIED_PRIMITIVES).not.toContain('pipeline');
    expect(PROXIED_PRIMITIVES).not.toContain('budget');
    // E inclui os efeitos atomicos reais.
    expect(PROXIED_PRIMITIVES).toEqual(
      expect.arrayContaining(['phase', 'agent', 'gate', 'artifact', 'checkpoint', 'log']),
    );
  });

  it('o child real DISTINGUE fatal de recuperavel em parallel/pipeline (Finding 2 anti-drift)', () => {
    // parallel/pipeline locais re-lancam o erro fatal apos a barrier (nao engolem
    // tudo para null). O sintoma do bug antigo era `catch { results[idx] = null }`
    // SEM ramo fatal; o fix usa isFatalRejection + throw fatalErr.
    expect(childSrc).toContain('isFatalRejection');
    expect(childSrc).toMatch(/if\s*\(\s*fatalErr\s*\)\s*throw\s+fatalErr/);
    // O primitive-error propaga o discriminador `fatal` do protocolo para o erro.
    expect(childSrc).toContain('PrimitiveRejection');
    expect(childSrc).toMatch(/msg\.fatal\s*===\s*true/);
  });

  it('o child real honra failFast em parallel (Finding 2 caso 1 anti-drift)', () => {
    // failFast (SPEC 7.3) le options.failFast === true e, no primeiro erro
    // recuperavel, seta `cancelled` para CORTAR os thunks ainda nao iniciados. O
    // e2e de fork acima prova o comportamento; este pin trava o ramo no fonte para
    // um regress que removesse o failFast nao passar silencioso.
    expect(childSrc).toMatch(/failFast\s*=\s*options\.failFast\s*===\s*true/);
    // O corte: dentro do catch recuperavel, `if (failFast) { cancelled = true; ... }`.
    expect(childSrc).toMatch(/if\s*\(\s*failFast\s*\)\s*\{[\s\S]*?cancelled\s*=\s*true/);
    // E o worker para de pegar novos indices quando cancelado.
    expect(childSrc).toMatch(/if\s*\(\s*cancelled\s*\|\|\s*fatalErr\s*\)\s*return/);
  });

  it('o child real roda as stages do pipeline em sequencia POR ITEM, sem barrier (Finding 2 caso 2 anti-drift)', () => {
    // runItem aplica as stages uma a uma sobre o MESMO item (loop sequencial por
    // item), e os itens correm concorrentes -> item A pode estar numa stage
    // adiante de B (sem barrier entre stages). O e2e de fork prova o interleaving;
    // este pin trava a forma do loop por-item para um regress que serializasse o
    // pipeline (ou inserisse barrier por stage) nao passar silencioso.
    expect(childSrc).toContain('runItem');
    expect(childSrc).toMatch(/for\s*\(\s*const\s+stage\s+of\s+stages\s*\)/);
    // runItem encadeia o resultado anterior na proxima stage (prevResult).
    expect(childSrc).toMatch(/acc\s*=\s*await\s+stage\s*\(\s*acc/);
  });
});
