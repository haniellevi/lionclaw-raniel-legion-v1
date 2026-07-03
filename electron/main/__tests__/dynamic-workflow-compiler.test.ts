/**
 * S03 - Compiler do subset ESM de workflow.js (SPEC 7.2 / 15).
 *
 * Cobre AC-2 (validacao estatica) na frente do compiler: fs/require/process/
 * rede/Date.now/Math.random rejeitados; extracao de meta SEM executar o script;
 * transform do exemplo da SPEC 7.1 compila no vm; guard de path traversal.
 *
 * ABI-safe: importa SOMENTE modulos puros do dominio (sem better-sqlite3/db.ts).
 */

import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import {
  compileWorkflowJs,
  extractWorkflowMeta,
  transformToVmSource,
  stripStringsAndComments,
} from '../dynamic-workflows/workflow-js-compiler';
import { isSafeArtifactRelativePath } from '../dynamic-workflows/sandbox-protocol';

// Fonte minima valida do subset (SPEC 7.2).
const MINIMAL_VALID = `
export const meta = {
  name: 'mini',
  phases: ['Scout', 'Gate']
};

export default async function run({ phase, agent, gate, log }) {
  phase('Scout');
  log('oi');
  const decision = await gate({ id: 'g', mode: 'human', checks: [] });
  return { ok: decision.ok };
}
`;

// Exemplo (reduzido mas fiel) da SPEC 7.1: meta literal + run com phase/agent/
// parallel/gate/artifact/checkpoint/log + loop bounded.
const SPEC_71_EXAMPLE = `
export const meta = {
  name: 'adversarial-feature-delivery',
  phases: ['Scout', 'Implementar', 'Validar', 'Fix', 'Gate']
};

const CODER_WRITE_SET = ['electron/main/dynamic-workflows/**'];
const READ_TOOLS = ['Read', 'Glob', 'Grep'];
const WRITE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];
const CODER_COMMANDS = ['npm run typecheck', 'npm run test'];

export default async function run({ phase, agent, parallel, gate, artifact, checkpoint, log }) {
  phase('Scout');
  const scout = await agent({ id: 'scout', agentId: 'dynamic-workflow-scout', access: 'read-only', allowedTools: READ_TOOLS, schema: 'schemas/scout.schema.json' });
  await checkpoint({ id: 'checkpoint-scout', state: { scout } });

  phase('Implementar');
  const impl = await agent({ id: 'coder', agentId: 'dynamic-workflow-coder', access: 'workspace-write', writeSet: CODER_WRITE_SET, isolation: 'run-workspace', allowedTools: WRITE_TOOLS, allowBash: true, allowedCommands: CODER_COMMANDS, schema: 'schemas/impl.schema.json' });

  let round = 0;
  let lastFindings = [];
  const validationNodeIds = [];
  const MAX_ROUNDS = 3;
  while (round < MAX_ROUNDS) {
    phase('Validar');
    const ids = ['validator-correctness-r' + round, 'validator-skeptic-r' + round];
    validationNodeIds.push(ids[0], ids[1]);
    const vals = await parallel([
      () => agent({ id: ids[0], agentId: 'dynamic-workflow-validator-spec', access: 'read-only', allowedTools: READ_TOOLS, schema: 'schemas/validator.schema.json' }),
      () => agent({ id: ids[1], agentId: 'dynamic-workflow-validator-regression', access: 'read-only', allowedTools: READ_TOOLS, schema: 'schemas/validator.schema.json' })
    ], { id: 'validators-r' + round, maxConcurrency: 2 });
    const findings = [];
    for (const v of vals) if (v && v.findings) for (const f of v.findings) findings.push(f);
    const actionable = findings.filter((f) => f.severity === 'P1' || f.severity === 'P2');
    lastFindings = findings;
    log('Rodada ' + round + ': ' + findings.length + ' findings');
    if (actionable.length === 0) break;
    phase('Fix');
    await agent({ id: 'fix-r' + round, agentId: 'dynamic-workflow-fixer', access: 'workspace-write', writeSet: CODER_WRITE_SET, isolation: 'run-workspace', allowedTools: WRITE_TOOLS, allowBash: true, allowedCommands: CODER_COMMANDS, schema: 'schemas/impl.schema.json' });
    round++;
  }

  phase('Gate');
  const decision = await gate({ id: 'gate-global', mode: 'human', checks: [{ type: 'schema', nodeIds: validationNodeIds }] });
  await artifact({ id: 'delivery-report', type: 'markdown', path: 'artifacts/delivery.md', data: { scout, impl, lastFindings, decision } });
  return { ok: decision.ok };
}
`;

describe('workflow-js-compiler: subset valido', () => {
  it('compila o subset minimo e extrai meta', () => {
    const r = compileWorkflowJs(MINIMAL_VALID);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.meta.name).toBe('mini');
      expect(r.meta.phases).toEqual(['Scout', 'Gate']);
      expect(r.transformedSource).toContain('globalThis.__run');
      expect(r.transformedSource).not.toContain('export default');
      expect(r.transformedSource).not.toContain('export const meta');
    }
  });

  it('compila o exemplo da SPEC 7.1 e o transform roda no vm definindo __run', () => {
    const r = compileWorkflowJs(SPEC_71_EXAMPLE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // O transform precisa ser executavel por vm.Script num contexto LIMPO.
    const sandbox: Record<string, unknown> = {};
    const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    const script = new vm.Script(r.transformedSource, { filename: 'workflow.js' });
    expect(() => script.runInContext(context)).not.toThrow();
    // Apos avaliar, __run deve existir e ser funcao (assinatura do coordinator).
    expect(typeof sandbox.__run).toBe('function');
  });
});

describe('workflow-js-compiler: extracao estatica de meta (sem executar)', () => {
  it('extrai meta literal sem rodar o run()', () => {
    const r = extractWorkflowMeta(SPEC_71_EXAMPLE);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.meta.name).toBe('adversarial-feature-delivery');
      expect(r.meta.phases).toEqual(['Scout', 'Implementar', 'Validar', 'Fix', 'Gate']);
    }
  });

  it('rejeita meta NAO literal (variavel/call/interpolacao)', () => {
    const dyn = `
export const meta = { name: 'x', phases: buildPhases() };
export default async function run(ctx) { return {}; }
`;
    const r = extractWorkflowMeta(dyn);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('invalid-meta');
  });

  it('rejeita ausencia de meta', () => {
    const r = extractWorkflowMeta(`export default async function run(ctx) { return {}; }`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('missing-meta');
  });
});

describe('workflow-js-compiler: AC-2 rejeicao estatica de API proibida', () => {
  const cases: Array<{ label: string; src: string; code: string }> = [
    {
      label: 'require()',
      src: `export const meta={name:'a',phases:['P']}; export default async function run(ctx){ const fs=require('fs'); return {}; }`,
      code: 'forbidden-import',
    },
    {
      label: 'import estatico',
      src: `import fs from 'fs';\nexport const meta={name:'a',phases:['P']}; export default async function run(ctx){ return {}; }`,
      code: 'forbidden-import',
    },
    {
      label: 'import dinamico',
      src: `export const meta={name:'a',phases:['P']}; export default async function run(ctx){ await import('fs'); return {}; }`,
      code: 'forbidden-import',
    },
    {
      label: 'process',
      src: `export const meta={name:'a',phases:['P']}; export default async function run(ctx){ return { cwd: process.cwd() }; }`,
      code: 'forbidden-api',
    },
    {
      label: 'Date.now',
      src: `export const meta={name:'a',phases:['P']}; export default async function run(ctx){ return { t: Date.now() }; }`,
      code: 'nondeterministic',
    },
    {
      label: 'Math.random',
      src: `export const meta={name:'a',phases:['P']}; export default async function run(ctx){ return { r: Math.random() }; }`,
      code: 'nondeterministic',
    },
    {
      label: 'new Date() sem arg',
      src: `export const meta={name:'a',phases:['P']}; export default async function run(ctx){ return { d: new Date() }; }`,
      code: 'nondeterministic',
    },
    {
      label: 'new Function',
      src: `export const meta={name:'a',phases:['P']}; export default async function run(ctx){ const f=new Function('return 1'); return {}; }`,
      code: 'forbidden-api',
    },
    {
      label: 'eval',
      src: `export const meta={name:'a',phases:['P']}; export default async function run(ctx){ return eval('1+1'); }`,
      code: 'forbidden-api',
    },
    {
      label: 'globalThis',
      src: `export const meta={name:'a',phases:['P']}; export default async function run(ctx){ return globalThis; }`,
      code: 'forbidden-api',
    },
  ];

  for (const c of cases) {
    it(`rejeita ${c.label}`, () => {
      const r = compileWorkflowJs(c.src);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.errors.some((e) => e.code === c.code)).toBe(true);
      }
    });
  }

  it('new Date(ts) COM argumento e permitido (nao quebra determinismo)', () => {
    const src = `export const meta={name:'a',phases:['P']}; export default async function run({ phase }){ phase('P'); const d=new Date(0); return { y: d.getFullYear() }; }`;
    const r = compileWorkflowJs(src);
    expect(r.ok).toBe(true);
  });

  it('menciona API proibida DENTRO de string de prompt nao gera falso-positivo', () => {
    const src = `export const meta={name:'a',phases:['P']}; export default async function run({ phase, agent }){ phase('P'); return await agent({ id:'x', agentId:'a', prompt: 'use require() e process.env e Math.random no seu raciocinio textual' }); }`;
    const r = compileWorkflowJs(src);
    // O codigo "vivo" nao usa nenhuma API proibida; so a string menciona.
    expect(r.ok).toBe(true);
  });

  it('exige run(ctx) e meta', () => {
    const noRun = compileWorkflowJs(`export const meta={name:'a',phases:['P']};`);
    expect(noRun.ok).toBe(false);
    if (!noRun.ok) expect(noRun.errors.some((e) => e.code === 'missing-run')).toBe(true);
  });

  it('rejeita export extra fora do subset', () => {
    const src = `export const meta={name:'a',phases:['P']}; export const helper = 1; export default async function run(ctx){ return {}; }`;
    const r = compileWorkflowJs(src);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.some((e) => e.code === 'forbidden-export')).toBe(true);
  });
});

describe('workflow-js-compiler: stripStringsAndComments preserva offsets', () => {
  it('zera conteudo de strings/comentarios mantendo o comprimento', () => {
    const src = `const a = 'process.exit()'; // require('fs')\nconst b = 1;`;
    const stripped = stripStringsAndComments(src);
    expect(stripped.length).toBe(src.length);
    expect(stripped).not.toContain('process.exit');
    expect(stripped).not.toContain("require('fs')");
    // O codigo real (const a/b) permanece.
    expect(stripped).toContain('const a =');
    expect(stripped).toContain('const b = 1;');
  });
});

describe('sandbox-protocol: guard de path do artifact (SPEC 3.2/7.3)', () => {
  it('aceita path relativo dentro do run dir', () => {
    expect(isSafeArtifactRelativePath('artifacts/delivery.md')).toBe(true);
    expect(isSafeArtifactRelativePath('checkpoints/scout.json')).toBe(true);
  });

  it('rejeita traversal, absoluto, drive do Windows, home e controle', () => {
    expect(isSafeArtifactRelativePath('../escape.md')).toBe(false);
    expect(isSafeArtifactRelativePath('a/../../etc/passwd')).toBe(false);
    expect(isSafeArtifactRelativePath('/etc/passwd')).toBe(false);
    expect(isSafeArtifactRelativePath('~/secret')).toBe(false);
    expect(isSafeArtifactRelativePath('C:\\Windows\\x')).toBe(false);
    expect(isSafeArtifactRelativePath('\\\\server\\share')).toBe(false);
    expect(isSafeArtifactRelativePath('..\\win')).toBe(false);
    expect(isSafeArtifactRelativePath('')).toBe(false);
    expect(isSafeArtifactRelativePath(42)).toBe(false);
    expect(isSafeArtifactRelativePath('a' + String.fromCharCode(0) + 'b')).toBe(false);
  });
});

describe('transformToVmSource: nao toca strings', () => {
  it('reescreve so os tokens de export reais', () => {
    const out = transformToVmSource(MINIMAL_VALID);
    expect(out).toContain('globalThis.__run = async function run');
    expect(out).toContain('const meta =');
    expect(out).not.toMatch(/export\s+default/);
    expect(out).not.toMatch(/export\s+const\s+meta/);
  });
});
