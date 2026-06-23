/**
 * dynamic-workflows/workflow-validator.ts
 *
 * Validacao do PACOTE antes de executar (SPEC-010, secao 15). Produz um
 * `DynamicWorkflowValidationReport` ({ ok, issues[] }) com codigos estaveis por
 * regra. O Lionclaw RECUSA o workflow.js quando qualquer regra da 15 falha.
 *
 * Principio 22.3 (decisao fechada): o manifest e o CONTRATO; NUNCA derivamos o
 * manifest do AST do workflow.js. Aqui o manifest entra ja parseado (do pacote
 * do builder ou do workflow.js existente carregado pelo create) e e validado
 * como dado; o workflow.js e validado ESTATICAMENTE CONTRA o manifest (o JS nao
 * pode referenciar node fora do manifest nem ampliar permissao). Permissao/
 * writeSet sao declaracao explicita do manifest, nao inferencia do codigo.
 *
 * Regras cobertas (15):
 *  - subset ESM / meta literal / run export / API proibida / determinismo
 *    (delegado ao compiler da S03);
 *  - fase declarada fora de meta.phases / phases do manifest;
 *  - node referenciado no JS cujo id nao existe no manifest;
 *  - agent() sem agentId; access invalido;
 *  - schemaRef inexistente; agentId inexistente no catalogo (risco 10);
 *  - JS amplia writeSet/tools/MCP/Bash/rede/comandos alem do manifest;
 *  - writer paralelo declarado (proibido fora do Apendice A);
 *  - gate `auto` com check sem implementacao deterministica.
 *
 * ABI-safe: importa SO o compiler da S03 e tipos. Sem db.ts, sem better-sqlite3.
 * A protecao REAL e o processo filho + host API + policy por node (15:
 * "analise estatica nao basta"); este modulo fecha os erros estaticos.
 */

import { compileWorkflowJs, extractWorkflowMeta } from './workflow-js-compiler';
import type {
  DynamicWorkflowManifest,
  DynamicWorkflowManifestNode,
  DynamicWorkflowValidationIssue,
  DynamicWorkflowValidationReport,
} from './types';
import { sha256Hex } from './workflow-context-bundle';

/**
 * Tipos de check de gate com implementacao DETERMINISTICA (espelha o
 * `DETERMINISTIC_KINDS` privado de workflow-gates.ts da S06; nao exportado la,
 * replicado aqui por containment da onda - ANCHORS 11). Gate `auto` cujo check
 * nao esteja neste conjunto e REPROVADO (regra 15).
 */
export const DETERMINISTIC_GATE_CHECK_KINDS = [
  'command',
  'containment',
  'schema',
  'expected-files',
] as const;

const DETERMINISTIC_GATE_KIND_SET = new Set<string>(
  DETERMINISTIC_GATE_CHECK_KINDS,
);

/** Valores validos de `access` por node (8.1). */
const VALID_ACCESS = new Set(['read-only', 'workspace-write']);
/** Tipos validos de node (6.3). */
const VALID_NODE_TYPES = new Set([
  'agent',
  'parallel',
  'gate',
  'artifact',
  'checkpoint',
]);

/** Entrada da validacao do pacote (secao 15). */
export interface ValidateWorkflowPackageInput {
  /** Fonte do workflow.js (subset ESM). */
  workflowJsSource: string;
  /** Manifest JA parseado (contrato; nunca derivado do AST - 22.3). */
  manifest: unknown;
  /**
   * Ids de agentes existentes no catalogo (risco 10). Tipicamente
   * `bundle.agentCatalogSnapshot.map(a => a.id)`. Quando ausente/undefined, a
   * checagem de existencia de agente e PULADA (sinaliza warning).
   */
  catalogAgentIds?: string[];
  /**
   * Nomes de arquivo de schema presentes no pacote (ex: ['scout.schema.json']).
   * schemaRef que aponte para algo fora desta lista e erro. Aceita match por
   * nome de arquivo (basename) ou por ref relativo `schemas/<nome>`.
   */
  schemaFileNames?: string[];
}

function issue(
  code: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
  nodeId?: string,
): DynamicWorkflowValidationIssue {
  return { code, message, severity, ...(nodeId ? { nodeId } : {}) };
}

/**
 * Valida o shape do manifest como CONTRATO (6.3). Retorna o manifest tipado
 * quando minimamente estrutural, ou null com issues quando o shape e invalido.
 */
function validateManifestShape(
  manifest: unknown,
  issues: DynamicWorkflowValidationIssue[],
): DynamicWorkflowManifest | null {
  if (typeof manifest !== 'object' || manifest === null) {
    issues.push(issue('manifest-invalid', 'manifest ausente ou nao e objeto'));
    return null;
  }
  const m = manifest as Record<string, unknown>;
  if (m.version !== 1) {
    issues.push(issue('manifest-version', 'manifest.version deve ser 1'));
  }
  if (typeof m.name !== 'string' || m.name.length === 0) {
    issues.push(issue('manifest-name', 'manifest.name ausente ou vazio'));
  }
  if (!Array.isArray(m.phases) || m.phases.length === 0) {
    issues.push(
      issue('manifest-phases', 'manifest.phases deve ser array nao-vazio'),
    );
  }
  if (!Array.isArray(m.nodes) || m.nodes.length === 0) {
    issues.push(
      issue('manifest-nodes', 'manifest.nodes deve ser array nao-vazio'),
    );
  }
  if (!Array.isArray(m.gates)) {
    issues.push(issue('manifest-gates', 'manifest.gates deve ser array'));
  }
  const parallelism = m.parallelism as Record<string, unknown> | undefined;
  if (typeof parallelism !== 'object' || parallelism === null) {
    issues.push(
      issue('manifest-parallelism', 'manifest.parallelism ausente'),
    );
  }
  const estimate = m.estimate as Record<string, unknown> | undefined;
  if (typeof estimate !== 'object' || estimate === null) {
    issues.push(issue('manifest-estimate', 'manifest.estimate ausente'));
  }
  // Se faltou algo estrutural grave (nodes/phases nao-array), nao da pra seguir.
  if (!Array.isArray(m.nodes) || !Array.isArray(m.phases)) {
    return null;
  }
  return manifest as DynamicWorkflowManifest;
}

/**
 * Extrai (heuristica textual conservadora) os ids de node referenciados no
 * workflow.js. NAO e derivacao do manifest (22.3): e a checagem inversa - o JS
 * nao pode citar node fora do manifest. Procura literais string passados as
 * primitivas do coordinator (agent/gate/parallel/pipeline/checkpoint/artifact)
 * na forma `primitiva('<id>'` ou `primitiva({ id: '<id>'`/`node: '<id>'`.
 *
 * Limite honesto: ids construidos dinamicamente nao sao capturados aqui; o
 * runner (S11) ainda barra id fora do conjunto pre-expandido em runtime (7.5).
 * Esta checagem pega os casos estaticos obvios sem virar um interpretador.
 */
export function extractReferencedNodeIds(workflowJsSource: string): Set<string> {
  const ids = new Set<string>();
  // Literal string seguido de `+` (modulo espaco) = id construido por
  // concatenacao dinamica (ex: `id: 'fix-r' + round`). Capturar so o prefixo
  // literal seria falso-positivo (o manifest pre-expande fix-r0/r1/r2, nao
  // 'fix-r'). Ids dinamicos sao barrados em runtime pelo runner (7.5); aqui
  // a checagem estatica os IGNORA. Template literais (backtick) ja nao casam
  // os regex abaixo (que exigem aspas simples/duplas).
  const isDynamicConcat = (lastIndex: number): boolean =>
    /^\s*\+/.test(workflowJsSource.slice(lastIndex, lastIndex + 16));
  // primitiva('id' | "id"
  const callRe =
    /\b(?:agent|gate|parallel|pipeline|checkpoint|artifact)\s*\(\s*['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(workflowJsSource)) !== null) {
    if (!isDynamicConcat(callRe.lastIndex)) ids.add(m[1]);
  }
  // { id: 'x' } / { node: 'x' } dentro de chamada de primitiva (forma objeto).
  const objRe = /\b(?:id|node|nodeId)\s*:\s*['"]([^'"]+)['"]/g;
  while ((m = objRe.exec(workflowJsSource)) !== null) {
    if (!isDynamicConcat(objRe.lastIndex)) ids.add(m[1]);
  }
  return ids;
}

/** Normaliza um schemaRef para basename (aceita `schemas/x.json` e `x.json`). */
function schemaBasename(ref: string): string {
  const slash = ref.lastIndexOf('/');
  return slash >= 0 ? ref.slice(slash + 1) : ref;
}

/**
 * Valida um pacote de workflow (secao 15). Produz o relatorio estruturado. Nao
 * joga: erros viram issues com `severity: 'error'` e `ok=false`.
 */
export function validateWorkflowPackage(
  input: ValidateWorkflowPackageInput,
  now: () => string = () => new Date().toISOString(),
): DynamicWorkflowValidationReport {
  const issues: DynamicWorkflowValidationIssue[] = [];

  // 1. Subset ESM / meta / run / API proibida / determinismo (compiler S03).
  const compiled = compileWorkflowJs(input.workflowJsSource);
  if (!compiled.ok) {
    for (const e of compiled.errors) {
      issues.push(issue(e.code, e.message));
    }
  }

  // 2. Manifest como contrato (shape).
  const manifest = validateManifestShape(input.manifest, issues);

  // Sem manifest estrutural minimo, encerra com o que ja temos.
  if (!manifest) {
    return finalize(issues, now, input.manifest);
  }

  const phaseIds = new Set(manifest.phases.map((p) => p.id));
  const nodeIds = new Set(manifest.nodes.map((n) => n.id));
  const schemaSet = new Set((input.schemaFileNames ?? []).map(schemaBasename));
  const catalogSet = input.catalogAgentIds
    ? new Set(input.catalogAgentIds)
    : null;

  // 3. meta.phases do JS devem bater com as phases do manifest (fase declarada
  //    fora de meta.phases / manifest = erro). So tenta se o meta extraiu.
  const metaResult = extractWorkflowMeta(input.workflowJsSource);
  if (metaResult.ok) {
    for (const ph of metaResult.meta.phases) {
      if (!phaseIds.has(ph)) {
        issues.push(
          issue(
            'phase-not-in-manifest',
            `fase '${ph}' declarada em meta.phases nao existe em manifest.phases`,
          ),
        );
      }
    }
  }

  // 4. Node referenciado no JS cujo id nao existe no manifest (15).
  const referenced = extractReferencedNodeIds(input.workflowJsSource);
  for (const ref of referenced) {
    // Ids de fase tambem aparecem em phase('x'); aceita se for phase OU node.
    if (!nodeIds.has(ref) && !phaseIds.has(ref)) {
      issues.push(
        issue(
          'node-not-in-manifest',
          `node/id '${ref}' referenciado no workflow.js nao existe no manifest (15; o JS nunca amplia o contrato)`,
        ),
      );
    }
  }

  // 5. Validacoes por node do manifest.
  for (const node of manifest.nodes) {
    validateNode(node, { schemaSet, catalogSet, issues });
  }

  // 6. Writer paralelo proibido (15; parallelism.parallelWritersAllowed fixo
  //    em false no primeiro template - 6.3/7.4). O tipo estatico e o literal
  //    `false`, mas o manifest vem de JSON.parse (nao confiavel): le via unknown
  //    para o guard de runtime valer mesmo se o pacote trouxer true.
  const parallelWritersAllowed = manifest.parallelism
    ? (manifest.parallelism as { parallelWritersAllowed?: unknown })
        .parallelWritersAllowed
    : undefined;
  if (parallelWritersAllowed === true) {
    issues.push(
      issue(
        'parallel-writer-forbidden',
        'parallelWritersAllowed=true proibido fora do template do Apendice A (15/7.4)',
      ),
    );
  }

  // 7. Gates: gate `auto` com check sem implementacao deterministica reprova
  //    (15). O check vem em gate_config; aceitamos a forma { checks: [{kind}] }.
  validateGates(manifest, issues);

  // 8. Catalogo ausente: nao da pra checar existencia de agente (risco 10) -
  //    sinaliza como warning para o create decidir (nao reprova sozinho).
  if (!catalogSet) {
    issues.push(
      issue(
        'agent-catalog-absent',
        'catalogo de agentes nao fornecido: existencia de agentId nao verificada (risco 10)',
        'warning',
      ),
    );
  }

  return finalize(issues, now, manifest);
}

interface NodeValidationCtx {
  schemaSet: Set<string>;
  catalogSet: Set<string> | null;
  issues: DynamicWorkflowValidationIssue[];
}

function validateNode(
  node: DynamicWorkflowManifestNode,
  ctx: NodeValidationCtx,
): void {
  const { issues } = ctx;
  if (!node.id || typeof node.id !== 'string') {
    issues.push(issue('node-id-missing', 'node sem id valido'));
    return;
  }
  if (!VALID_NODE_TYPES.has(node.type)) {
    issues.push(
      issue('node-type-invalid', `node '${node.id}' com type invalido: ${node.type}`, 'error', node.id),
    );
  }
  // access invalido (15).
  if (node.access !== undefined && !VALID_ACCESS.has(node.access)) {
    issues.push(
      issue('access-invalid', `node '${node.id}' com access invalido: ${node.access}`, 'error', node.id),
    );
  }
  // agent() sem agentId (15): node type 'agent' precisa de agentId.
  if (node.type === 'agent') {
    if (!node.agentId || typeof node.agentId !== 'string') {
      issues.push(
        issue('agent-id-missing', `node agent '${node.id}' sem agentId (15)`, 'error', node.id),
      );
    } else if (ctx.catalogSet && !ctx.catalogSet.has(node.agentId)) {
      // agentId inexistente no catalogo (risco 10).
      issues.push(
        issue(
          'agent-missing',
          `agentId '${node.agentId}' do node '${node.id}' nao existe no catalogo (risco 10)`,
          'error',
          node.id,
        ),
      );
    }
  }
  // writer unico: node workspace-write precisa de writeSet + isolation run-workspace (7.4).
  if (node.access === 'workspace-write') {
    if (!Array.isArray(node.writeSet) || node.writeSet.length === 0) {
      issues.push(
        issue('writeset-missing', `node writer '${node.id}' sem writeSet (7.4)`, 'error', node.id),
      );
    }
    if (node.isolation !== 'run-workspace') {
      issues.push(
        issue(
          'isolation-invalid',
          `node writer '${node.id}' deve declarar isolation 'run-workspace' (7.4)`,
          'error',
          node.id,
        ),
      );
    }
    // F1 HOTFIX (SPEC-010 sec 3.1 / D-7): node workspace-write (writer = coder/fix)
    // NUNCA pode declarar schemaRef - SEM override, SEM excecao. Forced structured
    // output num produtor de codigo trava o run (re-prompt silencioso -> stall
    // watchdog mata, $0/3min). O host ja usa SO o schemaRef canonico do manifest e
    // ignora o arg.schema; esta regra trava a reintroducao do hang quando o Maestro
    // edita o manifest/JS. Writers rodam livres (texto cru); so validadores/planner
    // (read-only, devolvem DATA) declaram schemaRef.
    if (node.schemaRef) {
      issues.push(
        issue(
          'writer-schema-forbidden',
          `node writer '${node.id}' (workspace-write) NUNCA pode declarar schemaRef; ` +
            `schema forcado num produtor de codigo trava o run (3.1/D-7)`,
          'error',
          node.id,
        ),
      );
    }
  }
  // schemaRef inexistente (15): se declara schemaRef, o schema precisa existir.
  if (node.schemaRef) {
    const base = schemaBasename(node.schemaRef);
    if (!ctx.schemaSet.has(base)) {
      issues.push(
        issue(
          'schema-missing',
          `schemaRef '${node.schemaRef}' do node '${node.id}' nao existe no pacote (15)`,
          'error',
          node.id,
        ),
      );
    }
  }
}

/**
 * Valida gates (15): todo gate referencia blocks; gate `auto` exige que cada
 * check do node de gate correspondente seja deterministico. O gate node carrega
 * os checks em `gate_config` no manifest; aceitamos a forma do node
 * `type: 'gate'` cujo id casa com o gate, lendo `node.gateConfig.checks` ou
 * `node.checks` quando presentes (via cast tipado estreito, nunca `unknown`
 * solto). Quando o manifest nao carrega checks inline, a regra so verifica
 * modo/blocks (o runner de gate reavalia em runtime).
 */
function validateGates(
  manifest: DynamicWorkflowManifest,
  issues: DynamicWorkflowValidationIssue[],
): void {
  const nodeById = new Map(manifest.nodes.map((n) => [n.id, n]));
  for (const gate of manifest.gates ?? []) {
    if (!gate.id) {
      issues.push(issue('gate-id-missing', 'gate sem id'));
      continue;
    }
    if (!['auto', 'orchestrator', 'human'].includes(gate.mode)) {
      issues.push(
        issue('gate-mode-invalid', `gate '${gate.id}' com mode invalido: ${gate.mode}`),
      );
    }
    if (!Array.isArray(gate.blocks)) {
      issues.push(
        issue('gate-blocks-invalid', `gate '${gate.id}' sem array blocks`),
      );
    }
    if (gate.mode !== 'auto') continue;

    // gate auto: localiza o node de gate (mesmo id) e checa os kinds dos checks.
    const node = nodeById.get(gate.id) as
      | (DynamicWorkflowManifestNode & {
          gateConfig?: { checks?: Array<{ kind?: unknown }> };
          checks?: Array<{ kind?: unknown }>;
        })
      | undefined;
    const checks =
      node?.gateConfig?.checks ?? node?.checks ?? undefined;
    if (!Array.isArray(checks) || checks.length === 0) {
      issues.push(
        issue(
          'gate-auto-no-checks',
          `gate auto '${gate.id}' sem checks deterministicos declarados (15)`,
        ),
      );
      continue;
    }
    for (const c of checks) {
      const kind = typeof c?.kind === 'string' ? c.kind : '';
      if (!DETERMINISTIC_GATE_KIND_SET.has(kind)) {
        issues.push(
          issue(
            'gate-auto-nondeterministic',
            `gate auto '${gate.id}' tem check '${kind || '(sem kind)'}' sem implementacao deterministica (15)`,
          ),
        );
      }
    }
  }
}

function finalize(
  issues: DynamicWorkflowValidationIssue[],
  now: () => string,
  manifest: unknown,
): DynamicWorkflowValidationReport {
  const ok = !issues.some((i) => i.severity === 'error');
  let manifestHash: string | undefined;
  if (manifest && typeof manifest === 'object') {
    try {
      manifestHash = sha256Hex(JSON.stringify(manifest));
    } catch {
      manifestHash = undefined;
    }
  }
  return { ok, issues, manifestHash, checkedAt: now() };
}
