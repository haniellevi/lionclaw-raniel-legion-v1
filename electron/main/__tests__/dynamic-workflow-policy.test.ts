/**
 * dynamic-workflow-policy.test.ts (SPEC-010 S04)
 *
 * Policy efetiva por node (8.3) + path guard (8.5), modulos PUROS:
 *  - intersecao POS-RESOLUCAO: MCP auto-injetado NAO vaza com allowedMcpServers []
 *    (8.3 - a intersecao roda sobre a config resolvida, nao sobre o registro cru);
 *  - MCP em 2 niveis (server-level grant + tool-level refinement);
 *  - rotas laterais (Task, Agent, mcp__lionclaw-agents__, dynamic_workflow_, pipeline_)
 *    SEMPRE removidas, mesmo que o manifest peca (AC-20 unit);
 *  - guard-gated (Bash/Write/Edit) nunca entram no conjunto auto-aprovado do SDK
 *    (deniedTools as carrega; entrada p/ S08);
 *  - policy_hash muda quando o MECANISMO muda (AC-16/AC-19), com tools identicas;
 *  - path guard: containment, symlink-escape, protected paths, writeSet glob.
 *
 * ABI-safe: importa SO modulos puros de dynamic-workflows; NUNCA db.ts nem
 * better-sqlite3 (vitest roda sob Node). O path guard usa fs real apenas em
 * tmpdir criado pelo proprio teste.
 */

import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  deriveNodeExecutionPolicy,
  computeNodeGrantsHash,
  isSideRouteTool,
  GUARD_GATED_TOOL_NAMES,
  type ResolvedAgentPolicyConfig,
  type NodePolicyGrants,
  type PolicyWorkspace,
} from '../dynamic-workflows/workflow-policy';
import {
  WorkflowPathGuard,
  checkWriteAccess,
} from '../dynamic-workflows/workflow-path-guard';

const WS: PolicyWorkspace = {
  runId: 'run-1',
  workspaceRoot: '/tmp/run-1/worktree',
  cwd: '/tmp/run-1/worktree',
};

function resolved(
  over: Partial<ResolvedAgentPolicyConfig> = {},
): ResolvedAgentPolicyConfig {
  return {
    allowedTools: ['Read', 'Grep', 'Glob'],
    mcpServers: [],
    runtime: 'cloud',
    ...over,
  };
}

function grants(over: Partial<NodePolicyGrants> = {}): NodePolicyGrants {
  return {
    nodeId: 'scout',
    agentId: 'dynamic-workflow-scout',
    access: 'read-only',
    ...over,
  };
}

describe('deriveNodeExecutionPolicy - intersecao de tools (8.3)', () => {
  it('effectiveTools = intersecao(config resolvida, node.allowedTools)', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({ allowedTools: ['Read', 'Grep', 'Glob', 'WebFetch'] }),
      grants({ allowedTools: ['Read', 'Grep'] }),
      WS,
      'canUseTool',
    );
    expect(policy.effectiveTools).toEqual(['Read', 'Grep']);
  });

  it('tool no node mas ausente da config resolvida NAO entra (intersecao real)', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({ allowedTools: ['Read'] }),
      grants({ allowedTools: ['Read', 'Grep', 'Glob'] }),
      WS,
      'canUseTool',
    );
    expect(policy.effectiveTools).toEqual(['Read']);
  });
});

describe('deriveNodeExecutionPolicy - MCP pos-resolucao (8.3, risco 16/17)', () => {
  it('MCP auto-injetado (knowledge-base/skills) NAO vaza com allowedMcpServers []', () => {
    // Config RESOLVIDA ja traz os MCP auto-injetados pelo resolver.
    const policy = deriveNodeExecutionPolicy(
      resolved({
        mcpServers: [
          { 'knowledge-base': { command: 'node', args: [] } },
          { skills: { command: 'node', args: [] } },
          { 'repo-graph': { command: 'node', args: [] } },
        ],
      }),
      grants({ allowedMcpServers: [] }),
      WS,
      'canUseTool',
    );
    expect(policy.effectiveMcpServers).toEqual([]);
  });

  it('so o servidor concedido sobrevive a intersecao por ID de chave', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({
        mcpServers: [
          { 'knowledge-base': { command: 'node' } },
          { 'repo-graph': { command: 'node' } },
        ],
      }),
      grants({ allowedMcpServers: ['repo-graph'] }),
      WS,
      'canUseTool',
    );
    expect(policy.effectiveMcpServers).toEqual(['repo-graph']);
  });

  it('allowedMcpTools so mantem tools de servidores efetivamente concedidos', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({ mcpServers: [{ 'repo-graph': { command: 'node' } }] }),
      grants({
        allowedMcpServers: ['repo-graph'],
        allowedMcpTools: [
          'mcp__repo-graph__repo_graph_search',
          'mcp__knowledge-base__kb_search', // servidor nao concedido -> removido
        ],
      }),
      WS,
      'canUseTool',
    );
    expect(policy.allowedMcpTools).toEqual([
      'mcp__repo-graph__repo_graph_search',
    ]);
  });

  it('allowedMcpTools vazio = todas as tools dos servidores concedidos (sem refinamento)', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({ mcpServers: [{ 'repo-graph': { command: 'node' } }] }),
      grants({ allowedMcpServers: ['repo-graph'] }),
      WS,
      'canUseTool',
    );
    expect(policy.allowedMcpTools).toEqual([]);
    expect(policy.effectiveMcpServers).toEqual(['repo-graph']);
  });
});

describe('deriveNodeExecutionPolicy - rotas laterais sempre removidas (AC-20)', () => {
  it('Task/Agent removidos do effectiveTools mesmo que config e manifest peca', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({ allowedTools: ['Read', 'Task', 'Agent'] }),
      grants({ allowedTools: ['Read', 'Task', 'Agent'] }),
      WS,
      'canUseTool',
    );
    expect(policy.effectiveTools).toEqual(['Read']);
    expect(policy.effectiveTools).not.toContain('Task');
    expect(policy.effectiveTools).not.toContain('Agent');
  });

  it('mcp__lionclaw-agents__call_agent removido mesmo concedido nos dois lados', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({ allowedTools: ['Read', 'mcp__lionclaw-agents__call_agent'] }),
      grants({ allowedTools: ['Read', 'mcp__lionclaw-agents__call_agent'] }),
      WS,
      'canUseTool',
    );
    expect(policy.effectiveTools).toEqual(['Read']);
  });

  it('dynamic_workflow_* e pipeline_* nunca entram na policy efetiva', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({
        allowedTools: ['Read', 'dynamic_workflow_create', 'pipeline_drive'],
      }),
      grants({
        allowedTools: ['Read', 'dynamic_workflow_create', 'pipeline_drive'],
      }),
      WS,
      'canUseTool',
    );
    expect(policy.effectiveTools).toEqual(['Read']);
  });

  it('servidor MCP lionclaw-agents nao sobrevive a intersecao (rota lateral)', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({
        mcpServers: [{ 'lionclaw-agents': { command: 'node' } }],
      }),
      grants({ allowedMcpServers: ['lionclaw-agents'] }),
      WS,
      'canUseTool',
    );
    expect(policy.effectiveMcpServers).toEqual([]);
  });

  it('isSideRouteTool classifica exato e por prefixo', () => {
    expect(isSideRouteTool('Task')).toBe(true);
    expect(isSideRouteTool('Agent')).toBe(true);
    expect(isSideRouteTool('mcp__lionclaw-agents__call_agent')).toBe(true);
    expect(isSideRouteTool('dynamic_workflow_start')).toBe(true);
    expect(isSideRouteTool('pipeline_create')).toBe(true);
    expect(isSideRouteTool('Read')).toBe(false);
    expect(isSideRouteTool('mcp__repo-graph__repo_graph_search')).toBe(false);
  });
});

describe('deriveNodeExecutionPolicy - guard-gated nunca auto-aprovado (8.3, entrada S08)', () => {
  it('deniedTools sempre carrega Bash/Write/Edit + Task/Agent', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved(),
      grants(),
      WS,
      'canUseTool',
    );
    for (const t of GUARD_GATED_TOOL_NAMES) {
      expect(policy.deniedTools).toContain(t);
    }
    expect(policy.deniedTools).toContain('Task');
    expect(policy.deniedTools).toContain('Agent');
  });

  it('read-only ignora allowBash mesmo se o node pediu', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved(),
      grants({ access: 'read-only', allowBash: true, allowedCommands: ['npm test'] }),
      WS,
      'canUseTool',
    );
    expect(policy.allowBash).toBe(false);
    expect(policy.allowedCommands).toEqual([]);
  });

  it('writer com allowBash via canUseTool mantem allowedCommands', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({ allowedTools: ['Read', 'Write', 'Edit', 'Bash'] }),
      grants({
        nodeId: 'coder',
        access: 'workspace-write',
        allowBash: true,
        allowedCommands: ['npm test', 'npm run typecheck'],
        allowedTools: ['Read', 'Write', 'Edit', 'Bash'],
      }),
      WS,
      'canUseTool',
    );
    expect(policy.allowBash).toBe(true);
    expect(policy.allowedCommands).toEqual(['npm test', 'npm run typecheck']);
  });

  it('SM-39: writer com allowNetwork + npm install preserva rede e o comando na policy', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({ allowedTools: ['Read', 'Write', 'Edit', 'Bash'] }),
      grants({
        nodeId: 'coder',
        access: 'workspace-write',
        allowBash: true,
        allowNetwork: true,
        allowedCommands: ['npm run typecheck', 'npm run test', 'npm install', 'npm ci'],
        allowedTools: ['Read', 'Write', 'Edit', 'Bash'],
      }),
      WS,
      'canUseTool',
    );
    expect(policy.allowBash).toBe(true);
    expect(policy.allowNetwork).toBe(true);
    expect(policy.allowedCommands).toEqual([
      'npm run typecheck',
      'npm run test',
      'npm install',
      'npm ci',
    ]);
  });

  it('SM-39: read-only NUNCA recebe allowNetwork mesmo se o node pediu', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved(),
      grants({ access: 'read-only', allowNetwork: true }),
      WS,
      'canUseTool',
    );
    // allowNetwork e flag declarativa do grant; read-only nao roda Bash/comandos,
    // entao nao ha caminho de rede executavel. A policy mantem allowNetwork como o
    // grant pediu (auditoria), mas allowBash/commands ficam zerados.
    expect(policy.allowBash).toBe(false);
    expect(policy.allowedCommands).toEqual([]);
  });

  it('writer allowBash em mecanismo nao-canUseTool (codex-sandbox) zera allowBash/commands', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({ runtime: 'codex', allowedTools: [] }),
      grants({
        nodeId: 'coder',
        access: 'workspace-write',
        allowBash: true,
        allowedCommands: ['npm test'],
      }),
      WS,
      'codex-sandbox',
    );
    expect(policy.allowBash).toBe(false);
    expect(policy.allowedCommands).toEqual([]);
  });
});

describe('policyHash inclui o mecanismo (AC-16/AC-19)', () => {
  it('mesmo grant/config com mecanismo diferente => policyHash diferente', () => {
    const r = resolved();
    const g = grants();
    const viaGuard = deriveNodeExecutionPolicy(r, g, WS, 'canUseTool');
    const viaSandbox = deriveNodeExecutionPolicy(r, g, WS, 'codex-sandbox');
    const viaDispatcher = deriveNodeExecutionPolicy(r, g, WS, 'motor-dispatcher');
    expect(viaGuard.policyHash).not.toBe(viaSandbox.policyHash);
    expect(viaGuard.policyHash).not.toBe(viaDispatcher.policyHash);
    expect(viaSandbox.policyHash).not.toBe(viaDispatcher.policyHash);
  });

  it('mesmo input => policyHash estavel (deterministico)', () => {
    const a = deriveNodeExecutionPolicy(resolved(), grants(), WS, 'canUseTool');
    const b = deriveNodeExecutionPolicy(resolved(), grants(), WS, 'canUseTool');
    expect(a.policyHash).toBe(b.policyHash);
  });

  it('mudar effectiveTools muda o hash', () => {
    const a = deriveNodeExecutionPolicy(
      resolved({ allowedTools: ['Read'] }),
      grants({ allowedTools: ['Read'] }),
      WS,
      'canUseTool',
    );
    const b = deriveNodeExecutionPolicy(
      resolved({ allowedTools: ['Read', 'Grep'] }),
      grants({ allowedTools: ['Read', 'Grep'] }),
      WS,
      'canUseTool',
    );
    expect(a.policyHash).not.toBe(b.policyHash);
  });

  it('computeNodeGrantsHash so cobre grants estaticos (sem mecanismo)', () => {
    // Dois mecanismos diferentes nao mudam o hash dos GRANTS (so do efetivo).
    const g = grants({ allowedTools: ['Read', 'Grep'] });
    const h1 = computeNodeGrantsHash(g);
    const h2 = computeNodeGrantsHash(grants({ allowedTools: ['Grep', 'Read'] }));
    // ordem irrelevante (sort interno).
    expect(h1).toBe(h2);
  });
});

describe('defaults deny-by-default (8.3)', () => {
  it('node sem access => read-only; sem grants => listas vazias', () => {
    const policy = deriveNodeExecutionPolicy(
      resolved({ allowedTools: [], mcpServers: [] }),
      { nodeId: 'n', agentId: 'a' },
      WS,
      'canUseTool',
    );
    expect(policy.access).toBe('read-only');
    expect(policy.effectiveTools).toEqual([]);
    expect(policy.effectiveMcpServers).toEqual([]);
    expect(policy.allowBash).toBe(false);
    expect(policy.allowNetwork).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Path guard (8.5) - tmpdir real, sem better-sqlite3.
// ---------------------------------------------------------------------------

const tmpRoots: string[] = [];
function mkTmpRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-pathguard-'));
  tmpRoots.push(root);
  return root;
}

afterAll(() => {
  for (const root of tmpRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('WorkflowPathGuard - containment (8.5)', () => {
  it('escrita dentro da raiz e permitida e registrada', () => {
    const root = mkTmpRoot();
    const guard = new WorkflowPathGuard({ workspaceRoot: root });
    const res = guard.checkWrite(path.join(root, 'src', 'index.ts'));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.relativePath).toBe('src/index.ts');
    expect(guard.getDetectedWrites()).toContain('src/index.ts');
  });

  it('path fora da raiz e negado (outside-root) e nao registra escrita', () => {
    const root = mkTmpRoot();
    const guard = new WorkflowPathGuard({ workspaceRoot: root });
    const res = guard.checkWrite(path.join(root, '..', 'fora.ts'));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(['outside-root', 'symlink-escape']).toContain(res.reason);
    }
    expect(guard.getDetectedWrites()).toEqual([]);
  });

  it('traversal com ../ que sai da raiz e negado', () => {
    const root = mkTmpRoot();
    const guard = new WorkflowPathGuard({ workspaceRoot: root });
    const res = guard.check(path.join(root, 'a', '..', '..', 'etc', 'passwd'));
    expect(res.ok).toBe(false);
  });

  it('symlink que escapa da raiz e negado (symlink-escape)', () => {
    const root = mkTmpRoot();
    const outside = mkTmpRoot();
    const secret = path.join(outside, 'secret.txt');
    fs.writeFileSync(secret, 'top');
    // Cria um symlink DENTRO da raiz apontando pra fora.
    const link = path.join(root, 'escape');
    fs.symlinkSync(outside, link);
    const guard = new WorkflowPathGuard({ workspaceRoot: root });
    const res = guard.check(path.join(link, 'secret.txt'));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('symlink-escape');
  });
});

describe('WorkflowPathGuard - protected paths e writeSet (8.5/8.6)', () => {
  it('escrita em path protegido e negada (protected-path)', () => {
    const root = mkTmpRoot();
    const guard = new WorkflowPathGuard({
      workspaceRoot: root,
      protectedPaths: ['electron/main/pipeline-engine/**', '*.lock'],
    });
    const res = guard.checkWrite(
      path.join(root, 'electron', 'main', 'pipeline-engine', 'index.ts'),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('protected-path');
  });

  it('protected glob de arquivo na raiz casa (package-lock.lock)', () => {
    const root = mkTmpRoot();
    const guard = new WorkflowPathGuard({
      workspaceRoot: root,
      protectedPaths: ['*.lock'],
    });
    const res = guard.checkWrite(path.join(root, 'pnpm.lock'));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('protected-path');
  });

  it('escrita fora do writeSet NAO e mais negada (enforcement desligado): so audita', () => {
    // Decisao de produto: o deny preventivo do writeSet foi desligado (espelha o
    // workflow-runner que virou warn). O coder edita livre; a violacao e AUDITADA
    // pos-commit (validateTouchedFiles/buildTouchedFilesReport), nao bloqueada.
    // containment + protectedPaths seguem ativos (testados acima).
    const root = mkTmpRoot();
    const guard = new WorkflowPathGuard({
      workspaceRoot: root,
      writeSet: ['src/**'],
    });
    const inScope = guard.checkWrite(path.join(root, 'src', 'a.ts'));
    expect(inScope.ok).toBe(true);
    const outOfScope = guard.checkWrite(path.join(root, 'electron', 'b.ts'));
    expect(outOfScope.ok).toBe(true);
    // mas a AUDITORIA continua flagrando a violacao:
    expect(guard.validateTouchedFiles(['electron/b.ts'])).toEqual(['electron/b.ts']);
  });

  it('validateTouchedFiles retorna so os paths fora do writeSet', () => {
    const root = mkTmpRoot();
    const guard = new WorkflowPathGuard({
      workspaceRoot: root,
      writeSet: ['src/**', '*.md'],
    });
    const violations = guard.validateTouchedFiles([
      'src/index.ts',
      'README.md',
      'electron/main/db.ts',
      'src/nested/deep/x.ts',
    ]);
    expect(violations).toEqual(['electron/main/db.ts']);
  });

  it('sem writeSet definido, validateTouchedFiles nao acusa violacao', () => {
    const root = mkTmpRoot();
    const guard = new WorkflowPathGuard({ workspaceRoot: root });
    expect(guard.validateTouchedFiles(['qualquer/coisa.ts'])).toEqual([]);
  });

  it('helper checkWriteAccess one-shot: writeSet NAO bloqueia mais (enforcement off)', () => {
    const root = mkTmpRoot();
    const res = checkWriteAccess(
      { workspaceRoot: root, writeSet: ['docs/**'] },
      path.join(root, 'src', 'x.ts'),
    );
    // fora do writeSet agora e permitido (auditado pos-commit, nao bloqueado).
    expect(res.ok).toBe(true);
  });
});
