/**
 * od-drive-autostart.test.ts
 *
 * SPEC drive-ux-pack, Sprint S1 (I5) — unit de `maybeAutostartDesignSession`
 * (electron/main/open-design/drive-autostart.ts).
 *
 * Cobre a ordem de resolucao da rev5:
 *  1. sessionConfig existente -> no-op idempotente (I5-AC3).
 *  2. ultimo sessionConfig salvo (settings `openDesign.lastSessionConfig`).
 *  3. fallback hardcoded EXATO da rev5/X1 (W1: SEM reasoning e SEM
 *     designSystemId; agentId 'claude' + CLAUDE_DEFAULT_MODEL).
 * E o disparo main-side do MESMO ensureSession do handler IPC.
 *
 * Padrao mock-DB (nunca better-sqlite3 real sob Node).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';

// ---- Mock logger ----
vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// ---- Mock db (settings + drive state) ----
// isDriveEngaged espelha a logica real (orquestrador + status != 'stopped') sobre
// o getDriveState MOCKADO, para isDriveStartPending exercitar o predicado novo.
vi.mock('../db', () => {
  const getDriveState = vi.fn();
  return {
    getSetting: vi.fn(),
    setSetting: vi.fn(),
    getDriveState,
    isDriveEngaged: vi.fn((id: string) => {
      const d = getDriveState(id) as { driver?: string; status?: string } | null;
      return !!d && d.driver === 'orchestrator' && d.status !== 'stopped';
    }),
  };
});

// ---- Mock session-config (persistencia + validacao ficam fora deste unit) ----
vi.mock('../open-design/session-config', () => ({
  getSessionConfig: vi.fn(),
  setSessionConfig: vi.fn(),
  LAST_SESSION_CONFIG_SETTINGS_KEY: 'openDesign.lastSessionConfig',
}));

// ---- Mock open-design config (getOpenDesignConfig p/ isDriveStartPending W3.0) ----
vi.mock('../open-design/config', () => ({
  getOpenDesignConfig: vi.fn(),
}));

// ---- Mock bootstrap (ensureSession e importado dinamicamente) ----
vi.mock('../open-design/bootstrap', () => ({
  ensureSession: vi.fn(async () => ({
    openDesignProjectId: 'lionclaw-run1',
    conversationId: 'conv_1',
    webUrl: 'http://127.0.0.1:5175/projects/lionclaw-run1',
    initialPromptHash: 'hash',
    initialPromptSentAt: '2026-06-09T00:00:00.000Z',
    bootstrappedAt: '2026-06-09T00:00:00.000Z',
  })),
}));

// ---- Imports after mocks ----
import { getSetting, getDriveState } from '../db';
import { getSessionConfig, setSessionConfig } from '../open-design/session-config';
import { getOpenDesignConfig } from '../open-design/config';
import { ensureSession } from '../open-design/bootstrap';
import {
  maybeAutostartDesignSession,
  isDriveStartPending,
} from '../open-design/drive-autostart';
import { CLAUDE_DEFAULT_MODEL } from '../../../src/constants/claude-models';
import type { OpenDesignSessionConfig } from '../../../src/types/open-design';

const getSessionConfigMock = getSessionConfig as Mock;
const setSessionConfigMock = setSessionConfig as Mock;
const getSettingMock = getSetting as Mock;
const ensureSessionMock = ensureSession as Mock;
const getDriveStateMock = getDriveState as Mock;
const getOpenDesignConfigMock = getOpenDesignConfig as Mock;

const PROJECT_ID = 'proj_dev_v2';

function lastSaved(): OpenDesignSessionConfig {
  return {
    agentId: 'codex',
    model: 'gpt-5.3-codex',
    reasoning: 'high',
    memoryEnabled: true,
    mcpServerIds: ['mcp_1'],
    locale: 'pt-BR',
    configuredAt: '2026-06-01T00:00:00.000Z',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getSessionConfigMock.mockReturnValue(null);
  getSettingMock.mockReturnValue(undefined);
  // Defaults p/ isDriveStartPending: sem drive, sem config OD.
  getDriveStateMock.mockReturnValue(null);
  getOpenDesignConfigMock.mockReturnValue(null);
});

describe('maybeAutostartDesignSession (I5)', () => {
  it('sessionConfig existente -> no-op idempotente: nem set nem ensure (I5-AC3)', async () => {
    getSessionConfigMock.mockReturnValue({
      agentId: 'claude',
      model: CLAUDE_DEFAULT_MODEL,
      memoryEnabled: false,
      mcpServerIds: [],
      locale: 'pt-BR',
      configuredAt: '2026-06-01T00:00:00.000Z',
    });

    await maybeAutostartDesignSession(PROJECT_ID);

    expect(setSessionConfigMock).not.toHaveBeenCalled();
    expect(ensureSessionMock).not.toHaveBeenCalled();
  });

  it('null + sem ultimo salvo -> fallback hardcoded EXATO da rev5/X1 + ensure (I5-AC1)', async () => {
    await maybeAutostartDesignSession(PROJECT_ID);

    expect(setSessionConfigMock).toHaveBeenCalledTimes(1);
    const [projectId, cfg] = setSessionConfigMock.mock.calls[0] as [
      string,
      OpenDesignSessionConfig,
    ];
    expect(projectId).toBe(PROJECT_ID);
    expect(cfg).toMatchObject({
      agentId: 'claude',
      model: CLAUDE_DEFAULT_MODEL,
      memoryEnabled: false,
      mcpServerIds: [],
      locale: 'pt-BR',
    });
    // configuredAt e um ISO timestamp fresco.
    expect(typeof cfg.configuredAt).toBe('string');
    expect(Number.isNaN(Date.parse(cfg.configuredAt))).toBe(false);
    // (W1) opcionais vazios sao OMITIDOS, nao strings vazias.
    expect('reasoning' in cfg).toBe(false);
    expect('designSystemId' in cfg).toBe(false);

    // Disparou o MESMO caminho do handler IPC de ensure (main-side).
    expect(ensureSessionMock).toHaveBeenCalledWith(PROJECT_ID);
  });

  it('null + ultimo salvo valido -> usa o ultimo (configuredAt renovado) + ensure', async () => {
    getSettingMock.mockReturnValue(JSON.stringify(lastSaved()));

    await maybeAutostartDesignSession(PROJECT_ID);

    expect(getSettingMock).toHaveBeenCalledWith('openDesign.lastSessionConfig');
    expect(setSessionConfigMock).toHaveBeenCalledTimes(1);
    const cfg = setSessionConfigMock.mock.calls[0][1] as OpenDesignSessionConfig;
    expect(cfg.agentId).toBe('codex');
    expect(cfg.model).toBe('gpt-5.3-codex');
    expect(cfg.reasoning).toBe('high');
    // configuredAt e renovado (novo evento de configuracao).
    expect(cfg.configuredAt).not.toBe('2026-06-01T00:00:00.000Z');
    expect(ensureSessionMock).toHaveBeenCalledWith(PROJECT_ID);
  });

  it('ultimo salvo CORROMPIDO (JSON invalido) -> cai no fallback hardcoded', async () => {
    getSettingMock.mockReturnValue('{nao-e-json');

    await maybeAutostartDesignSession(PROJECT_ID);

    expect(setSessionConfigMock).toHaveBeenCalledTimes(1);
    const cfg = setSessionConfigMock.mock.calls[0][1] as OpenDesignSessionConfig;
    expect(cfg.agentId).toBe('claude');
    expect(cfg.model).toBe(CLAUDE_DEFAULT_MODEL);
    expect(ensureSessionMock).toHaveBeenCalledWith(PROJECT_ID);
  });

  it('ultimo salvo REJEITADO pelo setSessionConfig -> tenta o fallback na sequencia', async () => {
    getSettingMock.mockReturnValue(JSON.stringify(lastSaved()));
    setSessionConfigMock.mockImplementationOnce(() => {
      throw new Error('OpenDesignSessionConfig: modelo invalido');
    });

    await maybeAutostartDesignSession(PROJECT_ID);

    expect(setSessionConfigMock).toHaveBeenCalledTimes(2);
    const fallbackCfg = setSessionConfigMock.mock.calls[1][1] as OpenDesignSessionConfig;
    expect(fallbackCfg.agentId).toBe('claude');
    expect(fallbackCfg.model).toBe(CLAUDE_DEFAULT_MODEL);
    expect(ensureSessionMock).toHaveBeenCalledWith(PROJECT_ID);
  });

  it('ensureSession com { error } -> nao lanca (loga e a fase fica para o humano)', async () => {
    ensureSessionMock.mockResolvedValueOnce({ error: 'boot install not ready' });

    await expect(maybeAutostartDesignSession(PROJECT_ID)).resolves.toBeUndefined();
    expect(setSessionConfigMock).toHaveBeenCalledTimes(1);
  });

  it('ensureSession que LANCA -> capturado (nunca propaga pro coordenador)', async () => {
    ensureSessionMock.mockRejectedValueOnce(new Error('daemon indisponivel'));

    await expect(maybeAutostartDesignSession(PROJECT_ID)).resolves.toBeUndefined();
  });

  // ---- (W3.0) Autostart config-only sob drive ----

  it('W3.0-AC1: startGeneration=false -> SEMEIA o sessionConfig mas NAO inicia geracao (zero ensureSession)', async () => {
    await maybeAutostartDesignSession(PROJECT_ID, false);

    // Config semeado (fallback hardcoded aqui, sem ultimo-usado).
    expect(setSessionConfigMock).toHaveBeenCalledTimes(1);
    const cfg = setSessionConfigMock.mock.calls[0][1] as OpenDesignSessionConfig;
    expect(cfg.agentId).toBe('claude');
    expect(cfg.model).toBe(CLAUDE_DEFAULT_MODEL);
    // O start fica para o GATILHO UNICO (design_session_config do motorista).
    expect(ensureSessionMock).not.toHaveBeenCalled();
  });

  it('W3.0-AC3: startGeneration=false com ultimo-usado -> semeia o ultimo salvo, sem ensureSession', async () => {
    getSettingMock.mockReturnValue(JSON.stringify(lastSaved()));

    await maybeAutostartDesignSession(PROJECT_ID, false);

    expect(setSessionConfigMock).toHaveBeenCalledTimes(1);
    const cfg = setSessionConfigMock.mock.calls[0][1] as OpenDesignSessionConfig;
    expect(cfg.agentId).toBe('codex');
    expect(cfg.model).toBe('gpt-5.3-codex');
    expect(ensureSessionMock).not.toHaveBeenCalled();
  });

  it('W3.0: startGeneration=false com sessionConfig existente -> no-op (nem set nem ensure)', async () => {
    getSessionConfigMock.mockReturnValue({
      agentId: 'claude',
      model: CLAUDE_DEFAULT_MODEL,
      memoryEnabled: false,
      mcpServerIds: [],
      locale: 'pt-BR',
      configuredAt: '2026-06-01T00:00:00.000Z',
    });

    await maybeAutostartDesignSession(PROJECT_ID, false);

    expect(setSessionConfigMock).not.toHaveBeenCalled();
    expect(ensureSessionMock).not.toHaveBeenCalled();
  });

  it('default (startGeneration omitido) preserva o comportamento legado: semeia + ensureSession', async () => {
    await maybeAutostartDesignSession(PROJECT_ID);

    expect(setSessionConfigMock).toHaveBeenCalledTimes(1);
    expect(ensureSessionMock).toHaveBeenCalledWith(PROJECT_ID);
  });
});

// ---- (W3.0) Gate drive-pending-go (anti-furo pela UI) ----

const ENGAGED_DRIVE = {
  driver: 'orchestrator',
  status: 'driving',
  handoff: 'auto',
  mode: 'semi',
  requiresHumanPhases: [],
} as unknown;

describe('isDriveStartPending (W3.0 - anti-furo pela UI)', () => {
  it('sem drive engajado -> false (fluxo humano nunca bloqueia)', () => {
    getDriveStateMock.mockReturnValue(null);
    getOpenDesignConfigMock.mockReturnValue(null);

    expect(isDriveStartPending(PROJECT_ID)).toBe(false);
    // getOpenDesignConfig nem precisa ser consultado quando nao ha drive.
    expect(getDriveStateMock).toHaveBeenCalledWith(PROJECT_ID);
  });

  it('drive engajado + sem config OD -> true (start ainda nao dado, W3.0-AC5)', () => {
    getDriveStateMock.mockReturnValue(ENGAGED_DRIVE);
    getOpenDesignConfigMock.mockReturnValue(null);

    expect(isDriveStartPending(PROJECT_ID)).toBe(true);
  });

  it('drive engajado + config sem conversationId/initialPromptSentAt -> true', () => {
    getDriveStateMock.mockReturnValue(ENGAGED_DRIVE);
    getOpenDesignConfigMock.mockReturnValue({ runId: 'run1' });

    expect(isDriveStartPending(PROJECT_ID)).toBe(true);
  });

  it('drive engajado + conversationId vigente -> false (GO ja dado; canal volta ao normal)', () => {
    getDriveStateMock.mockReturnValue(ENGAGED_DRIVE);
    getOpenDesignConfigMock.mockReturnValue({ conversationId: 'conv_1' });

    expect(isDriveStartPending(PROJECT_ID)).toBe(false);
  });

  it('drive engajado + initialPromptSentAt vigente -> false (start dado)', () => {
    getDriveStateMock.mockReturnValue(ENGAGED_DRIVE);
    getOpenDesignConfigMock.mockReturnValue({
      initialPromptSentAt: '2026-06-11T00:00:00.000Z',
    });

    expect(isDriveStartPending(PROJECT_ID)).toBe(false);
  });

  it('drive engajado + conversationId vazio "" -> true (string vazia nao conta como start)', () => {
    getDriveStateMock.mockReturnValue(ENGAGED_DRIVE);
    getOpenDesignConfigMock.mockReturnValue({
      conversationId: '',
      initialPromptSentAt: '',
    });

    expect(isDriveStartPending(PROJECT_ID)).toBe(true);
  });

  // Regressao do deadlock: humano PARA o drive ANTES do GO. config.drive persiste
  // (status:'stopped'), mas o humano voltou ao comando. Com getDriveState !== null
  // o gate ficaria true para sempre e a UI do OD presa em 'drive-pending-go'
  // aguardando um GO que nunca viria. isDriveEngaged distingue parado de ativo.
  it('drive PARADO (stopped) antes do GO -> false (humano nao fica preso em drive-pending-go)', () => {
    getDriveStateMock.mockReturnValue({ ...(ENGAGED_DRIVE as object), status: 'stopped' });
    getOpenDesignConfigMock.mockReturnValue({ conversationId: '', initialPromptSentAt: '' });

    expect(isDriveStartPending(PROJECT_ID)).toBe(false);
  });

  it('humano ASSUMIU (driver human) antes do GO -> false (UI do OD liberada)', () => {
    getDriveStateMock.mockReturnValue({
      ...(ENGAGED_DRIVE as object),
      driver: 'human',
      handoff: 'permanent',
      status: 'stopped',
    });
    getOpenDesignConfigMock.mockReturnValue(null);

    expect(isDriveStartPending(PROJECT_ID)).toBe(false);
  });
});

// ---- (A1) autostart resolve config so via lastSessionConfig/fallback ----
//
// A amarra do briefing foi revertida (A1): nao existe mais driverBriefing no
// fluxo. Este describe so confirma o invariante estrutural que sobrevive: o
// autostart resolve o sessionConfig a partir de openDesign.lastSessionConfig
// (settings GLOBAL) -> fallback hardcoded, e NUNCA consulta openDesign.config
// por projeto. O fallback e limpo (so os campos do sessionConfig).

describe('maybeAutostartDesignSession - A1: config resolvido so via settings/fallback', () => {
  it('autostart usa lastSessionConfig (settings global) e semeia para o projeto pedido', async () => {
    getSettingMock.mockReturnValue(
      JSON.stringify({
        agentId: 'codex',
        model: 'gpt-5.3-codex',
        memoryEnabled: false,
        mcpServerIds: [],
        locale: 'pt-BR',
        configuredAt: '2026-06-01T00:00:00.000Z',
      }),
    );

    // Autostart config-only (sob drive) para um projeto especifico.
    await maybeAutostartDesignSession('projeto_OUTRO', false);

    expect(setSessionConfigMock).toHaveBeenCalledTimes(1);
    const [pid] = setSessionConfigMock.mock.calls[0] as [string, OpenDesignSessionConfig];
    expect(pid).toBe('projeto_OUTRO');
    // O autostart so toca setSessionConfig/settings; jamais consulta o
    // openDesign.config por projeto.
    expect(getOpenDesignConfigMock).not.toHaveBeenCalled();
  });

  it('sem ultimo-usado: fallback hardcoded LIMPO (so campos do sessionConfig)', async () => {
    getSettingMock.mockReturnValue(undefined);

    await maybeAutostartDesignSession('projeto_limpo', false);

    const [, cfg] = setSessionConfigMock.mock.calls[0] as [string, OpenDesignSessionConfig];
    // Nenhum residuo da amarra revertida no config semeado.
    expect(cfg).not.toHaveProperty('driverBriefing');
    expect(cfg).not.toHaveProperty('briefing');
    expect(getOpenDesignConfigMock).not.toHaveBeenCalled();
  });
});
