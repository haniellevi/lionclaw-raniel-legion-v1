/**
 * dreaming-turn-engine.ts
 *
 * Turn-Based Dreaming Engine: audita o MEMORY.md a cada N interacoes
 * user-assistant concluidas. Propoe APENAS REMOVE/UPDATE de entradas
 * existentes — NUNCA ADD. Fail-safe identico ao gate cobre todos os
 * caminhos de falha.
 *
 * Sprint 3 da SPEC-DREAMING-TURN-BASED.
 * Entrega: runTurnDreaming + saveTurnDreamingReport + tipos.
 *
 * Sprint 4 da SPEC-DREAMING-TURN-BASED.
 * Entrega: maybeRunTurnDreaming / runTurnDreamingAndCommit /
 *          collectRecentTurns / applyTurnDreamingResult /
 *          emitDreamingStatus / recordCompletedMainChatTurn.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { BrowserWindow } from 'electron';
import { getLionClawHome } from './paths';
import { createLogger } from './logger';
import {
  runStructuredMemoryLlm,
  tryWithMemoryGateLock,
  applyMemoryUpdates,
} from './memory-pipeline';
import {
  getDb,
  getSession,
  getSetting,
  getDreamingState,
  getDreamingTurnInterval,
  incrementTurnCount,
  resetTurnCount,
  setLastTurnRunAt,
  incrementTotalTurnRuns,
  incrementTotalTurnFailsafes,
} from './db';
import type {
  MemorySection,
  GateOutputQuarantineItem,
  GateOutputDiscardedItem,
  LlmInvoker,
} from './dreaming-gate';

const logger = createLogger('dreaming-turn-engine');

// ---------------------------------------------------------------------------
// Tipos exportados (copia literal da SPEC §4.3)
// ---------------------------------------------------------------------------

export interface TurnUpdateItem {
  oldText: string;      // texto exato a substituir (line-match)
  newText: string;      // texto novo (com [YYYY-MM-DD] atualizado)
  section: MemorySection;
}

export interface TurnDreamingResult {
  apply: { remove: string[]; update: TurnUpdateItem[] }; // SEM add
  quarantine: GateOutputQuarantineItem[];
  discarded: GateOutputDiscardedItem[];
  report: string;
  failSafeTriggered: boolean;
  failSafeReason?: 'timeout' | 'json_parse_error' | 'llm_error' | 'skill_md_missing';
  skipped?: 'memory_too_small' | 'cooldown' | 'lock_busy' | 'disabled';
}

export interface TurnDreamingInput {
  recentTurns: Array<{ role: 'user' | 'assistant'; content: string }>;
  currentMemoryMd: string;
  currentUserMd: string;
  // sessionId omitido — ja foi resolvido em camada superior (Sprint 4)
}

export interface RunTurnDreamingOptions {
  invoker?: LlmInvoker;
  timeoutMs?: number; // default 30000
}

// ---------------------------------------------------------------------------
// Shape que o LLM deve retornar (sem report/failSafe* — adicionados pelo codigo)
// ---------------------------------------------------------------------------

interface LlmTurnOutput {
  apply: {
    remove: string[];
    update: Array<{ oldText: string; newText: string; section: string }>;
    add?: unknown[]; // presente quando modelo ignora instrucao — descartado
  };
  quarantine: GateOutputQuarantineItem[];
  discarded: GateOutputDiscardedItem[];
}

// ---------------------------------------------------------------------------
// Helpers internos
// ---------------------------------------------------------------------------

const VALID_SECTIONS: ReadonlySet<MemorySection> = new Set<MemorySection>([
  'decisoes_ativas',
  'workarounds',
  'estado_de_projetos',
  'referencias_externas',
]);

function buildFailSafeResult(
  reason: 'timeout' | 'json_parse_error' | 'llm_error' | 'skill_md_missing',
  extraInfo?: string,
): TurnDreamingResult {
  // Em fail-safe de turn-based: turn-based audita MEMORY.md (nao candidatos novos).
  // Logo quarantine fica vazio — nao ha candidatos que precisem ser quarentenados.
  const extra = extraInfo ? `\n\nDetalhe: ${extraInfo}` : '';
  const report = [
    `# Turn-Based Dreaming - Fail-Safe Acionado`,
    ``,
    `**Motivo:** \`${reason}\`${extra}`,
    ``,
    `Nenhuma alteracao foi aplicada ao MEMORY.md.`,
  ].join('\n');

  return {
    apply: { remove: [], update: [] },
    quarantine: [],
    discarded: [],
    report,
    failSafeTriggered: true,
    failSafeReason: reason,
  };
}

function buildSuccessReport(output: LlmTurnOutput): string {
  const removeLines =
    output.apply.remove.length > 0
      ? output.apply.remove.map((l) => `- ${l}`).join('\n')
      : '_nenhuma_';

  const updateLines =
    output.apply.update.length > 0
      ? output.apply.update
          .map((u) => `- [${u.section}] "${u.oldText}" -> "${u.newText}"`)
          .join('\n')
      : '_nenhuma_';

  const quarantineLines =
    output.quarantine.length > 0
      ? output.quarantine.map((q) => `- ${q.text} _(${q.reason})_`).join('\n')
      : '_nenhuma_';

  const discardedLines =
    output.discarded.length > 0
      ? output.discarded.map((d) => `- ${d.text} _(${d.reason})_`).join('\n')
      : '_nenhuma_';

  return [
    `# Turn-Based Dreaming - Relatorio de Auditoria`,
    ``,
    `## Aplicado`,
    `### Remover`,
    removeLines,
    `### Atualizar`,
    updateLines,
    ``,
    `## Quarentena`,
    quarantineLines,
    ``,
    `## Descartados`,
    discardedLines,
  ].join('\n');
}

function formatToday(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function buildPrompt(skillMd: string, input: TurnDreamingInput): string {
  const turnsText = input.recentTurns
    .map((t) => `[${t.role}] ${t.content.slice(0, 2000)}`)
    .join('\n\n');
  const today = formatToday();

  return `[TURN_DREAMING_INSTRUCTIONS]
Voce e um auditor de memoria. Sua tarefa: identificar entradas OBSOLETAS no
MEMORY.md a luz das conversas recentes. Proponha APENAS REMOVE ou UPDATE
de entradas existentes. NUNCA proponha ADD.

[TODAY]
A data de hoje e ${today}. SEMPRE use esta data exata em qualquer tag [YYYY-MM-DD]
que voce escreva em apply.update[].newText. NAO invente datas baseado no seu
conhecimento pre-treino — use APENAS a data fornecida acima.

USE APENAS estas regras da skill abaixo:
  - Regras de REMOVE Automatico (REMOVE 1-10)
  - Regras de Seguranca

IGNORE COMPLETAMENTE estas secoes da skill (sao standalone ou do gate):
  - "Fase 1: Coleta" (recentTurns ja chegam prontos)
  - "Fase 2-5"
  - Regras de ADD (turn-based NUNCA adiciona)
  - Mencao a USER.md como destino de escrita (apenas leitura para anti-duplicata)
  - Mencao a graph_ingest
  - Mencao a cron semanal
  - Secao "## Modelo"

Retorne APENAS JSON valido no schema abaixo. Sem texto adicional, sem markdown code fence.

[SKILL_RULES]
${skillMd}

[CURRENT_MEMORY_MD]
${input.currentMemoryMd}

[CURRENT_USER_MD = so leitura, anti-duplicata]
${input.currentUserMd}

[RECENT_TURNS]
${turnsText}

[JSON_SCHEMA_OUTPUT]
Retorne um objeto JSON com esta estrutura exata:
{
  "apply": {
    "remove": ["linha exata do MEMORY.md a remover"],
    "update": [
      {
        "oldText": "texto exato a substituir (line-match)",
        "newText": "texto novo (com [YYYY-MM-DD] atualizado)",
        "section": "decisoes_ativas" | "workarounds" | "estado_de_projetos" | "referencias_externas"
      }
    ]
  },
  "quarantine": [
    { "text": "string", "reason": "string", "proposed_section": "decisoes_ativas" | "workarounds" | "estado_de_projetos" | "referencias_externas" }
  ],
  "discarded": [
    { "text": "string", "reason": "string" }
  ]
}

IMPORTANTE: NUNCA inclua apply.add — turn-based NAO adiciona memoria nova.
Retorne JSON puro, sem markdown, sem comentarios.`;
}

// ---------------------------------------------------------------------------
// runTurnDreaming
// ---------------------------------------------------------------------------

/**
 * Executa a auditoria LLM do MEMORY.md baseada nos turnos recentes.
 * Propoe apenas REMOVE/UPDATE — ADD e descartado se o modelo tentar emitir.
 *
 * NUNCA throw — fail-safe sempre cobre.
 */
export async function runTurnDreaming(
  input: TurnDreamingInput,
  options?: RunTurnDreamingOptions,
): Promise<TurnDreamingResult> {
  const invoker: LlmInvoker =
    options?.invoker ?? ((p: string) => runStructuredMemoryLlm(p));
  const timeoutMs = options?.timeoutMs ?? 30000;

  // 1. Le SKILL.md em runtime
  const skillPath = path.join(getLionClawHome(), 'skills', 'dreaming', 'SKILL.md');
  let skillMd: string;
  try {
    if (!fs.existsSync(skillPath)) {
      logger.warn(
        { skillPath },
        'turn_dreaming_failed: skill_md_missing',
      );
      return buildFailSafeResult('skill_md_missing', `SKILL.md nao encontrado em ${skillPath}`);
    }
    skillMd = fs.readFileSync(skillPath, 'utf-8').trim();
    if (!skillMd) {
      logger.warn(
        { skillPath },
        'turn_dreaming_failed: skill_md_missing (vazio)',
      );
      return buildFailSafeResult('skill_md_missing', `SKILL.md vazio em ${skillPath}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { skillPath, err },
      'turn_dreaming_failed: skill_md_missing (erro de IO)',
    );
    return buildFailSafeResult('skill_md_missing', `Erro ao ler SKILL.md: ${msg}`);
  }

  // 2. Monta prompt
  const prompt = buildPrompt(skillMd, input);

  // 3. Promise.race com timeout
  let rawResponse: string;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      const id = setTimeout(
        () => reject(new Error('dreaming_turn_timeout')),
        timeoutMs,
      );
      if (typeof id === 'object' && 'unref' in id) {
        (id as NodeJS.Timeout).unref();
      }
    });

    rawResponse = await Promise.race([invoker(prompt), timeoutPromise]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'dreaming_turn_timeout') {
      logger.warn({ timeoutMs }, 'turn_dreaming_failed: timeout');
      return buildFailSafeResult('timeout', `timeout apos ${timeoutMs}ms`);
    }
    logger.warn({ err }, 'turn_dreaming_failed: llm_error');
    return buildFailSafeResult('llm_error', msg);
  }

  // 4. Parseia JSON
  let output: LlmTurnOutput;
  try {
    // Remove possivel code fence residual
    let cleaned = rawResponse.trim();
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
    }
    output = JSON.parse(cleaned) as LlmTurnOutput;

    // Validacao basica de estrutura
    if (
      typeof output !== 'object' ||
      output === null ||
      !output.apply ||
      !Array.isArray(output.apply.remove) ||
      !Array.isArray(output.apply.update) ||
      !Array.isArray(output.quarantine) ||
      !Array.isArray(output.discarded)
    ) {
      throw new Error('Schema invalido: campos obrigatorios ausentes');
    }

    // Validacao de apply.remove[] como array de strings
    for (let i = 0; i < output.apply.remove.length; i++) {
      if (typeof output.apply.remove[i] !== 'string') {
        throw new Error(`Schema invalido em apply.remove[${i}]: deve ser string`);
      }
    }

    // Validacao de apply.update[] com schema (oldText/newText/section)
    for (let i = 0; i < output.apply.update.length; i++) {
      const item = output.apply.update[i];
      if (
        typeof item !== 'object' ||
        item === null ||
        typeof item.oldText !== 'string' ||
        typeof item.newText !== 'string' ||
        !VALID_SECTIONS.has(item.section as MemorySection)
      ) {
        throw new Error(
          `Schema invalido em apply.update[${i}]: oldText/newText/section obrigatorios e section deve ser MemorySection valida (recebeu '${String(item?.section)}')`,
        );
      }
    }

    // apply.add[] SE PRESENTE: descarta silenciosamente com logger.warn
    // Turn-based NUNCA aceita ADD. Continua com REMOVE/UPDATE.
    if (Array.isArray(output.apply.add) && output.apply.add.length > 0) {
      logger.warn(
        { addCount: output.apply.add.length },
        'turn_dreaming: apply.add descartado (turn-based nao aceita ADD)',
      );
    }

    // Validacao de quarantine[].proposed_section quando presente
    for (let i = 0; i < output.quarantine.length; i++) {
      const item = output.quarantine[i];
      if (
        typeof item !== 'object' ||
        item === null ||
        typeof item.text !== 'string' ||
        typeof item.reason !== 'string'
      ) {
        throw new Error(`Schema invalido em quarantine[${i}]: text/reason obrigatorios`);
      }
      if (
        item.proposed_section !== undefined &&
        !VALID_SECTIONS.has(item.proposed_section)
      ) {
        throw new Error(
          `Schema invalido em quarantine[${i}]: proposed_section invalido ('${String(item.proposed_section)}')`,
        );
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { err, rawLength: rawResponse.length },
      'turn_dreaming_failed: json_parse_error',
    );
    return buildFailSafeResult('json_parse_error', msg);
  }

  // 5. Sucesso — monta TurnDreamingResult (sem apply.add)
  const validatedUpdate: TurnUpdateItem[] = output.apply.update.map((u) => ({
    oldText: u.oldText,
    newText: u.newText,
    section: u.section as MemorySection,
  }));

  const report = buildSuccessReport(output);
  return {
    apply: {
      remove: output.apply.remove,
      update: validatedUpdate,
    },
    quarantine: output.quarantine,
    discarded: output.discarded,
    report,
    failSafeTriggered: false,
  };
}

// ---------------------------------------------------------------------------
// saveTurnDreamingReport (SPEC §4.7)
// ---------------------------------------------------------------------------

/**
 * Salva report de auditoria turn-based em disco.
 * Path: ~/.lionclaw/workspaces/lionclaw/dreaming-reports/YYYY-MM-DD_HHmmss_<uuid>_turn-dreaming-report.md
 * Usa randomUUID() — colisao matematicamente desprezivel (2^122 espaco).
 */
export async function saveTurnDreamingReport(result: TurnDreamingResult): Promise<string> {
  const now = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const datePart = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
  ].join('-');
  const timePart = [
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');

  const randomSuffix = randomUUID();
  const filename = `${datePart}_${timePart}_${randomSuffix}_turn-dreaming-report.md`;

  const dir = path.join(
    getLionClawHome(),
    'workspaces',
    'lionclaw',
    'dreaming-reports',
  );

  fs.mkdirSync(dir, { recursive: true });

  let content = result.report;

  if (result.failSafeTriggered) {
    content += [
      ``,
      ``,
      `---`,
      ``,
      `## Fail-Safe Details`,
      ``,
      `- **Motivo:** \`${result.failSafeReason ?? 'desconhecido'}\``,
      `- **Quarentena:** ${result.quarantine.length} item(ns)`,
      `- **MEMORY.md:** nao tocado`,
    ].join('\n');
  }

  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, content, 'utf-8');
  logger.info({ filePath }, 'saveTurnDreamingReport: relatorio salvo');
  return filePath;
}

// ---------------------------------------------------------------------------
// Sprint 4: orquestração oportunistica + emit isDreaming (SPEC §4.3.1-4.3.4 + §4.9.3)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers locais (Sprint 4)
// ---------------------------------------------------------------------------

/**
 * Conta linhas nao-vazias em uma string de texto.
 * Threshold do turn-based: MEMORY.md deve ter >= 10 linhas nao-vazias.
 */
function countNonEmptyLines(content: string): number {
  return content.split('\n').filter(l => l.trim().length > 0).length;
}

/**
 * Le MEMORY.md do diretorio home. Retorna string vazia se ausente.
 */
function readMemoryMd(): string {
  const memoryPath = path.join(getLionClawHome(), 'MEMORY.md');
  try {
    return fs.readFileSync(memoryPath, 'utf-8');
  } catch {
    return '';
  }
}

/**
 * Le USER.md do diretorio home. Retorna string vazia se ausente.
 */
function readUserMd(): string {
  const userPath = path.join(getLionClawHome(), 'USER.md');
  try {
    return fs.readFileSync(userPath, 'utf-8');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// emitDreamingStatus (SPEC §4.9.3)
// ---------------------------------------------------------------------------

/**
 * Envia sinal de status de dreaming ao renderer via chat:stream.
 * true = turn-based iniciou; false = turn-based concluiu (sucesso, fail-safe ou throw).
 * Emitir true so depois de lock + memoria >= 10 linhas confirmados.
 * try/finally no caller garante que false sempre eh emitido.
 */
function emitDreamingStatus(getWindow: () => BrowserWindow | null, isDreaming: boolean): void {
  const win = getWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send('chat:stream', {
      type: 'dreaming_status',
      isDreaming,
    });
  }
}

// ---------------------------------------------------------------------------
// collectRecentTurns (SPEC §4.3.4)
// ---------------------------------------------------------------------------

/**
 * Coleta os turnos mais recentes de uma sessao especifica para contexto do LLM.
 *
 * - Filtra por session_id para NAO misturar sessoes distintas.
 * - LIMIT = turnCount * 2 (cada turno = 1 user + 1 assistant).
 * - Retorna em ordem cronologica ASC (mais antigo primeiro).
 * - Trunca conteudo a 2000 chars por mensagem (mesmo limite do runCompaction).
 */
function collectRecentTurns(
  sessionId: string,
  turnCount: number,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const db = getDb();
  const rows = db.prepare(`
    SELECT m.role, m.content
    FROM messages m
    WHERE m.session_id = ?
      AND m.role IN ('user', 'assistant')
    ORDER BY m.created_at DESC
    LIMIT ?
  `).all(sessionId, turnCount * 2) as Array<{ role: string; content: string }>;

  // Inverte para ordem cronologica (ASC) e trunca a 2000 chars por mensagem
  return rows.reverse().map(r => ({
    role: r.role as 'user' | 'assistant',
    content: (r.content || '').slice(0, 2000),
  }));
}

// ---------------------------------------------------------------------------
// Resolver de invoker (SPEC §4.3.2)
// ---------------------------------------------------------------------------

/**
 * Resolve o invoker LLM default para o turn-based.
 *
 * Regra inequivoca (SPEC §4.3.2):
 *   - Setting proprio `dreaming_turn_based_model` preenchido:
 *     forca Claude API direto com providerOverride: 'claude'.
 *     Sem isso, modelo 'claude-haiku-...' iria para o provider atual
 *     (ex: LM Studio) e falharia.
 *   - Setting vazio: usa runStructuredMemoryLlm sem overrides
 *     (herda resolveCompactionSelection).
 */
function resolveDefaultInvoker(): LlmInvoker {
  const turnModel = (getSetting('dreaming_turn_based_model') || '').trim();
  if (turnModel) {
    return (p: string) => runStructuredMemoryLlm(p, {
      modelOverride: turnModel,
      providerOverride: 'claude',
    });
  }
  return (p: string) => runStructuredMemoryLlm(p);
}

// ---------------------------------------------------------------------------
// applyTurnDreamingResult (SPEC §4.3.3)
// ---------------------------------------------------------------------------

/**
 * Aplica REMOVE/UPDATE do resultado do turn-based no MEMORY.md.
 * UPDATE = REMOVE oldText + ADD newText na mesma section.
 * Reusa applyMemoryUpdates (wrapper publico de updateWorkingMemory).
 */
async function applyTurnDreamingResult(result: TurnDreamingResult): Promise<void> {
  await applyMemoryUpdates({
    add: result.apply.update.map(u => ({ section: u.section, text: u.newText })),
    remove: [
      ...result.apply.remove,
      ...result.apply.update.map(u => u.oldText),
    ],
  });
}

// ---------------------------------------------------------------------------
// runTurnDreamingAndCommit (SPEC §4.3.1)
// ---------------------------------------------------------------------------

/**
 * Execucao real do turn-based dreaming dentro do lock oportunistico.
 * Chamada apenas por maybeRunTurnDreaming apos pre-checks passarem.
 *
 * Fluxo:
 *   1. Tenta adquirir lock sem enfileirar (tryWithMemoryGateLock).
 *      - null = lock ocupado: skip 'lock_busy', mantem contador.
 *   2. DENTRO do lock: le MEMORY.md, avalia tamanho.
 *      - < 10 linhas: skip 'memory_too_small', ZERA contador.
 *   3. Emite isDreaming=true AGORA (vai mesmo rodar).
 *   4. try/finally garante isDreaming=false em sucesso, fail-safe e throw.
 *   5. FORA do lock: commita state (setLastTurnRunAt, incrementTotalTurnRuns, resetTurnCount).
 */
async function runTurnDreamingAndCommit(
  sessionId: string,
  getWindow: () => BrowserWindow | null,
): Promise<void> {
  const result = await tryWithMemoryGateLock(async () => {
    const memoryMd = readMemoryMd();

    if (countNonEmptyLines(memoryMd) < 10) {
      return { kind: 'skipped_small' as const };
    }

    // VAI RODAR de verdade. emit `true` AGORA. try/finally garante `false`.
    emitDreamingStatus(getWindow, true);
    try {
      const userMd = readUserMd();
      const recentTurns = collectRecentTurns(sessionId, 20);
      const invoker = resolveDefaultInvoker();
      const turnResult = await runTurnDreaming(
        { recentTurns, currentMemoryMd: memoryMd, currentUserMd: userMd },
        { invoker },
      );

      if (!turnResult.failSafeTriggered) {
        await applyTurnDreamingResult(turnResult);
      }
      return { kind: 'executed' as const, turnResult };
    } finally {
      emitDreamingStatus(getWindow, false);
    }
  });

  if (result === null) {
    logger.debug('turn_dreaming_skip: lock_busy');
    return;
  }
  if (result.kind === 'skipped_small') {
    logger.info('turn_dreaming_skip: memory_too_small');
    resetTurnCount();
    return;
  }

  // Executou (sucesso ou fail-safe). Report criado FORA do lock.
  const { turnResult } = result;
  await saveTurnDreamingReport(turnResult);

  // Commit state SO APOS execucao completar
  setLastTurnRunAt(Date.now());
  incrementTotalTurnRuns();
  if (turnResult.failSafeTriggered) {
    incrementTotalTurnFailsafes();
  }
  resetTurnCount();
}

// ---------------------------------------------------------------------------
// maybeRunTurnDreaming (SPEC §4.3.1) — exportado
// ---------------------------------------------------------------------------

/**
 * Entry point oportunistico chamado pelo recordCompletedMainChatTurn.
 *
 * Pre-checks rapidos (fora do lock — evita overhead do mutex quando nao vai rodar):
 *   1. setting `dreaming_turn_based_enabled` === 'true'
 *   2. cooldown: max(last_gate_run_at, last_turn_run_at) < now - 5min
 *
 * Se passa, dispara runTurnDreamingAndCommit fire-and-forget.
 * .catch() obrigatorio: throw nos pre-checks (ex: getDreamingState falha por
 * DB indisponivel) nunca propaga como unhandled rejection.
 */
export async function maybeRunTurnDreaming(
  sessionId: string,
  getWindow: () => BrowserWindow | null,
): Promise<void> {
  if (getSetting('dreaming_turn_based_enabled') !== 'true') return;

  const state = getDreamingState();
  const now = Date.now();
  const lastEvent = Math.max(state.lastGateRunAt ?? 0, state.lastTurnRunAt ?? 0);
  if (now - lastEvent < 5 * 60 * 1000) {
    logger.debug('turn_dreaming_skip: cooldown');
    return;
  }

  // Fire-and-forget. .catch() obrigatorio pra evitar unhandled rejection.
  void runTurnDreamingAndCommit(sessionId, getWindow).catch(err => {
    logger.warn({ err }, 'turn_dreaming_failed_outside_failsafe');
  });
}

// ---------------------------------------------------------------------------
// recordCompletedMainChatTurn (SPEC §4.4) — exportado
// ---------------------------------------------------------------------------

/**
 * Helper chamado APOS o insertMessage da assistant final em cada runtime do chat principal.
 *
 * Comportamento:
 *  1. Se `dreaming_turn_based_enabled !== 'true'` -> NO-OP. Contador NAO incrementa.
 *  2. Senao, incrementTurnCount() (atomic via SQL UPDATE).
 *  3. Se novo valor >= setting `dreaming_turn_based_interval`, dispara
 *     maybeRunTurnDreaming fire-and-forget.
 *
 * NAO eh chamado em erros/aborts/respostas vazias — quem chama deve estar
 * dentro do try que envolve a execucao bem-sucedida.
 *
 * Runtimes do chat principal (4 locais):
 *   - orchestrator.ts (Claude SDK)
 *   - claude-compat-sdk/index.ts (Z.ai/MiniMax)
 *   - codex-sdk/index.ts (Codex)
 *   - lion-sdk/index.ts (Lion-SDK)
 */
export function recordCompletedMainChatTurn(
  sessionId: string,
  getWindow: () => BrowserWindow | null,
): void {
  // FILTRO de lane: apenas chat principal (session.type === 'chat').
  // Background runs (scheduler -> type='scheduled', telegram -> type='telegram',
  // manual tasks -> type='manual') compartilham os mesmos runtimes (executeQuery
  // via executeBackgroundQuery) e tambem chamariam este hook. Sem este filtro,
  // turnos automaticos disparariam dreaming e emitiriam badge no chat — violando
  // "so chat principal" da SPEC §4.4.
  const session = getSession(sessionId);
  if (!session || session.type !== 'chat') return;

  // CHECK enabled ANTES de incrementar. Setting OFF -> contador nao cresce.
  if (getSetting('dreaming_turn_based_enabled') !== 'true') return;

  const newCount = incrementTurnCount();
  // Usa getDreamingTurnInterval() com clamp na leitura (SPEC §4.2).
  // Protege contra DB com valor corrompido ('abc', '', ausente) que daria NaN
  // e silenciaria o trigger para sempre.
  const interval = getDreamingTurnInterval();
  if (newCount >= interval) {
    // .catch() obrigatorio: maybeRunTurnDreaming eh async; qualquer throw nos
    // pre-checks (ex: getDreamingState falha por DB indisponivel) viraria
    // unhandled rejection sem isso.
    void maybeRunTurnDreaming(sessionId, getWindow).catch(err => {
      logger.warn({ err }, 'turn_dreaming_maybe_failed');
    });
  }
}
