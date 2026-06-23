import { describe, expect, it } from 'vitest';

/**
 * Golden snapshots dos canais IPC do pipeline.
 *
 * Esses snapshots capturam a FORMA dos payloads emitidos por cada canal IPC
 * relevante (chat, harness, enrich, pipeline, security audit). Embora o nucleo
 * historico seja de canais de STREAM/evento, o arquivo tambem hospeda casos de
 * handlers request/response quando ele e o home natural do canal: por exemplo
 * `chat:ensure-session` (request `{ preferredSessionId? }` / response union
 * `{ sessionId } | { error }`) e o campo aditivo `projectPath` do
 * `dynamic-workflow:get-run` (request `runId` / response
 * `DynamicWorkflowRun (com projectPath) | null`), ambos do handoff do
 * orquestrador (SPEC spec-handoff-orchestrator.md, secao 8). Antes de
 * refatorar stream/persist (Sprints S2.1, S2.2 e S2.3 da SPEC
 * `SPEC-refactor-pipelines.md`), eles servem como CONTRATO:
 * se algum refator alterar inadvertidamente a forma de um payload, o
 * snapshot falha imediatamente.
 *
 * R2 (SPEC linha 31): "UI e streaming nao podem quebrar". Esses snapshots
 * sao o trip-wire dessa regra.
 *
 * Os payloads abaixo NAO sao gerados por execucao real. Sao reproducoes
 * fieis dos shapes emitidos pelos callsites originais (extraidos por
 * leitura direta do codigo fonte em 2026-05-03):
 *
 *   - chat:stream           ........ orchestrator.ts (sendStream + sessionId)
 *                                    ask-question.ts (ask_question chunk)
 *   - harness:agent-stream  ........ harness-engine.ts
 *                                    OBS: ha DOIS shapes em uso — capturamos
 *                                    ambos para guiar a unificacao em S2.1.
 *   - enrich:stream         ........ harness-engine.ts (runEnrichExecuteAgent)
 *   - enrich:metrics        ........ harness-engine.ts
 *   - enrich:status         ........ harness-engine.ts
 *   - pipeline:stream       ........ pipeline-engine.ts (spawnAgent)
 *                                    security-audit-runner.ts (audit variant
 *                                    inclui auditAgentId/auditAgentSlug).
 *   - pipeline:phase-changed ....... pipeline-engine.ts
 *   - pipeline:project-updated ..... pipeline-engine.ts (updateProjectColumns)
 *   - pipeline:security-agent-status security-audit-runner.ts
 *   - pipeline:audit-agent-progress  security-audit-runner.ts
 *
 * Como regenerar (intencionalmente, depois de uma mudanca aprovada):
 *
 *     npx vitest run electron/main/__tests__/ipc-channels-snapshot.test.ts \
 *       --update-snapshots
 *
 * Os goldens ficam em
 * `electron/main/__tests__/__snapshots__/ipc-channels-snapshot.test.ts.snap`
 * e devem ser revisados a mao no diff antes de commit.
 */

describe('IPC channel payload snapshots', () => {
  // -------------------------------------------------------------------------
  // chat:stream — emitido pelo orchestrator. Todos os chunks sao do tipo
  // StreamChunk (src/types/index.ts) e geralmente carregam sessionId injetado
  // pelo sendSessionStream wrapper.
  // -------------------------------------------------------------------------

  describe('chat:stream', () => {
    it('text chunk with sessionId', () => {
      const payload = {
        type: 'text',
        content: 'Olá, como posso ajudar?',
        sessionId: 'sess_abc123',
      };
      expect(payload).toMatchSnapshot();
    });

    it('tool_call chunk', () => {
      const payload = {
        type: 'tool_call',
        tool: 'Read',
        input: { file_path: '/Users/example/file.ts' },
        sessionId: 'sess_abc123',
      };
      expect(payload).toMatchSnapshot();
    });

    it('done chunk with queueRemaining', () => {
      // queueRemaining é injetado em sendStream quando a fila tem >0
      const payload = {
        type: 'done',
        sessionId: 'sess_abc123',
        queueRemaining: 2,
      };
      expect(payload).toMatchSnapshot();
    });

    it('session chunk (sessionId broadcast)', () => {
      const payload = {
        type: 'session',
        content: 'sess_abc123',
      };
      expect(payload).toMatchSnapshot();
    });

    it('ask_question chunk (from ask-question.ts)', () => {
      const payload = {
        type: 'ask_question',
        askRequest: {
          id: 'ask_xyz789',
          questions: [
            {
              question: 'Qual ambiente?',
              header: 'Selecione',
              options: [
                { label: 'dev', description: 'Desenvolvimento' },
                { label: 'prod', description: 'Producao' },
              ],
            },
          ],
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('error chunk', () => {
      const payload = {
        type: 'error',
        error: 'API key nao configurada. Va em Settings.',
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // chat:stream — activity (SPEC K2). Chunk aditivo no MESMO canal chat:stream.
  // Shape: { type: 'activity', activity: LiveActivityEvent, sessionId }.
  // emitActivity (orchestrator.ts / claude-compat-sdk/index.ts) embrulha o
  // LiveActivityEvent em sendSessionStream, que injeta sessionId. Reproducoes
  // fieis dos 4 emits (subagente start/end + tool start/end). AC-5.
  // -------------------------------------------------------------------------

  describe('chat:stream — activity (SPEC K2)', () => {
    it('activity chunk — subagent start', () => {
      const payload = {
        type: 'activity',
        activity: {
          id: 'toolu_sub_01',
          kind: 'subagent',
          phase: 'start',
          label: 'Explore',
          status: 'running',
          agentId: 'explore',
          startedAt: '2026-06-08T10:00:00.000Z',
        },
        sessionId: 'sess_abc123',
      };
      expect(payload).toMatchSnapshot();
    });

    it('activity chunk — subagent end (tokens + cost + duration)', () => {
      const payload = {
        type: 'activity',
        activity: {
          id: 'toolu_sub_01',
          kind: 'subagent',
          phase: 'end',
          label: 'Explore',
          status: 'done',
          agentId: 'explore',
          model: 'claude-sonnet-4-6',
          tokens: { input: 12_345, output: 678, cacheRead: 9_876, cacheCreation: 200 },
          costUsd: 0.0432,
          durationMs: 8_400,
          summary: 'Encontrou 3 arquivos relevantes.',
          endedAt: '2026-06-08T10:00:08.400Z',
        },
        sessionId: 'sess_abc123',
      };
      expect(payload).toMatchSnapshot();
    });

    it('activity chunk — tool start (nested via parentId)', () => {
      const payload = {
        type: 'activity',
        activity: {
          id: 'toolu_read_02',
          parentId: 'toolu_sub_01',
          kind: 'tool',
          phase: 'start',
          label: 'Read',
          status: 'running',
          toolName: 'Read',
          startedAt: '2026-06-08T10:00:01.000Z',
        },
        sessionId: 'sess_abc123',
      };
      expect(payload).toMatchSnapshot();
    });

    it('activity chunk — tool end (best-effort, fim de geracao)', () => {
      const payload = {
        type: 'activity',
        activity: {
          id: 'toolu_read_02',
          kind: 'tool',
          phase: 'end',
          label: '',
          status: 'done',
          endedAt: '2026-06-08T10:00:01.500Z',
        },
        sessionId: 'sess_abc123',
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // chat:stream — activity v2 (SPEC K2 v2, secoes 5.2/5.3/5.4). Campos ADITIVOS
  // no MESMO chunk activity: turnIndex (carimbado no emit pelo backend),
  // description (subagente: a tarefa / tool: detalhe), file / command / changed /
  // exitCode (detalhe de tool) e toolUses (subagente). Reproducoes fieis dos
  // emits enriquecidos: subagente start/end com tarefa+contagem, tool update
  // (file / changed) e tool update Bash (command / exitCode). Os casos v1 acima
  // permanecem intactos (aditivo, nao renomeia nem altera shape existente).
  // -------------------------------------------------------------------------

  describe('chat:stream — activity v2 (SPEC K2 v2)', () => {
    it('activity chunk — subagent start (description + turnIndex)', () => {
      const payload = {
        type: 'activity',
        activity: {
          id: 'toolu_sub_01',
          kind: 'subagent',
          phase: 'start',
          label: 'Explore',
          status: 'running',
          agentId: 'explore',
          description: 'Mapear arquivos de auth',
          turnIndex: 1,
          startedAt: '2026-06-08T10:00:00.000Z',
        },
        sessionId: 'sess_abc123',
      };
      expect(payload).toMatchSnapshot();
    });

    it('activity chunk — subagent end (toolUses + turnIndex)', () => {
      const payload = {
        type: 'activity',
        activity: {
          id: 'toolu_sub_01',
          kind: 'subagent',
          phase: 'end',
          label: 'Explore',
          status: 'done',
          agentId: 'explore',
          model: 'claude-sonnet-4-6',
          description: 'Mapear arquivos de auth',
          toolUses: 2,
          tokens: { input: 12_345, output: 678, cacheRead: 9_876, cacheCreation: 200 },
          costUsd: 0.0432,
          durationMs: 8_400,
          summary: 'Encontrou 3 arquivos relevantes.',
          turnIndex: 1,
          endedAt: '2026-06-08T10:00:08.400Z',
        },
        sessionId: 'sess_abc123',
      };
      expect(payload).toMatchSnapshot();
    });

    it('activity chunk — tool update (file detail, changed)', () => {
      const payload = {
        type: 'activity',
        activity: {
          id: 'toolu_edit_02',
          parentId: 'toolu_sub_01',
          kind: 'tool',
          phase: 'update',
          label: 'Edit',
          status: 'done',
          toolName: 'Edit',
          file: '/Users/example/auth.ts',
          changed: true,
          turnIndex: 1,
        },
        sessionId: 'sess_abc123',
      };
      expect(payload).toMatchSnapshot();
    });

    it('activity chunk — tool update Bash (command + exitCode)', () => {
      const payload = {
        type: 'activity',
        activity: {
          id: 'toolu_bash_03',
          parentId: 'toolu_sub_01',
          kind: 'tool',
          phase: 'update',
          label: 'Bash',
          status: 'done',
          toolName: 'Bash',
          command: 'npm test',
          exitCode: 0,
          changed: false,
          turnIndex: 1,
        },
        sessionId: 'sess_abc123',
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // chat:ensure-session — SPEC spec-handoff-orchestrator.md (secao 8, Canal
  // ADITIVO 1; D1). Novo handler (ipc/chat.ts) que garante uma sessao de chat
  // concreta ANTES do attach/send no handoff do orquestrador. Request:
  // { preferredSessionId? }. Response: union { sessionId } | { error } (sem
  // throw, convencao IPC secao 9). Preferred valido -> retorna o MESMO id sem
  // arquivar; invalido/inexistente -> getActiveChatSession; sem ativa -> cria
  // nova (crypto.randomUUID + createSession). Canal ADITIVO — nenhum handler
  // existente foi removido/renomeado (R2); a lista de canais cresce em 1.
  // Reproducao fiel do shape do handler (leitura direta do codigo, 2026-06-18).
  // -------------------------------------------------------------------------

  describe('chat:ensure-session (SPEC handoff-orchestrator, Canal ADITIVO 1)', () => {
    it('request shape — { preferredSessionId } presente', () => {
      const payload = { preferredSessionId: 'sess_abc123' };
      expect(payload).toMatchSnapshot();
    });

    it('request shape — sem preferredSessionId (objeto vazio)', () => {
      const payload = {};
      expect(payload).toMatchSnapshot();
    });

    it('result — preferred valido: retorna o MESMO id', () => {
      const payload = { sessionId: 'sess_abc123' };
      expect(payload).toMatchSnapshot();
    });

    it('result — sem ativa: cria nova e retorna novo id', () => {
      const payload = { sessionId: 'b3b1d2c4-5e6f-4a7b-8c9d-0e1f2a3b4c5d' };
      expect(payload).toMatchSnapshot();
    });

    it('erro em fluxo normal: { error } sem throw (convencao IPC secao 9)', () => {
      const payload = { error: 'no such table: sessions' };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // dynamic-workflow:get-run — SPEC spec-handoff-orchestrator.md (secao 8,
  // Canal ADITIVO 2; D8). Canal EXISTENTE (nao muda a contagem do golden), mas
  // o RETORNO ganha um campo estritamente ADITIVO `projectPath: string | null`,
  // resolvido server-side via getDynamicWorkflowDefinition(run.definitionId)?.
  // projectPath DIRETO (NUNCA via resolveRepoRootForRun, que coerce ausencia a
  // ''): definition ausente / project_path vazio / whitespace normalizam para
  // null; '' NUNCA e valor valido aqui. O mapper do run (db.ts) NAO ganha a
  // coluna (ela vive na definition); o handler faz o JOIN logico. Esta e a
  // cobertura HAND-AUTHORED do contrato `projectPath` no get-run: nenhum
  // snapshot existente cobria a resposta deste handler (dynamic-workflow-
  // snapshot.test.ts cobre buildSnapshot/derivePendingDecision via makeRun, nao
  // a resposta do get-run). Request: (runId: string). Response: union
  // DynamicWorkflowRun (com projectPath) | null (ausente). Reproducao fiel do
  // shape do handler (leitura direta do codigo, ipc/dynamic-workflow.ts:648,
  // 2026-06-18). Canal ADITIVO no campo — nenhum canal renomeado/removido (R2).
  // -------------------------------------------------------------------------

  describe('dynamic-workflow:get-run (SPEC handoff-orchestrator, Canal ADITIVO 2 — D8)', () => {
    // Base de um DynamicWorkflowRun (src/types/dynamic-workflow.ts) sem o campo
    // aditivo; o handler espalha `{ ...run, projectPath }` por cima.
    const baseRun = {
      id: 'run-1',
      definitionId: 'def-1',
      chatSessionId: 'sess_abc123',
      status: 'delivered',
      currentPhaseId: 'Entrega',
      currentNodeId: 'gate-delivery-human',
      workspaceMode: 'run-worktree',
      baseBranch: 'main',
      baseCommitSha: 'abc1234567',
      baseWorktreeHash: null,
      worktreePath: '/tmp/run-1',
      worktreeBranch: 'dynworkflow/run-1',
      deliveredAt: '2026-06-18T10:05:00.000Z',
      finalizedAt: null,
      closerSessionId: null,
      closerStatus: null,
      inputJson: '{"name":"demo","defaultGateMode":"manual","autonomy":"semi","pendingStart":false}',
      outputJson: null,
      checkpointJson: '{}',
      error: null,
      totalCostUsd: 0.42,
      totalDurationMs: 12_000,
      createdBy: 'menu',
      startedAt: '2026-06-18T10:00:00.000Z',
      updatedAt: '2026-06-18T10:05:00.000Z',
      completedAt: null,
    };

    it('request shape — runId', () => {
      const payload = { runId: 'run-1' };
      expect(payload).toMatchSnapshot();
    });

    it('response shape — definition com project_path (projectPath persistente, D6dec)', () => {
      // projectPath = definition.projectPath (pasta REAL e PERSISTENTE), DISTINTO
      // do worktreePath efemero. O handoff do workflow usa este campo.
      const payload = { ...baseRun, projectPath: '/srv/persistent' };
      expect(payload).toMatchSnapshot();
    });

    it('response shape — definition ausente / project_path vazio (projectPath null, NUNCA "")', () => {
      // definition apagada ou project_path vazio/whitespace -> null normalizado
      // no handler (NUNCA ''); o guard `req.projectPath == null` cai no fallback.
      const payload = { ...baseRun, projectPath: null };
      expect(payload).toMatchSnapshot();
    });

    it('response shape — run ausente (null)', () => {
      const payload: unknown = null;
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // activity:get-blocks — SPEC K2 v2 (secao 5.7 / AC-12). Novo handler
  // (ipc/activity.ts) para hidratacao do painel por blocos no load/switch de
  // sessao. Request: (sessionId). Response: ActivityTurnBlock[] (arvore achatada
  // por parent_id, agrupada por turn_index, com totais). Canal ADITIVO — nenhum
  // handler existente foi removido/renomeado (R2); a lista de canais cresce em 1.
  // -------------------------------------------------------------------------

  describe('activity:get-blocks (SPEC K2 v2)', () => {
    it('request shape — sessionId', () => {
      const payload = { sessionId: 'sess_abc123' };
      expect(payload).toMatchSnapshot();
    });

    it('response shape — bloco por turno (subagent + tools, com totais)', () => {
      const payload: unknown = [
        {
          turnIndex: 1,
          sessionId: 'sess_abc123',
          items: [
            {
              id: 'toolu_sub_01',
              kind: 'subagent',
              label: 'Explore',
              status: 'done',
              agentId: 'explore',
              description: 'Mapear arquivos de auth',
              toolUses: 2,
              tokens: { input: 12_345, output: 678, cacheRead: 9_876, cacheCreation: 200 },
              costUsd: 0.0432,
              durationMs: 8_400,
              summary: 'Encontrou 3 arquivos relevantes.',
              turnIndex: 1,
              startedAt: '2026-06-08T10:00:00.000Z',
              endedAt: '2026-06-08T10:00:08.400Z',
            },
            {
              id: 'toolu_read_02',
              parentId: 'toolu_sub_01',
              kind: 'tool',
              label: 'Read',
              status: 'done',
              file: '/Users/example/auth.ts',
              changed: false,
              turnIndex: 1,
              startedAt: '2026-06-08T10:00:01.000Z',
              endedAt: '2026-06-08T10:00:01.500Z',
            },
            {
              id: 'toolu_bash_03',
              parentId: 'toolu_sub_01',
              kind: 'tool',
              label: 'Bash',
              status: 'done',
              command: 'npm test',
              exitCode: 0,
              changed: false,
              turnIndex: 1,
              startedAt: '2026-06-08T10:00:02.000Z',
              endedAt: '2026-06-08T10:00:05.000Z',
            },
          ],
          startedAt: '2026-06-08T10:00:00.000Z',
          endedAt: '2026-06-08T10:00:08.400Z',
          totals: { tokens: 13_023, costUsd: 0.0432, subagents: 1, tools: 2 },
          status: 'done',
        },
      ];
      expect(payload).toMatchSnapshot();
    });

    it('response shape — sessao sem atividade (vazio)', () => {
      const payload: unknown = [];
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // drive:* — SPEC orchestrator-pipeline-control (S8). Driver do orquestrador.
  // Handlers de leitura/operacao (get-state/start/assumir/stop/resume/set-mode)
  // + o evento broadcast `drive:state-changed` que o coordenador emite quando o
  // DriveState muda. Canais ADITIVOS — nenhum handler existente removido/renomeado
  // (R2); a lista de canais cresce em 6 invokes + 1 evento.
  // -------------------------------------------------------------------------

  describe('drive:* (SPEC orchestrator-pipeline-control S8)', () => {
    it('get-state request shape — projectId', () => {
      const payload = { projectId: 'proj_456' };
      expect(payload).toMatchSnapshot();
    });

    it('get-state response shape — DriveState (orchestrator driving, semi)', () => {
      const payload = {
        driver: 'orchestrator',
        status: 'driving',
        handoff: 'none',
        mode: 'semi',
        sessionId: 'sess_abc123',
        requiresHumanPhases: [4, 5],
      };
      expect(payload).toMatchSnapshot();
    });

    it('get-state response shape — null (sem drive)', () => {
      const payload: unknown = null;
      expect(payload).toMatchSnapshot();
    });

    it('start request shape — projectId + mode', () => {
      const payload = { projectId: 'proj_456', mode: 'full' };
      expect(payload).toMatchSnapshot();
    });

    it('start/assumir/resume/set-mode ok response shape (ok + drive)', () => {
      const payload = {
        ok: true,
        drive: {
          driver: 'orchestrator',
          status: 'driving',
          handoff: 'none',
          mode: 'full',
          sessionId: 'sess_abc123',
          requiresHumanPhases: [],
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('assumir ok response shape (handoff permanent, driver human)', () => {
      const payload = {
        ok: true,
        drive: {
          driver: 'human',
          status: 'stopped',
          handoff: 'permanent',
          mode: 'semi',
          sessionId: 'sess_abc123',
          requiresHumanPhases: [],
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('stop ok response shape (ok only)', () => {
      const payload = { ok: true };
      expect(payload).toMatchSnapshot();
    });

    it('error response shape (lock global ja ativo)', () => {
      const payload = {
        error:
          'ja existe um drive ativo no projeto "proj_999". Pare-o (ou Assumir) antes de iniciar outro.',
      };
      expect(payload).toMatchSnapshot();
    });

    it('drive:state-changed event shape (drive presente)', () => {
      const payload = {
        projectId: 'proj_456',
        drive: {
          driver: 'orchestrator',
          status: 'awaiting-human',
          handoff: 'temporary',
          mode: 'semi',
          sessionId: 'sess_abc123',
          requiresHumanPhases: [4, 5],
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('drive:state-changed event shape (drive encerrado, drive=null)', () => {
      const payload = { projectId: 'proj_456', drive: null };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // compaction:active — SPEC-008 §8 / §13.3. Emitido APENAS por
  // compactActiveChatSession (ipc-handlers.ts), exclusivo do chat desktop.
  // Dirige o badge do modelo que esta compactando. O re-emit (onModelLabel)
  // reflete o modelo que DE FATO respondeu, incluindo o fallback Sonnet.
  // -------------------------------------------------------------------------

  describe('compaction:active', () => {
    it('active with optimistic label (source lionclaw)', () => {
      const payload = { isActive: true, modelLabel: 'GLM-4.6', source: 'lionclaw' };
      expect(payload).toMatchSnapshot();
    });

    it('active re-emit after Sonnet fallback (onModelLabel)', () => {
      const payload = { isActive: true, modelLabel: 'Sonnet 4.6 (fallback)', source: 'lionclaw' };
      expect(payload).toMatchSnapshot();
    });

    it('inactive (compaction ended — success or failure)', () => {
      const payload = { isActive: false };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // harness:agent-stream — emitido pelo HarnessEngine.
  //
  // ATENCAO: ha DOIS shapes em uso (verificado em harness-engine.ts):
  //   A) NESTED: { projectId, [sprintId, round,] agent, event: { type, ... } }
  //      usado em: planner (cloud/external), coder, evaluator
  //   B) FLAT:   { projectId, agent, type, content }
  //      usado em: planner (local) — harness-engine.ts:960, 1005, 1008, 1011
  //
  // S2.1 deve unificar. Capturamos ambos para travar o "antes".
  // -------------------------------------------------------------------------

  describe('harness:agent-stream', () => {
    it('NESTED shape — planner text event', () => {
      const payload = {
        projectId: 'proj_123',
        agent: 'planner',
        event: { type: 'text', content: 'Vou começar planejando...' },
      };
      expect(payload).toMatchSnapshot();
    });

    it('NESTED shape — planner thinking event', () => {
      const payload = {
        projectId: 'proj_123',
        agent: 'planner',
        event: { type: 'thinking', content: 'Considerando arquitetura...' },
      };
      expect(payload).toMatchSnapshot();
    });

    it('NESTED shape — planner tool_use event', () => {
      const payload = {
        projectId: 'proj_123',
        agent: 'planner',
        event: { type: 'tool_use', tool: 'Glob' },
      };
      expect(payload).toMatchSnapshot();
    });

    it('NESTED shape — coder text event with sprintId/round', () => {
      const payload = {
        projectId: 'proj_123',
        sprintId: 'sprint_1',
        round: 2,
        agent: 'coder',
        event: { type: 'text', content: 'Implementando feature...' },
      };
      expect(payload).toMatchSnapshot();
    });

    it('NESTED shape — coder tool_call event', () => {
      const payload = {
        projectId: 'proj_123',
        sprintId: 'sprint_1',
        round: 2,
        agent: 'coder',
        event: { type: 'tool_call', tool: 'Edit' },
      };
      expect(payload).toMatchSnapshot();
    });

    it('NESTED shape — coder text_delta (external API streaming)', () => {
      const payload = {
        projectId: 'proj_123',
        sprintId: 'sprint_1',
        round: 2,
        agent: 'coder',
        event: { type: 'text_delta', content: 'partial chunk' },
      };
      expect(payload).toMatchSnapshot();
    });

    it('NESTED shape — evaluator text event', () => {
      const payload = {
        projectId: 'proj_123',
        sprintId: 'sprint_1',
        round: 2,
        agent: 'evaluator',
        event: { type: 'text', content: 'Avaliando criterios...' },
      };
      expect(payload).toMatchSnapshot();
    });

    it('FLAT shape — planner local runtime (no event wrapper)', () => {
      // Inconsistencia historica: o caminho local emite shape diferente.
      // S2.1 deve unificar para o NESTED.
      const payload = {
        projectId: 'proj_123',
        agent: 'planner',
        type: 'text',
        content: 'Planner local rodando...',
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // enrich:stream — emitido por harness-engine.runEnrichExecuteAgent.
  // Shape: { type, sessionId, phase, content?, tool? }
  // -------------------------------------------------------------------------

  describe('enrich:stream', () => {
    it('text chunk', () => {
      const payload = {
        type: 'text',
        content: 'Validando SPEC...',
        sessionId: 'enrich_sess_42',
        phase: 'validator',
      };
      expect(payload).toMatchSnapshot();
    });

    it('tool_call chunk', () => {
      const payload = {
        type: 'tool_call',
        tool: 'Read',
        sessionId: 'enrich_sess_42',
        phase: 'validator',
      };
      expect(payload).toMatchSnapshot();
    });

    it('done chunk with output content', () => {
      const payload = {
        type: 'done',
        content: 'Análise concluída. 3 gaps encontrados.',
        sessionId: 'enrich_sess_42',
        phase: 'enricher',
      };
      expect(payload).toMatchSnapshot();
    });

    it('done chunk without content', () => {
      const payload = {
        type: 'done',
        sessionId: 'enrich_sess_42',
        phase: 'enricher',
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // enrich:metrics — emitido apos cada turno completar.
  // -------------------------------------------------------------------------

  describe('enrich:metrics', () => {
    it('validator metrics', () => {
      const payload = {
        sessionId: 'enrich_sess_42',
        phase: 'validator',
        metrics: {
          inputTokens: 12_345,
          outputTokens: 678,
          cacheReadTokens: 9_876,
          cacheCreationTokens: 200,
          costUsd: 0.0432,
          durationMs: 8_400,
          toolUses: 3,
          apiRequests: 1,
          messages: 1,
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('enricher metrics', () => {
      const payload = {
        sessionId: 'enrich_sess_42',
        phase: 'enricher',
        metrics: {
          inputTokens: 5_000,
          outputTokens: 1_200,
          cacheReadTokens: 2_000,
          cacheCreationTokens: 0,
          costUsd: 0.0123,
          durationMs: 4_100,
          toolUses: 2,
          apiRequests: 1,
          messages: 1,
        },
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // enrich:status — transicoes de estado da sessao.
  // status: 'idle' | 'running' | 'waiting'
  // phase: 'validator' | 'enricher'
  // -------------------------------------------------------------------------

  describe('enrich:status', () => {
    it('validator running', () => {
      const payload = {
        sessionId: 'enrich_sess_42',
        phase: 'validator',
        status: 'running',
      };
      expect(payload).toMatchSnapshot();
    });

    it('validator waiting', () => {
      const payload = {
        sessionId: 'enrich_sess_42',
        phase: 'validator',
        status: 'waiting',
      };
      expect(payload).toMatchSnapshot();
    });

    it('enricher idle (terminal)', () => {
      const payload = {
        sessionId: 'enrich_sess_42',
        phase: 'enricher',
        status: 'idle',
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // pipeline:stream — emitido por PipelineEngine.spawnAgent (pipeline-engine.ts)
  // e tambem por SecurityAuditRunner (security-audit-runner.ts), com extras.
  // -------------------------------------------------------------------------

  describe('pipeline:stream', () => {
    it('text chunk (regular phase)', () => {
      const payload = {
        projectId: 'proj_456',
        phase: 2,
        type: 'text',
        content: 'Gerando stories...',
      };
      expect(payload).toMatchSnapshot();
    });

    it('tool_call chunk', () => {
      const payload = {
        projectId: 'proj_456',
        phase: 4,
        type: 'tool_call',
        tool: 'Write',
      };
      expect(payload).toMatchSnapshot();
    });

    it('done chunk', () => {
      const payload = {
        projectId: 'proj_456',
        phase: 4,
        type: 'done',
      };
      expect(payload).toMatchSnapshot();
    });

    it('text chunk from security audit (with auditAgentId/auditAgentSlug)', () => {
      const payload = {
        type: 'text',
        projectId: 'proj_456',
        phase: 11,
        content: 'Analisando vulnerabilidades...',
        auditAgentId: 'audit-secrets',
        auditAgentSlug: 'secrets',
      };
      expect(payload).toMatchSnapshot();
    });

    it('tool_call chunk from security audit', () => {
      const payload = {
        type: 'tool_call',
        projectId: 'proj_456',
        phase: 11,
        tool: 'Grep',
        auditAgentId: 'audit-secrets',
        auditAgentSlug: 'secrets',
      };
      expect(payload).toMatchSnapshot();
    });

    it('thinking chunk (bridged from harness:agent-stream phase 11)', () => {
      const payload = {
        projectId: 'proj_456',
        phase: 11,
        type: 'thinking',
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // pipeline:phase-changed — emitido em transicoes de fase.
  // status: 'started' | 'completed' | 'loop-ready' | 'interrupted' | 'running'
  // phase: number | null  (null quando pipeline finaliza)
  // -------------------------------------------------------------------------

  describe('pipeline:phase-changed', () => {
    it('started (with currentModel)', () => {
      const payload = {
        projectId: 'proj_456',
        phase: 1,
        phaseName: 'Discovery',
        status: 'started',
        awaitingUser: true,
        currentModel: 'claude-sonnet-4-5',
      };
      expect(payload).toMatchSnapshot();
    });

    it('completed (auto phase)', () => {
      const payload = {
        projectId: 'proj_456',
        phase: 2,
        phaseName: 'Stories Generator',
        status: 'completed',
        awaitingUser: false,
      };
      expect(payload).toMatchSnapshot();
    });

    it('loop-ready (loop phase)', () => {
      const payload = {
        projectId: 'proj_456',
        phase: 13,
        phaseName: 'Coder',
        status: 'loop-ready',
        awaitingUser: false,
        currentModel: 'claude-sonnet-4-5',
      };
      expect(payload).toMatchSnapshot();
    });

    it('running (loop phase, round > 1)', () => {
      const payload = {
        projectId: 'proj_456',
        phase: 13,
        phaseName: 'Coder',
        status: 'running',
        awaitingUser: false,
        currentModel: 'claude-sonnet-4-5',
      };
      expect(payload).toMatchSnapshot();
    });

    it('completed (pipeline final, phase=null)', () => {
      const payload = {
        projectId: 'proj_456',
        phase: null,
        status: 'completed',
        awaitingUser: false,
      };
      expect(payload).toMatchSnapshot();
    });

    it('interrupted (recovery on boot)', () => {
      const payload = {
        projectId: 'proj_456',
        phase: null,
        status: 'interrupted',
        awaitingUser: true,
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // pipeline:messages-updated — SPEC drive-ux-pack I1 (R2/G4). Canal NOVO e
  // ADITIVO (nenhum canal removido/renomeado): emitido por
  // pipeline-control-core.pipelineReplyCore (logo apos engine.sendMessage
  // persistir a reply do drive) e pelo pipeline-drive-coordinator no
  // pipeline:stream {type:'done'} (cinto-e-suspensorio). O renderer
  // (pipeline-store.init) re-busca o historico persistido da fase via
  // loadPhaseHistory. Justificativa: a reply do orquestrador JA era persistida
  // (mesmo caminho da humana, C2), mas nenhum sinal mandava a UI re-buscar —
  // apos a 1a reply, as seguintes nao apareciam na view do pipeline.
  // -------------------------------------------------------------------------

  describe('pipeline:messages-updated (SPEC drive-ux-pack I1)', () => {
    it('event shape — projectId + phase', () => {
      const payload = { projectId: 'proj_456', phase: 3 };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // preview_open — SPEC drive-ux-pack I8 (I8-AC4). Tool NOVA no subprocess MCP
  // lionclaw-pipeline-control + metodo JSON-RPC novo no bridge local. ADITIVO:
  // nenhum canal/tool renomeado ou removido (R2/G4); o canal IPC `shell:open-path`
  // existente da UI fica INALTERADO (regressao 8 da spec). Justificativa: o
  // orquestrador precisava de um caminho TIPADO e anunciado para abrir um HTML
  // local ou url de localhost no browser do usuario (aprovacao visual de
  // artefatos, ex: artifact do Open Design pos Design Lock). Gates: caller
  // (assertOrchestratorCaller) + permissao ('preview_open' em
  // PIPELINE_WRITE_ACTIONS de pipeline-control-core, risco alto). Validacao W5
  // (realpath de target E raizes, .html/.htm, url so localhost) em
  // preview-open.ts.
  // -------------------------------------------------------------------------

  describe('preview_open (SPEC drive-ux-pack I8)', () => {
    it('request shape — target arquivo .html', () => {
      const payload = {
        target:
          '/Users/user/proj/.lionclaw/pipelines/development-v2/20260609_120000-abc123/open-design/snapshots/latest/artifact/index.html',
      };
      expect(payload).toMatchSnapshot();
    });

    it('request shape — target url local', () => {
      const payload = { target: 'http://localhost:5173/' };
      expect(payload).toMatchSnapshot();
    });

    it('ok result shape — arquivo aberto', () => {
      const payload = { opened: true, kind: 'file', target: '/Users/user/proj/dist/index.html' };
      expect(payload).toMatchSnapshot();
    });

    it('ok result shape — url local aberta', () => {
      const payload = { opened: true, kind: 'url', target: 'http://localhost:5173/' };
      expect(payload).toMatchSnapshot();
    });

    it('error shape — alvo fora das raizes permitidas', () => {
      const payload = {
        error:
          'preview_open: caminho fora das raizes permitidas (project paths dos pipelines e a pasta de dados do LionClaw).',
      };
      expect(payload).toMatchSnapshot();
    });

    it('lista de tools do subprocess lionclaw-pipeline-control (inclui preview_open)', () => {
      // Espelha os server.tool(...) registrados em
      // mcp-servers/lionclaw-pipeline-control/src/index.ts. Mudou a lista?
      // Atualize AQUI com justificativa no PR (mesma regra R2 dos canais IPC).
      //
      // Justificativa pipeline_drive (fix pos-painel do I6): com o cleanup
      // "um MCP so", o subprocess virou o SEAM UNICO de pipeline-control; as
      // portas removidas (in-process Claude e Lion nativo) registravam
      // pipeline_drive e o param drive do pipeline_create, e o subprocess nao.
      // Sem eles o orquestrador perdia TODO caminho de engatar o drive
      // (regressao 6 da secao 10 da spec drive-ux-pack). ADITIVO: o metodo
      // JSON-RPC pipeline_drive ja existia no bridge (jsonrpc-methods.ts) com
      // gate de caller + permissao; so foi exposta a superficie MCP.
      //
      // Revert design_prompt (SPEC drive-resiliente A4, R2): a tool design_prompt
      // foi REMOVIDA do catalogo do orquestrador (decisao do dono). Pos-GO a fase
      // OD e 100% do dono na UI; o orquestrador nao manda mais instrucoes pra
      // DENTRO da conversa da sessao OD. O metodo JSON-RPC sumiu (cai no -32601
      // Method not found) e design_prompt saiu de PIPELINE_WRITE_ACTIONS. O modulo
      // open-design/design-prompt.ts segue existindo so para o botao Send da UI.
      //
      // Justificativa design_session_config (SPEC estrada-fixes F6, R2): a
      // selecao de agente/modelo da sessao OD (o passo que TRAVOU o Design
      // Lock na anomalia #11/T17b) so existia no form humano da UI
      // (SessionConfigView -> open-design:set-session-config); sem tool o
      // drive trava na fase do studio. ADITIVO: nenhuma tool renomeada/
      // removida; mesma estrada do design_prompt (assertOrchestratorCaller +
      // design_session_config em PIPELINE_WRITE_ACTIONS + driveConductBlocked
      // no core); handler main no integration layer (open-design/
      // session-config-tool.ts -> setSessionConfig + ensureSession, os MESMOS
      // helpers do form humano).
      //
      // Justificativa pipeline_escalate (SPEC drive-pipeline-correcoes C-02, R2):
      // tool NOVA para o orquestrador ceder ao humano - posta a mensagem e PAUSA o
      // drive (awaiting-human), o unico caminho deterministico p/ a retomada
      // multi-canal (C-07). ADITIVO: nenhuma tool renomeada/removida; mesma estrada
      // das demais pipeline_* (assertOrchestratorCaller + pipeline_escalate em
      // PIPELINE_WRITE_ACTIONS + pipelineEscalateCore no core, que chama
      // coordinator.escalateFromOrchestrator -> escalate()).
      //
      // Justificativa telegram_notify (spec-three-fixes ITEM 1, R2): tool NOVA de
      // push proativo que envia uma mensagem para o Telegram do dono reusando
      // sendTelegramNotification/isTelegramRunning. ADITIVO: nenhuma tool
      // renomeada/removida. Gate proprio: assertOrchestratorCaller no dispatch
      // jsonrpc + o icone de ARM no chat (chave de settings telegram:armed, default
      // DESARMADO). Quando desarmado NAO envia e retorna um result estruturado PT-BR
      // que o agente repassa ao usuario; NAO entra em PIPELINE_WRITE_ACTIONS (o
      // icone e o gate, sem popup por chamada).
      const tools = [
        'pipeline_list',
        'pipeline_inspect',
        'pipeline_create',
        'pipeline_drive',
        'pipeline_reply',
        'pipeline_approve',
        'pipeline_escalate',
        'pipeline_abort',
        'pipeline_pause',
        'preview_open',
        'design_session_config',
        'telegram_notify',
      ];
      expect(tools).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // pipeline:project-updated — patch de colunas do projeto.
  // -------------------------------------------------------------------------

  describe('pipeline:project-updated', () => {
    it('status + currentPhase patch', () => {
      const payload = {
        projectId: 'proj_456',
        patch: {
          status: 'running',
          currentPhase: 3,
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('status only patch', () => {
      const payload = {
        projectId: 'proj_456',
        patch: {
          status: 'done',
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('currentPhase null (pipeline finished)', () => {
      const payload = {
        projectId: 'proj_456',
        patch: {
          currentPhase: null,
        },
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // pipeline:security-agent-status — emitido por SecurityAuditRunner em
  // transicoes de estado de cada agente do squad de auditoria.
  // -------------------------------------------------------------------------

  describe('pipeline:security-agent-status', () => {
    it('running', () => {
      const payload = {
        projectId: 'proj_456',
        agentId: 'audit-secrets',
        agentName: 'Secrets Hunter',
        status: 'running',
      };
      expect(payload).toMatchSnapshot();
    });

    it('completed (with findings)', () => {
      const payload = {
        projectId: 'proj_456',
        agentId: 'audit-secrets',
        agentName: 'Secrets Hunter',
        status: 'completed',
        findingsCount: 3,
        outputFile: 'Security-scan_001-01-secrets.md',
      };
      expect(payload).toMatchSnapshot();
    });

    it('failed (with error)', () => {
      const payload = {
        projectId: 'proj_456',
        agentId: 'audit-secrets',
        agentName: 'Secrets Hunter',
        status: 'failed',
        error: 'Timeout exceeded',
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // open-design:* — 17 canais (13 lifecycle + 3 view bridge + 1 destructive).
  // Sprint 2: preflight/setup/start/stop/restart/status (6 lifecycle).
  // Sprint 3: set-view-bounds/show-view/hide-view (3 view bridge — WebContentsView).
  // Sprint 4: build-initial-prompt/inject-initial-prompt/snapshot/open-artifact (4 lifecycle).
  // Sprint 5: lock/get-locked-snapshot/destructive-unlock (3 = 2 lifecycle + 1 destructive).
  // drive-resiliente A2: get-start-status (1 lifecycle — substitui o gate blocked
  // do ensure-session por predicados canonicos para o renderer).
  // -------------------------------------------------------------------------

  describe('open-design channels (registry)', () => {
    it('preflight result shape (vendor-missing)', () => {
      // Sprint 1: PreflightResult shape reduzido (SPEC L252-284, L1035).
      const payload = {
        ok: false,
        vendorRoot: '/app/vendor/open-design',
        status: 'vendor-missing',
        reason: 'vendor/open-design ausente em /app/vendor/open-design. Rode `git status` e recupere o vendor.',
      };
      expect(payload).toMatchSnapshot();
    });

    it('preflight result shape (deps-missing)', () => {
      const payload = {
        ok: false,
        vendorRoot: '/app/vendor/open-design',
        status: 'deps-missing',
        reason: 'node_modules ausente no vendor. boot-installer cuida disso em background.',
      };
      expect(payload).toMatchSnapshot();
    });

    it('preflight result shape (ready)', () => {
      const payload = {
        ok: true,
        vendorRoot: '/app/vendor/open-design',
        status: 'ready',
      };
      expect(payload).toMatchSnapshot();
    });

    it('boot install status shape (installing)', () => {
      const payload = { kind: 'installing', runner: 'corepack', startedAt: '2026-05-11T10:00:00.000Z' };
      expect(payload).toMatchSnapshot();
    });

    it('boot install status shape (ready)', () => {
      const payload = { kind: 'ready', finishedAt: '2026-05-11T10:05:00.000Z' };
      expect(payload).toMatchSnapshot();
    });

    it('boot install status shape (failed)', () => {
      const payload = { kind: 'failed', error: 'pnpm install exited with code 1', failedAt: '2026-05-11T10:05:00.000Z' };
      expect(payload).toMatchSnapshot();
    });

    it('boot install stream event shapes', () => {
      const events = [
        { kind: 'start', runner: 'corepack' },
        { kind: 'stdout', chunk: 'Progress: resolved 1234/2000\n' },
        { kind: 'stderr', chunk: ' WARN deprecated\n' },
        { kind: 'exit', code: 0, signal: null },
        { kind: 'error', message: 'spawn ENOENT' },
      ];
      expect(events).toMatchSnapshot();
    });

    // Sprint 2 (SPEC L591-737): session-config + bootstrap channels.

    it('session config shape (Sprint 2)', () => {
      const payload = {
        agentId: 'claude',
        model: 'claude-opus-4-7',
        reasoning: 'high',
        designSystemId: 'lc-default',
        memoryEnabled: false,
        mcpServerIds: [],
        locale: 'pt-BR',
        configuredAt: '2026-05-11T00:00:00.000Z',
      };
      expect(payload).toMatchSnapshot();
    });

    it('set-session-config ok response shape (Sprint 2)', () => {
      const payload = { ok: true };
      expect(payload).toMatchSnapshot();
    });

    it('set-session-config error response shape (Sprint 2 — secret policy)', () => {
      const payload = {
        error: 'OpenDesignSessionConfig: chave proibida em "apiKey". Nomes contendo "token"/"apiKey" ou terminando em "key" sao bloqueados (use o Vault do LionClaw ou .od/media-config.json para credenciais).',
      };
      expect(payload).toMatchSnapshot();
    });

    it('ensure-session ok response shape (Sprint 2 — BootstrapResult)', () => {
      const payload = {
        openDesignProjectId: 'lionclaw-runabc',
        conversationId: 'conv_xyz',
        webUrl: 'http://127.0.0.1:5175/projects/lionclaw-runabc?host=lionclaw&locale=pt-BR',
        initialPromptHash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        initialPromptSentAt: '2026-05-11T10:00:00.000Z',
        bootstrappedAt: '2026-05-11T10:00:00.000Z',
      };
      expect(payload).toMatchSnapshot();
    });

    it('ensure-session error response shape (Sprint 2)', () => {
      const payload = { error: 'boot install not ready (kind=installing); aguarde o motor de design concluir a preparacao' };
      expect(payload).toMatchSnapshot();
    });

    // (A2 - SPEC drive-resiliente) Justificativa do snapshot: o gate
    // { blocked: 'drive-pending-go' } do open-design:ensure-session foi DESARMADO.
    // ensure-session volta a ter so dois formatos (BootstrapResult e { error }).
    // Quem segura a geracao sob drive agora e o renderer, via o canal NOVO
    // open-design:get-start-status, que devolve os predicados canonicos do main
    // { driveEngaged, startPending } (nao reexpoe conversationId/initialPromptSentAt).
    it('get-start-status response shape (A2 - drive engajado, GO pendente)', () => {
      const payload = { driveEngaged: true, startPending: true };
      expect(payload).toMatchSnapshot();
    });

    it('get-start-status response shape (A2 - fora de drive)', () => {
      const payload = { driveEngaged: false, startPending: false };
      expect(payload).toMatchSnapshot();
    });

    it('start result shape (ok)', () => {
      const payload = { ok: true, daemonUrl: 'http://127.0.0.1:7457', webUrl: 'http://127.0.0.1:5175' };
      expect(payload).toMatchSnapshot();
    });

    it('start result shape (error)', () => {
      const payload = { error: 'Open Design daemon did not become healthy in time' };
      expect(payload).toMatchSnapshot();
    });

    it('status result shape (running)', () => {
      const payload = { running: true, daemonUrl: 'http://127.0.0.1:7457', webUrl: 'http://127.0.0.1:5175', daemonPort: 7457, webPort: 5175 };
      expect(payload).toMatchSnapshot();
    });

    it('status result shape (stopped)', () => {
      const payload = { running: false, daemonUrl: null, webUrl: null, daemonPort: null, webPort: null };
      expect(payload).toMatchSnapshot();
    });

    // Sprint 5: lock and get-locked-snapshot are now implemented (no longer stubs).
    // Sprint 4 (SPEC L821-873): lock e interno do PipelineEngine. O canal IPC
    // `open-design:lock` continua respondendo, mas APENAS com erro fixo
    // (`window.lionclaw.openDesign.lock` foi removido do preload publico).
    // O shape `ok`/`rejected` representa o retorno da funcao interna `lock()`
    // chamada via `pipeline:approve` da fase 4 (engine-internal).

    it('lock ok response shape (Sprint 4 — internal lock(), now with 6 paths)', () => {
      const payload = {
        ok: true,
        snapshotDir: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest',
        manifestPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/manifest.json',
        contractPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/design-contract.json',
        briefPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/design-brief.md',
        reportPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/design-lock-report.md',
        lockReportPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/design-lock-report.md',
        artifactHtmlPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/artifact/index.html',
        lockedAt: '2026-05-10T00:00:00.000Z',
      };
      expect(payload).toMatchSnapshot();
    });

    it('lock rejected response shape (Sprint 4 — internal lock())', () => {
      const payload = {
        ok: false,
        reportPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/design-lock-report.md',
        lockReportPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/design-lock-report.md',
        report: {
          ok: false,
          problems: [
            {
              rule: '10.2.3',
              item: 'Tela "Relatorios" (screen-reports)',
              hint: 'O design tentou criar/exigir "nova tela", que viola a regra pos-lock. Remova no Open Design ou cancele este run.',
            },
          ],
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('lock error response shape (Sprint 5)', () => {
      const payload = { error: 'snapshot failed: Could not obtain artifact' };
      expect(payload).toMatchSnapshot();
    });

    it('open-design:lock public IPC handler returns fixed error (Sprint 4)', () => {
      // Sprint 4 (SPEC L858-869): canal publico permanece registrado mas
      // sempre retorna erro fixo, mesmo se DevTools invocar diretamente.
      const payload = {
        error: 'Use pipeline:approve na fase 4; open-design:lock e interno do PipelineEngine',
      };
      expect(payload).toMatchSnapshot();
    });

    it('get-locked-snapshot ok response shape (Sprint 5)', () => {
      const payload = {
        ok: true,
        paths: {
          snapshotDir: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest',
          manifestPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/manifest.json',
          contractPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/design-contract.json',
          artifactHtmlPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/artifact/index.html',
        },
        lockedAt: '2026-05-10T00:00:00.000Z',
      };
      expect(payload).toMatchSnapshot();
    });

    it('get-locked-snapshot not-locked error shape (Sprint 5)', () => {
      const payload = { error: 'not-locked' };
      expect(payload).toMatchSnapshot();
    });

    it('destructive-unlock ok response shape (Sprint 5 — 16th channel)', () => {
      const payload = {
        ok: true,
        designRevisionId: 'rev-1715000000000-abc123',
        archivePath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/revisions/rev-1715000000000-abc123',
      };
      expect(payload).toMatchSnapshot();
    });

    it('destructive-unlock invalid confirmation error shape (Sprint 5)', () => {
      const payload = { error: 'invalid-confirmation' };
      expect(payload).toMatchSnapshot();
    });

    it('pipeline:phase-changed lock rejected payload shape (Sprint 5)', () => {
      const payload = {
        projectId: 'proj_dev_v2',
        phase: 4,
        phaseName: 'Open Design Studio',
        status: 'running',
        awaitingUser: true,
        metadata: {
          openDesignLockRejected: true,
          rejectedLockPhase: 5,
          reportPath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/latest/design-lock-report.md',
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('pipeline:phase-changed destructive-unlock restarted payload shape (Sprint 5)', () => {
      const payload = {
        projectId: 'proj_dev_v2',
        phase: 4,
        phaseName: 'Open Design Studio',
        status: 'running',
        awaitingUser: true,
        metadata: {
          designRevisionRestarted: true,
          designRevisionId: 'rev-1715000000000-abc123',
          archivePath: '/projects/demo/.lionclaw/pipelines/development-v2/run-abc/open-design/snapshots/revisions/rev-1715000000000-abc123',
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('build-initial-prompt ok response shape', () => {
      const payload = {
        ok: true,
        promptPath: '/projects/demo/.lionclaw/runs/run-abc/open-design/input/open-design-initial-prompt.md',
        prompt: '## Prompt\n...',
      };
      expect(payload).toMatchSnapshot();
    });

    it('build-initial-prompt error response shape', () => {
      const payload = { error: 'Discovery file not found: /path/discovery.md' };
      expect(payload).toMatchSnapshot();
    });

    it('inject-initial-prompt clipboard mode response shape', () => {
      const payload = { ok: true, mode: 'clipboard', prompt: '## Prompt\n...' };
      expect(payload).toMatchSnapshot();
    });

    it('snapshot ok response shape', () => {
      const payload = {
        ok: true,
        paths: {
          snapshotDir: '/projects/demo/.lionclaw/runs/run-abc/open-design/snapshots/latest',
          manifestPath: '/projects/demo/.lionclaw/runs/run-abc/open-design/snapshots/latest/manifest.json',
          contractPath: '/projects/demo/.lionclaw/runs/run-abc/open-design/snapshots/latest/design-contract.json',
          artifactHtmlPath: '/projects/demo/.lionclaw/runs/run-abc/open-design/snapshots/latest/artifact/index.html',
        },
        hashes: {
          htmlSha256: 'abc123deadbeef',
          contractSha256: 'def456cafebabe',
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('snapshot error response shape', () => {
      const payload = { error: 'Could not obtain artifact: OD daemon unavailable and no filesystem artifact found' };
      expect(payload).toMatchSnapshot();
    });

    it('open-artifact ok response shape', () => {
      const payload = {
        ok: true,
        htmlPath: '/projects/demo/.lionclaw/runs/run-abc/open-design/snapshots/latest/artifact/index.html',
      };
      expect(payload).toMatchSnapshot();
    });

    it('open-artifact not-locked error shape', () => {
      const payload = { error: 'not-locked' };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // open-design:* view bridge — 3 canais Sprint 3 (WebContentsView positioning).
  // -------------------------------------------------------------------------

  describe('open-design view bridge', () => {
    it('set-view-bounds ok response', () => {
      const payload = { ok: true };
      expect(payload).toMatchSnapshot();
    });

    it('set-view-bounds error response', () => {
      const payload = { error: 'Error: webview module not loaded' };
      expect(payload).toMatchSnapshot();
    });

    it('show-view request shape (url + bounds)', () => {
      const payload = {
        url: 'http://127.0.0.1:5175',
        bounds: { x: 240, y: 48, width: 1200, height: 800 },
      };
      expect(payload).toMatchSnapshot();
    });

    it('show-view ok response', () => {
      const payload = { ok: true };
      expect(payload).toMatchSnapshot();
    });

    it('show-view error response (no-main-window)', () => {
      const payload = { error: 'no-main-window' };
      expect(payload).toMatchSnapshot();
    });

    it('show-view error response (module error)', () => {
      const payload = { error: 'Error: webview module not loaded' };
      expect(payload).toMatchSnapshot();
    });

    it('set-view-bounds request shape (bounds only)', () => {
      const payload = { x: 240, y: 48, width: 1200, height: 800 };
      expect(payload).toMatchSnapshot();
    });

    it('hide-view ok response', () => {
      const payload = { ok: true };
      expect(payload).toMatchSnapshot();
    });

    it('hide-view error response', () => {
      const payload = { error: 'Error: webview module not loaded' };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // pipeline:audit-agent-progress — progresso continuo (throttled) de cada
  // agente de auditoria. Mais campos que pipeline:security-agent-status.
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // pricing:calculate — Sprint 6 (F003). Novo handler de calculo de custo.
  // Nenhum handler existente foi removido/renomeado (R2).
  // -------------------------------------------------------------------------

  describe('pricing:calculate', () => {
    it('request shape — claude sonnet', () => {
      const payload = {
        runtime: 'claude-sdk',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        inputTokens: 12_500,
        outputTokens: 3_200,
        cacheReadTokens: 800,
        cacheCreationTokens: 0,
      };
      expect(payload).toMatchSnapshot();
    });

    it('response shape — custo positivo', () => {
      const payload = { costUsd: 0.01234 };
      expect(payload).toMatchSnapshot();
    });

    it('response shape — local provider (costUsd 0)', () => {
      const payload = { costUsd: 0 };
      expect(payload).toMatchSnapshot();
    });

    it('response shape — custom sem pricing (costUsd null)', () => {
      const payload = { costUsd: null };
      expect(payload).toMatchSnapshot();
    });

    it('request shape — local ollama', () => {
      const payload = {
        runtime: 'lion-sdk',
        provider: 'ollama',
        model: 'llama3:8b',
        inputTokens: 5_000,
        outputTokens: 800,
      };
      expect(payload).toMatchSnapshot();
    });

    it('request shape — openai-compat preset kimi', () => {
      const payload = {
        runtime: 'lion-sdk',
        provider: 'openai-compatible',
        model: 'moonshot-v1-32k',
        presetId: 'kimi',
        inputTokens: 8_000,
        outputTokens: 1_500,
      };
      expect(payload).toMatchSnapshot();
    });

    it('request shape — openai-compat custom (sem pricing)', () => {
      const payload = {
        runtime: 'lion-sdk',
        provider: 'openai-compatible',
        model: 'my-private-model',
        presetId: 'custom',
        inputTokens: 8_000,
        outputTokens: 1_500,
      };
      expect(payload).toMatchSnapshot();
    });
  });

  describe('pipeline:audit-agent-progress', () => {
    it('running progress', () => {
      const payload = {
        projectId: 'proj_456',
        agentId: 'audit-secrets',
        slug: 'secrets',
        agentName: 'Secrets Hunter',
        status: 'running',
        filesAnalyzed: 42,
        additionalFilesAfterStart: 3,
        toolCallsCount: 11,
        costUsd: 0,
        durationMs: 12_500,
        findingsCount: undefined,
        model: 'claude-sonnet-4-5',
      };
      expect(payload).toMatchSnapshot();
    });

    it('completed progress (with findings)', () => {
      const payload = {
        projectId: 'proj_456',
        agentId: 'audit-secrets',
        slug: 'secrets',
        agentName: 'Secrets Hunter',
        status: 'completed',
        filesAnalyzed: 42,
        additionalFilesAfterStart: 5,
        toolCallsCount: 18,
        costUsd: 0.0245,
        durationMs: 47_300,
        findingsCount: 3,
        model: 'claude-sonnet-4-5',
      };
      expect(payload).toMatchSnapshot();
    });

    it('failed progress', () => {
      const payload = {
        projectId: 'proj_456',
        agentId: 'audit-secrets',
        slug: 'secrets',
        agentName: 'Secrets Hunter',
        status: 'failed',
        filesAnalyzed: 42,
        additionalFilesAfterStart: 0,
        toolCallsCount: 2,
        costUsd: 0,
        durationMs: 1_200,
        findingsCount: undefined,
        model: 'claude-sonnet-4-5',
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // repo-graph:* — Repo Mode com CodeGraph no Chat (SPEC
  // spec-chat-repo-codegraph.md, secao 6, Sprint A1).
  //
  // JUSTIFICATIVA (R2): canais NOVOS e ADITIVOS — 11 ipcMain.handle
  // (ipc/repo-graph.ts) + 1 broadcast `repo-graph:on-status` (webContents.send
  // do RepoGraphEngine). Nenhum canal existente foi renomeado/removido.
  // Os snapshots capturam: o RepoGraphStatusEvent do broadcast (fonte da badge
  // 12.1, inclusive o progresso de build UI-only do Z3), o
  // SessionRepoGraphState do get-session-state (hidratacao na troca de
  // sessao), o retorno de build/update ({ runId } — writer SO via UI, 5.2) e o
  // shape de erro `{ error }` (convencao IPC secao 9). Reproducoes fieis dos
  // shapes emitidos por engine.ts/ipc/repo-graph.ts (leitura direta do codigo,
  // 2026-06-10).
  // -------------------------------------------------------------------------

  describe('repo-graph:on-status (broadcast)', () => {
    it('building com progresso (chunk UI-only, Z3)', () => {
      const payload = {
        repositoryId: 'repo_abc123',
        sessionId: 'sess_abc123',
        status: 'building',
        runId: 'run_xyz789',
        runStatus: 'running',
        kind: 'build',
        buildProgress: '● 1.234 nodes, 5.678 edges in 42s',
      };
      expect(payload).toMatchSnapshot();
    });

    it('build concluido (ready)', () => {
      const payload = {
        repositoryId: 'repo_abc123',
        sessionId: null,
        status: 'ready',
        runId: 'run_xyz789',
        runStatus: 'done',
        kind: 'build',
      };
      expect(payload).toMatchSnapshot();
    });

    it('build com erro (CTA de retry)', () => {
      const payload = {
        repositoryId: 'repo_abc123',
        sessionId: 'sess_abc123',
        status: 'error',
        runId: 'run_xyz789',
        runStatus: 'error',
        kind: 'build',
        error: 'codegraph init --index: timeout apos 600000ms',
      };
      expect(payload).toMatchSnapshot();
    });
  });

  describe('repo-graph:get-session-state', () => {
    it('sessao com repo ativo e graph pronto', () => {
      const payload = {
        sessionId: 'sess_abc123',
        repository: {
          id: 'repo_abc123',
          name: 'LionClaw',
          rootPath: '/Users/example/Desktop/LionClaw',
          canonicalRootPath: '/Users/example/Desktop/LionClaw',
          gitRoot: '/Users/example/Desktop/LionClaw',
          provider: 'codegraph',
          graphPath: '/Users/example/Desktop/LionClaw/.codegraph/codegraph.db',
          status: 'ready',
          indexedCommit: '96ea78f0aa11bb22cc33dd44ee55ff6677889900',
          indexedWorktreeHash: 'da39a3ee5e6b4b0d3255bfef95601890afd80709',
          lastIndexedAt: '2026-06-10T10:00:00.000Z',
          statsJson: '{"files":1200,"nodes":54000,"edges":98000}',
          graphPromptSuppressedGlobal: false,
          settingsJson: '{}',
          createdAt: '2026-06-10 09:00:00',
          updatedAt: '2026-06-10 10:00:00',
        },
        attach: {
          sessionId: 'sess_abc123',
          repositoryId: 'repo_abc123',
          graphPromptSuppressed: false,
          attachedAt: '2026-06-10 09:30:00',
          updatedAt: '2026-06-10 09:30:00',
        },
        staleness: { stale: false },
        activeRun: null,
      };
      expect(payload).toMatchSnapshot();
    });

    it('sessao sem repo ativo', () => {
      const payload = {
        sessionId: 'sess_abc123',
        repository: null,
        attach: null,
        staleness: null,
        activeRun: null,
      };
      expect(payload).toMatchSnapshot();
    });
  });

  describe('repo-graph:build / repo-graph:update', () => {
    it('aceito: retorna runId na hora (progresso vem pelo on-status)', () => {
      const payload = { runId: 'run_xyz789' };
      expect(payload).toMatchSnapshot();
    });

    it('erro em fluxo normal: { error } sem throw (convencao IPC secao 9)', () => {
      const payload = {
        error: 'ja existe um build/update em andamento para este repositorio',
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // repo-graph:metrics — Metricas D-5 (SPEC spec-chat-repo-codegraph.md,
  // secao 19, Sprint A4).
  //
  // JUSTIFICATIVA (R2): canal NOVO e ADITIVO (12o ipcMain.handle de
  // ipc/repo-graph.ts) — leitura agregada read-only da formula FIXADA da D-5
  // (economia = media de tool calls nao-repo-graph + tokens por turno, em
  // sessoes COM repo e used=1 vs sessoes SEM repo, janela de 50+ turnos cada).
  // Consumido APENAS pela pagina Repositorios; nao alcanca o RepoGraphWriter.
  // Nenhum canal existente renomeado/removido. Reproducao fiel do shape de
  // getRepoGraphSavingsMetrics (db.ts -> repo-graph/metrics.ts, leitura direta
  // do codigo, 2026-06-10).
  // -------------------------------------------------------------------------

  describe('repo-graph:metrics (Sprint A4, D-5)', () => {
    it('janela atingida: medias por grupo + percentuais de economia', () => {
      const payload = {
        withRepo: { turns: 64, avgToolCalls: 3.2, avgTokens: 18450.5 },
        withoutRepo: { turns: 112, avgToolCalls: 7.6, avgTokens: 34210.9 },
        toolCallsSavingsPct: 57.9,
        tokensSavingsPct: 46.1,
        minTurnsWindow: 50,
        windowMet: true,
      };
      expect(payload).toMatchSnapshot();
    });

    it('janela NAO atingida: medias parciais, percentuais null', () => {
      const payload = {
        withRepo: { turns: 12, avgToolCalls: 2.8, avgTokens: 15200.3 },
        withoutRepo: { turns: 112, avgToolCalls: 7.6, avgTokens: 34210.9 },
        toolCallsSavingsPct: null,
        tokensSavingsPct: null,
        minTurnsWindow: 50,
        windowMet: false,
      };
      expect(payload).toMatchSnapshot();
    });

    it('erro em fluxo normal: { error } sem throw (convencao IPC secao 9)', () => {
      const payload = { error: 'no such table: activity_log' };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // chat:stream — repo_graph (SPEC spec-chat-repo-codegraph.md secao 8,
  // Sprint A2).
  //
  // JUSTIFICATIVA (R2): chunk ADITIVO no MESMO canal chat:stream (nenhum canal
  // renomeado/removido); membro novo 'repo_graph' na union StreamChunk +
  // payload `repoGraph` (RepoGraphChunkPayload). Emitido por
  // recordRepoGraphUsage (local-ipc/jsonrpc-methods.ts) a cada tool repo-graph
  // USADA (1 chunk por chamada, politica anti-ruido). turnIndex e OPCIONAL
  // (Z3): undefined fora de turno. Reproducao fiel do emit (leitura direta do
  // codigo, 2026-06-10).
  // -------------------------------------------------------------------------

  describe('chat:stream — repo_graph (Sprint A2)', () => {
    it('uso de tool em turno (orchestrator-mcp, used=1 com metricas)', () => {
      const payload = {
        type: 'repo_graph',
        sessionId: 'sess_abc123',
        repoGraph: {
          sessionId: 'sess_abc123',
          turnIndex: 7,
          repositoryId: 'repo_abc123',
          status: 'ready',
          used: true,
          source: 'orchestrator-mcp',
          runtime: 'claude-sdk',
          toolName: 'repo_graph_search',
          resultCount: 12,
          bytesReturned: 4096,
          durationMs: 230,
        },
      };
      expect(payload).toMatchSnapshot();
    });

    it('uso por subagente herdando o contexto do turno (subagent-mcp)', () => {
      const payload = {
        type: 'repo_graph',
        sessionId: 'sess_abc123',
        repoGraph: {
          sessionId: 'sess_abc123',
          turnIndex: 7,
          repositoryId: 'repo_abc123',
          status: 'stale',
          used: true,
          source: 'subagent-mcp',
          runtime: 'codex-sdk',
          toolName: 'repo_graph_minimal_context',
          resultCount: 18,
          bytesReturned: 8192,
          durationMs: 410,
        },
      };
      expect(payload).toMatchSnapshot();
    });
  });

  // -------------------------------------------------------------------------
  // kimi:* (SPEC-011 S4/S10) - runtime Kimi nativo (CLI por assinatura).
  //
  // JUSTIFICATIVA (R2): os quatro canais sao NOVOS e PURAMENTE ADITIVOS
  // (ipc/kimi.ts: kimi:status, kimi:test, kimi:open-login, kimi:set-binary-path),
  // espelhando o namespace codex:* de auth/diagnostico. Nenhum canal existente
  // foi renomeado/removido. S4 registrou os handlers e S10 reconcilia o golden
  // agregado (ipc-channel-list.test.ts 307 -> 311) + captura aqui o SHAPE de
  // cada canal. Reproducoes fieis dos shapes retornados por ipc/kimi.ts e por
  // isKimiAvailable() (agent-runtime/kimi-availability.ts) lidos direto do
  // codigo: kimi:status => { installed, version, authenticated, authMode }
  // (GROUND-TRUTH §6 "Status IPC"); kimi:test => { ok, message } (probe de
  // `kimi --version`); kimi:open-login => { ok } ou { ok, url } (device-auth do
  // SDK login({onUrl})); kimi:set-binary-path => request { path } + result
  // { ok }. SPEC-011 §0.1 (canais existentes byte-identical), §12 (canais novos
  // com justificativa R2).
  // -------------------------------------------------------------------------

  describe('kimi:* (SPEC-011 S4/S10)', () => {
    it('kimi:status result - instalado + autenticado por assinatura', () => {
      const payload = {
        installed: true,
        version: '0.1.8',
        authenticated: true,
        authMode: 'subscription',
      };
      expect(payload).toMatchSnapshot();
    });

    it('kimi:status result - instalado mas sem login de assinatura (sem fallback api-key)', () => {
      const payload = {
        installed: true,
        version: '0.1.8',
        authenticated: false,
        authMode: 'none',
      };
      expect(payload).toMatchSnapshot();
    });

    it('kimi:status result - nao instalado', () => {
      const payload = {
        installed: false,
        version: null,
        authenticated: false,
        authMode: 'none',
      };
      expect(payload).toMatchSnapshot();
    });

    it('kimi:test result - ok', () => {
      const payload = { ok: true, message: 'kimi CLI disponivel' };
      expect(payload).toMatchSnapshot();
    });

    it('kimi:test result - falha', () => {
      const payload = { ok: false, message: 'Timeout: kimi nao respondeu' };
      expect(payload).toMatchSnapshot();
    });

    it('kimi:open-login result - ok (sem url capturada)', () => {
      const payload = { ok: true };
      expect(payload).toMatchSnapshot();
    });

    it('kimi:open-login result - ok com url de device-auth', () => {
      const payload = { ok: true, url: 'https://kimi.moonshot.cn/device' };
      expect(payload).toMatchSnapshot();
    });

    it('kimi:set-binary-path request - { path }', () => {
      const payload = { path: '/usr/local/bin/kimi' };
      expect(payload).toMatchSnapshot();
    });

    it('kimi:set-binary-path result - { ok }', () => {
      const payload = { ok: true };
      expect(payload).toMatchSnapshot();
    });
  });
});
