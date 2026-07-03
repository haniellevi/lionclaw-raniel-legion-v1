/**
 * Testes do workflow-git-env.ts (SM-28): git NAO-INTERATIVO em todo o dominio.
 *
 * O bug live: um agente (validador/coder) rodou git que tentou SSH num host-key
 * desconhecido e recebeu o prompt interativo
 *   "Are you sure you want to continue connecting (yes/no)?"
 * pendurando o node. A cura e fazer git/ssh FALHAREM RAPIDO (BatchMode, askpass
 * /bin/false, terminal prompt off). Estes testes provam:
 *  1. as vars certas existem com os valores certos;
 *  2. o merge nao muta o base e sempre VENCE chaves de interatividade herdadas;
 *  3. applyNonInteractiveGitEnvToProcess semeia o env (heranca p/ Bash do agente);
 *  4. runGit (host) FALHA RAPIDO (sem pendurar) num remote SSH inexistente.
 *
 * ABI-safe: so o modulo de env + git por subprocess (sem db.ts/better-sqlite3).
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NON_INTERACTIVE_GIT_ENV,
  NON_INTERACTIVE_GIT_SSH_COMMAND,
  nonInteractiveGitEnv,
  applyNonInteractiveGitEnvToProcess,
} from '../dynamic-workflows/workflow-git-env';
import { runGit } from '../dynamic-workflows/workflow-git';

describe('workflow-git-env: vars nao-interativas (SM-28)', () => {
  it('NON_INTERACTIVE_GIT_ENV tem as chaves criticas com valores nao-interativos', () => {
    expect(NON_INTERACTIVE_GIT_ENV.GIT_TERMINAL_PROMPT).toBe('0');
    expect(NON_INTERACTIVE_GIT_ENV.GIT_SSH_COMMAND).toBe(NON_INTERACTIVE_GIT_SSH_COMMAND);
    // ssh nunca pergunta: BatchMode desliga prompts; host novo aceito sem perguntar.
    expect(NON_INTERACTIVE_GIT_ENV.GIT_SSH_COMMAND).toContain('BatchMode=yes');
    expect(NON_INTERACTIVE_GIT_ENV.GIT_SSH_COMMAND).toContain('StrictHostKeyChecking=accept-new');
    expect(NON_INTERACTIVE_GIT_ENV.GIT_SSH_COMMAND).toContain('ConnectTimeout=');
    // askpass /bin/false: nenhum helper de senha (grafico ou nao) aparece.
    expect(NON_INTERACTIVE_GIT_ENV.GIT_ASKPASS).toBe('/bin/false');
    expect(NON_INTERACTIVE_GIT_ENV.SSH_ASKPASS).toBe('/bin/false');
  });

  it('o objeto exportado e congelado (imutavel)', () => {
    expect(Object.isFrozen(NON_INTERACTIVE_GIT_ENV)).toBe(true);
  });
});

describe('workflow-git-env: nonInteractiveGitEnv (merge)', () => {
  it('mescla as vars SOBRE o base sem mutar o base', () => {
    const base: NodeJS.ProcessEnv = { FOO: 'bar', GIT_TERMINAL_PROMPT: '1' };
    const merged = nonInteractiveGitEnv(base);
    // base preservado para chaves nao-git.
    expect(merged.FOO).toBe('bar');
    // SM-28 sempre VENCE (env interativo herdado nao derrota a protecao).
    expect(merged.GIT_TERMINAL_PROMPT).toBe('0');
    expect(merged.GIT_SSH_COMMAND).toBe(NON_INTERACTIVE_GIT_SSH_COMMAND);
    // base original intacto (objeto novo).
    expect(base.GIT_TERMINAL_PROMPT).toBe('1');
    expect(base.GIT_SSH_COMMAND).toBeUndefined();
  });

  it('default usa process.env como base', () => {
    const merged = nonInteractiveGitEnv();
    expect(merged.GIT_TERMINAL_PROMPT).toBe('0');
    expect(merged.GIT_SSH_COMMAND).toBe(NON_INTERACTIVE_GIT_SSH_COMMAND);
  });
});

describe('workflow-git-env: applyNonInteractiveGitEnvToProcess (heranca)', () => {
  it('semeia as vars no env passado (idempotente, so as chaves de SM-28)', () => {
    const env: NodeJS.ProcessEnv = { KEEP: 'me' };
    applyNonInteractiveGitEnvToProcess(env);
    expect(env.KEEP).toBe('me');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_SSH_COMMAND).toBe(NON_INTERACTIVE_GIT_SSH_COMMAND);
    expect(env.GIT_ASKPASS).toBe('/bin/false');
    // reaplicar nao muda nada (idempotente).
    applyNonInteractiveGitEnvToProcess(env);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
  });

  it('sobrescreve um valor interativo previamente setado no env', () => {
    const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '1', SSH_ASKPASS: '/usr/bin/x11-ssh-askpass' };
    applyNonInteractiveGitEnvToProcess(env);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.SSH_ASKPASS).toBe('/bin/false');
  });
});

describe('workflow-git-env: runGit nao pendura num remote SSH (SM-28 end-to-end)', () => {
  let root: string;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('git fetch de um host SSH inexistente FALHA RAPIDO em vez de pendurar', async () => {
    root = mkdtempSync(join(tmpdir(), 'wf-git-env-'));
    await runGit(['init', '-b', 'main'], root);
    // Remote SSH para um host que NAO existe e cuja host-key e desconhecida. Sem o
    // env nao-interativo, o ssh do git PODE pendurar num prompt de host-key/senha;
    // com BatchMode=yes + StrictHostKeyChecking=accept-new + ConnectTimeout, ele
    // retorna erro (code != 0) sem nunca pedir stdin. O teste prova "nao pendura":
    // se pendurasse, estouraria o timeout do vitest (default 5s aqui via deadline).
    await runGit(
      ['remote', 'add', 'origin', 'git@nonexistent.invalid.lionclaw:owner/repo.git'],
      root,
    );
    const started = Date.now();
    const res = await runGit(['fetch', 'origin'], root);
    const elapsed = Date.now() - started;
    // Falhou (host nao existe), mas NAO pendurou esperando stdin.
    expect(res.code).not.toBe(0);
    // Sem prompt interativo significa retorno rapido (ConnectTimeout=10 e o teto;
    // host '.invalid' costuma falhar na resolucao de DNS quase instantaneamente).
    expect(elapsed).toBeLessThan(20_000);
    // E NUNCA emitiu o texto do prompt interativo de host-key.
    const combined = `${res.stdout}\n${res.stderr}`.toLowerCase();
    expect(combined).not.toContain('are you sure you want to continue connecting');
  }, 25_000);
});
