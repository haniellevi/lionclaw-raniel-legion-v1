/**
 * dynamic-workflows/workflow-checkpoints.ts
 *
 * Checkpoints de node para resume (SPEC-010, S06; primitiva `checkpoint()` 7.3,
 * unidade de resume 10.1).
 *
 * Dois lugares de persistencia, ambos por este modulo:
 *  1. arquivo por node: `<runDir>/checkpoints/<nodeId>.json` (3.2) com o estado
 *     serializavel completo + hashes + `worktreeCommitSha` amarrado (8.6.1: o
 *     commit do HOST que materializa o trabalho do node);
 *  2. indice agregado no `checkpoint_json` do run (12.1): um mapa
 *     `nodeId -> resumo` que o runner consulta no resume sem abrir todos os
 *     arquivos. O `checkpoint_json` e um JSON livre que OUTRAS sprints estendem
 *     (S17 grava `scheduledResumeAt` aqui - R2-F4); por isso o update e
 *     read-merge-write: chaves desconhecidas do JSON SAO preservadas.
 *
 * Unidade de resume (10.1): um node completado nao roda de novo se `node.id`,
 * input hash, `schemaRef` e `agentId`/config baterem. Este modulo guarda esses
 * campos no indice para o runner (S11) aplicar a regra; a DECISAO de reusar/
 * reexecutar e do runner, nao daqui (modulo folha).
 *
 * ABI/containment: nenhum import de db.ts/better-sqlite3/electron. A escrita de
 * disco e confinada ao run dir reusando `resolveArtifactPath` do
 * `workflow-artifacts.ts` (mesma onda, arquivo do MESMO dominio/sprint). A
 * leitura/escrita do `checkpoint_json` do run chega por injecao (`getRunCheckpoint`
 * / `persistRunCheckpoint`), que o runner liga a CRUD da S01.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { sep } from 'node:path';
import { createLogger } from '../logger';
import { resolveArtifactPath, sha256Hex } from './workflow-artifacts';
import type {
  DynamicWorkflowJournalCallKey,
  DynamicWorkflowJournalEntry,
} from './types';

const logger = createLogger('dynamic-workflow-checkpoints');

/** Subpasta canonica dos checkpoints dentro do run dir (3.2). */
export const CHECKPOINTS_SUBDIR = 'checkpoints';

/**
 * Resumo de um node no indice `checkpoint_json` do run. O suficiente para o
 * runner decidir reuso de cache (10.1) sem abrir o arquivo do checkpoint.
 */
export interface DynamicWorkflowNodeCheckpointSummary {
  nodeId: string;
  attempt: number;
  inputHash: string | null;
  outputHash: string | null;
  /** Commit do HOST que materializa o trabalho do node (8.6.1); null em read-only. */
  worktreeCommitSha: string | null;
  /** Para a regra de invalidacao por schema (10.1). */
  schemaRef: string | null;
  /** Para a regra de invalidacao por troca de agente (10.1). */
  agentId: string | null;
  savedAt: string;
}

/** Forma do `checkpoint_json` do run. JSON livre: campos extras preservados. */
export interface DynamicWorkflowRunCheckpointIndex {
  nodes: Record<string, DynamicWorkflowNodeCheckpointSummary>;
  /** Outras sprints (S17: scheduledResumeAt) gravam chaves adicionais aqui. */
  [extra: string]: unknown;
}

/** Conteudo gravado em `checkpoints/<nodeId>.json`. */
export interface DynamicWorkflowNodeCheckpointFile {
  nodeId: string;
  attempt: number;
  inputHash: string | null;
  outputHash: string | null;
  worktreeCommitSha: string | null;
  schemaRef: string | null;
  agentId: string | null;
  /** Estado serializavel do node (output parseado, anchors, etc). */
  state: unknown;
  savedAt: string;
}

/** Dependencias injetadas: leitura/escrita do `checkpoint_json` do run (S01). */
export interface WorkflowCheckpointsDeps {
  /** Le o `checkpoint_json` cru do run (string). null se o run nao existir. */
  getRunCheckpoint: (runId: string) => string | null;
  /** Persiste o `checkpoint_json` do run (patch composto da CRUD S01). */
  persistRunCheckpoint: (runId: string, checkpointJson: string) => void;
  /** Relogio injetavel (default Date) para savedAt determinista em teste. */
  now?: () => Date;
}

/** Pedido de checkpoint de um node (forma recomendada `{ id, state }` da 7.3). */
export interface SaveCheckpointInput {
  runId: string;
  runDir: string;
  nodeId: string;
  attempt: number;
  state: unknown;
  /** Hash do input do node (calculado pelo runner; aceito pronto OU derivado). */
  inputHash?: string | null;
  /** Quando omitido, o output hash e derivado do `state` serializado. */
  outputHash?: string | null;
  worktreeCommitSha?: string | null;
  schemaRef?: string | null;
  agentId?: string | null;
}

export interface SaveCheckpointResult {
  file: DynamicWorkflowNodeCheckpointFile;
  /** Path ABSOLUTO do arquivo do checkpoint. */
  absolutePath: string;
  /** Indice agregado do run apos o merge. */
  index: DynamicWorkflowRunCheckpointIndex;
}

function emptyIndex(): DynamicWorkflowRunCheckpointIndex {
  return { nodes: {} };
}

/**
 * Parseia o `checkpoint_json` cru num indice. Tolera JSON ausente/invalido/sem o
 * shape esperado retornando um indice vazio (resume nunca quebra por checkpoint
 * corrompido; pior caso re-executa o node).
 */
export function parseRunCheckpointIndex(
  raw: string | null | undefined,
): DynamicWorkflowRunCheckpointIndex {
  if (!raw) return emptyIndex();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyIndex();
  }
  if (!parsed || typeof parsed !== 'object') return emptyIndex();
  const obj = parsed as Record<string, unknown>;
  const nodes =
    obj['nodes'] && typeof obj['nodes'] === 'object'
      ? (obj['nodes'] as Record<string, DynamicWorkflowNodeCheckpointSummary>)
      : {};
  // Preserva chaves extras (scheduledResumeAt etc) no spread.
  return { ...obj, nodes };
}

/**
 * Persiste um checkpoint de node: grava `checkpoints/<nodeId>.json` (confinado ao
 * run dir) e funde o resumo no indice `checkpoint_json` do run (read-merge-write,
 * preservando chaves extras). Output hash deriva do estado quando nao informado.
 */
export function saveNodeCheckpoint(
  deps: WorkflowCheckpointsDeps,
  input: SaveCheckpointInput,
): SaveCheckpointResult {
  const now = (deps.now ?? (() => new Date()))();
  const savedAt = now.toISOString();

  const serializedState = safeSerialize(input.state);
  const outputHash =
    input.outputHash !== undefined ? input.outputHash : sha256Hex(serializedState);

  const file: DynamicWorkflowNodeCheckpointFile = {
    nodeId: input.nodeId,
    attempt: input.attempt,
    inputHash: input.inputHash ?? null,
    outputHash,
    worktreeCommitSha: input.worktreeCommitSha ?? null,
    schemaRef: input.schemaRef ?? null,
    agentId: input.agentId ?? null,
    state: input.state,
    savedAt,
  };

  // 1. Arquivo do checkpoint (confinado ao run dir; nome derivado do nodeId).
  const absolutePath = resolveArtifactPath(
    input.runDir,
    `${CHECKPOINTS_SUBDIR}/${sanitizeNodeIdForFile(input.nodeId)}.json`,
  );
  const parentDir = absolutePath.slice(0, absolutePath.lastIndexOf(sep)) || sep;
  mkdirSync(parentDir, { recursive: true });
  writeFileSync(absolutePath, JSON.stringify(file, null, 2), 'utf8');

  // 2. Indice agregado no run (read-merge-write; preserva chaves extras).
  const index = parseRunCheckpointIndex(deps.getRunCheckpoint(input.runId));
  index.nodes[input.nodeId] = {
    nodeId: input.nodeId,
    attempt: input.attempt,
    inputHash: file.inputHash,
    outputHash: file.outputHash,
    worktreeCommitSha: file.worktreeCommitSha,
    schemaRef: file.schemaRef,
    agentId: file.agentId,
    savedAt,
  };
  deps.persistRunCheckpoint(input.runId, JSON.stringify(index));

  logger.info(
    {
      runId: input.runId,
      nodeId: input.nodeId,
      attempt: input.attempt,
      worktreeCommitSha: file.worktreeCommitSha,
    },
    'checkpoint de node persistido',
  );

  return { file, absolutePath, index };
}

/**
 * Le o checkpoint de UM node a partir do arquivo `checkpoints/<nodeId>.json`.
 * Retorna null se o arquivo nao existir ou estiver corrompido (resume trata como
 * "sem checkpoint" e re-executa o node).
 */
export function readNodeCheckpoint(
  runDir: string,
  nodeId: string,
): DynamicWorkflowNodeCheckpointFile | null {
  let absolutePath: string;
  try {
    absolutePath = resolveArtifactPath(
      runDir,
      `${CHECKPOINTS_SUBDIR}/${sanitizeNodeIdForFile(nodeId)}.json`,
    );
  } catch {
    return null;
  }
  if (!existsSync(absolutePath)) return null;
  try {
    const raw = readFileSync(absolutePath, 'utf8');
    const parsed = JSON.parse(raw) as DynamicWorkflowNodeCheckpointFile;
    if (!parsed || typeof parsed !== 'object' || parsed.nodeId !== nodeId) {
      return null;
    }
    return parsed;
  } catch (err) {
    logger.warn({ err, runId: runDir, nodeId }, 'checkpoint de node ilegivel (ignorado)');
    return null;
  }
}

/** Le o resumo de um node direto do indice `checkpoint_json` do run (10.1). */
export function readNodeCheckpointSummary(
  deps: Pick<WorkflowCheckpointsDeps, 'getRunCheckpoint'>,
  runId: string,
  nodeId: string,
): DynamicWorkflowNodeCheckpointSummary | null {
  const index = parseRunCheckpointIndex(deps.getRunCheckpoint(runId));
  return index.nodes[nodeId] ?? null;
}

function safeSerialize(state: unknown): string {
  try {
    return JSON.stringify(state ?? null);
  } catch {
    return 'null';
  }
}

/**
 * Sanitiza o nodeId para nome de arquivo seguro. Os ids do manifest sao slugs
 * (`validator-spec-r0`, `fix-r1`), mas blindamos contra qualquer caractere de
 * path. O `resolveArtifactPath` ja barra escape; isto evita criar subpastas
 * acidentais a partir de um `/` no id.
 */
function sanitizeNodeIdForFile(nodeId: string): string {
  return nodeId.replace(/[^a-zA-Z0-9._-]/g, '_');
}

// ---------------------------------------------------------------------------
// Journal ORDENADO de chamadas (SPEC-010 F2, sec 3.2 / D-8)
// ---------------------------------------------------------------------------

/**
 * Campos da chave de replay que, quando QUALQUER um diverge, invalidam o prefixo
 * na posicao (e portanto o sufixo). `model`/`runtime` so entram quando AMBOS o
 * journal e a chamada nova os conhecem (o `model`/`runtime` so existem pos-exec de
 * um agent(); uma chamada nova que ainda nao executou os deixa null, e null NUNCA
 * deve invalidar contra um valor gravado - tratamos isso explicitamente abaixo).
 */
const JOURNAL_KEY_FIELDS: ReadonlyArray<keyof DynamicWorkflowJournalCallKey> = [
  'callPath',
  'primitive',
  'nodeId',
  'argHash',
  'schemaRef',
  'policyHash',
  'agentId',
  'model',
  'runtime',
  'planHash',
  'workflowRevision',
];

/**
 * True quando a chave de uma chamada NOVA bate com a entrada JOURNALADA na mesma
 * posicao (10.1/3.2: o prefixo "bate"). `model`/`runtime` da chamada nova podem ser
 * `null` (ainda nao executou); nesse caso NAO comparamos esses dois (a identidade
 * pre-exec ja e coberta por agentId+policyHash+argHash). Quando a chamada nova
 * TRAZ model/runtime (ex: o runner injetou o resolvido), aceitamos a divergencia
 * como DRIFT (invalida) - igual a regra "troca de runtime invalida o node" (6.1).
 */
export function journalKeyMatches(
  journaled: DynamicWorkflowJournalCallKey,
  incoming: DynamicWorkflowJournalCallKey,
): boolean {
  for (const field of JOURNAL_KEY_FIELDS) {
    const inValue = incoming[field] ?? null;
    const jValue = journaled[field] ?? null;
    // model/runtime: so comparam quando a chamada nova ja os conhece (pos-exec ou
    // injetados). Chamada nova sem model/runtime (pre-exec) nao invalida por eles.
    if ((field === 'model' || field === 'runtime') && inValue === null) continue;
    if (inValue !== jValue) return false;
  }
  return true;
}

/** Resultado de uma consulta de replay no journal ORDENADO. */
export interface JournalReplayLookup {
  /**
   * 'reuse' quando a entrada journalada na posicao `callIndex` bate com a chamada
   * nova (prefixo intacto ate aqui): reaproveita o output REAL referenciado.
   * 'diverge' quando a entrada existe MAS a chave nao bate (1o desvio): o sufixo
   * (>= callIndex) deve ser invalidado e a chamada re-executa.
   * 'fresh' quando nao ha entrada nesta posicao (cursor passou do fim do journal
   * persistido): chamada nova, executa e faz append.
   */
  kind: 'reuse' | 'diverge' | 'fresh';
  /** A entrada journalada na posicao (presente em reuse/diverge). */
  entry?: DynamicWorkflowJournalEntry;
}

/**
 * Decide o reuso de UMA chamada de primitiva contra o journal ORDENADO persistido,
 * dado o `callIndex` (1-based) da chamada corrente e a chave da chamada nova
 * (SPEC-010 F2 sec 3.2). O caller (host-api) mantem o cursor `callIndex` monotonico
 * e ja sabe que TODAS as posicoes anteriores foram reusadas (prefixo intacto) -
 * esta funcao so olha a posicao corrente:
 *  - sem entrada nesta posicao  -> 'fresh' (executa e faz append);
 *  - entrada bate               -> 'reuse' (reaproveita o output real);
 *  - entrada NAO bate           -> 'diverge' (invalida o sufixo, re-executa).
 *
 * IMPORTANTE: o caller PARA de consultar o journal apos o 1o 'diverge'/'fresh' (o
 * prefixo deixou de estar intacto); tudo dali pra frente e execucao nova com
 * append. Por isso esta funcao e POSICIONAL e nunca varre o sufixo.
 */
export function lookupJournalReplay(
  journal: ReadonlyArray<DynamicWorkflowJournalEntry>,
  callIndex: number,
  incoming: DynamicWorkflowJournalCallKey,
): JournalReplayLookup {
  const entry = journal.find((e) => e.callIndex === callIndex);
  if (!entry) return { kind: 'fresh' };
  if (journalKeyMatches(entry, incoming)) return { kind: 'reuse', entry };
  return { kind: 'diverge', entry };
}
