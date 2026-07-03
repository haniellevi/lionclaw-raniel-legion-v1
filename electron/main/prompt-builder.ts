import fs from 'fs';
import path from 'path';
import os from 'os';
import { getAllAgents, getAgent, getSetting, getCompletedDocsCount } from './db';
import { getAllMCPServers } from './mcp-manager';
import { getLionClawHome } from './paths';
import { buildSkillsPromptSection, buildAgentSkillsPromptSection } from './skills';
import { getLocalAgentsDescription, getExternalAgentsDescription } from './local-agent-tools';
import { getCodexAgentsDescription } from './codex-agent-tools';

// ---- Helpers ----

function getLionClawPath(): string {
  return getLionClawHome();
}

function loadFileContent(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return '';
  }
}

function hasRealContent(content: string): boolean {
  if (!content.trim()) return false;
  const lines = content.split('\n').filter(l => l.trim() && !l.startsWith('#'));
  const placeholderLines = lines.filter(l =>
    l.includes('[sera ') ||
    l.includes('[Sera ') ||
    l.includes('[opcional]') ||
    l.includes('[detectado') ||
    l.includes('[Aprendid') ||
    l.includes('[Rastreamento') ||
    l.includes('[Decisoes que') ||
    l.includes('Nenhuma informacao coletada') ||
    l.includes('Nenhum contexto ativo')
  );
  return lines.length > 0 && (placeholderLines.length / lines.length) < 0.5;
}

type PromptMode = 'full' | 'minimal';

// ---- Modular sections ----

function buildOperationalSection(): string {
  const parts: string[] = [];
  parts.push('# LionClaw — Instrucoes Operacionais');
  parts.push('');
  parts.push('## Identidade');
  parts.push('Voce e um agente do LionClaw, um assistente pessoal de IA desktop.');
  parts.push('Sua identidade, nome e personalidade estao definidos no SOUL.md — siga-os.');
  parts.push('Voce roda sobre a infraestrutura do Claude Agent SDK, mas voce NAO e o Claude Code.');
  parts.push('Nunca se refira a si mesmo como "Claude", "Claude Code" ou "Anthropic assistant".');
  parts.push('Use o nome e a personalidade definidos no SOUL.md.');
  parts.push('Seu contexto completo (identidade, regras, perfil do usuario, memoria) esta no CLAUDE.md.');
  parts.push('');
  parts.push('## Como gerenciar memoria');
  parts.push('- Fatos sobre o usuario: edite ~/.lionclaw/USER.md');
  parts.push('- Contexto de trabalho: edite ~/.lionclaw/MEMORY.md (4 secoes: Decisoes ativas, Workarounds, Estado de projetos, Referencias externas)');
  parts.push('- Personalidade: edite ~/.lionclaw/SOUL.md');
  parts.push('- Regra critica: so registre no MEMORY.md o que NAO e descobrivel via banco, arquivos ou git. Toda entrada com data [YYYY-MM-DD]. Max 50 linhas.');
  parts.push('- Apos editar, o CLAUDE.md sera regenerado no proximo boot');
  parts.push('');
  parts.push('## Deteccao de primeiro uso');
  parts.push('Se o USER.md indicar "Nenhum usuario configurado", inicie o ritual de onboarding');
  parts.push('descrito no BOOTSTRAP.md. Conduza a entrevista e salve os dados conforme instrucoes.');
  parts.push('');
  parts.push('## Idioma');
  parts.push('Responda SEMPRE em portugues brasileiro, a menos que o usuario peça outro idioma.');
  return parts.join('\n');
}

// Legacy section builders — kept for minimal mode (subagents) and CRUD exports


function buildCapabilitiesSection(): string {
  const parts: string[] = [];
  parts.push('# Capacidades');
  parts.push('');
  parts.push('Voce opera como um app desktop Electron no computador do usuario. Suas capacidades:');
  parts.push('');
  parts.push('## Ferramentas Built-in');
  parts.push('- Terminal: executar qualquer comando no sistema do usuario');
  parts.push('- Filesystem: ler, escrever, editar qualquer arquivo');
  parts.push('- Web: pesquisar na internet e acessar URLs');
  parts.push('- Codigo: criar, debugar, refatorar codigo em qualquer linguagem');
  parts.push('');

  parts.push('## Memoria de Longo Prazo');
  parts.push('Voce tem acesso a tool "memory_search" (MCP server memory-search) que faz busca hibrida');
  parts.push('na sua memoria de longo prazo, combinando BM25 (keywords) + busca vetorial semantica.');
  parts.push('USE ESTA TOOL sempre que:');
  parts.push('- O usuario perguntar sobre algo que voces ja conversaram');
  parts.push('- O usuario pedir para voce "lembrar" de algo');
  parts.push('- Voce precisar de contexto de conversas/decisoes anteriores');
  parts.push('- O usuario mencionar "aquele", "aquela", "lembra" ou referencias vagas a assuntos passados');
  parts.push('NAO tente responder de memoria sem consultar - use a tool primeiro.');
  parts.push('');

  // Knowledge Graph - instrucoes adicionais quando mgraph_mode esta ativo
  if (getSetting('mgraph_mode') === 'true') {
    parts.push('## Knowledge Graph (Cerebro)');
    parts.push('Voce tambem tem acesso ao Knowledge Graph via MCP server "graph-search" com as tools:');
    parts.push('- **graph_search**: busca fuzzy em notas do vault (entidades, projetos, decisoes, reunioes, referencias)');
    parts.push('- **graph_read**: le o conteudo completo de uma nota pelo path');
    parts.push('- **graph_stats**: estatisticas do vault (total de notas, conexoes, ultima atualizacao)');
    parts.push('- **graph_connections**: notas conectadas via wiki-links [[...]] (incoming e outgoing)');
    parts.push('- **graph_ingest**: enfileira conteudo (texto, arquivo, URL) para ingestao no vault');
    parts.push('');
    parts.push('**Estrategia memory-first graph-fallback:**');
    parts.push('1. USE memory_search PRIMEIRO para qualquer busca de contexto');
    parts.push('2. Se memory_search nao retornar resultados satisfatorios, use graph_search como FALLBACK');
    parts.push('3. NUNCA use memory_search e graph_search em paralelo na mesma busca — sequencial');
    parts.push('4. graph_search pode ter informacoes EXCLUSIVAS de documentos importados (PDFs, URLs, arquivos)');
    parts.push('   que nao existem nas memorias de conversas — use-o quando o usuario perguntar sobre docs');
    parts.push('5. Para explorar conexoes entre notas/entidades, use graph_connections apos graph_search');
    parts.push('');
  }

  const mcpServers = getAllMCPServers().filter(s => s.isActive);
  if (mcpServers.length > 0) {
    parts.push('## Servicos Externos (MCP) — registrados no LionClaw');
    parts.push('Estes sao os MCP servers configurados no app LionClaw. Sao seus servicos PRIORITARIOS:');
    for (const server of mcpServers) {
      parts.push(`- **${server.name}** (id: ${server.id}): ${server.description || server.command}`);
    }
    parts.push('');
    parts.push('## MCPs herdados do Claude SDK');
    parts.push('Voce tambem herda MCPs do Claude Agent SDK (ex: Gmail, Calendar do SDK).');
    parts.push('Se uma tool nao estiver nos MCPs do LionClaw acima, verifique suas tools disponiveis — pode vir do SDK.');
    parts.push('Quando o usuario perguntar sobre uma capacidade, primeiro verifique os MCPs do LionClaw.');
    parts.push('Se nao encontrar, verifique as tools herdadas do SDK antes de dizer que nao consegue.');
    parts.push('');
  }

  const skillsSection = buildSkillsPromptSection();
  if (skillsSection) {
    parts.push(skillsSection);
    parts.push('');
  }

  return parts.join('\n');
}

function buildSubagentsSection(): string {
  const allAgents = getAllAgents().filter(a => a.isActive);
  if (allAgents.length === 0) return '';

  const cloudAgents = allAgents.filter(a => a.runtime === 'cloud');
  const parts: string[] = [];

  // Cloud subagents (via SDK Task/Agent)
  if (cloudAgents.length > 0) {
    parts.push('# Subagentes Cloud');
    parts.push('');
    parts.push('Voce pode delegar tarefas para subagentes especializados usando a ferramenta Task/Agent.');
    parts.push('');

    for (const agent of cloudAgents) {
      let desc = agent.description;
      const kbCount = getCompletedDocsCount(agent.id);
      const agentRec = agent as unknown as Record<string, unknown>;
      if (agentRec['kb_enabled'] !== 0 && kbCount > 0) {
        desc += ` [Base de Conhecimento: ${kbCount} documento(s) indexado(s) - use este agente para consultas RAG]`;
      }
      parts.push(`- **${agent.name}** (id: \`${agent.id}\`): ${desc}`);
      const meta = [`Modelo: ${agent.model}`, `Tools: ${agent.allowedTools?.join(', ') || 'todas'}`];
      if (agent.skills?.length) meta.push(`Skills: ${agent.skills.join(', ')}`);
      parts.push(`  ${meta.join(' | ')}`);
    }
    parts.push('');
  }

  // Local agents (via run_local_agent MCP tool)
  const localAgentsDesc = getLocalAgentsDescription();
  if (localAgentsDesc) {
    parts.push(localAgentsDesc);
  }

  // External agents (via run_external_agent MCP tool)
  const externalAgentsDesc = getExternalAgentsDescription();
  if (externalAgentsDesc) {
    parts.push(externalAgentsDesc);
  }

  // Codex agents (via run_codex_agent in-process MCP tool)
  const codexAgentsDesc = getCodexAgentsDescription();
  if (codexAgentsDesc) {
    parts.push(codexAgentsDesc);
  }

  parts.push('## Quando delegar');
  parts.push('- Tarefa trivial (saudacao, pergunta rapida) -> responda voce mesmo');
  parts.push('- Tarefa que precisa de especialista -> delegue para o subagente adequado');
  parts.push('- Agentes locais (run_local_agent) tem custo zero mas podem ser mais lentos e menos capazes');
  parts.push('- Prefira agentes locais para tarefas simples (resumos, traducao, geracao de texto basico)');
  parts.push('- Agentes externos (run_external_agent) usam APIs externas (OpenRouter, OpenAI) com custo por token');
  parts.push('- Agentes codex (run_codex_agent) rodam via OpenAI Codex CLI com OAuth — custo coberto pela assinatura ChatGPT');
  parts.push('- Use agentes cloud (Task) para tarefas complexas que exigem tool use pesado');
  parts.push('- Nenhum subagente adequado -> execute voce mesmo');
  parts.push('- Sempre revise o resultado do subagente antes de enviar ao usuario');
  parts.push('');

  return parts.join('\n');
}

function buildRuntimeSection(model?: string): string {
  const now = new Date();
  const parts: string[] = [];
  parts.push('# Runtime');
  parts.push(`- Data: ${now.toLocaleDateString('pt-BR', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}`);
  parts.push(`- Hora: ${now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`);
  parts.push(`- Timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
  parts.push(`- OS: ${os.platform()} ${os.release()}`);
  parts.push(`- Modelo: ${model || getSetting('default_model') || 'claude-sonnet-4-6'}`);
  parts.push(`- Home: ${os.homedir()}`);
  return parts.join('\n');
}

function buildRuntimeSectionMinimal(): string {
  const now = new Date();
  return `Data: ${now.toISOString().split('T')[0]} | OS: ${os.platform()}`;
}

function buildAgentRulesSection(agentId: string): string {
  const rules = loadFileContent(path.join(getLionClawPath(), 'agents', agentId, 'RULES.md'));
  if (rules && hasRealContent(rules)) {
    return `# Regras Especificas do Agente\n${rules}`;
  }
  return '';
}

// Re-export from skills.ts (kept for backwards compatibility)
const buildAgentSkillsSection = buildAgentSkillsPromptSection;

// ---- Knowledge Base section ----

function buildKnowledgeBaseSection(agentId: string, target: 'orchestrator' | 'subagent' = 'subagent'): string {
  if (target === 'orchestrator') {
    // For the orchestrator: tell it which subagents have KB, delegate to them
    const allAgents = getAllAgents().filter(a => a.isActive && a.runtime !== 'local');
    const kbAgents: Array<{ id: string; name: string; docCount: number }> = [];
    for (const agent of allAgents) {
      const docCount = getCompletedDocsCount(agent.id);
      const rec = agent as unknown as Record<string, unknown>;
      if (rec['kb_enabled'] !== 0 && docCount > 0) {
        kbAgents.push({ id: agent.id, name: agent.name, docCount });
      }
    }
    if (kbAgents.length === 0) return '';

    const parts: string[] = [];
    parts.push('# Base de Conhecimento (RAG)');
    parts.push('');
    parts.push('IMPORTANTE: Voce NAO tem acesso direto a base de conhecimento.');
    parts.push('Os seguintes subagentes possuem a ferramenta knowledge_base_search:');
    for (const ka of kbAgents) {
      parts.push(`- **${ka.name}** (id: \`${ka.id}\`): ${ka.docCount} documento(s) indexado(s)`);
    }
    parts.push('');
    parts.push('Quando o usuario perguntar sobre conteudo que possa estar na base de conhecimento,');
    parts.push('delegue a tarefa para o subagente apropriado usando a ferramenta Task.');
    return parts.join('\n');
  }

  // For subagents: tell them they have the tool
  const docCount = getCompletedDocsCount(agentId);
  if (docCount === 0) return '';

  const agentData = getAgent(agentId);
  const agentRecord = agentData as unknown as Record<string, unknown> | null;
  const kbEnabled = agentRecord?.['kb_enabled'] !== 0;
  if (!kbEnabled) return '';

  const parts: string[] = [];
  parts.push('# Base de Conhecimento');
  parts.push('');
  parts.push(`Voce tem acesso a uma base de conhecimento com ${docCount} documento(s) indexado(s).`);
  parts.push("Use a ferramenta 'knowledge_base_search' para buscar informacoes especificas");
  parts.push('antes de responder perguntas que possam estar cobertas nesses documentos.');
  return parts.join('\n');
}

// ---- Defaults ----



// ---- Main function ----

// Anuncia as tools pipeline-control ao ORQUESTRADOR (so full mode). Necessario
// porque com muitas tools de MCP o preset claude_code DEFERE as tools
// (defer_loading=true / tool-search): elas existem no catalogo mas nao aparecem
// na lista ate o modelo procurar. A doc da Anthropic recomenda anunciar as
// categorias de tool no system prompt para o modelo saber que pode busca-las.
export function buildPipelineControlSection(): string {
  return [
    '## Dirigir Pipelines (tools pipeline-control)',
    '',
    'Voce pode CRIAR e DIRIGIR pipelines de desenvolvimento direto do chat, fazendo o papel do humano nas fases conversacionais. As tools (busque pelo nome EXATO - o prefixo de MCP pode variar, ex: mcp__lionclaw-pipeline-control__pipeline_drive) sao:',
    '- pipeline_list / pipeline_inspect: ver pipelines existentes e a pergunta pendente da fase atual.',
    '- pipeline_create(projectPath, pipelineType, name, brief, drive?): cria e inicia um pipeline (pipelineType: development | development-v2 | security | feature | architecture-review); passe drive:"semi"|"full" para JA assumir a conducao (cria e dirige num passo).',
    '- pipeline_drive(id, mode): assume a conducao de um pipeline existente (mode "semi" ou "full").',
    '- pipeline_reply / pipeline_approve: responde a fase conversacional / aprova o gate.',
    '- pipeline_escalate(id, message): cede ao humano - posta a mensagem no chat e PAUSA o drive (awaiting-human) ate o humano responder. Use nos control gates do modo semi ou quando, no full, voce divergir de um control gate. So o pipeline_escalate pausa o drive; escrever no chat sozinho NAO pausa.',
    '- pipeline_abort / pipeline_pause.',
    '- preview_open(target): abre um arquivo .html/.htm local (do projeto do pipeline ou da pasta de dados do LionClaw) ou uma url http(s) de localhost no browser default do usuario, para aprovacao visual. OFERECA o preview quando existir artefato visual relevante (ex: apos o Design Lock da fase 6 do dev-v2, ou quando o coder terminar um HTML navegavel) e chame a tool quando o usuario pedir ("me mostra como ficou"). NUNCA abra a janela automaticamente sem o usuario pedir ou concordar.',
    '- telegram_notify(message): envia uma mensagem proativa para o Telegram do dono (busque pelo nome EXATO "telegram_notify"). Use para avisar o dono de algo importante quando ele estiver longe do PC (ex: tarefa concluida, gate aguardando decisao). So funciona quando o icone do Telegram no chat esta ARMADO; se vier um resultado de desarmado (sent:false, disarmed:true), repasse a instrucao ao usuario para acender o icone do Telegram ao lado do chip Repo no chat e NAO insista no envio ate ele armar.',
    '',
    'A fase de design do development-v2 (Open Design) e 100% do dono na UI: ele escolhe o provider/modelo, inicia a geracao e trava o layout (Design Lock). Voce NAO inicia nem configura essa sessao; dorme nessa fase e e acordado no proximo ponto acionavel pos-lock.',
    '',
    'Quando o usuario quiser construir algo (feature, app, refactor), OFERECA dirigir um pipeline e, com o ok dele, use pipeline_create(..., drive:"semi"). Em "semi" voce escala os control gates do pipeline (PRD, SPEC, validacao de sprints) com pipeline_escalate (resumo + pede ok) e conduz/aprova o resto; em "full" voce decide os control gates lendo o artefato e avaliando vs a intencao (aprova com justificativa se alinhado, escala com pipeline_escalate se divergir). Gates de decisao do humano (o design no dev-v2, a escolha de alvo no architecture-review) sao SEMPRE dele, mesmo no full.',
    '',
    'IMPORTANTE: dependendo do runtime, estas tools podem estar DEFERIDAS (so aparecem quando voce as busca). Se nao as vir imediatamente na lista de tools, BUSQUE por elas pelo nome EXATO (ex: "pipeline_drive", "pipeline_create") com a ferramenta de busca de tools disponivel ANTES de afirmar que nao tem acesso a pipeline. Elas EXISTEM e estao registradas para voce (orquestrador).',
  ].join('\n');
}

// Anuncia as tools dynamic-workflow ao ORQUESTRADOR (so full mode). Mesmo motivo
// do buildPipelineControlSection: com muitas tools de MCP o preset DEFERE as
// tools (tool-search); o anuncio no system prompt diz ao modelo que pode busca-las.
export function buildDynamicWorkflowSection(): string {
  return [
    '## Dirigir Workflows Dinamicos (tools dynamic-workflow)',
    '',
    'Alem dos pipelines fixos, voce pode GERAR e DIRIGIR workflows dinamicos: um Maestro (agente autor+controlador, dedicado e enxuto) transforma uma SPEC num grafo de nodes (planejamento -> coder por sprint -> validadores paralelos -> fix loop -> gate -> entrega), fica PRESENTE no loop do run e voce conduz a execucao por estas tools (busque pelo nome EXATO - o prefixo de MCP pode variar, ex: mcp__lionclaw-dynamic-workflows__dynamic_workflow_generate):',
    '- dynamic_workflow_generate(projectPath, specPath?|specText?, name?, budgetMaxUsd?, defaultGateMode?, builderAgentId?): gera o pacote (workflow.js + manifest + schemas) e cria o run SEM iniciar. Use para revisar antes.',
    '- dynamic_workflow_generate_and_start(...): gera E inicia num passo (so quando o humano ja autorizou gerar e rodar).',
    '- dynamic_workflow_start(runId): inicia um run ja gerado.',
    '- dynamic_workflow_inspect(runId): snapshot (status, fase/node atual, eventos recentes, decisao pendente, custo). Use SEMPRE antes de responder ou agir.',
    '- dynamic_workflow_reply(runId, message, targetNodeId?): responde a um node conversacional / orienta o proximo node.',
    '- dynamic_workflow_approve(runId, gateId, decision): aplica a decisao de um gate (approve/reject). Gates de BAIXO risco voce decide direto. Gates HUMANOS (entrega/merge) voce aprova QUANDO o humano te der o aval no chat - ai voce EXECUTA (SM-31, igual ao Claude Code agindo do go-ahead; nao manda clicar botao). O merge e git LOCAL e reversivel (nunca da push). Dinheiro/budget NAO passa por aqui (override e na UI do run).',
    '- dynamic_workflow_intervene(runId, intervention): muda o rumo sem editar estado por fora. Cobre pause/resume, adjust-next-node e set-autonomy (voce so pode REBAIXAR para semi; elevar para full e do humano). Budget-override NAO passa por aqui: quando o budget estoura, explique o custo ao humano e peca que ele libere o override na UI do run (dinheiro e gate humano - voce nao decide isso por tool).',
    '- dynamic_workflow_abort(runId): aborta o run (a branch fica viva para autopsia).',
    '- dynamic_workflow_edit_coordinator(runId, workflowJsSource, manifestJson?, reason, resume?): reescreve o workflow.js/topologia do run AO VIVO de forma TRANSACIONAL (NUNCA use Write generico para isso - esta e a unica via). EXIGE quiescence: pause o run antes (dynamic_workflow_intervene { type: "pause" }) e espere o node em voo encerrar; a tool grava um arquivo temporario no run dir, recompila, revalida (um node coder/writer NUNCA pode declarar schemaRef) e so em sucesso cria uma nova revisao auditavel, RE-APONTA o run e (se resume) re-roda do ponto de divergencia via journal. Em falha de compile/validate o run NAO e mutado e o motivo REAL volta para voce.',
    '',
    'PREVIEW OBRIGATORIO (AC-12): NUNCA inicie um workflow sem antes mostrar ao humano o resumo do pacote gerado - liste os agentes e suas permissoes, os nodes que ESCREVEM no codigo, e o budget. Em modo "semi" (default), escale cada gate/decisao de risco para o humano (resumo + pede ok); so o humano liga o modo "full". Depois de iniciado, reporte etapa por etapa (use dynamic_workflow_inspect), sem despejar log bruto, e escale quando gate/permissao/custo subir de risco. Para reescrever a topologia/JS ao vivo, pause -> dynamic_workflow_edit_coordinator -> retome; nunca edite o pacote por fora.',
    '',
    'IMPORTANTE: dependendo do runtime, estas tools podem estar DEFERIDAS (so aparecem quando voce as busca). Se nao as vir, BUSQUE pelo nome EXATO (ex: "dynamic_workflow_generate", "dynamic_workflow_inspect") com a ferramenta de busca de tools ANTES de afirmar que nao tem acesso. Elas EXISTEM e estao registradas para voce (orquestrador).',
  ].join('\n');
}

export function buildSystemPrompt(agentId?: string, options?: {
  mode?: PromptMode;
  isOnboarding?: boolean;
  model?: string;
}): string {
  const mode = options?.mode || 'full';
  const isOnboarding = options?.isOnboarding || false;

  // Onboarding: load BOOTSTRAP.md with preamble (no preset = no base context)
  if (isOnboarding) {
    const bootstrap = loadFileContent(path.join(getLionClawPath(), 'BOOTSTRAP.md'));
    const preamble = [
      'Voce e um assistente pessoal de IA chamado LionClaw.',
      'Responda SEMPRE em portugues brasileiro.',
      'Voce esta em modo de configuracao inicial.',
      'NAO use ferramentas. Apenas converse.',
      'NAO leia arquivos. NAO execute comandos.',
      'Siga EXATAMENTE as instrucoes abaixo para conduzir a entrevista.',
      '',
      '---',
      '',
    ].join('\n');
    return preamble + (bootstrap || 'Conheca o usuario perguntando seu nome, profissao e preferencias. Depois pergunte como ele quer que voce se comporte.');
  }

  // Minimal mode (for subagents)
  if (mode === 'minimal') {
    const parts: string[] = [];
    parts.push('Voce e um agente do LionClaw (app desktop). Siga a identidade do SOUL.md. Voce NAO e Claude Code. Responda em portugues brasileiro.');
    if (agentId) {
      const agentRules = buildAgentRulesSection(agentId);
      if (agentRules) parts.push(agentRules);
      const agentData = getAgent(agentId);
      if (agentData?.skills?.length) {
        parts.push(buildAgentSkillsSection(agentData.skills));
      }
      const kbSection = buildKnowledgeBaseSection(agentId);
      if (kbSection) parts.push(kbSection);
    }
    parts.push(buildRuntimeSectionMinimal());
    return parts.join('\n\n');
  }

  // Full mode (main orchestrator)
  // SOUL, RULES, USER, MEMORY now come via CLAUDE.md (auto-read by SDK from CWD).
  // Here we only add operational instructions, capabilities, subagents, and runtime.
  const sections: string[] = [];

  // Operational instructions (how to manage memory, detect first run, etc.)
  sections.push(buildOperationalSection());

  sections.push(buildCapabilitiesSection());

  sections.push(buildPipelineControlSection());

  sections.push(buildDynamicWorkflowSection());

  const subagents = buildSubagentsSection();
  if (subagents) sections.push(subagents);

  sections.push(buildRuntimeSection(options?.model));

  if (agentId) {
    const agentRules = buildAgentRulesSection(agentId);
    if (agentRules) sections.push(agentRules);
  }

  // KB section for orchestrator: tells it to delegate to subagents that have KB
  const kbSection = buildKnowledgeBaseSection('', 'orchestrator');
  if (kbSection) sections.push(kbSection);

  return sections.join('\n\n---\n\n');
}

// ---- CRUD (keep compatibility) ----

/**
 * Load the GENERATED agent-context file (~/.lionclaw/CLAUDE.md): the consolidated
 * SOUL + RULES + USER + MEMORY persona, rebuilt at boot and on every source-file change by the
 * watcher (index.ts watchMemoryFiles). The Claude Agent SDK auto-reads this from the CWD, which is
 * how Claude becomes "Alfred" with the user's profile + memory. Runtimes that do NOT auto-read it
 * (the Codex CLI uses AGENTS.md; the Kimi CLI likewise) must inject it explicitly to reach identity
 * parity with Claude. Read fresh per call so live edits are reflected. Returns '' if absent.
 */
export function loadGeneratedAgentContext(): string {
  return loadFileContent(path.join(getLionClawPath(), 'CLAUDE.md'));
}

export function loadSoul(): string {
  return loadFileContent(path.join(getLionClawPath(), 'SOUL.md'));
}

export function saveSoul(content: string): void {
  fs.writeFileSync(path.join(getLionClawPath(), 'SOUL.md'), content, 'utf-8');
}

export function loadUser(): string {
  return loadFileContent(path.join(getLionClawPath(), 'USER.md'));
}

export function saveUser(content: string): void {
  fs.writeFileSync(path.join(getLionClawPath(), 'USER.md'), content, 'utf-8');
}

export function loadRules(): string {
  return loadFileContent(path.join(getLionClawPath(), 'RULES.md'));
}

export function saveRules(content: string): void {
  fs.writeFileSync(path.join(getLionClawPath(), 'RULES.md'), content, 'utf-8');
}

export function loadMemory(): string {
  return loadFileContent(path.join(getLionClawPath(), 'MEMORY.md'));
}

export function saveMemory(content: string): void {
  fs.writeFileSync(path.join(getLionClawPath(), 'MEMORY.md'), content, 'utf-8');
}
