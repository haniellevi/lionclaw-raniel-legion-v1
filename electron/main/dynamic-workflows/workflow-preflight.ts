/**
 * workflow-preflight.ts (SPEC-010 S04)
 *
 * Matriz de capacidades por runtime (SPEC 8.7) como DADO + preflight obrigatorio
 * (8.7.1) + decisao do modo de workspace (8.6). Modulo PURO: cruza a policy do
 * node com o runtime do agente contra a matriz e bloqueia ANTES de chamar o
 * agente, com erro nomeado e sugestao. A deteccao git REAL fica em S05; aqui o
 * contrato/decisao recebe um probe injetado (`ProjectGitProbe`).
 *
 * Tudo que a matriz afirma sobre os executors esta validado contra
 * agent-runtime/tool-schemas.ts (6 builtins), permission-guard.ts (canUseTool /
 * GUARD_GATED_TOOLS) e codex-bridge.ts (sandbox por sessao) - consumidos por
 * LEITURA, nunca editados (zona protegida do BASELINE).
 *
 * specRefs: 8.1, 8.6, 8.7, 8.7.1, 8.7.2, 8.7.3, 8.8 (closer guard-capable),
 *           13.3.4 (veto lionclaw-user-question); AC-4, AC-19, AC-20; riscos 3,
 *           12, 13, 16, 17, 18.
 */

import type {
  DynamicWorkflowNodeAccess,
  DynamicWorkflowWorkspaceMode,
} from '../../../src/types/dynamic-workflow';
import type {
  NodePolicyGrants,
  PolicyEnforcementMechanism,
} from './workflow-policy';

/**
 * Runtimes de subagent que podem ser alvo de NODE (8.7). `lion-sdk` NAO aparece:
 * e runtime de orquestrador (chat), nunca de subagent. Espelha
 * `AgentConfig['runtime']` (src/types/index.ts:388) - o teste de DRIFT (risco 19)
 * compara este union com aquele.
 */
export type WorkflowNodeRuntime =
  | 'cloud'
  | 'zai'
  | 'minimax-tp'
  | 'codex'
  | 'kimi'
  | 'local'
  | 'external'
  | 'google-genai';

/** Familia de enforcement da matriz 8.7 (colunas da tabela). */
export type RuntimeFamily = 'claude-compatible' | 'codex' | 'local-family';

/**
 * Capacidades por runtime (8.7), como DADO. Cada campo responde "este runtime
 * cumpre esta garantia com mecanismo real?". A fonte de verdade do preflight.
 * Comentario obrigatorio: espelha a tabela 8.7 literalmente.
 */
export interface RuntimeCapabilities {
  family: RuntimeFamily;
  /** canUseTool disponivel (deny por chamada). Claude-compatible: sim; codex/local: nao. */
  canUseTool: boolean;
  /** Sandbox por node (codex: sim, via createCodexSession; demais: nao). */
  sandboxPerNode: boolean;
  /** Recebe MCP do Lion (server-level + tool-level). codex/local: nao. */
  mcp: boolean;
  /** Bash allowlist (allowedCommands) aplicavel. So Claude-compatible via canUseTool. */
  bashAllowlist: boolean;
  /** writeSet PREVENTIVO antes da escrita (nao so pos-hoc git diff). */
  writeSetPreventive: boolean;
  /** Abort/timeout por node honrado de fato no request. */
  abortPerNode: boolean;
  /**
   * Read-only REAL exequivel: Claude-compatible via guard, codex via sandbox,
   * local-family SO com o dispatcher do motor (8.7.3). Sem dispatcher coberto,
   * nem read-only e real nesses runtimes.
   */
  readOnlyEnforceable: boolean;
  /** Mecanismo de enforcement que entra no policyHash (8.7.1). */
  mechanism: PolicyEnforcementMechanism;
}

/**
 * Matriz 8.7 materializada. NAO e configuracao de usuario; e regra interna de
 * seguranca/compatibilidade. Comentario por linha citando a celula da tabela.
 */
export const RUNTIME_CAPABILITIES: Record<
  WorkflowNodeRuntime,
  RuntimeCapabilities
> = {
  // Coluna "cloud / zai / minimax-tp" da 8.7: canUseTool sim, sandbox nao
  // (guard cobre), MCP sim, bash allowlist sim, writeSet preventivo sim,
  // abort sim, read-only via guard.
  cloud: {
    family: 'claude-compatible',
    canUseTool: true,
    sandboxPerNode: false,
    mcp: true,
    bashAllowlist: true,
    writeSetPreventive: true,
    abortPerNode: true,
    readOnlyEnforceable: true,
    mechanism: 'canUseTool',
  },
  zai: {
    family: 'claude-compatible',
    canUseTool: true,
    sandboxPerNode: false,
    mcp: true,
    bashAllowlist: true,
    writeSetPreventive: true,
    abortPerNode: true,
    readOnlyEnforceable: true,
    mechanism: 'canUseTool',
  },
  'minimax-tp': {
    family: 'claude-compatible',
    canUseTool: true,
    sandboxPerNode: false,
    mcp: true,
    bashAllowlist: true,
    writeSetPreventive: true,
    abortPerNode: true,
    readOnlyEnforceable: true,
    mechanism: 'canUseTool',
  },
  // Coluna "codex" da 8.7: sem canUseTool (approvalPolicy never + auto-approve),
  // sandbox SIM por sessao (read-only/workspace-write via createCodexSession,
  // 8.7.2), nao recebe MCP do Lion, bash allowlist NAO aplicavel (shell
  // intrinseco), writeSet so pos-hoc, abort sim (signal em send/reply),
  // read-only via sandbox do CLI.
  codex: {
    family: 'codex',
    canUseTool: false,
    sandboxPerNode: true,
    mcp: false,
    bashAllowlist: false,
    writeSetPreventive: false,
    abortPerNode: true,
    readOnlyEnforceable: true,
    mechanism: 'codex-sandbox',
  },
  // Coluna "kimi" da 8.7: CLI-owned como o codex. Sem canUseTool (yoloMode
  // auto-aprova + PERM_BYPASS_NO_GUARD => guard nunca chamado), sandbox/workDir
  // do proprio CLI por sessao, recebe MCP do Lion via o gate per-session do
  // kimi-session-config (SPEC-011 §9) mas NAO o MCP server-level do codex; bash
  // allowlist NAO aplicavel (shell intrinseco do CLI), writeSet so pos-hoc, abort
  // sim (interrupt + close no signal), read-only via o proprio CLI. Mesmo
  // mecanismo de enforcement do codex (CLI-owned, nao Lion-guard).
  kimi: {
    family: 'codex',
    canUseTool: false,
    sandboxPerNode: true,
    mcp: false,
    bashAllowlist: false,
    writeSetPreventive: false,
    abortPerNode: true,
    readOnlyEnforceable: true,
    mechanism: 'codex-sandbox',
  },
  // Coluna "local / external / google-genai" da 8.7: sem canUseTool (loop sem
  // hook de guard), sem sandbox, MCP dropado pelo executor, allowBash negado
  // (sem allowlist confiavel), writeSet so com o dispatcher do motor, read-only
  // real SO com o dispatcher (8.7.3). Abort difere dentro da familia (ver
  // ABORT_OVERRIDES abaixo): google-genai tem abortSignal real; local/external
  // nao leem abortController hoje (timeout = parar de esperar).
  local: {
    family: 'local-family',
    canUseTool: false,
    sandboxPerNode: false,
    mcp: false,
    bashAllowlist: false,
    writeSetPreventive: true,
    abortPerNode: false,
    readOnlyEnforceable: true,
    mechanism: 'motor-dispatcher',
  },
  external: {
    family: 'local-family',
    canUseTool: false,
    sandboxPerNode: false,
    mcp: false,
    bashAllowlist: false,
    writeSetPreventive: true,
    abortPerNode: false,
    readOnlyEnforceable: true,
    mechanism: 'motor-dispatcher',
  },
  'google-genai': {
    family: 'local-family',
    canUseTool: false,
    sandboxPerNode: false,
    mcp: false,
    bashAllowlist: false,
    writeSetPreventive: true,
    // 8.7: google-genai passa abortSignal real ao SDK (diferente de
    // local/external puros). Override explicito sobre a familia.
    abortPerNode: true,
    readOnlyEnforceable: true,
    mechanism: 'motor-dispatcher',
  },
};

/**
 * Runtimes guard-capable (8.8): tem canal `canUseTool`, logo podem honrar o
 * guard PROPRIO do closer. Sem isso o preflight bloqueia o papel de closer.
 */
export const GUARD_CAPABLE_RUNTIMES: readonly WorkflowNodeRuntime[] = [
  'cloud',
  'zai',
  'minimax-tp',
];

/** true se o runtime e guard-capable (8.8). */
export function isGuardCapableRuntime(runtime: string): boolean {
  return (GUARD_CAPABLE_RUNTIMES as readonly string[]).includes(runtime);
}

/**
 * Resultado do preflight de UM node. `ok: false` carrega o erro NOMEADO
 * (8.7.1: "agent X runtime Y nao suporta Z para o node N") + sugestao + o
 * mecanismo que SERIA usado (entra no policyHash via deriveNodeExecutionPolicy).
 */
export interface PreflightOk {
  ok: true;
  runtime: WorkflowNodeRuntime;
  mechanism: PolicyEnforcementMechanism;
  /** Avisos nao-bloqueantes (ex: local/external sem abort mid-request). */
  warnings: string[];
}

export interface PreflightBlock {
  ok: false;
  nodeId: string;
  agentId?: string;
  runtime: string;
  /** Garantia faltante (read-only / workspace-write / bash-allowlist / mcp / abort / schema). */
  guarantee: string;
  message: string;
  suggestion: string;
}

export type PreflightResult = PreflightOk | PreflightBlock;

/** Entrada do preflight de node: grants do manifest + runtime resolvido do agente + papel. */
export interface PreflightNodeInput {
  grants: NodePolicyGrants;
  runtime: string;
  /** true quando o node concede `lionclaw-user-question` (13.3.4). */
  grantsUserQuestion?: boolean;
  /** Papel especial do agente: closer exige guard-capable (8.8). */
  role?: 'node' | 'closer';
}

function normalizeRuntime(runtime: string): WorkflowNodeRuntime | null {
  return runtime in RUNTIME_CAPABILITIES
    ? (runtime as WorkflowNodeRuntime)
    : null;
}

function suggestGuardCapable(): string {
  return `use um agente com runtime guard-capable (${GUARD_CAPABLE_RUNTIMES.join('/')})`;
}

/**
 * Preflight de UM node (8.7.1). Cruza a policy desejada (via grants) com a
 * matriz do runtime do agente e devolve OK (com mecanismo + avisos) ou BLOCK
 * (com erro nomeado). Nao executa nada; e a decisao de "pode rodar?".
 *
 * Regras de bloqueio:
 * - runtime desconhecido -> bloqueia;
 * - closer em runtime nao guard-capable -> bloqueia (8.8);
 * - read-only-estrito/writer em local-family sem dispatcher coberto: aqui o
 *   dispatcher do motor (S08) cobre o caso; assume-se coberto. allowBash
 *   continua negado nesses runtimes;
 * - node pede allowBash mas runtime nao tem bash allowlist -> bloqueia (so
 *   Claude-compatible aplica allowedCommands; codex/local/external nao);
 * - node workspace-write sem writeSet preventivo E sem sandbox (nunca ocorre na
 *   matriz atual, mas a checagem e explicita) -> bloqueia;
 * - node concede lionclaw-user-question em runtime sem MCP -> bloqueia (13.3.4);
 * - node concede MCP server mas runtime sem MCP -> aviso (o grant nao sobe).
 */
export function preflightNode(input: PreflightNodeInput): PreflightResult {
  const { grants, role = 'node' } = input;
  const runtime = normalizeRuntime(input.runtime);

  if (!runtime) {
    return {
      ok: false,
      nodeId: grants.nodeId,
      agentId: grants.agentId,
      runtime: input.runtime,
      guarantee: 'runtime-suportado',
      message: `agent ${grants.agentId ?? '?'} runtime ${input.runtime} nao e um runtime de node valido para o node ${grants.nodeId}`,
      suggestion: `use um runtime suportado (${Object.keys(RUNTIME_CAPABILITIES).join('/')})`,
    };
  }

  const caps = RUNTIME_CAPABILITIES[runtime];
  const warnings: string[] = [];
  const access: DynamicWorkflowNodeAccess = grants.access ?? 'read-only';

  // Closer (8.8): exige runtime guard-capable OU sandbox-per-node. Guard-capable
  // (cloud/zai/minimax-tp) honra o canUseTool git-first PROPRIO do closer. codex/kimi
  // NAO tem canUseTool, mas o SANDBOX por-node E a contenção equivalente (mesma logica
  // do allowBash dos coders: o sandbox do codex e a contenção, nao o canUseTool da
  // Lion). Sem nenhum dos dois (local/external) o closer segue bloqueado.
  if (role === 'closer' && !isGuardCapableRuntime(runtime) && !caps.sandboxPerNode) {
    return {
      ok: false,
      nodeId: grants.nodeId,
      agentId: grants.agentId,
      runtime,
      guarantee: 'closer-guard',
      message: `agent ${grants.agentId ?? '?'} runtime ${runtime} nao suporta o guard proprio do closer nem sandbox por-node para o node ${grants.nodeId}`,
      suggestion: suggestGuardCapable(),
    };
  }

  // read-only real: precisa ser exequivel por mecanismo (AC-4). Toda a matriz
  // atual marca readOnlyEnforceable=true (local-family via dispatcher S08), mas
  // a checagem e explicita para o dia em que um runtime nao cobrir.
  if (!caps.readOnlyEnforceable) {
    return {
      ok: false,
      nodeId: grants.nodeId,
      agentId: grants.agentId,
      runtime,
      guarantee: 'read-only',
      message: `agent ${grants.agentId ?? '?'} runtime ${runtime} nao suporta read-only real para o node ${grants.nodeId}`,
      suggestion: 'use cloud/zai/minimax-tp (guard) ou codex (sandbox)',
    };
  }

  // workspace-write: precisa de writeSet preventivo OU sandbox por node.
  if (access === 'workspace-write' && !caps.writeSetPreventive && !caps.sandboxPerNode) {
    return {
      ok: false,
      nodeId: grants.nodeId,
      agentId: grants.agentId,
      runtime,
      guarantee: 'workspace-write',
      message: `agent ${grants.agentId ?? '?'} runtime ${runtime} nao suporta workspace-write contido para o node ${grants.nodeId}`,
      suggestion: 'use um runtime com writeSet preventivo (cloud/zai/minimax-tp) ou sandbox (codex)',
    };
  }

  // allowBash: precisa de UM mecanismo de contencao do shell. Claude-compatible
  // aplica a allowlist `allowedCommands` via canUseTool (bashAllowlist); codex/kimi
  // contem o shell pelo SANDBOX por sessao (sandboxPerNode) - o CLI roda comando
  // DENTRO do sandbox workspace-write (approvalPolicy never), sem a allowlist do
  // Lion mas contido pelo proprio sandbox. So local/external (sem allowlist E sem
  // sandbox) ficam sem contencao alguma -> bloqueia. Sem isso, todo node coder
  // (workspace-write + allowBash para pnpm/build) em codex morria no preflight
  // ANTES do 'node iniciando', com worktree vazio (codex coder nunca desenvolvia).
  if (grants.allowBash === true && !caps.bashAllowlist && !caps.sandboxPerNode) {
    return {
      ok: false,
      nodeId: grants.nodeId,
      agentId: grants.agentId,
      runtime,
      guarantee: 'bash-allowlist',
      message: `agent ${grants.agentId ?? '?'} runtime ${runtime} nao contem Bash (sem allowlist allowedCommands nem sandbox por node) para o node ${grants.nodeId}`,
      suggestion: 'use cloud/zai/minimax-tp (allowlist) ou codex/kimi (sandbox), ou remova allowBash do node',
    };
  }

  // lionclaw-user-question (13.3.4): canal de pergunta de agente exige MCP.
  if (input.grantsUserQuestion && !caps.mcp) {
    return {
      ok: false,
      nodeId: grants.nodeId,
      agentId: grants.agentId,
      runtime,
      guarantee: 'user-question-mcp',
      message: `agent ${grants.agentId ?? '?'} runtime ${runtime} nao tem canal MCP para lionclaw-user-question no node ${grants.nodeId}`,
      suggestion: 'conceda perguntas de agente apenas a nodes cloud/zai/minimax-tp, ou remova o grant',
    };
  }

  // MCP server concedido em runtime sem MCP: nao bloqueia (o grant simplesmente
  // nao sobe, deny trivial 8.7), mas avisa para o manifest nao parecer enganoso.
  if ((grants.allowedMcpServers?.length ?? 0) > 0 && !caps.mcp) {
    warnings.push(
      `runtime ${runtime} nao recebe MCP do Lion; allowedMcpServers do node ${grants.nodeId} sera ignorado`,
    );
  }

  // abort mid-request: local/external puros nao cancelam request em voo.
  if (!caps.abortPerNode) {
    warnings.push(
      `runtime ${runtime} nao cancela request em voo; timeout do node ${grants.nodeId} apenas para de esperar (request pode continuar)`,
    );
  }

  return { ok: true, runtime, mechanism: caps.mechanism, warnings };
}

// ---------------------------------------------------------------------------
// Decisao do modo de workspace (SPEC 8.6) - contrato com probe injetado.
// A deteccao git REAL (commits / HEAD unborn / sem git) fica em S05; aqui so a
// regra que MAPEIA o estado para o modo + se precisa init/baseline.
// ---------------------------------------------------------------------------

/** Estado do projeto detectado por S05 (workflow-worktree.ts) e injetado aqui. */
export type ProjectGitState =
  | 'git-with-commits' // repo existente com codigo
  | 'git-unborn' // git init feito mas HEAD sem nenhum commit
  | 'empty-dir' // pasta vazia, sem git
  | 'code-no-git'; // pasta com codigo mas sem git

/** Probe injetavel que reporta o estado git do projectPath (impl real em S05). */
export type ProjectGitProbe = (projectPath: string) => ProjectGitState;

export interface WorkspaceModeDecision {
  mode: DynamicWorkflowWorkspaceMode;
  /** host precisa rodar `git init` antes de comecar. */
  requiresGitInit: boolean;
  /** host precisa de commit baseline (codigo pre-existente vira base recuperavel). */
  requiresBaselineCommit: boolean;
  /** ha merge pos-gate (so no modo run-worktree). */
  hasMergeGate: boolean;
  state: ProjectGitState;
  rationale: string;
}

/**
 * Decide o modo de workspace do run a partir do estado do projeto (8.6 tabela):
 *
 * | estado            | modo          | init | baseline | merge gate |
 * |-------------------|---------------|------|----------|------------|
 * | git-with-commits  | run-worktree  | nao  | nao      | sim        |
 * | git-unborn        | fresh-project | nao  | nao      | nao        |
 * | empty-dir         | fresh-project | sim  | nao      | nao        |
 * | code-no-git       | run-worktree  | sim  | sim      | sim        |
 *
 * O node NAO escolhe o modo; ele vem daqui (8.1/8.6). A disciplina de git do
 * host (8.6.1) vale igual nos dois modos.
 */
export function decideWorkspaceMode(
  projectPath: string,
  probe: ProjectGitProbe,
): WorkspaceModeDecision {
  const state = probe(projectPath);
  switch (state) {
    case 'git-with-commits':
      return {
        mode: 'run-worktree',
        requiresGitInit: false,
        requiresBaselineCommit: false,
        hasMergeGate: true,
        state,
        rationale:
          'repo existente com commits: checkout do usuario fica intocado; worktree + merge pos-gate (8.6.2)',
      };
    case 'git-unborn':
      return {
        mode: 'fresh-project',
        requiresGitInit: false,
        requiresBaselineCommit: false,
        hasMergeGate: false,
        state,
        rationale:
          'git sem commits (HEAD unborn): nada a proteger nem base pra divergir; run desenvolve direto na branch principal',
      };
    case 'empty-dir':
      return {
        mode: 'fresh-project',
        requiresGitInit: true,
        requiresBaselineCommit: false,
        hasMergeGate: false,
        state,
        rationale:
          'pasta vazia: host faz git init e o run desenvolve direto; sem worktree, sem merge gate',
      };
    case 'code-no-git':
      return {
        mode: 'run-worktree',
        requiresGitInit: true,
        requiresBaselineCommit: true,
        hasMergeGate: true,
        state,
        rationale:
          'codigo sem git: host faz git init + commit baseline e segue como repo existente (protecao de graca)',
      };
  }
}
