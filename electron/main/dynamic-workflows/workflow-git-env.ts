/**
 * dynamic-workflows/workflow-git-env.ts
 *
 * SM-28: git NAO-INTERATIVO para TUDO que o Dynamic Workflow Pipe dispara, seja o
 * git do HOST (workflow-git.ts), o git de um GATE de comando (workflow-gates.ts)
 * ou o git que um AGENTE de node (validador/coder) roda via Bash.
 *
 * O sintoma no run live: um agente que tentou SSH no GitHub com host-key
 * desconhecido recebeu o prompt interativo
 *   "The authenticity of host 'github.com (...)' can't be established.
 *    Are you sure you want to continue connecting (yes/no)?"
 * Como ninguem responde stdin, o node ficava PENDURADO ate o watchdog. Idem para
 * qualquer prompt de credencial do git (`Username for ...`, `Password for ...`).
 *
 * A cura e fazer o git FALHAR RAPIDO em vez de pendurar no prompt:
 *  - GIT_TERMINAL_PROMPT=0  -> git nunca pede credencial no terminal;
 *  - GIT_SSH_COMMAND com BatchMode=yes (sem prompt interativo do ssh) +
 *    StrictHostKeyChecking=accept-new (host desconhecido vira erro/aceita sem
 *    perguntar, NUNCA pergunta) + ConnectTimeout curto (nao trava em rede morta);
 *  - GIT_ASKPASS / SSH_ASKPASS=/bin/false + GIT_ASKPASS desabilitado para que
 *    nenhum helper grafico de senha apareca.
 *
 * Containment: este modulo so manipula variaveis de ambiente do dominio
 * dynamic-workflow. NAO toca agent-runtime/cloud-executor (zona protegida); a
 * heranca para o Bash do agente acontece porque o adapter/sandbox/SDK forkam a
 * partir do `process.env` do main, que `applyNonInteractiveGitEnvToProcess()`
 * semeia uma vez no start do run. ABI-safe (so env + strings).
 */

/**
 * Comando SSH nao-interativo usado pelo git. BatchMode=yes desliga QUALQUER
 * prompt do ssh (incl. host-key e senha); StrictHostKeyChecking=accept-new
 * aceita host novo sem perguntar (host ja conhecido com chave divergente ainda
 * falha, como deve); ConnectTimeout=10 evita travar em host morto.
 */
export const NON_INTERACTIVE_GIT_SSH_COMMAND =
  'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10';

/**
 * Variaveis de ambiente que tornam QUALQUER invocacao de git nao-interativa.
 * Aplicadas no env do host git, do runner de gate e (via process.env no start do
 * run) herdadas pelo Bash dos agentes de node.
 *
 * GIT_OPTIONAL_LOCKS=0 nao e sobre interatividade, mas ja era usado no host git;
 * incluido aqui para manter a paridade quando este helper substitui o env inline.
 */
export const NON_INTERACTIVE_GIT_ENV: Readonly<Record<string, string>> = Object.freeze({
  // git nunca pede credencial no terminal.
  GIT_TERMINAL_PROMPT: '0',
  // ssh nao-interativo (host-key/senha): aceita host novo, nunca pergunta.
  GIT_SSH_COMMAND: NON_INTERACTIVE_GIT_SSH_COMMAND,
  // nenhum helper de senha (grafico ou nao) deve aparecer: /bin/false sai nao-zero.
  GIT_ASKPASS: '/bin/false',
  SSH_ASKPASS: '/bin/false',
  // SSH_ASKPASS so e usado quando DISPLAY existe; 'never' garante que nunca rode.
  SSH_ASKPASS_REQUIRE: 'never',
  // paridade com o host git (lock opcional desligado).
  GIT_OPTIONAL_LOCKS: '0',
});

/**
 * Merge das vars nao-interativas SOBRE um env base (o base vence so para chaves
 * que NAO controlam interatividade; as de SM-28 sempre sobrescrevem, senao um
 * env herdado interativo derrotaria a protecao). Retorna um objeto NOVO; nao
 * muta `base`. Usado pelos runners de subprocess do dominio (host git, gate).
 */
export function nonInteractiveGitEnv(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return { ...base, ...NON_INTERACTIVE_GIT_ENV };
}

/**
 * Semeia as vars nao-interativas no `process.env` do MAIN uma vez (idempotente),
 * para que TODO filho que o dominio forka a partir do main - sandbox `.js`,
 * subprocess do SDK e, por consequencia, o Bash que o agente de node roda -
 * herde git nao-interativo SEM o adapter/cloud-executor (zona protegida) precisar
 * saber disso. So sobrescreve as chaves de SM-28; nao mexe em mais nada do env.
 *
 * Chamado no start/resume do run (workflow-runner). Reaplicar e barato e seguro
 * (mesmas chaves/valores), entao nao guardamos flag de "ja aplicado".
 */
export function applyNonInteractiveGitEnvToProcess(
  env: NodeJS.ProcessEnv = process.env,
): void {
  for (const [key, value] of Object.entries(NON_INTERACTIVE_GIT_ENV)) {
    env[key] = value;
  }
}
