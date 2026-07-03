/**
 * dynamic-workflows/sprint-node-factory.ts (SPEC-010 redesign FASE 4a-C2)
 *
 * FABRICA concreta de nodes de DESENVOLVIMENTO. `materializeSprintPlan`
 * (workflow-host-api.ts) chama esta fabrica via o seam `ctx.buildSprintNodes`
 * para expandir um `DynamicWorkflowSprintPlan` JA normalizado/validado nos
 * `DynamicWorkflowManifestNode` de dev (coder -> validadores -> fix por sprint e
 * rodada). Os ids seguem EXATAMENTE o CONTRATO DE IDS do C1
 * (`templates/adversarial-feature-delivery.ts`): `devCoderNodeId`,
 * `devValidatorNodeId`, `devFixNodeId`, `devValidatorGroupId`, `devSprintId`. NUNCA
 * re-deriva o formato por concatenacao ad-hoc - reusa os helpers do template.
 *
 * Contrato (sec 5.1):
 *  - retorna `manifestNodes` (entram no manifest expandido; o `agent()` de dev
 *    clampa contra eles - manifest = TETO, 8.3), `createInputs` (uma linha de
 *    `dynamic_workflow_nodes` por node, via `manifestNodeToCreateInput`) e o mapa
 *    `sprintNodeIds` (`{ sprintId, nodeIds[] }` por sprint, ordem coder ->
 *    validadores (UM por agente em sprint.validatorAgentIds) -> fix por rodada) que
 *    o `.js` usa para orquestrar;
 *  - pre-expande TODAS as rodadas do fix loop ate `maxDevRounds` (os ids
 *    `*-s{S}-r{R}` ja existem no manifest quando a rodada roda; a regra de
 *    `workflow-host-api.ts` que proibe node fora do manifest fica intacta);
 *  - DETERMINISTICO: zero relogio/random; mesma entrada -> mesma saida (o resume
 *    re-roda o `.js` do topo e a materializacao e idempotente, sec 5.1).
 *
 * GRANTS do manifest = TETO que casa com o que o `.js` declara em `agent()` (o
 * clamp so ESTREITA, nunca amplia, 8.3): coder/fix sao writers
 * (`workspace-write` + WRITE_TOOLS + Bash + DEV_COMMANDS + isolation
 * run-workspace + writeSet do `writeSetHint`); validadores sao read-only
 * (READ_TOOLS). F1 HOTFIX (sec 3.1): coder/fix NAO declaram schemaRef (writer roda
 * livre; schema forcado num produtor de codigo trava o run); SO os validadores de
 * codigo (que devolvem DATA) reusam o ref de validador do template. writeSet vazio
 * do plano vira `['**']` (workspace do
 * run = fronteira de containment; protected paths sao checados a parte no host e
 * pos-hoc no commit) para o writer passar a validacao de pacote runtime (um
 * writer SEM writeSet reprova, 7.4).
 *
 * ABI-safe: zero import de db.ts / better-sqlite3 / electron. So tipos puros + os
 * helpers de id do template (que tambem sao ABI-safe) + o mapper de create input.
 */

import type {
  DynamicWorkflowManifestNode,
  DynamicWorkflowNodeCreateInput,
  DynamicWorkflowSprintPlan,
  PlannedSprint,
} from './types';
import { manifestNodeToCreateInput } from './workflow-create';
import {
  DEV_DEFAULT_VALIDATOR_AGENT_IDS,
  DEV_REFUTER_AGENT_ID,
  REFUTE_SCHEMA_FILE,
  devCoderNodeId,
  devFixNodeId,
  devRedevCoderNodeId,
  devRedevFixNodeId,
  devRedevRefuterNodeId,
  devRedevTag,
  devRedevValidatorGroupId,
  devRedevValidatorNodeId,
  devRefuterNodeId,
  devSprintId,
  devValidatorGroupId,
  devValidatorNodeId,
} from './templates/adversarial-feature-delivery';

/**
 * Tools de ESCRITA do coder/fix (TETO; o `.js` declara as mesmas em WRITE_TOOLS).
 * O clamp do host intersecta o arg com este teto; manter alinhado com o template.
 */
const DEV_WRITE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'] as const;
/** Tools READ-ONLY dos validadores (TETO; espelha READ_TOOLS do template). */
const DEV_READ_TOOLS = ['Read', 'Glob', 'Grep'] as const;
/**
 * Comandos Bash auto-aprovados do coder/fix (TETO; espelha DEV_COMMANDS do `.js`).
 *
 * SM-39: o coder valida com REDE/DEPS controlados. `npm run typecheck`/`npm run test`
 * ja estavam na allowlist, mas sem `npm install`/`npm ci` o writer nao consegue
 * baixar deps -> os DEV_COMMANDS de validacao executavel reprovam (modulos ausentes).
 * Habilitar `npm install`/`npm ci` da ao coder o caminho CONTROLADO de instalar deps
 * e rodar typecheck/test (validacao executavel, nao so estatica). O match e por
 * prefixo de TOKEN (isCommandAllowed), entao `npm install <pkg>` tambem casa; `npm`
 * isolado nunca libera comando arbitrario fora desta lista. Validadores (read-only)
 * NAO recebem Bash nem comandos: este TETO so vale para os writers coder/fix.
 */
const DEV_COMMANDS = ['npm run typecheck', 'npm run test', 'npm install', 'npm ci'] as const;

/**
 * Deadline do node WRITER (coder/fix). SM-7: sem `timeoutMs` declarado, o watchdog
 * de stall do runner (`stallDelayFor`) cai no PISO de 3min (`STALL_WATCHDOG_FLOOR_MS`)
 * e mata TODO coder legitimo aos 3min ($0, 0 api_requests, "process aborted by user"),
 * porque o host await o agente como chamada opaca (nenhum progresso intra-node reseta
 * o timer). O comentario do runner ja antecipava "template canonico usa timeoutMs=20min",
 * mas a fabrica nunca declarava o campo. 20min da ao coder o deadline correto antes de
 * qualquer net de seguranca (stallDelayFor vira max(3min, 20min+1min) = 21min).
 */
const DEV_WRITER_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * Deadline do node VALIDADOR (read-only). Validadores terminam rapido, mas declaram
 * um teto explicito para nao herdarem silenciosamente o piso de 3min do watchdog
 * (consistencia com os writers; um validador que demore mais que 10min e anomalo).
 */
const DEV_VALIDATOR_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * schemaRef de saida dos validadores de codigo - reuso do VALIDATOR_SCHEMA do
 * template. Validadores devolvem DATA (findings), entao MANTEM schema.
 *
 * F1 HOTFIX (sec 3.1): coder/fix NAO declaram mais schemaRef. Forced structured
 * output (schema) num agente que produz CODIGO = re-prompt silencioso -> stall
 * watchdog mata o run ($0, 3min). Writers rodam livres (texto cru, write-tools),
 * igual o coder do harness; o host usa SO o schemaRef canonico do manifest (que
 * aqui fica ausente para o writer) e ignora qualquer arg.schema do `.js`. A regra
 * de policy do validator (writer-schema-forbidden) trava qualquer reintroducao.
 */
const DEV_VALIDATOR_SCHEMA_REF = 'schemas/validator.schema.json';

/**
 * schemaRef de saida do REFUTER (Fase 2, F2-S7): reuso do REFUTE_SCHEMA do template
 * (basename REFUTE_SCHEMA_FILE, registrado em WORKFLOW_SCHEMAS, F2-S5). O refuter e
 * read-only e devolve DATA estruturada (refutacoes por evidencia), entao DECLARA
 * schemaRef (como os validadores) - o host deriva o schema do node EXCLUSIVAMENTE
 * deste manifestNode.schemaRef. O basename tem que estar em schemaFileNames (do
 * pacote runtime) ou o node reprova com schema-missing; F2-S5 ja garante a entrada.
 */
const DEV_REFUTER_SCHEMA_REF = `schemas/${REFUTE_SCHEMA_FILE}`;

/** Fase FIXA dos nodes de dev (sec 5.1: granularidade por sprint vem da metadata). */
const DEV_PHASE_ID = 'Desenvolvimento';

/**
 * Globs de teste SEMPRE permitidos ao writer. O fluxo de dev tem um `validator-tests`
 * que COBRA testes, entao o coder PRECISA poder escreve-los mesmo quando o planner
 * nao os declara no `writeSetHint` (ex: testes de contrato em `tests/` na raiz do
 * monorepo). Sem isso o node falha por "tocou arquivos fora do writeSet" (7.4) e a
 * rodada de dev quebra de forma intermitente toda vez que o agente cria um teste.
 * Cobertura: testes na raiz, em pacotes, e os padroes de nome usuais.
 */
const ALWAYS_WRITABLE_TEST_GLOBS = [
  'tests/**',
  'test/**',
  '**/tests/**',
  '**/test/**',
  '**/__tests__/**',
  '**/*.test.*',
  '**/*.spec.*',
];

/**
 * writeSet do writer (sec 5.1): usa o `writeSetHint` do plano + os globs de teste
 * (sempre permitidos, ver `ALWAYS_WRITABLE_TEST_GLOBS`). writeSet vazio vira `['**']`
 * (workspace do run = fronteira; ja cobre testes). Um writer com writeSet vazio
 * reprova na validacao de pacote runtime (7.4), entao a fabrica garante nao-vazio.
 */
function writerWriteSet(sprint: PlannedSprint): string[] {
  const base = sprint.writeSetHint.length > 0 ? [...sprint.writeSetHint] : ['**'];
  // Fronteira total ja cobre tudo (inclusive testes): nao precisa anexar.
  if (base.includes('**')) return base;
  const merged = [...base];
  for (const glob of ALWAYS_WRITABLE_TEST_GLOBS) {
    if (!merged.includes(glob)) merged.push(glob);
  }
  return merged;
}

/**
 * SM-49: tag de rodada de redev (`-redev{N}` 1-based; vazia = fix loop automatico).
 * Os builders abaixo aceitam `redevRound` (default 0 = automatico) e injetam a tag
 * no id/label, REUSANDO os helpers de id do template (nunca re-derivam o formato).
 */
function coderIdFor(sprintIndex: number, redevRound: number, round: number): string {
  return redevRound > 0
    ? devRedevCoderNodeId(sprintIndex, redevRound, round)
    : devCoderNodeId(sprintIndex, round);
}
function fixIdFor(sprintIndex: number, redevRound: number, round: number): string {
  return redevRound > 0
    ? devRedevFixNodeId(sprintIndex, redevRound, round)
    : devFixNodeId(sprintIndex, round);
}
function validatorIdFor(
  validatorIndex: number,
  sprintIndex: number,
  redevRound: number,
  round: number,
): string {
  return redevRound > 0
    ? devRedevValidatorNodeId(validatorIndex, sprintIndex, redevRound, round)
    : devValidatorNodeId(validatorIndex, sprintIndex, round);
}
function validatorGroupIdFor(
  sprintIndex: number,
  redevRound: number,
  round: number,
): string {
  return redevRound > 0
    ? devRedevValidatorGroupId(sprintIndex, redevRound, round)
    : devValidatorGroupId(sprintIndex, round);
}
function refuterIdFor(
  sprintIndex: number,
  redevRound: number,
  round: number,
): string {
  return redevRound > 0
    ? devRedevRefuterNodeId(sprintIndex, redevRound, round)
    : devRefuterNodeId(sprintIndex, round);
}

/** Node coder de uma sprint+rodada (writer; agentId = especialista do plano). */
function buildCoderNode(
  sprint: PlannedSprint,
  round: number,
  redevRound = 0,
): DynamicWorkflowManifestNode {
  const tag = devRedevTag(redevRound);
  const id = coderIdFor(sprint.index, redevRound, round);
  return {
    id,
    type: 'agent',
    phaseId: DEV_PHASE_ID,
    agentId: sprint.coderAgentId,
    label: `coder ${devSprintId(sprint.index)}${tag} r${round}`,
    sprintId: devSprintId(sprint.index),
    roundIndex: round,
    access: 'workspace-write',
    readSet: ['**'],
    writeSet: writerWriteSet(sprint),
    isolation: 'run-workspace',
    allowedTools: [...DEV_WRITE_TOOLS],
    allowedCommands: [...DEV_COMMANDS],
    allowBash: true,
    // SM-39: writer com REDE liberada (audit-trail; entra no policyHash via grants).
    // O coder precisa de rede para `npm install`/`npm ci` antes de rodar os
    // DEV_COMMANDS de validacao executavel. Validadores read-only NAO recebem este
    // grant (eles nem declaram allowBash/allowNetwork).
    allowNetwork: true,
    // SM-7: deadline explicito do writer (sem ele o watchdog de stall cai no piso
    // de 3min e mata o coder antes de ele terminar). Ver DEV_WRITER_TIMEOUT_MS.
    timeoutMs: DEV_WRITER_TIMEOUT_MS,
    // F1 HOTFIX (sec 3.1): SEM schemaRef. Writer roda livre (texto cru); schema
    // forcado num agente que produz codigo trava o run (re-prompt -> stall).
    interruptible: 'before-start',
    canResume: true,
    produces: [`impl-${id}`],
    consumes: ['spec', 'sprint-plan'],
  };
}

/** Node fix de uma sprint+rodada (writer; reusa o coder especialista da sprint). */
function buildFixNode(
  sprint: PlannedSprint,
  round: number,
  redevRound = 0,
): DynamicWorkflowManifestNode {
  const tag = devRedevTag(redevRound);
  const id = fixIdFor(sprint.index, redevRound, round);
  const coderId = coderIdFor(sprint.index, redevRound, round);
  return {
    id,
    type: 'agent',
    phaseId: DEV_PHASE_ID,
    agentId: sprint.coderAgentId,
    label: `fix ${devSprintId(sprint.index)}${tag} r${round}`,
    sprintId: devSprintId(sprint.index),
    roundIndex: round,
    access: 'workspace-write',
    readSet: ['**'],
    writeSet: writerWriteSet(sprint),
    isolation: 'run-workspace',
    allowedTools: [...DEV_WRITE_TOOLS],
    allowedCommands: [...DEV_COMMANDS],
    allowBash: true,
    // SM-39: writer com REDE liberada (mesma razao do coder; npm install/ci + DEV_COMMANDS).
    allowNetwork: true,
    // SM-7: deadline explicito do writer (mesma razao do coder). Ver DEV_WRITER_TIMEOUT_MS.
    timeoutMs: DEV_WRITER_TIMEOUT_MS,
    // F1 HOTFIX (sec 3.1): SEM schemaRef. Writer roda livre (texto cru); schema
    // forcado num agente que produz codigo trava o run (re-prompt -> stall).
    interruptible: 'before-start',
    canResume: true,
    produces: [`fix-${id}`],
    consumes: [`impl-${coderId}`],
  };
}

/**
 * Node validador de codigo de uma sprint+rodada pelo INDICE do validador (read-only).
 * O `agentId` e o validador do plano em `sprint.validatorAgentIds[validatorIndex]`
 * (trocavel por sprint, D-3; o id e por indice, agnostico ao agente). O CHAMADOR ja
 * resolveu a lista efetiva de validadores (default = os 3 de codigo, sec 3.1/4.1).
 */
function buildValidatorNode(
  sprint: PlannedSprint,
  round: number,
  validatorIndex: number,
  validatorAgentId: string,
  redevRound = 0,
): DynamicWorkflowManifestNode {
  const tag = devRedevTag(redevRound);
  const id = validatorIdFor(validatorIndex, sprint.index, redevRound, round);
  const coderId = coderIdFor(sprint.index, redevRound, round);
  return {
    id,
    type: 'agent',
    phaseId: DEV_PHASE_ID,
    agentId: validatorAgentId,
    label: `validador ${validatorIndex} ${devSprintId(sprint.index)}${tag} r${round}`,
    sprintId: devSprintId(sprint.index),
    roundIndex: round,
    access: 'read-only',
    readSet: ['**'],
    allowedTools: [...DEV_READ_TOOLS],
    schemaRef: DEV_VALIDATOR_SCHEMA_REF,
    // SM-7: teto explicito (read-only termina rapido, mas nao herda o piso de 3min).
    timeoutMs: DEV_VALIDATOR_TIMEOUT_MS,
    interruptible: 'before-start',
    canResume: true,
    produces: [`validator-${id}`],
    consumes: [`impl-${coderId}`],
  };
}

/**
 * Node REFUTER de uma sprint+rodada (read-only, batch; Fase 2 F2-S7). Roda APOS os
 * validadores + greenCheck: recebe os findings CRUS dos validadores + a saida do
 * green-check do host + o codigo citado e devolve, por finding, { ref, verdict
 * (real|ruido), evidencia, severityConfirmada } (REFUTE_SCHEMA). agentId FIXO =
 * DEV_REFUTER_AGENT_ID (o seed dynamic-workflow-refuter, F2-S6; nao e trocavel por
 * sprint como os validadores). DECLARA schemaRef (devolve DATA estruturada, como os
 * validadores) - o host deriva o schema deste manifestNode.schemaRef. read-only:
 * READ_TOOLS, sem Bash/rede/comandos (consome a saida deterministica do host).
 */
function buildRefuterNode(
  sprint: PlannedSprint,
  round: number,
  redevRound = 0,
): DynamicWorkflowManifestNode {
  const tag = devRedevTag(redevRound);
  const id = refuterIdFor(sprint.index, redevRound, round);
  const coderId = coderIdFor(sprint.index, redevRound, round);
  return {
    id,
    type: 'agent',
    phaseId: DEV_PHASE_ID,
    agentId: DEV_REFUTER_AGENT_ID,
    label: `refuter ${devSprintId(sprint.index)}${tag} r${round}`,
    sprintId: devSprintId(sprint.index),
    roundIndex: round,
    access: 'read-only',
    readSet: ['**'],
    allowedTools: [...DEV_READ_TOOLS],
    schemaRef: DEV_REFUTER_SCHEMA_REF,
    // SM-7: teto explicito (read-only termina rapido, mas nao herda o piso de 3min).
    timeoutMs: DEV_VALIDATOR_TIMEOUT_MS,
    interruptible: 'before-start',
    canResume: true,
    produces: [`refuter-${id}`],
    consumes: [`impl-${coderId}`],
  };
}

/**
 * Lista EFETIVA de validadores de uma sprint (sec 3.1/4.1/D-3): usa
 * `sprint.validatorAgentIds` do plano (ja normalizado/validado); vazio (defensivo,
 * o normalize ja preenche) cai no default dos 3 validadores de codigo. A fabrica
 * cria UM validador node por entrada desta lista, na ordem.
 */
function effectiveValidatorAgentIds(sprint: PlannedSprint): string[] {
  return sprint.validatorAgentIds.length > 0
    ? [...sprint.validatorAgentIds]
    : [...DEV_DEFAULT_VALIDATOR_AGENT_IDS];
}

/** Node do grupo paralelo dos validadores de uma sprint+rodada (auditavel). */
function buildValidatorGroupNode(
  sprint: PlannedSprint,
  round: number,
  redevRound = 0,
): DynamicWorkflowManifestNode {
  const tag = devRedevTag(redevRound);
  const id = validatorGroupIdFor(sprint.index, redevRound, round);
  const coderId = coderIdFor(sprint.index, redevRound, round);
  return {
    id,
    type: 'parallel',
    phaseId: DEV_PHASE_ID,
    label: `Validadores ${devSprintId(sprint.index)}${tag} r${round}`,
    sprintId: devSprintId(sprint.index),
    roundIndex: round,
    canResume: false,
    produces: [`dev-validators-${devSprintId(sprint.index)}${tag}-r${round}`],
    consumes: [`impl-${coderId}`],
  };
}

/**
 * Resultado da fabrica (espelha o contrato do seam `ctx.buildSprintNodes` em
 * `HostApiRunContext`). `sprintNodeIds` ordena os nodes EXECUTAVEIS por sprint
 * (coder -> validadores (1 por agente) -> fix por rodada), o que o `.js` usa para
 * orquestrar e os testes assertam contra o CONTRATO DE IDS do template.
 */
export interface BuildSprintNodesResult {
  manifestNodes: DynamicWorkflowManifestNode[];
  createInputs: DynamicWorkflowNodeCreateInput[];
  sprintNodeIds: Array<{ sprintId: string; nodeIds: string[] }>;
}

/**
 * Constroi os nodes de DEV a partir do plano JA normalizado/validado (sec 5.1).
 * Para cada sprint, na ordem do plano, e cada rodada `r` em `[0, maxDevRounds)`:
 *   coder-s{S}-r{R} -> [grupo paralelo] validator-{i}-s{S}-r{R} (1 por agente em
 *   sprint.validatorAgentIds) -> fix-s{S}-r{R}
 *
 * `genNodeRowId` gera o id de ROW de cada node (`dynamic_workflow_nodes.id`,
 * distinto do `nodeId` logico); o RUNNER injeta o gerador real (hex). DETERMINISTICO
 * em relacao ao PLANO (a unica variacao e o id de row, opaco e nao referenciado pelo
 * `.js`).
 */
export function buildDevSprintNodes(
  plan: DynamicWorkflowSprintPlan,
  config: { maxDevRounds: number },
  genNodeRowId: (prefix: string) => string,
): BuildSprintNodesResult {
  // Teto GLOBAL do fix loop (FONTE UNICA = manifest.sprintPlan, via host).
  const maxDevRounds = Math.max(1, Math.floor(config.maxDevRounds));
  const manifestNodes: DynamicWorkflowManifestNode[] = [];
  const createInputs: DynamicWorkflowNodeCreateInput[] = [];
  const sprintNodeIds: Array<{ sprintId: string; nodeIds: string[] }> = [];

  // Sprints na ordem do plano (deps ja resolvidas pelo validateSprintPlan).
  for (const sprint of plan.sprints) {
    const sprintId = devSprintId(sprint.index);
    const executableIds: string[] = [];
    // Validadores EFETIVOS desta sprint (trocaveis por sprint, D-3; default = os 3
    // de codigo). UM node por agente, id por indice (validator-{i}-...).
    const validatorAgentIds = effectiveValidatorAgentIds(sprint);

    // Teto POR SPRINT (FIX-F2b): cada sprint pode declarar seu maxRounds (sec 3.1,
    // ja normalizado/validado). Pre-expande as rodadas DESTA sprint ate
    // min(sprint.maxRounds || maxDevRounds, maxDevRounds) - NUNCA acima do teto
    // global, para casar EXATAMENTE o loop do `.js` (que clampa igual). Assim cada
    // sprint tem coder/validators/fix materializados ate o SEU maxRounds, e nenhum
    // chamado do `.js` cai num node fora do manifest (regra de :634 intacta, 8.3).
    const sprintMaxRounds = Math.max(
      1,
      Math.min(
        sprint.maxRounds && sprint.maxRounds > 0 ? Math.floor(sprint.maxRounds) : maxDevRounds,
        maxDevRounds,
      ),
    );

    // Expande as rodadas do fix loop de UM `redevRound` (0 = fix loop automatico;
    // >0 = rodada de redev dirigida pelo humano apos o gate de entrega, SM-49).
    // Empurra os nodes no manifest na ordem coder -> grupo -> validadores -> fix.
    // `collectExecutable` controla se os ids entram em `executableIds` (sprintNodeIds):
    // SO o fix loop automatico (redevRound 0) entra, pois o `.js` reusa sprintNodeIds
    // para orquestrar o fix loop. Os ids de RE-DEV o `.js` constroi sozinho (runSprint
    // com redevRound) - eles precisam SO existir no manifest (clamp do host), nao em
    // sprintNodeIds.
    const expandRounds = (redevRound: number, collectExecutable: boolean): void => {
      for (let round = 0; round < sprintMaxRounds; round++) {
        const coder = buildCoderNode(sprint, round, redevRound);
        const group = buildValidatorGroupNode(sprint, round, redevRound);
        const validators = validatorAgentIds.map((validatorAgentId, vi) =>
          buildValidatorNode(sprint, round, vi, validatorAgentId, redevRound),
        );
        // F2-S7: 1 no refuter por sprint/rodada (read-only, batch), rodado APOS os
        // validadores para julgar os findings por evidencia. Materializado SEMPRE no
        // manifest (auto + redev), senao node-not-in-manifest no `.js`.
        const refuter = buildRefuterNode(sprint, round, redevRound);
        const fix = buildFixNode(sprint, round, redevRound);

        // Ordem no manifest: coder, grupo paralelo, validadores, refuter, fix (o grupo
        // entra ANTES dos seus membros, como na pre-expansao de planejamento do C1; o
        // refuter entre os validadores e o fix, espelhando a ordem do `.js`).
        manifestNodes.push(coder, group, ...validators, refuter, fix);

        if (collectExecutable) {
          // sprintNodeIds: SO os nodes executaveis que o `.js` chama via agent() no
          // fix loop AUTOMATICO, na ordem coder -> validadores (1 por agente) ->
          // refuter -> fix (CONTRATO DE IDS; o grupo paralelo e estrutural, nao um
          // agent()). O refuter entra APENAS no redevRound 0 (collectExecutable), como
          // os validadores: no redev o `.js` reconstroi os ids sozinho (so precisam
          // existir no manifest para o clamp do host).
          executableIds.push(coder.id);
          for (const v of validators) executableIds.push(v.id);
          executableIds.push(refuter.id);
          executableIds.push(fix.id);
        }
      }
    };

    // 1. Fix loop AUTOMATICO (redevRound 0): entra no manifest E em sprintNodeIds.
    expandRounds(0, true);

    // 2. SM-49 (entrega: reject volta pro dev): pre-expande as rodadas de RE-DEV
    // (redev1..redev{maxDevRounds}) com ids -redev{N} para o host nunca ver
    // `node-not-in-manifest` quando o `.js` re-roda a sprint apos um reject de
    // entrega. So entram no MANIFEST (clamp do host); NAO entram em sprintNodeIds (o
    // `.js` constroi os ids de redev sozinho). ADITIVOS: o caminho legado nunca os toca.
    for (let redevRound = 1; redevRound <= maxDevRounds; redevRound++) {
      expandRounds(redevRound, false);
    }

    sprintNodeIds.push({ sprintId, nodeIds: executableIds });
  }

  // createInputs: uma linha por node materializado (mesmo mapper do create do
  // build, R3-F2: nenhuma coluna orfa). O definitionId e preenchido pela CRUD do
  // runner (createNodes recebe definitionId), mas o mapper exige o campo; o host
  // passa o definitionId real ao chamar createNodes, e a CRUD sobrescreve. Aqui
  // usamos '' como placeholder (a CRUD faz `{ ...node, definitionId }`).
  for (const node of manifestNodes) {
    createInputs.push(manifestNodeToCreateInput(node, '', genNodeRowId('dwfn')));
  }

  return { manifestNodes, createInputs, sprintNodeIds };
}
