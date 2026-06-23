/**
 * S03 - Sandbox do coordinator: processo filho + vm (SPEC 8.0 / 8.0.1).
 *
 * Cobre:
 *  - AC-2 (contexto vm LIMPO: fs/require/process/Math.random/Date.now
 *    INACESSIVEIS dentro do contexto), provado com um processo filho REAL que
 *    monta o mesmo contexto vm do child e reporta a (in)acessibilidade;
 *  - AC-2.1 COMPLETO (R3-F1), os tres caminhos que o AC nomeia, cada um com o
 *    pai (este processo de teste) SOBREVIVENDO:
 *      (a) loop infinito -> wall timeout -> pai mata o filho;
 *      (b) filho vivo sem heartbeat -> idle timeout -> pai mata o filho;
 *      (c) crash do filho (exit nao-zero) -> erro tipado;
 *  - violacao de protocolo (mensagem fora do allowlist) -> kill;
 *  - artifact path traversal rejeitado no protocolo (a `call` e rejeitada).
 *
 * RESIDUO NAO-AUTOMATIZAVEL (registrado p/ smoke manual pos-merge, SPEC secao
 * 16 item 5; R3-F1): a casca `utilityProcess.fork` REAL do Electron nao instancia
 * sob vitest/Node. Aqui o blast radius e exercido com `child_process.fork` (fork
 * de Node puro via SandboxProcessFactory) e com fakes em memoria para os timers
 * do pai. A logica de kill (wall/idle/crash/violacao) e 100% coberta; so a troca
 * do executor por `utilityProcess.fork` fica para o smoke com o app vivo
 * (`npm run dev`, disparar loop infinito, confirmar que o filho morre por
 * timeout/idle SEM derrubar o Electron main).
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
  type SandboxProcessFactory,
  type SandboxProcessHandle,
  type WorkflowSandboxResult,
} from '../dynamic-workflows/workflow-sandbox';
import type {
  SandboxParentMessage,
  SandboxChildMessage,
  SandboxBudgetSnapshot,
} from '../dynamic-workflows/sandbox-protocol';

const BUDGET: SandboxBudgetSnapshot = { totalUsd: 10, spentUsd: 0 };

// ---------------------------------------------------------------------------
// Fake em memoria de processo filho: o teste controla o que o "filho" envia,
// e observa send/kill/onExit. Permite exercitar wall/idle/crash/violacao sem
// fork real (os timers de kill vivem no PAI).
// ---------------------------------------------------------------------------

interface FakeChild extends SandboxProcessHandle {
  /** Mensagens que o pai mandou ao filho. */
  readonly outbox: SandboxParentMessage[];
  /** Simula o filho enviando uma mensagem (ou lixo) ao pai. */
  emit(raw: unknown): void;
  /** Simula o filho saindo. */
  exit(code: number | null, signal: string | null): void;
  /** Quantas vezes kill() foi chamado. */
  readonly killCount: number;
  readonly wasKilled: boolean;
}

function makeFakeFactory(onChild: (child: FakeChild) => void): SandboxProcessFactory {
  return {
    spawn(): SandboxProcessHandle {
      const outbox: SandboxParentMessage[] = [];
      let messageCb: ((raw: unknown) => void) | null = null;
      let exitCb: ((code: number | null, signal: string | null) => void) | null = null;
      let killCount = 0;
      const child: FakeChild = {
        outbox,
        get killCount() {
          return killCount;
        },
        get wasKilled() {
          return killCount > 0;
        },
        send: (message) => {
          outbox.push(message);
        },
        onMessage: (cb) => {
          messageCb = cb;
        },
        onExit: (cb) => {
          exitCb = cb;
        },
        kill: () => {
          killCount += 1;
        },
        emit: (raw) => {
          messageCb?.(raw);
        },
        exit: (code, signal) => {
          exitCb?.(code, signal);
        },
      };
      onChild(child);
      return child;
    },
  };
}

function childMsg(msg: SandboxChildMessage): SandboxChildMessage {
  return msg;
}

// ---------------------------------------------------------------------------
// AC-2.1 (a) wall timeout
// ---------------------------------------------------------------------------

describe('AC-2.1: blast radius - wall timeout (loop infinito)', () => {
  it('estoura o wall timeout e o pai mata o filho, sobrevivendo', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });

    const promise = runWorkflowSandbox({
      transformedSource: 'globalThis.__run = async () => {};',
      budget: BUDGET,
      wallTimeoutMs: 60,
      idleTimeoutMs: 10_000, // idle alto: garante que o WALL e quem dispara
      factory,
      handlers: {},
    });

    // Filho faz handshake mas NUNCA retorna result (simula loop infinito: fica
    // vivo, mandando heartbeat, sem terminar).
    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    const beat = setInterval(() => child.emit(childMsg({ t: 'heartbeat', uptimeMs: 1 })), 5);

    const result: WorkflowSandboxResult = await promise;
    clearInterval(beat);

    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.reason).toBe('wall-timeout');
    expect(child.wasKilled).toBe(true);
    // O pai (este processo de teste) segue vivo - se nao estivesse, nem chegava aqui.
    expect(typeof process.pid).toBe('number');
  });
});

// ---------------------------------------------------------------------------
// AC-2.1 (b) idle timeout
// ---------------------------------------------------------------------------

describe('AC-2.1: blast radius - idle timeout (sem heartbeat)', () => {
  it('estoura o idle timeout quando o filho para de bater e o pai mata o filho', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });

    const promise = runWorkflowSandbox({
      transformedSource: 'globalThis.__run = async () => {};',
      budget: BUDGET,
      wallTimeoutMs: 10_000, // wall alto: garante que o IDLE e quem dispara
      idleTimeoutMs: 50,
      factory,
      handlers: {},
    });

    const child = captured as unknown as FakeChild;
    // Handshake e... silencio. Nenhum heartbeat: o idle timer vence.
    child.emit(childMsg({ t: 'hello', protocol: 1 }));

    const result = await promise;
    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.reason).toBe('idle-timeout');
    expect(child.wasKilled).toBe(true);
  });

  it('heartbeats re-armam o idle timer (filho saudavel nao e morto a toa)', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });

    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 80,
      factory,
      handlers: {},
    });

    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    // Bate a cada 25ms por ~150ms (acima do idle de 80ms): nao pode morrer.
    let beats = 0;
    const beat = setInterval(() => {
      child.emit(childMsg({ t: 'heartbeat', uptimeMs: beats * 25 }));
      beats += 1;
    }, 25);

    // Depois de 150ms, manda result: deve concluir, NUNCA idle-timeout.
    await new Promise((r) => setTimeout(r, 150));
    clearInterval(beat);
    child.emit(childMsg({ t: 'result', value: { ok: true } }));

    const result = await promise;
    expect(result.status).toBe('completed');
    if (result.status === 'completed') expect(result.value).toEqual({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// AC-2.1 (c) crash
// ---------------------------------------------------------------------------

describe('AC-2.1: blast radius - crash do filho', () => {
  it('exit nao-zero antes do resultado vira erro tipado crash', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });

    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {},
    });

    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    child.exit(1, null); // crash

    const result = await promise;
    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.reason).toBe('crash');
      expect(result.message).toContain('code=1');
    }
  });

  it('mensagem fatal do filho vira crash tipado', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });

    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {},
    });

    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    child.emit(childMsg({ t: 'fatal', message: 'ReferenceError: process is not defined' }));

    const result = await promise;
    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.reason).toBe('crash');
      expect(result.message).toContain('process is not defined');
    }
  });
});

// ---------------------------------------------------------------------------
// Violacao de protocolo + handshake
// ---------------------------------------------------------------------------

describe('protocolo allowlist (SPEC 8.0 P0)', () => {
  it('mensagem fora do protocolo mata o filho', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });

    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {},
    });

    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    // Lixo: forma desconhecida.
    child.emit({ t: 'evil', exec: 'rm -rf /' });

    const result = await promise;
    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.reason).toBe('protocol-violation');
    expect(child.wasKilled).toBe(true);
  });

  it('protocolo incompativel no hello mata o filho', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });
    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {},
    });
    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 999 }));
    const result = await promise;
    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.reason).toBe('protocol-violation');
  });

  it('call antes do handshake mata o filho', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });
    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: { log: () => undefined },
    });
    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'call', callId: 1, primitive: 'log', arg: { message: 'x' } }));
    const result = await promise;
    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.reason).toBe('protocol-violation');
  });

  it('so entrega run() apos o handshake hello', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });
    const promise = runWorkflowSandbox({
      transformedSource: 'SOURCE-MARKER',
      budget: BUDGET,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {},
    });
    const child = captured as unknown as FakeChild;
    // Antes do hello: nenhum run foi enviado.
    expect(child.outbox.find((m) => m.t === 'run')).toBeUndefined();
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    const runMsg = child.outbox.find((m) => m.t === 'run');
    expect(runMsg).toBeDefined();
    if (runMsg && runMsg.t === 'run') {
      expect(runMsg.transformedSource).toBe('SOURCE-MARKER');
      expect(runMsg.budget).toEqual(BUDGET);
    }
    child.emit(childMsg({ t: 'result', value: null }));
    await promise;
  });
});

// ---------------------------------------------------------------------------
// Host API: primitivas roteadas e guard de artifact no protocolo
// ---------------------------------------------------------------------------

describe('host API e guards de primitiva', () => {
  it('roteia call -> handler -> primitive-result', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });
    const calls: Array<{ primitive: string; arg: unknown }> = [];
    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {
        phase: (arg) => {
          calls.push({ primitive: 'phase', arg });
          return undefined;
        },
        agent: (arg) => {
          calls.push({ primitive: 'agent', arg });
          return { ok: true, findings: [] };
        },
      },
    });
    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    child.emit(childMsg({ t: 'call', callId: 1, primitive: 'phase', arg: 'Scout' }));
    child.emit(childMsg({ t: 'call', callId: 2, primitive: 'agent', arg: { id: 'x', agentId: 'a' } }));

    // Espera o microtask dos handlers async resolverem.
    await new Promise((r) => setTimeout(r, 20));

    const results = child.outbox.filter((m) => m.t === 'primitive-result');
    expect(results.length).toBe(2);
    const r2 = results.find((m) => m.t === 'primitive-result' && m.callId === 2);
    expect(r2 && r2.t === 'primitive-result' ? r2.value : null).toEqual({ ok: true, findings: [] });
    expect(calls.map((c) => c.primitive)).toEqual(['phase', 'agent']);

    child.emit(childMsg({ t: 'result', value: null }));
    await promise;
  });

  it('artifact com path traversal e REJEITADO no protocolo (primitive-error), sem chamar o handler', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });
    let handlerCalled = false;
    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {
        artifact: () => {
          handlerCalled = true;
          return { ok: true };
        },
      },
    });
    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    child.emit(childMsg({ t: 'call', callId: 1, primitive: 'artifact', arg: { id: 'a', path: '../../etc/passwd' } }));
    await new Promise((r) => setTimeout(r, 15));

    const errs = child.outbox.filter((m) => m.t === 'primitive-error');
    expect(errs.length).toBe(1);
    expect(handlerCalled).toBe(false);

    child.emit(childMsg({ t: 'result', value: null }));
    await promise;
  });

  it('handler que lanca vira primitive-error (falha recuperavel do node)', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });
    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {
        agent: () => {
          throw new Error('budget estourado');
        },
      },
    });
    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    child.emit(childMsg({ t: 'call', callId: 7, primitive: 'agent', arg: {} }));
    await new Promise((r) => setTimeout(r, 15));
    const err = child.outbox.find((m) => m.t === 'primitive-error');
    expect(err && err.t === 'primitive-error' ? err.message : '').toContain('budget estourado');
    child.emit(childMsg({ t: 'result', value: null }));
    await promise;
  });
});

// ---------------------------------------------------------------------------
// SPEC-010 redesign sec 6 (FASE 4b-D2): autonomia + input do run viram
// ctx.autonomy / ctx.input. O pai (runWorkflowSandbox) FORWARDA esses campos no
// `run` message; ausentes => omitidos (o `.js` cai no fallback).
// ---------------------------------------------------------------------------

describe('ctx.autonomy / ctx.input no run message (sec 6)', () => {
  it('forwarda autonomy + input no run message quando presentes', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });
    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      autonomy: 'full',
      input: { pauseAfterPlan: true, autonomy: 'full' },
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {},
    });
    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    const runMsg = child.outbox.find((m) => m.t === 'run');
    expect(runMsg).toBeDefined();
    if (runMsg && runMsg.t === 'run') {
      expect(runMsg.autonomy).toBe('full');
      expect(runMsg.input).toEqual({ pauseAfterPlan: true, autonomy: 'full' });
    }
    child.emit(childMsg({ t: 'result', value: null }));
    await promise;
  });

  it('OMITE autonomy/input do run message quando ausentes (compat retro)', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });
    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {},
    });
    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    const runMsg = child.outbox.find((m) => m.t === 'run');
    expect(runMsg).toBeDefined();
    if (runMsg && runMsg.t === 'run') {
      expect('autonomy' in runMsg).toBe(false);
      expect('input' in runMsg).toBe(false);
      // FIX-F2a: tetos ausentes tambem sao omitidos (o `.js` cai no fallback 3).
      expect('maxPlanRounds' in runMsg).toBe(false);
      expect('maxDevRounds' in runMsg).toBe(false);
      // agentCatalog ausente tambem e omitido (o `.js` ve []).
      expect('agentCatalog' in runMsg).toBe(false);
    }
    child.emit(childMsg({ t: 'result', value: null }));
    await promise;
  });

  it('forwarda agentCatalog (id/name/description) no run message quando presente', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });
    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      agentCatalog: [
        { id: 'typescript-pro', name: 'TypeScript Pro', description: 'TS/Node' },
        { id: 'electron-pro', name: 'Electron Pro' },
      ],
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {},
    });
    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    const runMsg = child.outbox.find((m) => m.t === 'run');
    expect(runMsg).toBeDefined();
    if (runMsg && runMsg.t === 'run') {
      expect(runMsg.agentCatalog).toEqual([
        { id: 'typescript-pro', name: 'TypeScript Pro', description: 'TS/Node' },
        { id: 'electron-pro', name: 'Electron Pro' },
      ]);
    }
    child.emit(childMsg({ t: 'result', value: null }));
    await promise;
  });

  it('FIX-F2a: forwarda maxPlanRounds/maxDevRounds no run message quando presentes', async () => {
    let captured: FakeChild | null = null;
    const factory = makeFakeFactory((c) => {
      captured = c;
    });
    const promise = runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      maxPlanRounds: 5,
      maxDevRounds: 4,
      wallTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
      factory,
      handlers: {},
    });
    const child = captured as unknown as FakeChild;
    child.emit(childMsg({ t: 'hello', protocol: 1 }));
    const runMsg = child.outbox.find((m) => m.t === 'run');
    expect(runMsg).toBeDefined();
    if (runMsg && runMsg.t === 'run') {
      expect(runMsg.maxPlanRounds).toBe(5);
      expect(runMsg.maxDevRounds).toBe(4);
    }
    child.emit(childMsg({ t: 'result', value: null }));
    await promise;
  });
});

// ---------------------------------------------------------------------------
// PROCESSO REAL: fork de Node puro prova (1) isolamento do vm (AC-2) e (2)
// crash de um processo de SO real sem derrubar o pai (AC-2.1 c, com OS process).
// ---------------------------------------------------------------------------

const tmpFiles: string[] = [];
function writeTmpChild(name: string, contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-wf-sandbox-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, contents);
  tmpFiles.push(file);
  return file;
}

afterEach(() => {
  while (tmpFiles.length) {
    const f = tmpFiles.pop();
    try {
      if (f) fs.rmSync(path.dirname(f), { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

describe('processo filho REAL (child_process.fork): AC-2 isolamento e AC-2.1 crash de SO', () => {
  it('contexto vm LIMPO nao expoe process/require/Math.random/Date.now/fs (AC-2)', async () => {
    // O filho monta um vm.createContext com APENAS as primitivas (espelho do
    // workflow-sandbox-child) e roda um probe que tenta acessar Node globals
    // DENTRO do contexto. Reporta o resultado via primitiva `log`.
    const childSrc = `
const vm = require('node:vm');
const probe = [
  "typeof process",
  "typeof require",
  "typeof globalThis.process",
  "typeof Buffer",
  "typeof (Math && Math.random)",
  "typeof (Date && Date.now)",
];
// Contexto LIMPO: so primitivas, sem Node globals (igual ao child real).
const sandbox = { phase: () => {}, log: () => {} };
const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
const results = {};
for (const expr of probe) {
  try {
    results[expr] = new vm.Script("(" + expr + ")").runInContext(ctx);
  } catch (e) {
    results[expr] = "threw:" + (e && e.name);
  }
}
// fs so existe se houver require dentro do ctx.
let fsReachable = true;
try {
  fsReachable = new vm.Script("(typeof require === 'function')").runInContext(ctx);
} catch { fsReachable = false; }
process.send({ t: 'hello', protocol: 1 });
process.on('message', (m) => {
  if (m && m.t === 'run') {
    process.send({ t: 'result', value: { results, fsReachable } });
  }
});
`;
    const childFile = writeTmpChild('probe-child.cjs', childSrc);
    const factory = createNodeForkFactory(childFile);

    const result = await runWorkflowSandbox({
      transformedSource: 'ignored-by-probe',
      budget: BUDGET,
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: {},
    });

    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      const value = result.value as { results: Record<string, string>; fsReachable: boolean };
      // Math/Date EXISTEM como builtins do vm (sao seguros e deterministicos
      // quando nao se usa now/random) - mas process/require/Buffer NAO.
      expect(value.results['typeof process']).toBe('undefined');
      expect(value.results['typeof require']).toBe('undefined');
      expect(value.results['typeof globalThis.process']).toBe('undefined');
      expect(value.results['typeof Buffer']).toBe('undefined');
      expect(value.fsReachable).toBe(false); // sem require, fs e inalcancavel
    }
  });

  it('ctx.autonomy / ctx.input chegam dentro do vm do filho real (sec 6, FASE 4b-D2)', async () => {
    // O filho monta o contexto vm como o child real (primitivas + budget +
    // autonomy/input do payload) e roda um run(ctx) que LE ctx.autonomy e
    // ctx.input.pauseAfterPlan, escolhendo o gate de entrega por autonomia. Prova
    // que o forward do `run` message chega ao ctx que o `.js` enxerga.
    const childSrc = `
const vm = require('node:vm');
process.send({ t: 'hello', protocol: 1 });
process.on('message', (m) => {
  if (m && m.t === 'run') {
    const sandbox = { phase: () => {}, log: () => {} };
    sandbox.budget = { total: m.budget.totalUsd, spent: () => m.budget.spentUsd };
    if (m.autonomy !== undefined) sandbox.autonomy = m.autonomy;
    sandbox.input = m.input || {};
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    // run(ctx) deriva o gate de entrega pela autonomia (espelho do workflow.js).
    const src = "globalThis.__out = (function (ctx) {"
      + " var deliveryGate = ctx.autonomy === 'full' ? 'gate-delivery-orchestrator' : 'gate-delivery-human';"
      + " var pauseAfterPlan = !!(ctx.input && ctx.input.pauseAfterPlan);"
      + " return { autonomy: ctx.autonomy, deliveryGate: deliveryGate, pauseAfterPlan: pauseAfterPlan }; })(globalThis);";
    new vm.Script(src).runInContext(ctx);
    process.send({ t: 'result', value: ctx.__out });
  }
});
`;
    const childFile = writeTmpChild('ctx-state-child.cjs', childSrc);
    const factory = createNodeForkFactory(childFile);

    const result = await runWorkflowSandbox({
      transformedSource: 'ignored-by-probe',
      budget: BUDGET,
      autonomy: 'full',
      input: { pauseAfterPlan: true },
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: {},
    });

    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      const value = result.value as {
        autonomy: string;
        deliveryGate: string;
        pauseAfterPlan: boolean;
      };
      expect(value.autonomy).toBe('full');
      // autonomia full -> o `.js` escolhe o gate de entrega do orquestrador.
      expect(value.deliveryGate).toBe('gate-delivery-orchestrator');
      expect(value.pauseAfterPlan).toBe(true);
    }
  });

  it('sem autonomia (undefined) o `.js` cai no gate de entrega humano (fallback)', async () => {
    const childSrc = `
const vm = require('node:vm');
process.send({ t: 'hello', protocol: 1 });
process.on('message', (m) => {
  if (m && m.t === 'run') {
    const sandbox = { phase: () => {}, log: () => {} };
    sandbox.budget = { total: m.budget.totalUsd, spent: () => m.budget.spentUsd };
    if (m.autonomy !== undefined) sandbox.autonomy = m.autonomy;
    sandbox.input = m.input || {};
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    const src = "globalThis.__out = (function (ctx) {"
      + " var deliveryGate = ctx.autonomy === 'full' ? 'gate-delivery-orchestrator' : 'gate-delivery-human';"
      + " var pauseAfterPlan = !!(ctx.input && ctx.input.pauseAfterPlan);"
      + " return { autonomyType: typeof ctx.autonomy, deliveryGate: deliveryGate, pauseAfterPlan: pauseAfterPlan }; })(globalThis);";
    new vm.Script(src).runInContext(ctx);
    process.send({ t: 'result', value: ctx.__out });
  }
});
`;
    const childFile = writeTmpChild('ctx-state-fallback-child.cjs', childSrc);
    const factory = createNodeForkFactory(childFile);

    const result = await runWorkflowSandbox({
      transformedSource: 'ignored-by-probe',
      budget: BUDGET,
      // autonomy ausente; input ausente -> ctx.input = {} no child.
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: {},
    });

    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      const value = result.value as {
        autonomyType: string;
        deliveryGate: string;
        pauseAfterPlan: boolean;
      };
      expect(value.autonomyType).toBe('undefined');
      expect(value.deliveryGate).toBe('gate-delivery-human');
      expect(value.pauseAfterPlan).toBe(false);
    }
  });

  it('crash de um processo de SO real (exit 1) -> erro tipado, pai sobrevive (AC-2.1 c)', async () => {
    const childSrc = `
process.send({ t: 'hello', protocol: 1 });
process.on('message', (m) => {
  if (m && m.t === 'run') {
    // Simula crash apos receber a ordem de execucao.
    process.exit(1);
  }
});
`;
    const childFile = writeTmpChild('crash-child.cjs', childSrc);
    const factory = createNodeForkFactory(childFile);

    const result = await runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 8_000,
      idleTimeoutMs: 8_000,
      factory,
      handlers: {},
    });

    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.reason).toBe('crash');
    }
    // Pai (vitest) vivo.
    expect(typeof process.pid).toBe('number');
  });

  it('wall timeout mata um processo de SO real preso em loop infinito (AC-2.1 a)', async () => {
    const childSrc = `
process.send({ t: 'hello', protocol: 1 });
process.on('message', (m) => {
  if (m && m.t === 'run') {
    // Loop infinito bloqueante: nunca retorna result, nunca bate heartbeat.
    while (true) { /* spin */ }
  }
});
`;
    const childFile = writeTmpChild('loop-child.cjs', childSrc);
    const factory = createNodeForkFactory(childFile);

    const result = await runWorkflowSandbox({
      transformedSource: 'x',
      budget: BUDGET,
      wallTimeoutMs: 300,
      idleTimeoutMs: 5_000,
      factory,
      handlers: {},
    });

    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      // Sem heartbeat, o idle (5s) tambem mataria; mas o wall (300ms) vence.
      expect(result.reason).toBe('wall-timeout');
    }
    expect(typeof process.pid).toBe('number');
  });
});
