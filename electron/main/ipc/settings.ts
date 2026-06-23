import { ipcMain } from 'electron';
import { createLogger } from '../logger';
import {
  getSetting,
  setSetting,
  getAuthRow,
  getDreamingTurnInterval,
} from '../db';
import {
  DEFAULT_ELEVENLABS_VOICE_ID,
} from '../voice-engine';
import {
  DEFAULT_CARTESIA_LANGUAGE,
  DEFAULT_CARTESIA_MODEL,
  DEFAULT_CARTESIA_SPEED,
  DEFAULT_CARTESIA_VOICE_ID,
} from '../cartesia-engine';
import { compactActiveChatSession } from './_shared/chat-compaction';
import type { CompactActiveChatSessionResult } from './_shared/chat-compaction';
import type { IpcContext } from './context';
import type { AppSettings } from '../../../src/types';
import {
  DEFAULT_VOICE_TRANSCRIPTION_MODEL,
  isVoiceTranscriptionModel,
} from '../../../src/constants/transcription-models';
import { syncAgentsToOrchestrator } from '../agent-sync';
import { listSeedAgentIds } from '../seed-agents';

const logger = createLogger('ipc');

/**
 * registerSettingsHandlers - cobre settings:* (3 canais: get/update/set-api-key).
 * Movimento puro (INV-1): corpos verbatim do monolito, so re-root de imports
 * (+1 nivel) e as closures getMainWindow/getHarnessEngine trocadas para ctx.*.
 * O `await import('./secrets-vault')` dinamico re-rootou para '../secrets-vault'
 * (INV-7). Nenhuma outra alteracao de logica.
 */
export function registerSettingsHandlers(ctx: IpcContext): void {
  const { getMainWindow, getHarnessEngine } = ctx;

  // ---- Settings ----
  ipcMain.handle('settings:get', async (): Promise<AppSettings> => {
    // SPEC-001 §5: orchestrator_* keys (added in S12). The values are populated
    // by migration v63; reading via getSetting falls back to the SPEC defaults
    // when a fresh DB has not run migrations yet.
    const orchestratorRuntime =
      (getSetting(
        'orchestrator_runtime',
      ) as AppSettings['orchestratorRuntime']) || 'claude-sdk';
    const orchestratorProvider =
      (getSetting(
        'orchestrator_provider',
      ) as AppSettings['orchestratorProvider']) || 'anthropic';
    const orchestratorModel =
      getSetting('orchestrator_model') || 'claude-opus-4-7';
    const orchestratorEffort =
      (getSetting('orchestrator_effort') as AppSettings['orchestratorEffort']) ||
      'high';
    const orchestratorOllamaBaseUrl =
      getSetting('orchestrator_ollama_base_url') || undefined;
    const orchestratorLmStudioBaseUrl =
      getSetting('orchestrator_lmstudio_base_url') || undefined;
    const orchestratorOpenAiCompatPresetRaw = getSetting(
      'orchestrator_openai_compat_preset',
    );
    const orchestratorOpenAiCompatPreset =
      (orchestratorOpenAiCompatPresetRaw as AppSettings['orchestratorOpenAiCompatPreset']) ||
      undefined;
    const orchestratorOpenAiCompatBaseUrl =
      getSetting('orchestrator_openai_compat_base_url') || undefined;
    const orchestratorOpenAiCompatApiKeyRef =
      getSetting('orchestrator_openai_compat_api_key_ref') || undefined;
    const orchestratorZaiApiKeyRef =
      getSetting('orchestrator_zai_api_key_ref') || undefined;
    // SPEC-004 §5.8: MiniMax Token Plan vault ref (claude-compat-sdk).
    const orchestratorMinimaxApiKeyRef =
      getSetting('orchestrator_minimax_api_key_ref') || undefined;
    const orchestratorVertexApiKeyRef =
      getSetting('orchestrator_vertex_api_key_ref') || undefined;
    const orchestratorVertexLocation =
      getSetting('orchestrator_vertex_location') || undefined;
    const orchestratorVertexProjectId =
      getSetting('orchestrator_vertex_project_id') || undefined;
    const orchestratorVertexAuthMode =
      (getSetting('orchestrator_vertex_auth_mode') as AppSettings['orchestratorVertexAuthMode']) ||
      undefined;
    const orchestratorCompactionRuntime =
      (getSetting('orchestrator_compaction_runtime') as AppSettings['orchestratorCompactionRuntime']) ||
      undefined;
    const orchestratorCompactionProvider =
      (getSetting('orchestrator_compaction_provider') as AppSettings['orchestratorCompactionProvider']) ||
      undefined;
    const orchestratorCompactionModel =
      getSetting('orchestrator_compaction_model') || undefined;
    const orchestratorContextWindowTokensRaw = parseInt(
      getSetting('orchestrator_context_window_tokens') || '',
      10,
    );
    const orchestratorCompactionThresholdPercentRaw = parseInt(
      getSetting('orchestrator_compaction_threshold_percent') || '70',
      10,
    );
    const orchestratorContextWindowTokens =
      Number.isFinite(orchestratorContextWindowTokensRaw) &&
      orchestratorContextWindowTokensRaw > 0
        ? orchestratorContextWindowTokensRaw
        : undefined;
    const orchestratorCompactionThresholdPercent =
      Number.isFinite(orchestratorCompactionThresholdPercentRaw)
        ? Math.min(95, Math.max(50, orchestratorCompactionThresholdPercentRaw))
        : 70;
    const voiceTranscriptionModelRaw =
      getSetting('voice_transcription_model') || DEFAULT_VOICE_TRANSCRIPTION_MODEL;
    const voiceTranscriptionModel = isVoiceTranscriptionModel(voiceTranscriptionModelRaw)
      ? voiceTranscriptionModelRaw
      : DEFAULT_VOICE_TRANSCRIPTION_MODEL;

    // Tri-state reading for orchestratorSetupCompleted (SPEC-onboarding §11):
    // - 'true'     -> true  (wizard completed)
    // - ''         -> false (wizard in progress; seeded by auth:setup-password)
    // - undefined  -> compat: if auth row exists, assume pre-SPEC install with SDK
    //                 already configured; otherwise false (fresh install).
    const orchestratorSetupCompletedRaw = getSetting('orchestrator_setup_completed');
    let orchestratorSetupCompleted: boolean;
    if (orchestratorSetupCompletedRaw === 'true') {
      orchestratorSetupCompleted = true;
    } else if (orchestratorSetupCompletedRaw === '') {
      orchestratorSetupCompleted = false;
    } else {
      // Key never written: compat with pre-SPEC installs.
      orchestratorSetupCompleted = getAuthRow() != null;
    }

    return {
      defaultModel: getSetting('default_model') || 'claude-sonnet-4-6',
      orchestratorRuntime,
      orchestratorProvider,
      orchestratorModel,
      orchestratorEffort,
      orchestratorOllamaBaseUrl,
      orchestratorLmStudioBaseUrl,
      orchestratorOpenAiCompatPreset,
      orchestratorOpenAiCompatBaseUrl,
      orchestratorOpenAiCompatApiKeyRef,
      orchestratorZaiApiKeyRef,
      orchestratorMinimaxApiKeyRef,
      orchestratorVertexApiKeyRef,
      orchestratorVertexLocation,
      orchestratorVertexProjectId,
      orchestratorVertexAuthMode,
      orchestratorCompactionRuntime,
      orchestratorCompactionProvider,
      orchestratorCompactionModel,
      orchestratorContextWindowTokens,
      orchestratorCompactionThresholdPercent,
      orchestratorSetupCompleted,
      language: 'pt-BR',
      sessionTimeoutMinutes: parseInt(
        getSetting('session_timeout') || '60',
        10,
      ),
      compactionSchedule: getSetting('compaction_schedule') || '0 23 * * *',
      maxWorkingMemoryTokens: parseInt(
        getSetting('max_memory_tokens') || '2000',
        10,
      ),
      rawMessageRetentionDays: parseInt(
        getSetting('message_retention_days') || '7',
        10,
      ),
      maxSessionTokens: parseInt(
        getSetting('max_session_tokens') || '200000',
        10,
      ),
      voiceResponseEnabled: getSetting('voice_response_enabled') === 'true',
      voiceId: getSetting('voice_id') || DEFAULT_ELEVENLABS_VOICE_ID,
      voiceLiveProvider: getSetting('voice_live_provider') === 'cartesia' ? 'cartesia' : 'elevenlabs',
      cartesiaVoiceId: getSetting('cartesia_voice_id') || DEFAULT_CARTESIA_VOICE_ID,
      cartesiaVoiceLanguage: getSetting('cartesia_voice_language') || DEFAULT_CARTESIA_LANGUAGE,
      cartesiaModel: getSetting('cartesia_model') || DEFAULT_CARTESIA_MODEL,
      cartesiaSpeed: Number.parseFloat(getSetting('cartesia_speed') || String(DEFAULT_CARTESIA_SPEED)) || DEFAULT_CARTESIA_SPEED,
      voiceTranscriptionModel,
      ollamaEnabled: getSetting('ollama_enabled') === 'true',
      ollamaBaseUrl: getSetting('ollama_base_url') || 'http://localhost:11434',
      ollamaEmbeddingModel:
        getSetting('ollama_embedding_model') || 'nomic-embed-text',
      ollamaCompactionModel: getSetting('ollama_compaction_model') || '',
      mgraphMode: getSetting('mgraph_mode') === 'true',
      dreamingTurnBasedEnabled: getSetting('dreaming_turn_based_enabled') === 'true',
      dreamingTurnBasedInterval: getDreamingTurnInterval(),
      dreamingTurnBasedModel: getSetting('dreaming_turn_based_model') || '',
      // SPEC-011 §10 / SPEC-009 §5.3 - Codex official dual-path flags. Absent keys
      // yield the documented defaults (enabled=false, fallback=true, canary=0), so the
      // flag-off path stays byte-identical for every pre-existing field.
      codexOfficialEnabled: getSetting('codex_official_enabled') === 'true',
      codexOfficialDriver: getSetting('codex_official_driver') || 'official-app-server',
      codexOfficialSurfaces: getSetting('codex_official_surfaces') || '',
      codexOfficialFallbackToBridge: getSetting('codex_official_fallback_to_bridge') !== 'false',
      codexOfficialCanaryPercent: parseInt(getSetting('codex_official_canary_percent') || '0', 10),
    };
  });

  ipcMain.handle(
    'settings:update',
    async (_event, settings: Partial<AppSettings>) => {
      const previousRuntime =
        (getSetting(
          'orchestrator_runtime',
        ) as AppSettings['orchestratorRuntime']) || 'claude-sdk';
      const previousProvider =
        (getSetting(
          'orchestrator_provider',
        ) as AppSettings['orchestratorProvider']) || 'anthropic';
      const nextRuntime = settings.orchestratorRuntime ?? previousRuntime;
      const nextProvider = settings.orchestratorProvider ?? previousProvider;
      const updatesOrchestratorSelection =
        settings.orchestratorRuntime !== undefined ||
        settings.orchestratorProvider !== undefined;
      const runtimeBoundaryChanged =
        updatesOrchestratorSelection &&
        (nextRuntime !== previousRuntime || nextProvider !== previousProvider);
      let switchCompaction: CompactActiveChatSessionResult | undefined;

      if (runtimeBoundaryChanged) {
        switchCompaction = await compactActiveChatSession(
          getMainWindow,
          'orchestrator-switch',
        );
        if (switchCompaction.reason === 'compaction_failed') {
          throw new Error(
            `Falha ao compactar a sessao antes de trocar o SDK: ${switchCompaction.error || 'erro desconhecido'}`,
          );
        }
      }

      if (settings.defaultModel)
        setSetting('default_model', settings.defaultModel);
      if (settings.sessionTimeoutMinutes)
        setSetting('session_timeout', String(settings.sessionTimeoutMinutes));
      if (settings.compactionSchedule)
        setSetting('compaction_schedule', settings.compactionSchedule);
      if (settings.maxWorkingMemoryTokens)
        setSetting(
          'max_memory_tokens',
          String(settings.maxWorkingMemoryTokens),
        );
      if (settings.rawMessageRetentionDays)
        setSetting(
          'message_retention_days',
          String(settings.rawMessageRetentionDays),
        );
      if (
        (settings as Record<string, unknown>).maxSessionTokens !== undefined
      ) {
        setSetting(
          'max_session_tokens',
          String((settings as Record<string, unknown>).maxSessionTokens),
        );
      }
      if (settings.voiceResponseEnabled !== undefined) {
        setSetting(
          'voice_response_enabled',
          settings.voiceResponseEnabled ? 'true' : 'false',
        );
      }
      if (settings.voiceId !== undefined) {
        setSetting('voice_id', settings.voiceId || '');
      }
      if (settings.voiceLiveProvider !== undefined) {
        setSetting(
          'voice_live_provider',
          settings.voiceLiveProvider === 'cartesia' ? 'cartesia' : 'elevenlabs',
        );
      }
      if (settings.cartesiaVoiceId !== undefined) {
        setSetting('cartesia_voice_id', settings.cartesiaVoiceId || '');
      }
      if (settings.cartesiaVoiceLanguage !== undefined) {
        setSetting('cartesia_voice_language', settings.cartesiaVoiceLanguage || DEFAULT_CARTESIA_LANGUAGE);
      }
      if (settings.cartesiaModel !== undefined) {
        setSetting('cartesia_model', settings.cartesiaModel || DEFAULT_CARTESIA_MODEL);
      }
      if (settings.cartesiaSpeed !== undefined) {
        const speed = Number(settings.cartesiaSpeed);
        const safeSpeed = Number.isFinite(speed)
          ? Math.min(1.5, Math.max(0.6, speed))
          : DEFAULT_CARTESIA_SPEED;
        setSetting('cartesia_speed', String(safeSpeed));
      }
      if (settings.voiceTranscriptionModel !== undefined) {
        const model = isVoiceTranscriptionModel(settings.voiceTranscriptionModel)
          ? settings.voiceTranscriptionModel
          : DEFAULT_VOICE_TRANSCRIPTION_MODEL;
        setSetting('voice_transcription_model', model);
      }
      if (settings.ollamaEnabled !== undefined) {
        setSetting('ollama_enabled', settings.ollamaEnabled ? 'true' : 'false');
      }
      if (settings.ollamaBaseUrl !== undefined) {
        setSetting('ollama_base_url', settings.ollamaBaseUrl);
      }
      if (settings.ollamaEmbeddingModel !== undefined) {
        setSetting('ollama_embedding_model', settings.ollamaEmbeddingModel);
      }
      if (settings.ollamaCompactionModel !== undefined) {
        setSetting('ollama_compaction_model', settings.ollamaCompactionModel);
      }
      if (settings.mgraphMode !== undefined) {
        setSetting('mgraph_mode', settings.mgraphMode ? 'true' : 'false');
      }
      // SPEC-001 §5 orchestrator_* keys.
      if (settings.orchestratorRuntime !== undefined) {
        setSetting('orchestrator_runtime', settings.orchestratorRuntime);
      }
      if (settings.orchestratorProvider !== undefined) {
        setSetting('orchestrator_provider', settings.orchestratorProvider);
      }
      if (settings.orchestratorModel !== undefined) {
        setSetting('orchestrator_model', settings.orchestratorModel);
      }
      if (settings.orchestratorEffort !== undefined) {
        setSetting('orchestrator_effort', settings.orchestratorEffort);
      }
      if (settings.orchestratorOllamaBaseUrl !== undefined) {
        setSetting(
          'orchestrator_ollama_base_url',
          settings.orchestratorOllamaBaseUrl,
        );
      }
      if (settings.orchestratorLmStudioBaseUrl !== undefined) {
        setSetting(
          'orchestrator_lmstudio_base_url',
          settings.orchestratorLmStudioBaseUrl,
        );
      }
      if (settings.orchestratorOpenAiCompatPreset !== undefined) {
        setSetting(
          'orchestrator_openai_compat_preset',
          settings.orchestratorOpenAiCompatPreset,
        );
      }
      if (settings.orchestratorOpenAiCompatBaseUrl !== undefined) {
        setSetting(
          'orchestrator_openai_compat_base_url',
          settings.orchestratorOpenAiCompatBaseUrl,
        );
      }
      if (settings.orchestratorOpenAiCompatApiKeyRef !== undefined) {
        setSetting(
          'orchestrator_openai_compat_api_key_ref',
          settings.orchestratorOpenAiCompatApiKeyRef,
        );
      }
      if (settings.orchestratorZaiApiKeyRef !== undefined) {
        setSetting(
          'orchestrator_zai_api_key_ref',
          settings.orchestratorZaiApiKeyRef,
        );
      }
      // SPEC-004 §5.8: MiniMax Token Plan vault ref (claude-compat-sdk).
      if (settings.orchestratorMinimaxApiKeyRef !== undefined) {
        setSetting(
          'orchestrator_minimax_api_key_ref',
          settings.orchestratorMinimaxApiKeyRef,
        );
      }
      // SPEC-002 §5.9 compaction model keys.
      if (settings.orchestratorCompactionRuntime !== undefined) {
        setSetting(
          'orchestrator_compaction_runtime',
          settings.orchestratorCompactionRuntime ?? '',
        );
      }
      if (settings.orchestratorCompactionProvider !== undefined) {
        setSetting(
          'orchestrator_compaction_provider',
          settings.orchestratorCompactionProvider ?? '',
        );
      }
      if (settings.orchestratorCompactionModel !== undefined) {
        setSetting(
          'orchestrator_compaction_model',
          settings.orchestratorCompactionModel ?? '',
        );
      }
      if (settings.orchestratorContextWindowTokens !== undefined) {
        const value = Number(settings.orchestratorContextWindowTokens);
        setSetting(
          'orchestrator_context_window_tokens',
          Number.isFinite(value) && value > 0 ? String(Math.floor(value)) : '',
        );
      }
      if (settings.orchestratorCompactionThresholdPercent !== undefined) {
        const value = Number(settings.orchestratorCompactionThresholdPercent);
        const clamped = Number.isFinite(value)
          ? Math.min(95, Math.max(50, Math.floor(value)))
          : 70;
        setSetting('orchestrator_compaction_threshold_percent', String(clamped));
      }
      // SPEC-onboarding §11 + SPEC-AGENTS-FILTERS-SYNC §2.5.1 (I1): persist wizard
      // completion flag AND, on the '' -> 'true' transition only, fire the one-shot
      // seed-agent sync to align subagents with the freshly chosen orchestrator runtime.
      // Persist-then-sync (Issue 11): the flag persist runs FIRST and is never gated
      // by sync success — sync failure must NOT block the wizard. I2 reforced: NO other
      // settings:update branch (orchestrator_runtime, orchestrator_provider, orchestrator_model,
      // etc.) calls syncAgentsToOrchestrator. Only this transition does.
      if (settings.orchestratorSetupCompleted !== undefined) {
        const wasCompleted = getSetting('orchestrator_setup_completed') === 'true';
        const willBeCompleted = !!settings.orchestratorSetupCompleted;

        // 1. Persist SEMPRE, primeiro. Sync is best-effort downstream.
        setSetting('orchestrator_setup_completed', willBeCompleted ? 'true' : '');

        // 2. I1: fire one-shot sync ONLY on '' -> 'true' transition AND if flag not yet set.
        if (!wasCompleted && willBeCompleted) {
          const alreadySynced =
            getSetting('seed_agents_initial_runtime_sync_completed') === 'true';
          if (!alreadySynced) {
            try {
              const seedIds = listSeedAgentIds();
              const result = await syncAgentsToOrchestrator(
                { agentIds: seedIds, mode: 'initial-onboarding' },
                { getHarnessEngine },
              );
              if (!result.blocked && result.summary.failed === 0) {
                setSetting('seed_agents_initial_runtime_sync_completed', 'true');
              } else {
                logger.warn(
                  {
                    blocked: result.blocked,
                    summary: !result.blocked ? result.summary : undefined,
                  },
                  'Initial seed sync did not fully succeed; flag NOT persisted, user can retry via manual button',
                );
              }
            } catch (err) {
              logger.error(
                { err: err instanceof Error ? err.message : String(err) },
                'Initial seed sync threw; user must use manual button',
              );
            }
          }
        }
      }
      // SPEC-DREAMING-TURN-BASED §4.10: dreaming turn-based settings.
      if (settings.dreamingTurnBasedEnabled !== undefined) {
        setSetting(
          'dreaming_turn_based_enabled',
          settings.dreamingTurnBasedEnabled ? 'true' : 'false',
        );
      }
      if (settings.dreamingTurnBasedInterval !== undefined) {
        const raw = settings.dreamingTurnBasedInterval;
        const parsed = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
        const clamped = Number.isNaN(parsed) ? 20 : Math.min(500, Math.max(10, parsed));
        if (clamped !== raw) {
          logger.warn({ raw, clamped }, 'dreaming_turn_based_interval clamped on settings:update');
        }
        setSetting('dreaming_turn_based_interval', String(clamped));
      }
      if (settings.dreamingTurnBasedModel !== undefined) {
        setSetting('dreaming_turn_based_model', settings.dreamingTurnBasedModel);
      }
      // SPEC-011 §10 / SPEC-009 §5.3 - Codex official dual-path flags (additive).
      if (settings.codexOfficialEnabled !== undefined) {
        // Detect a true -> false flip BEFORE the write so the rollback hook can close active
        // official runs by scope (SPEC-009 §8.2 "rollback fecha runs oficiais ativos por scope
        // antes de voltar ao bridge"; SPEC-011 §10 rollback without migration). The non-chat
        // pipeline scopes are closed; the chat session is never touched. This is a plain setting
        // write + an in-RAM scope close - NO DB migration.
        const wasEnabled = getSetting('codex_official_enabled') === 'true';
        setSetting('codex_official_enabled', settings.codexOfficialEnabled ? 'true' : 'false');
        if (wasEnabled && !settings.codexOfficialEnabled) {
          try {
            const { rollbackOfficialCodexSurfaces } = await import(
              '../agent-runtime/codex-session-factory'
            );
            await rollbackOfficialCodexSurfaces('codex-official-disabled');
          } catch (err) {
            logger.error(
              { err: err instanceof Error ? err.message : String(err) },
              'codex official rollback (close active runs by scope) failed on settings:update',
            );
          }
        }
      }
      if (settings.codexOfficialDriver !== undefined) {
        setSetting('codex_official_driver', settings.codexOfficialDriver || '');
      }
      if (settings.codexOfficialSurfaces !== undefined) {
        setSetting('codex_official_surfaces', settings.codexOfficialSurfaces || '');
      }
      if (settings.codexOfficialFallbackToBridge !== undefined) {
        setSetting(
          'codex_official_fallback_to_bridge',
          settings.codexOfficialFallbackToBridge ? 'true' : 'false',
        );
      }
      if (settings.codexOfficialCanaryPercent !== undefined) {
        setSetting('codex_official_canary_percent', String(settings.codexOfficialCanaryPercent ?? 0));
      }

      return { success: true, compaction: switchCompaction };
    },
  );

  ipcMain.handle('settings:set-api-key', async (_event, key: string) => {
    const { setApiKey } = await import('../secrets-vault');
    await setApiKey(key);
  });
}
