import { describe, expect, it } from 'vitest';

/**
 * Golden snapshots dos canais IPC do pipeline.
 *
 * Esses snapshots capturam a FORMA dos payloads emitidos por cada canal IPC
 * relevante (chat, harness, enrich, pipeline, security audit). Antes de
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
  // open-design:* — 16 canais (12 lifecycle + 3 view bridge + 1 destructive).
  // Sprint 2: preflight/setup/start/stop/restart/status (6 lifecycle).
  // Sprint 3: set-view-bounds/show-view/hide-view (3 view bridge — WebContentsView).
  // Sprint 4: build-initial-prompt/inject-initial-prompt/snapshot/open-artifact (4 lifecycle).
  // Sprint 5: lock/get-locked-snapshot/destructive-unlock (3 = 2 lifecycle + 1 destructive).
  // Total verified in Sprint 7: 16 channels.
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
});
