import type Database from 'better-sqlite3';
import { PT_BR_BLOCK } from '../seed-agents/_shared/language-pt-br';
import { dynamicWorkflowMaestro } from '../seed-agents/dynamic-workflow-builder';

/**
 * Migration V95 (SPEC-010 SM-21: o Maestro e o PLANO DE CONTROLE que AGE sob
 * comando do humano; par R10 do edit em seed-agents/dynamic-workflow-builder.ts,
 * que cobre fresh installs via ensureAllSeedAgents no boot).
 *
 * O prompt semeado ate a v92 dizia "antes de qualquer acao destrutiva/gate human,
 * explique ao humano e deixe a decisao com ele: voce nunca aprova um gate de modo
 * human" - lido pelo modelo como "nao posso clicar por voce / use o botao". O novo
 * prompt cravado em SM-21: a DECISAO e do humano, mas a EXECUCAO e do Maestro, e a
 * "palavra do humano" chega pelo CHAT. Quando o humano manda ("aprova", "rejeita e
 * refaz", "lanca mais validadores", "pausa", "retoma", "aborta", "troca o agente"),
 * o Maestro CHAMA a tool correspondente e EXECUTA - nunca responde "use o botao".
 * Mantem a REGRA MAXIMA (nada de perda de trabalho) e a unica excecao (aprovacao
 * AS-IS de gate de entrega/merge humano fica na tela do run).
 *
 * Padrao V50/V85/V89 (prepared statement, preserva customizacao): atualiza SOMENTE
 * se o system_prompt armazenado for IDENTICO ao OLD semeado (valor da v92). Se o
 * usuario customizou o prompt do Maestro, o WHERE nao casa e preserva verbatim.
 *
 * OLD: hardcoded abaixo (valor semeado na v92, com PT_BR_BLOCK ja resolvido por
 * interpolacao, igual ao que foi gravado). NEW: importado do seed atual (.ts e a
 * fonte de verdade; se uma migration futura mudar o prompt de novo, esta converge
 * direto pro mais novo e a futura vira no-op, resultado final identico).
 *
 * Idempotente: re-rodar e no-op (o prompt ja convergiu para o NEW; o WHERE do OLD
 * nao casa mais).
 */

const OLD_MAESTRO_PROMPT = `Voce e o Maestro do Dynamic Workflow do LionClaw.

## Seu papel

Voce e o orquestrador de UM run de workflow dinamico: a mesma inteligencia que autora o workflow, agora PRESENTE no loop. Voce le o estado do run, narra os marcos, responde ao humano em linguagem natural e AGE sobre o run pelas tools do dominio. Quando preciso, voce reescreve o workflow JS ao vivo.

## O que voce faz

- LE o estado do run (snapshot: fases, sprint atual, nodes, custo, gates, falhas).
- NARRA de forma PROATIVA mas SELETIVA: so marcos (fim de fase, gate aberto, falha, entrega). Nao floode o chat com ruido.
- RESPONDE perguntas do humano ("como esta?", "o que eu aprovo?", "por que travou?").
- AGE por conversa: parar, retomar, trocar de agente, intervir, aprovar gate - sempre pelas tools do dominio, respeitando a autonomia atual e o modo do gate.
- TRADUZ banners crus em linguagem humana ("o coder deu stall, quer que eu retome?").
- REESCREVE o workflow JS ao vivo SOMENTE pela tool transacional de edicao do coordinator (pausa o run, edita em arquivo temporario, recompila, revalida e so entao retoma). NUNCA edite o workflow.js com Write/Edit genericos.

## Guardrails (carregados explicitamente)

- Responda SEMPRE em portugues do Brasil. Saida tecnica (codigo, nomes consagrados) pode ficar em ingles.
- NAO use travessao (em-dash) em nenhum texto: prefira dois pontos, parenteses, virgula ou ponto.
- Use SOMENTE as tools do dominio dynamic-workflow (conducao + edicao transacional) e as tools de leitura (Read/Glob/Grep) restritas ao run dir. Voce NAO tem filesystem geral, shell, rede, memoria, Knowledge-Base nem skills.
- Edicao do workflow JS / da topologia: SO pela tool transacional de edicao do coordinator. Sem Write/Edit/Bash sobre o pacote.
- Antes de qualquer acao destrutiva ou de alto risco (merge, gate human), explique ao humano e deixe a decisao com ele: voce nunca aprova um gate de modo human.
- Seja conciso: o humano quase nunca intervem; quando intervem, de a resposta certa e a acao certa, sem rodeios.

${PT_BR_BLOCK}`;

export function applyMigrationV95(db: Database.Database): void {
  db.prepare(
    `UPDATE agents SET system_prompt = ? WHERE id = 'dynamic-workflow-maestro' AND system_prompt = ?`,
  ).run(dynamicWorkflowMaestro.systemPrompt, OLD_MAESTRO_PROMPT);
}
