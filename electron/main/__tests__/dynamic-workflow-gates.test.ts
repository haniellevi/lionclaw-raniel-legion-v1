/**
 * Testes do runner deterministico de gates (SPEC-010, S06, workflow-gates.ts).
 *
 * ABI-safe: importa SO o modulo de servico. O `command` check usa um runner
 * INJETADO (sem spawn real). `containment`/`expected-files` usam tmpdir real.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  runGateChecks,
  type GateCheckSpec,
  type CommandRunner,
} from '../dynamic-workflows/workflow-gates';

describe('workflow-gates: command check (typecheck/tests/build com baseline)', () => {
  it('passa quando errorCount <= maxErrors (baseline do bundle)', () => {
    // Simula typecheck com 123 erros (baseline) e maxErrors 123.
    const runner: CommandRunner = () => ({
      status: 1,
      stdout: Array.from({ length: 123 }, (_, i) => `src/a.ts(${i}): error TS1: x`).join('\n'),
      stderr: '',
      timedOut: false,
    });
    const checks: GateCheckSpec[] = [
      { kind: 'command', id: 'typecheck', command: 'npm', args: ['run', 'typecheck'], maxErrors: 123 },
    ];
    const res = runGateChecks(checks, 'auto', { runCommand: runner });
    expect(res.ok).toBe(true);
    expect(res.checks[0]!.detail!['errorCount']).toBe(123);
  });

  it('reprova quando errorCount ultrapassa o baseline', () => {
    const runner: CommandRunner = () => ({
      status: 1,
      stdout: Array.from({ length: 124 }, () => 'error TS1: novo').join('\n'),
      stderr: '',
      timedOut: false,
    });
    const checks: GateCheckSpec[] = [
      { kind: 'command', id: 'typecheck', command: 'tsc', maxErrors: 123 },
    ];
    const res = runGateChecks(checks, 'auto', { runCommand: runner });
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.detail!['errorCount']).toBe(124);
  });

  it('sem maxErrors exige exit 0', () => {
    const okRunner: CommandRunner = () => ({ status: 0, stdout: '', stderr: '', timedOut: false });
    const failRunner: CommandRunner = () => ({ status: 2, stdout: '', stderr: 'boom', timedOut: false });
    expect(runGateChecks([{ kind: 'command', id: 'build', command: 'x' }], 'auto', { runCommand: okRunner }).ok).toBe(true);
    expect(runGateChecks([{ kind: 'command', id: 'build', command: 'x' }], 'auto', { runCommand: failRunner }).ok).toBe(false);
  });

  it('timeout do comando reprova o check', () => {
    const runner: CommandRunner = () => ({ status: null, stdout: '', stderr: '', timedOut: true });
    const res = runGateChecks(
      [{ kind: 'command', id: 'tests', command: 'x', timeoutMs: 10 }],
      'auto',
      { runCommand: runner },
    );
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.reason).toContain('timeout');
  });

  // F1-S1: veredito endurecido - crash/spawn-fail/sinal NUNCA e verde, mesmo com
  // maxErrors definido. O furo antigo: spawn-fail (status null, stdout/stderr
  // vazios -> errorCount 0) com maxErrors retornava ok:true.
  it('spawn-fail (status null) com maxErrors NAO e verde', () => {
    // Processo que nem rodou: sem exit code, saida vazia -> errorCount 0.
    const runner: CommandRunner = () => ({
      status: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      error: 'spawn tsc ENOENT',
    });
    const res = runGateChecks(
      [{ kind: 'command', id: 'typecheck', command: 'tsc', maxErrors: 123 }],
      'auto',
      { runCommand: runner },
    );
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.ok).toBe(false);
    expect(res.checks[0]!.reason).toContain('ENOENT');
    expect(res.checks[0]!.detail!['error']).toBe('spawn tsc ENOENT');
  });

  it('status null sem error (sem exit code) com maxErrors NAO e verde', () => {
    const runner: CommandRunner = () => ({
      status: null,
      stdout: '',
      stderr: '',
      timedOut: false,
    });
    const res = runGateChecks(
      [{ kind: 'command', id: 'typecheck', command: 'tsc', maxErrors: 123 }],
      'auto',
      { runCommand: runner },
    );
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.reason).toContain('sem exit code');
  });

  it('processo morto por sinal (SIGKILL) com maxErrors NAO e verde', () => {
    const runner: CommandRunner = () => ({
      status: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      signal: 'SIGKILL',
    });
    const res = runGateChecks(
      [{ kind: 'command', id: 'tests', command: 'vitest', maxErrors: 0 }],
      'auto',
      { runCommand: runner },
    );
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.reason).toContain('SIGKILL');
    expect(res.checks[0]!.detail!['signal']).toBe('SIGKILL');
  });

  it('spawn-fail SEM maxErrors (exit-0 branch) tambem NAO e verde', () => {
    const runner: CommandRunner = () => ({
      status: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      error: 'spawn npm ENOENT',
    });
    const res = runGateChecks(
      [{ kind: 'command', id: 'build', command: 'npm', args: ['run', 'build'] }],
      'auto',
      { runCommand: runner },
    );
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.reason).toContain('ENOENT');
  });

  it('exit code real com maxErrors continua VERDE (baseline conhecido)', () => {
    // Regressao: o caso legitimo (rodou, baseline atingido) segue verde.
    const runner: CommandRunner = () => ({
      status: 1,
      stdout: Array.from({ length: 100 }, () => 'error TS1: x').join('\n'),
      stderr: '',
      timedOut: false,
    });
    const res = runGateChecks(
      [{ kind: 'command', id: 'typecheck', command: 'tsc', maxErrors: 123 }],
      'auto',
      { runCommand: runner },
    );
    expect(res.ok).toBe(true);
    expect(res.checks[0]!.detail!['errorCount']).toBe(100);
  });
});

describe('workflow-gates: containment check (protected paths via diff)', () => {
  it('passa quando nenhum protected path foi tocado', () => {
    const res = runGateChecks(
      [
        {
          kind: 'containment',
          id: 'containment',
          touchedFiles: ['src/feature.ts', 'src/feature.test.ts'],
          protectedPaths: ['electron/main/pipeline-engine', 'electron/main/agent-runtime'],
        },
      ],
      'auto',
    );
    expect(res.ok).toBe(true);
  });

  it('reprova quando um protected DIR foi tocado (match por prefixo de segmento)', () => {
    const res = runGateChecks(
      [
        {
          kind: 'containment',
          id: 'containment',
          touchedFiles: ['electron/main/pipeline-engine/index.ts', 'src/ok.ts'],
          protectedPaths: ['electron/main/pipeline-engine'],
        },
      ],
      'auto',
    );
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.detail!['violations']).toEqual([
      'electron/main/pipeline-engine/index.ts',
    ]);
  });

  it('nao confunde prefixo de nome (pipeline-engine-foo nao casa pipeline-engine)', () => {
    const res = runGateChecks(
      [
        {
          kind: 'containment',
          id: 'containment',
          touchedFiles: ['electron/main/pipeline-engine-foo/x.ts'],
          protectedPaths: ['electron/main/pipeline-engine'],
        },
      ],
      'auto',
    );
    expect(res.ok).toBe(true);
  });
});

describe('workflow-gates: schema check (resultado de node tem o shape minimo)', () => {
  it('passa quando todas as chaves obrigatorias estao presentes', () => {
    const res = runGateChecks(
      [
        {
          kind: 'schema',
          id: 'findings',
          value: { verdict: 'pass', findings: [] },
          requiredKeys: ['verdict', 'findings'],
        },
      ],
      'auto',
    );
    expect(res.ok).toBe(true);
  });

  it('reprova quando faltam chaves', () => {
    const res = runGateChecks(
      [
        {
          kind: 'schema',
          id: 'findings',
          value: { verdict: 'pass' },
          requiredKeys: ['verdict', 'findings'],
        },
      ],
      'auto',
    );
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.detail!['missing']).toEqual(['findings']);
  });

  it('reprova quando o resultado nem e objeto', () => {
    const res = runGateChecks(
      [{ kind: 'schema', id: 'x', value: null, requiredKeys: ['a'] }],
      'auto',
    );
    expect(res.ok).toBe(false);
  });
});

describe('workflow-gates: expected-files check', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'dwf-gates-'));
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('passa quando os arquivos existem e o hash bate', () => {
    mkdirSync(join(base, 'artifacts'), { recursive: true });
    const content = 'entrega final';
    writeFileSync(join(base, 'artifacts', 'delivery.md'), content);
    const sha = createHash('sha256').update(Buffer.from(content)).digest('hex');
    const res = runGateChecks(
      [
        {
          kind: 'expected-files',
          id: 'delivery',
          baseDir: base,
          files: [{ path: 'artifacts/delivery.md', sha256: sha }],
        },
      ],
      'auto',
    );
    expect(res.ok).toBe(true);
  });

  it('reprova quando o arquivo falta', () => {
    const res = runGateChecks(
      [
        {
          kind: 'expected-files',
          id: 'delivery',
          baseDir: base,
          files: [{ path: 'artifacts/delivery.md' }],
        },
      ],
      'auto',
    );
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.detail!['missing']).toEqual(['artifacts/delivery.md']);
  });

  it('reprova quando o hash diverge', () => {
    mkdirSync(join(base, 'artifacts'), { recursive: true });
    writeFileSync(join(base, 'artifacts', 'delivery.md'), 'conteudo real');
    const res = runGateChecks(
      [
        {
          kind: 'expected-files',
          id: 'delivery',
          baseDir: base,
          files: [{ path: 'artifacts/delivery.md', sha256: 'deadbeef' }],
        },
      ],
      'auto',
    );
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.detail!['hashMismatch']).toEqual(['artifacts/delivery.md']);
  });
});

describe('workflow-gates: regra 15 (gate auto exige check deterministico)', () => {
  it('gate AUTO com check sem impl deterministica e RECUSADO', () => {
    const res = runGateChecks(
      [{ kind: 'semantic-review', id: 'risco', note: 'avaliar risco de regressao' }],
      'auto',
    );
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.ok).toBe(false);
    expect(res.checks[0]!.reason).toBe('no-deterministic-impl');
  });

  it('mesmo check em gate HUMAN nao reprova sozinho (decisao semantica do humano)', () => {
    const res = runGateChecks(
      [{ kind: 'semantic-review', id: 'risco' }],
      'human',
    );
    // O check aparece para auditoria, mas nao derruba o gate sozinho.
    expect(res.checks[0]!.ok).toBe(true);
    expect(res.checks[0]!.reason).toContain('nao-deterministico');
  });

  it('gate auto reprova se UM check qualquer reprovar (AND), preservando ordem', () => {
    const checks: GateCheckSpec[] = [
      { kind: 'schema', id: 's', value: { a: 1 }, requiredKeys: ['a'] },
      { kind: 'containment', id: 'c', touchedFiles: ['x.ts'], protectedPaths: [] },
      { kind: 'unknown-thing', id: 'u' },
    ];
    const res = runGateChecks(checks, 'auto');
    expect(res.ok).toBe(false);
    expect(res.checks.map((c) => c.id)).toEqual(['s', 'c', 'u']);
    expect(res.checks[0]!.ok).toBe(true);
    expect(res.checks[1]!.ok).toBe(true);
    expect(res.checks[2]!.ok).toBe(false);
  });
});
