/**
 * dynamic-workflow-preflight.test.ts (SPEC-010 S04)
 *
 * Matriz de capacidades por runtime (8.7) + preflight (8.7.1) + decisao do modo
 * de workspace (8.6), modulo PURO:
 *  - read-only real mapeado POR MECANISMO (AC-4 unit): guard nos Claude-compatible,
 *    sandbox no codex, dispatcher no local-family;
 *  - preflight BLOQUEIA allowBash em codex/local/external (sem bash allowlist);
 *  - closer exige runtime guard-capable (8.8): codex/local/external bloqueados;
 *  - veto de lionclaw-user-question em runtime sem MCP (13.3.4);
 *  - decisao de modo de workspace cobre os 4 estados de projeto (8.6 tabela),
 *    com probe injetado (deteccao git real fica em S05);
 *  - DRIFT (risco 19): o union de runtimes da matriz espelha AgentConfig['runtime'].
 *
 * ABI-safe: importa SO modulos puros de dynamic-workflows; NUNCA db.ts nem
 * better-sqlite3 (vitest roda sob Node).
 */

import { describe, it, expect } from 'vitest';
import {
  preflightNode,
  decideWorkspaceMode,
  RUNTIME_CAPABILITIES,
  GUARD_CAPABLE_RUNTIMES,
  isGuardCapableRuntime,
  type WorkflowNodeRuntime,
  type ProjectGitState,
  type ProjectGitProbe,
} from '../dynamic-workflows/workflow-preflight';
import type { NodePolicyGrants } from '../dynamic-workflows/workflow-policy';

function grants(over: Partial<NodePolicyGrants> = {}): NodePolicyGrants {
  return { nodeId: 'n1', agentId: 'agent-x', access: 'read-only', ...over };
}

const ALL_RUNTIMES: WorkflowNodeRuntime[] = [
  'cloud',
  'zai',
  'minimax-tp',
  'codex',
  'local',
  'external',
  'google-genai',
];

describe('preflightNode - read-only por mecanismo (AC-4 unit, 8.7.1)', () => {
  it('claude-compatible -> mecanismo canUseTool', () => {
    for (const rt of ['cloud', 'zai', 'minimax-tp']) {
      const res = preflightNode({ grants: grants(), runtime: rt });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.mechanism).toBe('canUseTool');
    }
  });

  it('codex -> mecanismo codex-sandbox', () => {
    const res = preflightNode({ grants: grants(), runtime: 'codex' });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.mechanism).toBe('codex-sandbox');
  });

  it('local/external/google-genai -> mecanismo motor-dispatcher', () => {
    for (const rt of ['local', 'external', 'google-genai']) {
      const res = preflightNode({ grants: grants(), runtime: rt });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.mechanism).toBe('motor-dispatcher');
    }
  });

  it('runtime desconhecido e bloqueado com erro nomeado', () => {
    const res = preflightNode({ grants: grants(), runtime: 'lion-sdk' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.guarantee).toBe('runtime-suportado');
      expect(res.message).toContain('lion-sdk');
      expect(res.message).toContain('n1');
    }
  });
});

describe('preflightNode - allowBash bloqueado fora do canUseTool (8.7)', () => {
  it('writer com allowBash em cloud e permitido', () => {
    const res = preflightNode({
      grants: grants({ access: 'workspace-write', allowBash: true }),
      runtime: 'cloud',
    });
    expect(res.ok).toBe(true);
  });

  it('allowBash em codex e PERMITIDO (sandbox por node contem o shell)', () => {
    const res = preflightNode({
      grants: grants({ access: 'workspace-write', allowBash: true }),
      runtime: 'codex',
    });
    // codex nao aplica a allowlist allowedCommands do Lion, mas o sandbox
    // workspace-write (approvalPolicy never) contem o shell - mecanismo valido.
    // Sem isso, todo node coder (allowBash p/ pnpm/build) morria no preflight.
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.mechanism).toBe('codex-sandbox');
    }
  });

  it('allowBash em kimi e PERMITIDO (sandbox CLI-owned contem o shell)', () => {
    const res = preflightNode({
      grants: grants({ access: 'workspace-write', allowBash: true }),
      runtime: 'kimi',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.mechanism).toBe('codex-sandbox');
    }
  });

  it('allowBash em local e external e bloqueado', () => {
    for (const rt of ['local', 'external']) {
      const res = preflightNode({
        grants: grants({ access: 'workspace-write', allowBash: true }),
        runtime: rt,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.guarantee).toBe('bash-allowlist');
    }
  });
});

describe('preflightNode - closer exige guard-capable OU sandbox-capable (8.8)', () => {
  it('closer em cloud/zai/minimax-tp e permitido', () => {
    for (const rt of GUARD_CAPABLE_RUNTIMES) {
      const res = preflightNode({ grants: grants(), runtime: rt, role: 'closer' });
      expect(res.ok).toBe(true);
    }
  });

  it('closer em codex/kimi e PERMITIDO (sandbox por-node = contenção equivalente)', () => {
    // Sem canUseTool, mas o sandbox do codex/kimi e a contenção (8.7) - o closer
    // roteia pelo executeAgent (mesma via dos coders). Antes era bloqueado.
    for (const rt of ['codex', 'kimi']) {
      const res = preflightNode({ grants: grants(), runtime: rt, role: 'closer' });
      expect(res.ok).toBe(true);
    }
  });

  it('closer em local/external/google-genai e bloqueado (sem canUseTool E sem sandbox)', () => {
    for (const rt of ['local', 'external', 'google-genai']) {
      const res = preflightNode({ grants: grants(), runtime: rt, role: 'closer' });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.guarantee).toBe('closer-guard');
    }
  });

  it('isGuardCapableRuntime espelha a lista 8.8', () => {
    expect(isGuardCapableRuntime('cloud')).toBe(true);
    expect(isGuardCapableRuntime('zai')).toBe(true);
    expect(isGuardCapableRuntime('minimax-tp')).toBe(true);
    expect(isGuardCapableRuntime('codex')).toBe(false);
    expect(isGuardCapableRuntime('local')).toBe(false);
    expect(isGuardCapableRuntime('external')).toBe(false);
    expect(isGuardCapableRuntime('google-genai')).toBe(false);
  });
});

describe('preflightNode - lionclaw-user-question exige MCP (13.3.4)', () => {
  it('user-question concedido em cloud (tem MCP) e permitido', () => {
    const res = preflightNode({
      grants: grants(),
      runtime: 'cloud',
      grantsUserQuestion: true,
    });
    expect(res.ok).toBe(true);
  });

  it('user-question em codex/local/external (sem MCP) e bloqueado', () => {
    for (const rt of ['codex', 'local', 'external', 'google-genai']) {
      const res = preflightNode({
        grants: grants(),
        runtime: rt,
        grantsUserQuestion: true,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.guarantee).toBe('user-question-mcp');
    }
  });
});

describe('preflightNode - avisos nao-bloqueantes (8.7)', () => {
  it('MCP server concedido em runtime sem MCP gera aviso, nao bloqueio', () => {
    const res = preflightNode({
      grants: grants({ allowedMcpServers: ['repo-graph'] }),
      runtime: 'codex',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.warnings.some((w) => w.includes('MCP'))).toBe(true);
    }
  });

  it('local/external avisam sobre abort mid-request; google-genai nao', () => {
    const local = preflightNode({ grants: grants(), runtime: 'local' });
    const gg = preflightNode({ grants: grants(), runtime: 'google-genai' });
    expect(local.ok && local.warnings.some((w) => w.includes('cancela'))).toBe(true);
    expect(gg.ok && gg.warnings.some((w) => w.includes('cancela'))).toBe(false);
  });
});

describe('RUNTIME_CAPABILITIES espelha a matriz 8.7', () => {
  it('codex tem sandbox por node e nao tem canUseTool/MCP', () => {
    const c = RUNTIME_CAPABILITIES.codex;
    expect(c.sandboxPerNode).toBe(true);
    expect(c.canUseTool).toBe(false);
    expect(c.mcp).toBe(false);
    expect(c.bashAllowlist).toBe(false);
  });

  it('claude-compatible tem canUseTool + MCP + bash allowlist, sem sandbox', () => {
    for (const rt of ['cloud', 'zai', 'minimax-tp'] as const) {
      const c = RUNTIME_CAPABILITIES[rt];
      expect(c.canUseTool).toBe(true);
      expect(c.mcp).toBe(true);
      expect(c.bashAllowlist).toBe(true);
      expect(c.sandboxPerNode).toBe(false);
    }
  });

  it('google-genai tem abort por node; local/external nao (override da familia)', () => {
    expect(RUNTIME_CAPABILITIES['google-genai'].abortPerNode).toBe(true);
    expect(RUNTIME_CAPABILITIES.local.abortPerNode).toBe(false);
    expect(RUNTIME_CAPABILITIES.external.abortPerNode).toBe(false);
  });

  it('toda a familia local-family marca readOnlyEnforceable (via dispatcher S08)', () => {
    for (const rt of ['local', 'external', 'google-genai'] as const) {
      expect(RUNTIME_CAPABILITIES[rt].readOnlyEnforceable).toBe(true);
      expect(RUNTIME_CAPABILITIES[rt].mechanism).toBe('motor-dispatcher');
    }
  });
});

describe('DRIFT da matriz vs AgentConfig (risco 19)', () => {
  it('o union de runtimes da matriz cobre AgentConfig[runtime] (menos lion-sdk)', () => {
    // AgentConfig['runtime'] = cloud|local|external|codex|zai|minimax-tp
    // (src/types/index.ts:388). A matriz adiciona google-genai (familia local) e
    // NUNCA lion-sdk (runtime de orquestrador, nao de node - 8.7).
    const agentConfigRuntimes = [
      'cloud',
      'local',
      'external',
      'codex',
      'zai',
      'minimax-tp',
    ];
    for (const rt of agentConfigRuntimes) {
      expect(Object.keys(RUNTIME_CAPABILITIES)).toContain(rt);
    }
    expect(Object.keys(RUNTIME_CAPABILITIES)).not.toContain('lion-sdk');
  });

  it('todo runtime da matriz tem mecanismo definido', () => {
    for (const rt of ALL_RUNTIMES) {
      expect(RUNTIME_CAPABILITIES[rt].mechanism).toBeDefined();
    }
  });
});

describe('preflightNode - papel refuter read-only passa em TODOS os runtimes (F2-S8, regression guard)', () => {
  // Os 8 runtimes da matriz 8.7. Inclui 'kimi' EXPLICITAMENTE (ausente de
  // ALL_RUNTIMES de proposito - aquele espelha AgentConfig['runtime'] + google-genai
  // pro teste de DRIFT). Aqui amarramos o contrato do refuter ao preflight INTEIRO.
  const ALL_RUNTIMES_INCL_KIMI: WorkflowNodeRuntime[] = [
    'cloud',
    'zai',
    'minimax-tp',
    'codex',
    'kimi',
    'local',
    'external',
    'google-genai',
  ];

  // Grants IDENTICOS aos que buildRefuterNode (sprint-node-factory.ts) produz:
  // access:'read-only', allowedTools READ-only (Read/Glob/Grep), SEM allowBash,
  // SEM allowedMcpServers. O refuter NAO seta role nem grantsUserQuestion (roda como
  // role:'node' default, igual a buildValidatorNode). Refuter e papel de PROMPT/schema,
  // NAO papel de preflight - por isso NAO existe 'refuter' no union role?: 'node'|'closer'.
  function refuterGrants(): NodePolicyGrants {
    return {
      nodeId: 'refuter:dev-s1-r1',
      agentId: 'dynamic-workflow-refuter',
      access: 'read-only',
      allowedTools: ['Read', 'Glob', 'Grep'],
    };
  }

  it('refuter (read-only, sem shell, role node default) passa em todos os 8 runtimes', () => {
    for (const rt of ALL_RUNTIMES_INCL_KIMI) {
      const res = preflightNode({ grants: refuterGrants(), runtime: rt });
      expect(res.ok, `refuter deveria passar em ${rt}`).toBe(true);
    }
  });

  it('refuter passa tambem com role:node explicito (sem virar papel de preflight)', () => {
    for (const rt of ALL_RUNTIMES_INCL_KIMI) {
      const res = preflightNode({ grants: refuterGrants(), runtime: rt, role: 'node' });
      expect(res.ok, `refuter (role node) deveria passar em ${rt}`).toBe(true);
    }
  });

  it('refuter mapeia para o mecanismo de enforcement de cada familia', () => {
    const expected: Record<WorkflowNodeRuntime, string> = {
      cloud: 'canUseTool',
      zai: 'canUseTool',
      'minimax-tp': 'canUseTool',
      codex: 'codex-sandbox',
      kimi: 'codex-sandbox',
      local: 'motor-dispatcher',
      external: 'motor-dispatcher',
      'google-genai': 'motor-dispatcher',
    };
    for (const rt of ALL_RUNTIMES_INCL_KIMI) {
      const res = preflightNode({ grants: refuterGrants(), runtime: rt });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.mechanism).toBe(expected[rt]);
    }
  });

  it('refuter NUNCA cai em closer-guard (read-only, sem role closer) nem em bash-allowlist', () => {
    // Garante que o refuter NAO bate nos ramos que bloqueariam local/external:
    // closer-guard (so com role:'closer') e bash-allowlist (so com allowBash:true).
    for (const rt of ['local', 'external'] as WorkflowNodeRuntime[]) {
      const res = preflightNode({ grants: refuterGrants(), runtime: rt });
      expect(res.ok).toBe(true);
    }
  });
});

describe('decideWorkspaceMode - estados de projeto (8.6 tabela)', () => {
  function probeFixed(state: ProjectGitState): ProjectGitProbe {
    return () => state;
  }

  it('git com commits -> run-worktree, sem init/baseline, com merge gate', () => {
    const d = decideWorkspaceMode('/proj', probeFixed('git-with-commits'));
    expect(d.mode).toBe('run-worktree');
    expect(d.requiresGitInit).toBe(false);
    expect(d.requiresBaselineCommit).toBe(false);
    expect(d.hasMergeGate).toBe(true);
  });

  it('git unborn (HEAD sem commit) -> fresh-project, sem init/baseline/merge', () => {
    const d = decideWorkspaceMode('/proj', probeFixed('git-unborn'));
    expect(d.mode).toBe('fresh-project');
    expect(d.requiresGitInit).toBe(false);
    expect(d.requiresBaselineCommit).toBe(false);
    expect(d.hasMergeGate).toBe(false);
  });

  it('pasta vazia -> fresh-project, com init, sem baseline/merge', () => {
    const d = decideWorkspaceMode('/proj', probeFixed('empty-dir'));
    expect(d.mode).toBe('fresh-project');
    expect(d.requiresGitInit).toBe(true);
    expect(d.requiresBaselineCommit).toBe(false);
    expect(d.hasMergeGate).toBe(false);
  });

  it('codigo sem git -> run-worktree, com init + baseline, com merge gate', () => {
    const d = decideWorkspaceMode('/proj', probeFixed('code-no-git'));
    expect(d.mode).toBe('run-worktree');
    expect(d.requiresGitInit).toBe(true);
    expect(d.requiresBaselineCommit).toBe(true);
    expect(d.hasMergeGate).toBe(true);
  });

  it('o probe recebe o projectPath passado', () => {
    let seen = '';
    decideWorkspaceMode('/meu/projeto', (p) => {
      seen = p;
      return 'git-with-commits';
    });
    expect(seen).toBe('/meu/projeto');
  });
});
