import type { IpcContext } from './context';
import { registerChatHandlers } from './chat'; // chat:* + codeburn:*
import { registerAgentsHandlers } from './agents'; // agents + skills + mcp + mcp-discovery
import { registerSchedulerHandlers } from './scheduler'; // scheduler + activity board + tasks
import { registerSystemHandlers } from './system'; // logs + memory + tools + auth + identity + onboarding + shell + dialog
import { registerSettingsHandlers } from './settings'; // settings:* (get/update/set-api-key)
import { registerIntegrationsHandlers } from './integrations'; // vault + higgsfield + image + voice + google + channels
import { registerLocalLlmHandlers } from './local-llm'; // ollama:* (provider:* no barrel)
import { registerCodexHandlers } from './codex';
import { registerKimiHandlers } from './kimi'; // kimi:* (SPEC-011 runtime Kimi nativo)
import { registerClaudeCliHandlers } from './claude-cli'; // claude-cli:* (diagnostico/config do runtime nativo Claude)
import { registerKnowledgeHandlers } from './knowledge'; // knowledge:*
import { registerHarnessHandlers } from './harness'; // harness:*
import { registerEnrichHandlers } from './enrich'; // enrich:*
import { registerPipelineHandlers } from './pipeline'; // pipeline:* (Pipeline + Reset/Sprint History)
import { registerMgraphHandlers } from './mgraph'; // memory graph + ingest
import { registerOpenDesignHandlers } from './open-design'; // open-design:* + pricing:calculate
import { registerActivityHandlers } from './activity'; // activity:get-blocks (activity log v2)
import { registerDriveHandlers } from './drive'; // drive:* (orchestrator pipeline-control driver)
import { registerRepoGraphHandlers } from './repo-graph'; // repo-graph:* (repo mode com CodeGraph no chat)
import { registerDynamicWorkflowHandlers } from './dynamic-workflow'; // dynamic-workflow:* (SPEC-010 dynamic workflow pipe)

/**
 * registerAllIpcHandlers - chamadas EXPLICITAS NOMEADAS, uma por arquivo de dominio.
 * NAO usar array-iterado: no repo, array-de-spread so serve DADOS homogeneos
 * (seed-agents/index.ts); sequencias de EFEITO usam chamadas explicitas e legiveis
 * (agent-runtime/execute.ts switch+never, boot em index.ts). Chamadas explicitas
 * sao por LEGIBILIDADE/idioma e clareza de diff, NAO por preservar ordem.
 *
 * ORDEM GLOBAL NAO E PRESERVADA (e isso e aceito): como os arquivos AGRUPAM dominios,
 * a sequencia global de registro DIFERE da ordem do monolito. Seguro porque
 * `ipcMain.handle` e Map keyed por NOME: a ordem nao afeta runtime nem nenhum
 * snapshot, e nenhum teste gate a ordem (spec secao 6.3, RK-6).
 *
 * Cobre os 14 arquivos de dominio (todos os canais exceto provider:*). Foi
 * construido incrementalmente onda a onda (cada onda adicionava 1 import + 1
 * chamada e removia o registro do barrel no MESMO commit, atomicidade RK-12).
 *
 * provider:* (7 handlers) NAO esta aqui: roda no ipc-handlers.ts barrel via
 * registerProviderHandlers, chamado DEPOIS de registerAllIpcHandlers.
 */
export function registerAllIpcHandlers(ctx: IpcContext): void {
  registerChatHandlers(ctx); // chat:* + codeburn:*
  registerAgentsHandlers(ctx); // agents + skills + mcp + mcp-discovery
  registerSchedulerHandlers(ctx); // scheduler + activity board + tasks
  registerSystemHandlers(ctx); // logs + memory + tools + auth + identity + onboarding + shell + dialog
  registerSettingsHandlers(ctx); // settings:* (get/update/set-api-key)
  registerIntegrationsHandlers(ctx); // vault + higgsfield + image + voice + google + channels
  registerLocalLlmHandlers(ctx); // ollama:* apenas
  registerCodexHandlers(ctx);
  registerKimiHandlers(ctx); // kimi:* (SPEC-011 runtime Kimi nativo)
  registerClaudeCliHandlers(ctx); // claude-cli:* (diagnostico/config do runtime nativo Claude)
  registerKnowledgeHandlers(ctx); // knowledge:*
  registerHarnessHandlers(ctx); // harness:*
  registerEnrichHandlers(ctx); // enrich:*
  registerPipelineHandlers(ctx); // pipeline:* (Pipeline + Reset/Sprint History)
  registerMgraphHandlers(ctx); // memory graph + ingest
  registerOpenDesignHandlers(ctx); // open-design:* + pricing:calculate
  registerActivityHandlers(ctx); // activity:get-blocks (activity log v2)
  registerDriveHandlers(ctx); // drive:* (orchestrator pipeline-control driver)
  registerRepoGraphHandlers(ctx); // repo-graph:* (repo mode com CodeGraph no chat)
  registerDynamicWorkflowHandlers(ctx); // dynamic-workflow:* (SPEC-010 dynamic workflow pipe)
}
