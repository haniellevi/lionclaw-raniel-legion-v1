/**
 * dreaming-gate.ts
 *
 * Dreaming Gate: filtro LLM obrigatorio entre a sumarizacao da compactacao e
 * a escrita no MEMORY.md. Classifica candidatos em apply / quarantine / discarded
 * usando os guardrails da skill `dreaming`. Fail-safe cobre todos os caminhos
 * de falha — nunca throw.
 *
 * Sprint 2 da SPEC-DREAMING-MEMORY-GATE.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { getLionClawHome } from './paths';
import { createLogger } from './logger';
import { runStructuredMemoryLlm } from './memory-pipeline';

const logger = createLogger('dreaming-gate');

// ---------------------------------------------------------------------------
// Tipos exportados (copia literal da SPEC §4.2)
// ---------------------------------------------------------------------------

export type MemorySection =
  | 'decisoes_ativas'
  | 'workarounds'
  | 'estado_de_projetos'
  | 'referencias_externas';

export interface GateInputItem {
  /** candidato do working_memory_updates do summarizer */
  kind: 'add' | 'remove';
  text: string;
}

export interface GateOutputApplyItem {
  section: MemorySection;
  text: string; // texto final (gate pode reformatar para incluir [YYYY-MM-DD])
}

export interface GateOutputQuarantineItem {
  text: string;
  reason: string; // por que ficou em quarentena (regra violada)
  proposed_section?: MemorySection;
}

export interface GateOutputDiscardedItem {
  text: string;
  reason: string;
}

export interface DreamingGateResult {
  apply: { add: GateOutputApplyItem[]; remove: string[] };
  quarantine: GateOutputQuarantineItem[];
  discarded: GateOutputDiscardedItem[];
  report: string; // markdown pronto para escrever no dreaming-report
  failSafeTriggered: boolean; // true se gate caiu no fail-safe
  failSafeReason?: 'timeout' | 'json_parse_error' | 'llm_error' | 'skill_md_missing';
}

export interface DreamingGateInput {
  candidates: GateInputItem[];
  currentMemoryMd: string;
  currentUserMd: string; // so leitura (anti-duplicata)
  conversationExcerpt: string; // trecho do que foi compactado, para contexto
}

export type LlmInvoker = (prompt: string) => Promise<string>;

export interface RunDreamingGateOptions {
  /** Invoker LLM. Default: (p) => runStructuredMemoryLlm(p). Mocks em testes. */
  invoker?: LlmInvoker;
  /** Timeout em milissegundos. Default: 30000 (30s). */
  timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Shape que o LLM deve retornar (sem report/failSafe* — adicionados pelo codigo)
// ---------------------------------------------------------------------------

interface LlmGateOutput {
  apply: { add: GateOutputApplyItem[]; remove: string[] };
  quarantine: GateOutputQuarantineItem[];
  discarded: GateOutputDiscardedItem[];
}

// ---------------------------------------------------------------------------
// Helpers internos
// ---------------------------------------------------------------------------

function buildFailSafeResult(
  candidates: GateInputItem[],
  reason: 'timeout' | 'json_parse_error' | 'llm_error' | 'skill_md_missing',
  extraInfo?: string,
): DreamingGateResult {
  const quarantine: GateOutputQuarantineItem[] = candidates.map((c) => ({
    text: c.text,
    reason: `gate_failed: ${reason}`,
  }));

  const extra = extraInfo ? `\n\nDetalhe: ${extraInfo}` : '';
  const report = [
    `# Dreaming Gate - Fail-Safe Acionado`,
    ``,
    `**Motivo:** \`${reason}\`${extra}`,
    ``,
    `**${candidates.length} candidato(s) movidos para quarentena.**`,
    ``,
    `Nenhuma alteracao foi aplicada ao MEMORY.md.`,
  ].join('\n');

  return {
    apply: { add: [], remove: [] },
    quarantine,
    discarded: [],
    report,
    failSafeTriggered: true,
    failSafeReason: reason,
  };
}

function buildSuccessReport(output: LlmGateOutput): string {
  const addLines = output.apply.add.length > 0
    ? output.apply.add.map((i) => `- [${i.section}] ${i.text}`).join('\n')
    : '_nenhuma_';

  const removeLines = output.apply.remove.length > 0
    ? output.apply.remove.map((l) => `- ${l}`).join('\n')
    : '_nenhuma_';

  const quarantineLines = output.quarantine.length > 0
    ? output.quarantine.map((q) => `- ${q.text} _(${q.reason})_`).join('\n')
    : '_nenhuma_';

  const discardedLines = output.discarded.length > 0
    ? output.discarded.map((d) => `- ${d.text} _(${d.reason})_`).join('\n')
    : '_nenhuma_';

  return [
    `# Dreaming Gate - Relatorio de Compactacao`,
    ``,
    `## Aplicar`,
    `### Adicionar`,
    addLines,
    `### Remover`,
    removeLines,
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

function buildPrompt(
  skillMd: string,
  input: DreamingGateInput,
): string {
  const candidatesText = input.candidates
    .map((c, i) => `${i + 1}. [${c.kind.toUpperCase()}] ${c.text}`)
    .join('\n');

  const excerptTruncated = input.conversationExcerpt.slice(0, 8000);
  const today = formatToday();

  return `[GATE_INSTRUCTIONS]
Voce e um filtro de memoria. Recebeu candidatos a entrar no MEMORY.md vindos
de uma compactacao automatica. Aplique os guardrails da skill abaixo.

[TODAY]
A data de hoje e ${today}. SEMPRE use esta data exata em qualquer tag [YYYY-MM-DD]
que voce escreva em apply.add[].text. NAO invente datas baseado no seu conhecimento
pre-treino — use APENAS a data fornecida acima.

USE APENAS estas regras da skill:
  - Regras de Auto-Apply (REMOVE/ADD/UPDATE/QUARENTENA)
  - Regras de Seguranca

IGNORE COMPLETAMENTE estas secoes (sao da skill standalone, nao do gate):
  - "Fase 1: Coleta" (nao le SQLite -- candidatos ja chegam prontos)
  - "Fase 2: Analise" -- substituida pela classificacao por secao
  - "Fase 3: Aplicacao Auto" -- quem aplica e o codigo, nao voce
  - "Fase 4: Validacao pos-aplicacao" -- feita pelo codigo apos receber sua resposta
  - "Fase 5: Relatorio Final" -- gerado pelo codigo
  - "## Modelo" -- modelo ja foi escolhido pelo orchestrator_compaction_*
  - Mencao a cron semanal
  - Mencao a graph_ingest (gate nao toca no graph)

Retorne APENAS JSON valido no schema abaixo. Sem texto adicional, sem markdown code fence.

[SKILL_RULES]
${skillMd}

[CURRENT_MEMORY_MD]
${input.currentMemoryMd}

[CURRENT_USER_MD = so leitura, anti-duplicata]
${input.currentUserMd}

[CONVERSATION_EXCERPT]
${excerptTruncated}

[CANDIDATES]
${candidatesText}

[JSON_SCHEMA_OUTPUT]
Retorne um objeto JSON com esta estrutura exata:
{
  "apply": {
    "add": [
      { "section": "decisoes_ativas" | "workarounds" | "estado_de_projetos" | "referencias_externas", "text": "string" }
    ],
    "remove": ["linha exata do MEMORY.md a remover"]
  },
  "quarantine": [
    { "text": "string", "reason": "string", "proposed_section": "decisoes_ativas" | "workarounds" | "estado_de_projetos" | "referencias_externas" }
  ],
  "discarded": [
    { "text": "string", "reason": "string" }
  ]
}

Regras:
- Candidatos com kind=ADD que passam nos guardrails vao para apply.add com a secao correta.
- Candidatos com kind=REMOVE que passam vao para apply.remove (texto exato da linha).
- Candidatos que violam regras de seguranca vao para quarantine.
- Candidatos sem valor de memoria vao para discarded.
- proposed_section em quarantine e opcional (omita se nao fizer sentido).
- Retorne JSON puro, sem markdown, sem comentarios.`;
}

// ---------------------------------------------------------------------------
// runDreamingGate
// ---------------------------------------------------------------------------

export async function runDreamingGate(
  input: DreamingGateInput,
  options?: RunDreamingGateOptions,
): Promise<DreamingGateResult> {
  const invoker: LlmInvoker = options?.invoker ?? ((p: string) => runStructuredMemoryLlm(p));
  const timeoutMs = options?.timeoutMs ?? 30000;

  // 1. Le SKILL.md em runtime (fonte unica de regras)
  const skillPath = path.join(getLionClawHome(), 'skills', 'dreaming', 'SKILL.md');
  let skillMd: string;
  try {
    if (!fs.existsSync(skillPath)) {
      logger.warn(
        { skillPath, candidates: input.candidates.length },
        'dreaming_gate_failed: skill_md_missing',
      );
      return buildFailSafeResult(input.candidates, 'skill_md_missing', `SKILL.md nao encontrado em ${skillPath}`);
    }
    skillMd = fs.readFileSync(skillPath, 'utf-8').trim();
    if (!skillMd) {
      logger.warn(
        { skillPath, candidates: input.candidates.length },
        'dreaming_gate_failed: skill_md_missing (vazio)',
      );
      return buildFailSafeResult(input.candidates, 'skill_md_missing', `SKILL.md vazio em ${skillPath}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { skillPath, err, candidates: input.candidates.length },
      'dreaming_gate_failed: skill_md_missing (erro de IO)',
    );
    return buildFailSafeResult(input.candidates, 'skill_md_missing', `Erro ao ler SKILL.md: ${msg}`);
  }

  // 2. Monta prompt
  const prompt = buildPrompt(skillMd, input);

  // 3. Promise.race com timeout
  let rawResponse: string;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      const id = setTimeout(
        () => reject(new Error('dreaming_gate_timeout')),
        timeoutMs,
      );
      // Nao bloqueia o processo Node se o teste sair antes
      if (typeof id === 'object' && 'unref' in id) {
        (id as NodeJS.Timeout).unref();
      }
    });

    rawResponse = await Promise.race([invoker(prompt), timeoutPromise]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'dreaming_gate_timeout') {
      logger.warn(
        { timeoutMs, candidates: input.candidates.length },
        'dreaming_gate_failed: timeout',
      );
      return buildFailSafeResult(input.candidates, 'timeout', `timeout apos ${timeoutMs}ms`);
    }
    logger.warn(
      { err, candidates: input.candidates.length },
      'dreaming_gate_failed: llm_error',
    );
    return buildFailSafeResult(input.candidates, 'llm_error', msg);
  }

  // 4. Parseia JSON
  let output: LlmGateOutput;
  try {
    // Remove possivel code fence residual (LLMs as vezes ignoram instrucoes)
    let cleaned = rawResponse.trim();
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
    }
    output = JSON.parse(cleaned) as LlmGateOutput;

    // Validacao basica de estrutura
    if (
      typeof output !== 'object' ||
      output === null ||
      !output.apply ||
      !Array.isArray(output.apply.add) ||
      !Array.isArray(output.apply.remove) ||
      !Array.isArray(output.quarantine) ||
      !Array.isArray(output.discarded)
    ) {
      throw new Error('Schema invalido: campos obrigatorios ausentes');
    }

    // Validacao de section literal em cada apply.add item.
    // Modelo pode retornar section: 'foo' que viola o tipo MemorySection — rejeitar
    // protege MEMORY.md de blocos com headers desconhecidos (criterio §6 #4: APENAS 4 secoes).
    const VALID_SECTIONS: ReadonlySet<MemorySection> = new Set<MemorySection>([
      'decisoes_ativas',
      'workarounds',
      'estado_de_projetos',
      'referencias_externas',
    ]);
    for (let i = 0; i < output.apply.add.length; i++) {
      const item = output.apply.add[i];
      if (
        typeof item !== 'object' ||
        item === null ||
        typeof item.text !== 'string' ||
        !VALID_SECTIONS.has(item.section)
      ) {
        throw new Error(
          `Schema invalido em apply.add[${i}]: section deve ser uma das 4 obrigatorias (recebeu '${String(item?.section)}')`,
        );
      }
    }

    // Idem para quarantine[].proposed_section quando presente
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
      if (item.proposed_section !== undefined && !VALID_SECTIONS.has(item.proposed_section)) {
        throw new Error(
          `Schema invalido em quarantine[${i}]: proposed_section invalido ('${String(item.proposed_section)}')`,
        );
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { err, rawLength: rawResponse.length, candidates: input.candidates.length },
      'dreaming_gate_failed: json_parse_error',
    );
    return buildFailSafeResult(input.candidates, 'json_parse_error', msg);
  }

  // 5. Sucesso
  const report = buildSuccessReport(output);
  return {
    apply: output.apply,
    quarantine: output.quarantine,
    discarded: output.discarded,
    report,
    failSafeTriggered: false,
  };
}

// ---------------------------------------------------------------------------
// saveDreamingReport (SPEC §4.5)
// ---------------------------------------------------------------------------

export async function saveDreamingReport(result: DreamingGateResult): Promise<string> {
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
  // Sufixo UUID v4 evita colisao quando 2 compactacoes rodam no mesmo segundo
  // (sem isso, a 2a sobrescreveria a 1a — violando criterio §6 #7 "sem sobrescrita").
  // Colisao matematicamente desprezivel com UUID v4 (2^122 espaco).
  const randomSuffix = randomUUID();

  const filename = `${datePart}_${timePart}_${randomSuffix}_compaction-dreaming-report.md`;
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
      `- **Candidatos em quarentena:** ${result.quarantine.length}`,
      `- **MEMORY.md:** nao tocado`,
    ].join('\n');
  }

  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, content, 'utf-8');
  logger.info({ filePath }, 'saveDreamingReport: relatorio salvo');
  return filePath;
}
