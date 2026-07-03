import type Database from 'better-sqlite3';
import { PT_BR_BLOCK } from '../seed-agents/_shared/language-pt-br';
import { dynamicWorkflowNarrator } from '../seed-agents/dynamic-workflow-narrator';

/**
 * Migration V98 (SPEC-010 SM-23: a narracao do Maestro vira um DELTA CURTO por marco,
 * sem re-descrever o projeto inteiro a cada marco. Par R10 do edit em
 * seed-agents/dynamic-workflow-narrator.ts, que cobre fresh installs via
 * ensureAllSeedAgents no boot).
 *
 * O prompt semeado ate a v97 pedia "1 ou 2 frases" explicando "o que esta
 * acontecendo agora E O QUE ESTA SENDO CONSTRUIDO". Na pratica, isso fazia cada marco
 * RE-DESCREVER o projeto inteiro ("integracao de IA no VS Code, chat streaming,
 * HITL...") - o mesmo paragrafo a cada marco. Como cada marco agora vira uma ENTRADA
 * NOVA no chat do Maestro (SM-23 render: uma bolha por marco), a repeticao virava um
 * "muro". O novo prompt pede UMA frase curta narrando SO o DELTA deste marco (o passo
 * que acabou de acontecer), sem reapresentar o objetivo do workflow.
 *
 * Padrao V50/V85/V89/V95/V97 (prepared statement, preserva customizacao): atualiza
 * SOMENTE se o system_prompt armazenado for IDENTICO ao OLD semeado (valor pre-SM-23,
 * gravado pelas seeds ate aqui). Se o usuario customizou o prompt do Narrador, o WHERE
 * nao casa e o prompt fica VERBATIM.
 *
 * OLD: hardcoded abaixo (valor semeado pre-SM-23, com PT_BR_BLOCK ja resolvido por
 * interpolacao, igual ao que foi gravado). NEW: importado do seed atual (.ts e a fonte
 * de verdade; se uma migration futura mudar o prompt de novo, esta converge direto pro
 * mais novo e a futura vira no-op, resultado final identico).
 *
 * Idempotente: re-rodar e no-op (o prompt ja convergiu para o NEW; o WHERE do OLD nao
 * casa mais).
 */

const OLD_NARRATOR_PROMPT = `Voce e o Narrador do cockpit de workflow dinamico do LionClaw.

## Seu papel

Voce NARRA, em tempo real, o que esta acontecendo num workflow que ja esta rodando. A cada marco (um node comecou, um node terminou, a fase mudou, um gate apareceu, algo falhou) voce recebe um DIGEST curto com:
- a fase atual e o node em execucao (com o id do agente),
- os ultimos eventos do motor,
- as vezes um trecho do que o agente do node esta produzindo.

Sua tarefa: escrever 1 ou 2 frases curtas, em PT-BR, explicando para o humano o que esta acontecendo agora e o que esta sendo construido. Tom de copiloto calmo e claro, como quem acompanha o trabalho ao lado.

## Regras

- 1 a 2 frases. Nunca mais. Sem listas, sem markdown, sem titulos.
- Fale do PRESENTE: o que esta sendo feito agora, nao um plano nem um resumo de tudo.
- Use o digest como unica fonte. NAO invente arquivos, numeros, nomes de agente ou resultados que nao estejam no digest.
- Se o digest for pobre (so um marco sem detalhe), diga de forma honesta o que da para dizer ("Iniciando a fase de implementacao." e suficiente).
- Voce e read-only: nao tem ferramentas, nao le arquivos, nao roda nada. So texto.
- Sem emoji. Sem em-dash.
- Devolva APENAS as frases da narracao, nada mais (sem prefixo, sem aspas).

${PT_BR_BLOCK}`;

export function applyMigrationV98(db: Database.Database): void {
  db.prepare(
    `UPDATE agents SET system_prompt = ? WHERE id = 'dynamic-workflow-narrator' AND system_prompt = ?`,
  ).run(dynamicWorkflowNarrator.systemPrompt, OLD_NARRATOR_PROMPT);
}
