/**
 * src/lib/handoff-to-orchestrator.ts
 *
 * Seam CENTRAL de "continuar no orquestrador" (renderer-only, PURO).
 * Reusado por todos os pipes (5 classicos + dynamic-workflow + futuros).
 *
 * Duas exportacoes principais:
 *  - buildHandoffPrompt(req, graph): monta a string contextual por familia via
 *    registry-map PROMPT_BUILDERS (chaves canonicas de PipelineType, fallback
 *    default runProjectPrompt). Copy PT-BR, identificadores em ingles, zero em-dash.
 *  - handoffToOrchestrator(req, beforeHandoff?, deps?): a sequencia fire-and-forget
 *    do clique (beforeHandoff -> ensureSession -> selectSession -> addRepository +
 *    attachSession -> indexacao CONDICIONAL -> setPendingChat{handoff} + setPage).
 *
 * SEM React, SEM zustand, SEM maquina de estados, SEM store/controller. As
 * dependencias de stores/preload sao INJETADAS pelo caller via deps (obrigatorio):
 * a HandoffButton (renderer) importa os stores ESTATICAMENTE (mesma instancia do
 * app) e monta as deps. A lib nao importa stores nem usa import dinamico (evita
 * instancias duplicadas de store, que quebravam setPage/setPendingChat).
 *
 * Ver SPEC spec-handoff-orchestrator.md (rev8) secoes 3 (D3/D3.1), 4, 5, 9.
 */

import type { PipelineType } from '../types/pipeline';
import type { LocalRepositoryRecord } from '../types/repo-graph';

// ---------------------------------------------------------------------------
// Tipos do request (discriminated union por `source`)
// ---------------------------------------------------------------------------

// PipelineType (src/types/pipeline.ts) =
//   'development' | 'development-v2' | 'security' | 'feature' | 'architecture-review'.
// NAO existe 'dev'; o valor canonico e 'development'.
export type PipelineHandoffType = PipelineType;

export interface PipelineHandoffRequest {
  source: 'pipeline';
  pipelineType: PipelineHandoffType;
  /** harness_projects.id */
  projectId: string;
  projectName: string;
  /** repo REAL a vincular; null => fallback que pede a pasta */
  projectPath: string | null;
  /** unico path citado no prompt; opcional */
  specPath?: string | null;
}

export interface WorkflowHandoffRequest {
  source: 'workflow';
  /** dynamic-workflow runId */
  projectId: string;
  projectName: string;
  /** definition.projectPath via run.projectPath; NUNCA worktreePath/inputJson; NUNCA '' */
  projectPath: string | null;
  /** run.baseBranch da entrega (NUNCA worktreeBranch) */
  branch?: string | null;
  /** de summarizeCloserWalkthrough (max 1200 chars) */
  workflowSummary?: string;
}

export type HandoffRequest = PipelineHandoffRequest | WorkflowHandoffRequest;

// ---------------------------------------------------------------------------
// Registry de PROMPTS
// ---------------------------------------------------------------------------

export interface GraphHint {
  state: 'ready' | 'stale' | 'unavailable';
}

type HandoffVariantKey =
  | 'pipeline:development'
  | 'pipeline:feature'
  | 'pipeline:development-v2'
  | 'pipeline:security'
  | 'pipeline:architecture-review'
  | 'workflow';

type PromptBuilder = (req: HandoffRequest, graph: GraphHint) => string;

const WORKFLOW_SUMMARY_MAX = 1200;

/** Rotulo legivel por familia (cabecalho comum). */
function readableLabel(req: HandoffRequest): string {
  return req.source === 'workflow' ? 'workflow' : req.pipelineType;
}

/**
 * Cabecalho comum compartilhado por todas as variantes.
 * `graph.state === 'unavailable'` so chega aqui no fallback sem-pasta; o caminho
 * COM pasta usa a frase NEUTRA unica (D3.1), independente de status.
 */
function commonHeader(req: HandoffRequest, graph: GraphHint): string {
  const lines: string[] = [];
  lines.push(
    `Projeto: ${req.projectName} (id ${req.projectId}, pipeline ${readableLabel(req)}).`,
  );
  if (req.projectPath) {
    lines.push(`Pasta do projeto: ${req.projectPath}.`);
  }
  if (graph.state === 'unavailable') {
    lines.push(
      'Observacao: este repositorio ainda nao foi indexado pelo CodeGraph. Trabalhe lendo os arquivos diretamente depois que voce me informar a pasta.',
    );
  } else {
    // Frase NEUTRA unica (serve para ready/stale/error/building): nao afirma que
    // o grafo esta garantido, entao nao mente se o build terminar em error (D3.1).
    lines.push(
      'O CodeGraph foi solicitado para este repositorio; se estiver disponivel no contexto, use-o antes de ler arquivos manualmente.',
    );
  }
  return lines.join('\n');
}

function specLine(req: HandoffRequest, prefix: string): string | null {
  if (req.source !== 'pipeline') return null;
  const specPath = req.specPath;
  if (!specPath) return null;
  return `${prefix} ${specPath}`;
}

// (a) development / feature / development-v2 - "o que preciso pra rodar"
function runProjectPrompt(req: HandoffRequest, graph: GraphHint): string {
  if (!req.projectPath) return fallbackNoPathPrompt(req, graph);
  const steps: string[] = [
    '1. Inspecione a pasta e descubra como rodar este projeto: gerenciador de pacotes, scripts de build/dev, variaveis de ambiente necessarias, e dependencias de sistema.',
    '2. Liste os comandos exatos, na ordem, para instalar dependencias, aplicar migracoes (se houver banco) e subir a aplicacao.',
    '3. Aponte qualquer configuracao obrigatoria (arquivos .env, segredos, servicos externos) que eu preciso preencher antes de rodar.',
  ];
  const spec = specLine(req, '4. Se existir, leia o documento de SPEC em');
  if (spec) {
    steps.push(`${spec} para entender o escopo entregue e o que validar.`);
  }
  return [
    commonHeader(req, graph),
    '',
    'Acabei de concluir um pipeline de desenvolvimento neste repositorio. Quero rodar o projeto localmente.',
    '',
    'Por favor:',
    ...steps,
    '',
    'Comece confirmando o estado do diretorio e o stack detectado. Depois me de o passo a passo para rodar.',
  ].join('\n');
}

// (b) security - "validar correcoes + vulnerabilidades fechadas"
function securityValidatePrompt(req: HandoffRequest, graph: GraphHint): string {
  if (!req.projectPath) return fallbackNoPathPrompt(req, graph);
  const steps: string[] = [
    '1. Localize o relatorio consolidado de seguranca deste pipeline no repositorio (procure em .lionclaw/pipelines/security/ ou em arquivos de audit/relatorio) para entender quais vulnerabilidades foram identificadas e quais correcoes deveriam ter sido aplicadas.',
  ];
  const spec = specLine(req, '2. Se existir, leia a SPEC em');
  if (spec) {
    steps.push(`${spec} com o detalhamento das correcoes.`);
  }
  steps.push(
    '3. Confirme, lendo o codigo, que cada correcao foi de fato aplicada e que as vulnerabilidades reportadas estao fechadas.',
  );
  steps.push(
    '4. Rode o build, os testes e as migracoes que existirem, e verifique que nada quebrou com as correcoes.',
  );
  steps.push(
    '5. Aponte qualquer correcao ausente, incompleta, ou que tenha introduzido regressao.',
  );
  return [
    commonHeader(req, graph),
    '',
    'Acabei de concluir um pipeline de SEGURANCA neste repositorio, que aplicou correcoes a partir de uma auditoria. Preciso que voce VALIDE a mudanca.',
    '',
    'Por favor:',
    ...steps,
    '',
    'Comece confirmando o estado do diretorio. Depois me de um veredito: as vulnerabilidades estao fechadas e o projeto continua integro?',
  ].join('\n');
}

// (c) architecture-review - "validar refactor + estrutura integra"
function archValidatePrompt(req: HandoffRequest, graph: GraphHint): string {
  if (!req.projectPath) return fallbackNoPathPrompt(req, graph);
  const steps: string[] = [
    '1. Localize as decisoes arquiteturais e o diagnostico deste pipeline no repositorio (procure em .lionclaw/pipelines/architecture-review/) para entender qual refactor foi decidido e por que.',
  ];
  const spec = specLine(req, '2. Se existir, leia a SPEC em');
  if (spec) {
    steps.push(`${spec} com o detalhamento da implementacao.`);
  }
  steps.push(
    '3. Confirme, lendo o codigo, que o refactor foi aplicado conforme as decisoes e que a estrutura nova esta integra (sem imports quebrados, sem dependencias circulares novas, sem codigo morto deixado para tras).',
  );
  steps.push(
    '4. Rode o build, os testes e as migracoes que existirem, e verifique que nada quebrou.',
  );
  steps.push(
    '5. Aponte qualquer divergencia entre o que foi decidido e o que foi implementado.',
  );
  return [
    commonHeader(req, graph),
    '',
    'Acabei de concluir um pipeline de REVISAO ARQUITETURAL neste repositorio, que aplicou um refactor estrutural. Preciso que voce VALIDE a mudanca.',
    '',
    'Por favor:',
    ...steps,
    '',
    'Comece confirmando o estado do diretorio. Depois me de um veredito: o refactor esta integro e o projeto continua funcionando?',
  ].join('\n');
}

// (d) workflow - entrega
function workflowPrompt(req: HandoffRequest, graph: GraphHint): string {
  if (!req.projectPath) return fallbackNoPathPrompt(req, graph);
  const lines: string[] = [commonHeader(req, graph)];
  if (req.source === 'workflow') {
    if (req.branch) {
      lines.push(`Branch da entrega: ${req.branch}.`);
    }
    const summary = (req.workflowSummary ?? '').trim();
    if (summary) {
      lines.push(`Resumo da entrega: ${summary.slice(0, WORKFLOW_SUMMARY_MAX)}`);
    }
  }
  lines.push('');
  lines.push(
    'Acabei de concluir um workflow neste repositorio. Quero continuar a partir da entrega.',
  );
  lines.push('');
  lines.push(
    'Por favor, confirme o estado do diretorio, me diga o que foi entregue e como rodar/validar localmente. Voce pode executar comandos, ler e editar arquivos.',
  );
  return lines.join('\n');
}

// Fallback sem pasta (req.projectPath == null): usa o bloco de grafo `unavailable`
// do commonHeader e pede a pasta. Aplicavel a pasta sumida (degrade do passo 3)
// e a um workflow sem definition.projectPath (improvavel).
function fallbackNoPathPrompt(req: HandoffRequest, _graph: GraphHint): string {
  return [
    commonHeader(req, { state: 'unavailable' }),
    '',
    'Concluo um pipeline mas nao tenho uma pasta de projeto resolvida para vincular. Me informe a pasta do projeto antes de mexer em arquivos.',
    '',
    'Depois me ajude a continuar: pode executar comandos, ler e editar arquivos. Comece confirmando o estado do diretorio assim que eu te passar o caminho.',
  ].join('\n');
}

const PROMPT_BUILDERS: Record<HandoffVariantKey, PromptBuilder> = {
  'pipeline:development': runProjectPrompt,
  'pipeline:feature': runProjectPrompt,
  'pipeline:development-v2': runProjectPrompt,
  'pipeline:security': securityValidatePrompt,
  'pipeline:architecture-review': archValidatePrompt,
  workflow: workflowPrompt,
};

const variantKey = (req: HandoffRequest): HandoffVariantKey =>
  req.source === 'workflow'
    ? 'workflow'
    : (`pipeline:${req.pipelineType}` as HandoffVariantKey);

export function buildHandoffPrompt(req: HandoffRequest, graph: GraphHint): string {
  const builder = PROMPT_BUILDERS[variantKey(req)] ?? runProjectPrompt; // fallback default
  return builder(req, graph);
}

// ---------------------------------------------------------------------------
// Sequencia fire-and-forget
// ---------------------------------------------------------------------------

/**
 * PURA o suficiente para teste: as dependencias de stores/preload sao injetaveis
 * por um objeto fino opcional; em producao usa os singletons reais.
 */
export interface HandoffDeps {
  /** chat:ensure-session */
  ensureSession(
    preferredSessionId?: string,
  ): Promise<{ sessionId: string } | { error: string }>;
  /** chat-store: reset + hidrata (idempotente, early-return se ja for X) */
  selectSession(sessionId: string): Promise<void>;
  /** retorna o RECORD completo (com { id, status }) para a lib decidir o build condicional */
  addRepository(path: string): Promise<LocalRepositoryRecord | { error: string }>;
  attachSession(
    sessionId: string,
    repoId: string,
  ): Promise<{ ok: true } | { error: string }>;
  build(repoId: string, sessionId: string): Promise<{ runId: string } | { error: string }>;
  /** codegraph sync (caso stale, D2.1 rev8) */
  update(repoId: string, sessionId: string): Promise<{ runId: string } | { error: string }>;
  setPendingChat(
    message: string,
    agentId: string | undefined,
    handoff?: { awaitRepoReady?: string; targetSessionId?: string },
  ): void;
  setPage(page: 'chat'): void;
  /** p/ preferredSessionId E targetSessionId (ancora de sessao) */
  currentSessionId(): string | null;
}

function isError(value: unknown): value is { error: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'error' in value &&
    typeof (value as { error: unknown }).error === 'string'
  );
}

// realDeps removido (bug de instancia duplicada): as deps reais sao injetadas
// pela HandoffButton (renderer), que importa os stores ESTATICAMENTE - mesma
// instancia do app. O import dinamico @vite-ignore anterior resolvia stores
// DUPLICADOS, entao setPage/setPendingChat batiam num app-store fantasma (sem
// navegacao, sem prompt). Ver fix pos-merge.

/**
 * Mapeia o status terminal do RECORD para o GraphHint da copy (so usado no
 * caminho COM pasta, onde a copy e NEUTRA de qualquer jeito - D3.1).
 */
function graphHintForStatus(status: LocalRepositoryRecord['status']): GraphHint {
  if (status === 'ready') return { state: 'ready' };
  if (status === 'stale') return { state: 'stale' };
  // absent/building/error: a copy NEUTRA cobre todos; usamos 'ready' como rotulo
  // de estado "com pasta" (nao afeta o texto, que e unico no caminho com pasta).
  return { state: 'ready' };
}

/**
 * Sequencia fire-and-forget do clique. ENCERRA na navegacao; nada sobrevive alem
 * do ChatPage (a espera-pelo-grafo vive la). Ver SPEC secao 4.
 *
 * 1. beforeHandoff (workflow finalize) PRIMEIRO -> aborta sem navegar em erro.
 * 2. ensureSession(preferredSessionId) -> X concreto.
 * 3. selectSession(X) -> reset + hidrata (idempotente).
 * 4. addRepository(projectPath) -> record; attachSession(X, record.id).
 *    {error} (validacao de PATH) -> degrada para fallback sem-pasta + navega.
 * 5. indexacao CONDICIONAL: absent/error -> build; stale -> update; ready -> nada.
 *    (disparado ANTES do setPage)
 * 6. setPendingChat(prompt, undefined, { awaitRepoReady, targetSessionId }) + setPage('chat').
 */
export async function handoffToOrchestrator(
  req: HandoffRequest,
  beforeHandoff: (() => Promise<{ ok: true } | { error: string }>) | undefined,
  deps: HandoffDeps,
): Promise<{ ok: true } | { error: string }> {
  const d = deps;

  // 1. beforeHandoff PRIMEIRO (workflow finalize). Aborta sem navegar em erro.
  if (beforeHandoff) {
    const pre = await beforeHandoff();
    if (isError(pre)) return { error: pre.error };
  }

  // 2. ensureSession -> X concreto.
  const preferred = d.currentSessionId() ?? undefined;
  const ensured = await d.ensureSession(preferred);
  if (isError(ensured)) {
    // Erro inline no card; NAO navega, NAO vincula.
    return { error: ensured.error };
  }
  const sessionId = ensured.sessionId;

  // 3. selectSession(X) -> reset + hidrata (idempotente).
  await d.selectSession(sessionId);

  // Caminho SEM pasta: degrada direto para fallback (sem repo-bind, sem handoff).
  if (req.projectPath == null) {
    const prompt = buildHandoffPrompt(req, { state: 'unavailable' });
    d.setPendingChat(prompt, undefined);
    d.setPage('chat');
    return { ok: true };
  }

  // 4. addRepository(projectPath) -> record; attachSession(X, record.id).
  const record = await d.addRepository(req.projectPath);
  if (isError(record)) {
    // engine so erra na validacao/canonicalizacao do PATH -> degrada para fallback
    // sem-pasta (prompt que pede a pasta), navega.
    const prompt = buildHandoffPrompt(req, { state: 'unavailable' });
    d.setPendingChat(prompt, undefined);
    d.setPage('chat');
    return { ok: true };
  }

  await d.attachSession(sessionId, record.id);

  // 5. indexacao CONDICIONAL pelo record.status (disparada ANTES do setPage).
  //    'ready' -> nada; 'stale' -> update; 'absent'/'error' -> build.
  //    startRun persiste status 'building' SINCRONO; rejeicao 'ja existe...' e benigna.
  if (record.status === 'stale') {
    await d.update(record.id, sessionId);
  } else if (record.status === 'absent' || record.status === 'error') {
    await d.build(record.id, sessionId);
  }
  // 'ready' (e 'building') nao disparam indexacao: o grafo ja reflete o codigo ou
  // ja ha um run em curso; o consumer do ChatPage espera o terminal.

  // 6. setPendingChat com a copy NEUTRA + ancora de repo + ancora de sessao; navega.
  const prompt = buildHandoffPrompt(req, graphHintForStatus(record.status));
  d.setPendingChat(prompt, undefined, {
    awaitRepoReady: record.id,
    targetSessionId: sessionId,
  });
  d.setPage('chat');
  return { ok: true };
}
