/**
 * dynamic-workflows/workflow-artifacts.ts
 *
 * Escrita de artefatos do workflow (SPEC-010, S06). Invariante dura da 7.3 e da
 * 3.2: a primitiva `artifact()` escreve SOMENTE dentro do run dir do workflow
 * `<project>/.lionclaw/workflows/<runId>/`. Nunca um path arbitrario. Qualquer
 * tentativa de escapar a raiz do run (path absoluto fora, `..`, symlink que
 * aponta para fora) e recusada com erro TIPADO `WorkflowArtifactPathError`
 * ANTES de qualquer escrita.
 *
 * Cada artefato escrito: hash sha256 do conteudo + registro em
 * `dynamic_workflow_artifacts` (AC-11). O registro chega por injecao
 * (`registerArtifact`), nunca import de db.ts (ABI trap dos testes; o runner S11
 * injeta `insertDynamicWorkflowArtifact` da S01).
 *
 * Guard de path: a S04 entrega o `workflow-path-guard.ts` canonico (workspace
 * de WRITE dos nodes, com protected paths e writeSet). Aqui o escopo e outro e
 * MAIS estreito - a raiz fixa do run dir - e a S04 roda na MESMA onda (containment
 * proibe importa-la). Por isso este modulo faz a sua propria canonicalizacao de
 * raiz (realpath do run dir + realpath do alvo, comparados por prefixo de
 * segmento). Quando a S11 ligar tudo, o guard da S04 cobre o workspace dos
 * agentes; este cobre o run dir dos artefatos. Sem sobreposicao de
 * responsabilidade.
 *
 * fs/path/crypto sao builtins do Node: seguros sob vitest. Os testes usam um
 * tmpdir real como run dir (mesmo padrao ABI-safe da S05, que usa git real em
 * tmpdir) e um `registerArtifact` fake capturando os inserts.
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createLogger } from '../logger';
import type {
  DynamicWorkflowArtifact,
  DynamicWorkflowArtifactInsertInput,
} from './types';

const logger = createLogger('dynamic-workflow-artifacts');

/** Subpasta canonica de artefatos dentro do run dir (3.2). */
export const ARTIFACTS_SUBDIR = 'artifacts';

/**
 * Erro tipado de violacao de path: artefato fora do run dir. Distinto de um erro
 * generico de IO para o runner (S11) poder trata-lo como falha estrutural do
 * node (contrato de falha 7.3), nunca como falha recuperavel.
 */
export class WorkflowArtifactPathError extends Error {
  readonly code = 'artifact-path-escape';
  readonly runDir: string;
  readonly attemptedPath: string;
  constructor(runDir: string, attemptedPath: string, detail: string) {
    super(
      `artifact path fora do run dir do workflow: ${detail} (runDir=${runDir}, alvo=${attemptedPath})`,
    );
    this.name = 'WorkflowArtifactPathError';
    this.runDir = runDir;
    this.attemptedPath = attemptedPath;
  }
}

/** Dependencias injetadas: registro em DB + gerador de id estavel. */
export interface WorkflowArtifactsDeps {
  /** CRUD da S01 (insertDynamicWorkflowArtifact). */
  registerArtifact: (
    input: DynamicWorkflowArtifactInsertInput,
  ) => DynamicWorkflowArtifact;
  /** Gerador de id do artifact (default: random hex). Injetavel p/ teste determinista. */
  generateId?: () => string;
}

/** Pedido de escrita de um artefato. */
export interface WriteArtifactInput {
  runId: string;
  /** Raiz do run dir: `<project>/.lionclaw/workflows/<runId>/`. */
  runDir: string;
  /**
   * Path RELATIVO ao run dir (ex: `artifacts/plan.md`, `delivery.md`). Path
   * absoluto so e aceito se cair DENTRO do run dir canonico; qualquer escape e
   * recusado.
   */
  relativePath: string;
  content: string;
  /** Classificacao livre do artefato (ex: 'plan', 'delivery', 'anchors'). */
  kind: string;
  nodeId?: string | null;
  /** Metadata extra serializada em metadata_json. */
  metadata?: Record<string, unknown>;
}

export interface WriteArtifactResult {
  artifact: DynamicWorkflowArtifact;
  /** Path ABSOLUTO canonico onde o conteudo foi gravado. */
  absolutePath: string;
  sha256: string;
}

function defaultGenerateId(): string {
  return `dwfa_${createHash('sha256')
    .update(`${Date.now()}:${Math.random()}`)
    .digest('hex')
    .slice(0, 24)}`;
}

/** sha256 hex de uma string (utf-8). Exportado p/ reuso por checkpoints/cost. */
export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Canonicaliza e VALIDA que `target` cai dentro de `runDir`. Resolve symlink do
 * que ja existe (realpath dos ancestrais presentes) para barrar symlink escape.
 * Retorna o path absoluto canonico ou joga `WorkflowArtifactPathError`.
 *
 * Exportada porque a primitiva `artifact()` do host (S11) tambem valida antes de
 * delegar, e os testes exercem o guard isoladamente.
 */
export function resolveArtifactPath(
  runDir: string,
  target: string,
): string {
  // Raiz canonica: realpath quando o run dir ja existe; senao o resolve cru
  // (run dir e criado pelo proprio writeArtifact logo a seguir).
  const canonicalRoot = existsSync(runDir) ? realpathSync(runDir) : resolve(runDir);

  const absoluteTarget = isAbsolute(target) ? resolve(target) : resolve(canonicalRoot, target);

  // Resolve symlink do ancestral existente mais profundo, para que um symlink
  // intermediario que aponte para fora seja detectado.
  const canonicalTarget = canonicalizeExisting(absoluteTarget);

  if (!isWithin(canonicalRoot, canonicalTarget)) {
    throw new WorkflowArtifactPathError(
      canonicalRoot,
      target,
      'o caminho resolvido escapa a raiz do run dir',
    );
  }
  return canonicalTarget;
}

/** True se `child` e o proprio `root` ou esta abaixo dele (por segmento). */
function isWithin(root: string, child: string): boolean {
  if (child === root) return true;
  const rel = relative(root, child);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Resolve symlinks do prefixo JA existente de um path absoluto, preservando os
 * segmentos finais ainda inexistentes. Assim `runDir/artifacts/x.md` e
 * canonicalizado mesmo antes de `x.md` existir, mas um `artifacts` que seja
 * symlink para fora e detectado.
 */
function canonicalizeExisting(absoluteTarget: string): string {
  if (existsSync(absoluteTarget)) {
    return realpathSync(absoluteTarget);
  }
  const segments = absoluteTarget.split(sep);
  // Caminha de tras pra frente ate achar um ancestral existente.
  for (let i = segments.length - 1; i > 0; i--) {
    const prefix = segments.slice(0, i).join(sep) || sep;
    if (existsSync(prefix)) {
      const realPrefix = realpathSync(prefix);
      const remainder = segments.slice(i);
      return join(realPrefix, ...remainder);
    }
  }
  return absoluteTarget;
}

/**
 * Escreve um artefato no run dir (validado), calcula sha256 e registra em
 * `dynamic_workflow_artifacts`. Cria os diretorios intermediarios DENTRO do run
 * dir conforme necessario. Joga `WorkflowArtifactPathError` para qualquer alvo
 * fora da raiz, antes de tocar o disco.
 */
export function writeArtifact(
  deps: WorkflowArtifactsDeps,
  input: WriteArtifactInput,
): WriteArtifactResult {
  const absolutePath = resolveArtifactPath(input.runDir, input.relativePath);

  // Garante o run dir e os subdiretorios do alvo (todos dentro da raiz validada).
  const parentDir = absolutePath.slice(0, absolutePath.lastIndexOf(sep)) || sep;
  mkdirSync(parentDir, { recursive: true });

  writeFileSync(absolutePath, input.content, 'utf8');
  const sha256 = sha256Hex(input.content);

  const id = (deps.generateId ?? defaultGenerateId)();
  const artifact = deps.registerArtifact({
    id,
    runId: input.runId,
    nodeId: input.nodeId ?? null,
    kind: input.kind,
    path: absolutePath,
    sha256,
    metadataJson: JSON.stringify(input.metadata ?? {}),
  });

  logger.info(
    { runId: input.runId, kind: input.kind, path: absolutePath, sha256 },
    'artifact gravado e registrado',
  );

  return { artifact, absolutePath, sha256 };
}

/**
 * Caminho ABSOLUTO do `events.jsonl` do run (logs/events.jsonl, 3.2). Helper de
 * conveniencia para o `workflow-events.ts` montar o `appendJsonl` real (a
 * escrita do jsonl tambem fica confinada ao run dir).
 */
export function runLogPath(runDir: string, fileName: string): string {
  return resolveArtifactPath(runDir, join('logs', fileName));
}
