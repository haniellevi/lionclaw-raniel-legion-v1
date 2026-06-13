# Open Design Vendor — Smoke Manual

> Fonte: SPEC `docs/spec-opendesign-vendor.md` sections 9 (L1191-1221), 5.14
> (L1107-1133) e 10 (L1242-1249). Sprints 1-5 ja entregaram a parte
> automatizavel (suite Vitest + script `scripts/sprint5-gates.sh`). Este
> arquivo lista o que SOBRA como smoke manual obrigatorio (porque envolve UI
> Electron real, OAuth do OD, BrowserView, gravacao em `<userData>` real,
> daemon HTTP de verdade no socket, etc).
>
> O smoke manual eh **opcional** apos `bash scripts/sprint5-gates.sh` passar,
> mas **obrigatorio** para fechar a feature em revisao humana.

---

## 1. Pre-requisitos

- Branch atual com Sprints 1-5 entregues.
- `npm install` ja executado.
- `vendor/open-design/` flatten conferido (`ls vendor/open-design/.git`
  retorna "No such file or directory"; `vendor/open-design/.vendor-meta.json`
  presente).
- `bash scripts/sprint5-gates.sh` passa todos os 6 gates.
- Nenhum `OPEN_DESIGN_ROOT` exportado no shell.

Limpe estado anterior (opcional, mas reproduz "primeira execucao"):

```bash
rm -rf "$HOME/.config/lionclaw/open-design/runtime/.install/lionclaw-install-ok"
# Caminho real depende do app.getPath('userData') do Electron. Em Linux comum:
# ~/.config/<appName>/open-design/runtime/.install/lionclaw-install-ok
# No macOS: ~/Library/Application Support/<appName>/open-design/runtime/.install/lionclaw-install-ok
```

---

## 2. Golden path (SPEC L1196-1207)

### Passo 1 — App sobe sem OPEN_DESIGN_ROOT

**Comando:**

```bash
npm run dev
```

**Esperado:**

- App Electron abre.
- Sidebar mostra "Preparando motor de design" (componente
  `BootInstallIndicator`).
- Logs do main mostram cascata `pnpm`/`corepack`/`npx` decidida.

**Como verificar:**

- UI: sidebar exibe spinner + texto pt-BR "Preparando motor de design".
- Logs: procure por `pnpm-runner` no log do pino com `kind: 'pnpm'`
  (ou `corepack`/`npx`) e `boot-installer` com `kind: 'start'`.

### Passo 2 — Sentinela aparece

**Acao:** aguardar a sidebar parar.

**Esperado:**

- Logs do main mostram `boot-installer` com `kind: 'exit', code: 0`.
- Arquivo `<userData>/open-design/runtime/.install/lionclaw-install-ok`
  existe.

**Como verificar:**

```bash
# Linux:
ls -la ~/.config/lionclaw*/open-design/runtime/.install/lionclaw-install-ok
# macOS:
ls -la ~/Library/Application\ Support/lionclaw*/open-design/runtime/.install/lionclaw-install-ok
```

Sidebar deve sumir (fade 2s) ou ficar `ready` (invisivel).

### Passo 3 — Criar projeto development-v2

**Acao:** UI -> Pipeline -> "Novo projeto" -> selecionar tipo
`development-v2`. Avancar fases 1 (Discovery), 2 (User Stories) e 3 (PRD
Validator).

**Esperado:** projeto persiste em `harness_projects` com
`pipelineType='development-v2'` e `currentPhase` >= 4.

**Como verificar:** DevTools do renderer -> Console:

```js
await window.lionclaw.pipeline.list();
```

Confirmar `pipelineType === 'development-v2'` e `currentPhase === 4`.

### Passo 4 — Fase 4 abre SessionConfigView sem CTA de install

**Acao:** entrar na fase 4 (Open Design Studio).

**Esperado:**

- UI exibe `<SessionConfigView>` (form: agente, modelo, reasoning, design
  system).
- Nenhum CTA de "Instalar dependencias", "Verificacao do ambiente",
  "Node.js nao encontrado" aparece em lugar nenhum.

**Como verificar:** inspecionar DOM via DevTools. Buscar por
`data-testid="install-deps-cta"` (deve estar ausente).

### Passo 5 — Iniciar sessao + bootstrap + StudioView

**Acao:**

1. Preencher session config (agente Claude, modelo opus, reasoning high,
   design system `lc-default`). Deixar `mcpServerIds=[]`,
   `memoryEnabled=false`.
2. Clicar "Iniciar sessao de design".

**Esperado:**

- UI mostra `<BootstrappingView>` com etapas: "iniciando sidecar", "criando
  projeto OD", "criando conversa", "enviando briefing inicial".
- UI cai em `<StudioView>` com BrowserView na rota
  `<webUrl>/projects/<openDesignProjectId>?host=lionclaw&locale=pt-BR`.
- **NAO** passa pela tela de Create do OD.
- **NAO** mostra escolha de fidelity.

**Como verificar:** DevTools renderer -> Console:

```js
const project = (await window.lionclaw.pipeline.list())[0];
project.config.openDesign;
// Deve conter openDesignProjectId, conversationId, initialPromptHash,
// initialPromptSentAt, sessionConfigHash.
```

### Passo 6 — Onboarding global do OD (primeiro acesso)

**Acao:** completar OAuth/agente do OD via BrowserView **uma vez**.
Fechar/reabrir o app. Criar outro projeto `development-v2`. Avancar para
fase 4.

**Esperado:**

- Onboarding do OD **nao** aparece de novo (persistido em
  `<userData>/open-design/runtime/.od/`).
- StudioView abre direto.

**Como verificar:**

```bash
ls -la <userData>/open-design/runtime/.od/
# Deve conter database + auth/oauth artifacts do OD.
```

### Passo 7 — Botoes Finalize/CLI invisiveis (modo embedded)

**Acao:** trabalhar no chat do OD (enviar mensagens, gerar artifact).

**Esperado:**

- Botoes `Finalize design package` e `Continue in CLI` **nao aparecem** no
  toolbar do OD.
- Chat, Preview/Source, Files, Settings da sessao **continuam** funcionando.

**Como verificar:** inspecionar DOM do BrowserView via DevTools dedicado
(Ctrl+Shift+I). Procurar `data-testid="finalize-package"` e
`data-testid="continue-in-cli"` — devem estar ausentes.

### Passo 8 — Travar Design e Continuar

**Acao:** apos artifact pronto, clicar em "Travar Design e Continuar" no
header do `<StudioView>`.

**Esperado:**

- `PipelineEngine` executa fase 5 (Design Lock) internamente.
- 5 outputs oficiais aparecem em
  `<projectPath>/.lionclaw/pipelines/development-v2/<runId>/open-design/snapshots/latest/`:
  - `artifact/index.html`
  - `design-contract.json`
  - `design-brief.md`
  - `manifest.json`
  - `design-lock-report.md`
- `config.openDesign.locked === true`.
- Pipeline avanca para fase 6 (PRD Completo).

**Como verificar:**

```bash
ls -la <projectPath>/.lionclaw/pipelines/development-v2/<runId>/open-design/snapshots/latest/
# 5 outputs presentes.
```

DevTools renderer -> Console:

```js
const project = (await window.lionclaw.pipeline.list())[0];
project.config.openDesign.locked; // true
project.currentPhase; // 6
project.config.openDesign.snapshotDir;
project.config.openDesign.manifestPath;
project.config.openDesign.contractPath;
project.config.openDesign.briefPath;
project.config.openDesign.lockReportPath;
project.config.openDesign.artifactHtmlPath;
// Todos populados.
```

### Passo 9 — Fase 6 user message com 6 paths + 2 ids

**Acao:** avancar fase 6 (PRD Completo, `pipe2-prd-completo`).

**Esperado:** o user message enviado para o agente contem **literalmente**:

```
**Inputs explicitos do design lock:**
- User stories:        <path>/stories-requisitos<docsId>.md
- Design Contract:     <runDir>/open-design/snapshots/latest/design-contract.json
- Design Brief:        <runDir>/open-design/snapshots/latest/design-brief.md
- Lock Report:         <runDir>/open-design/snapshots/latest/design-lock-report.md
- Artifact HTML:       <runDir>/open-design/snapshots/latest/artifact/index.html
- Manifest:            <runDir>/open-design/snapshots/latest/manifest.json
- OpenDesign Project:  <openDesignProjectId>
- Conversation:        <conversationId>
```

**Como verificar:** logs do main (`pipeline-engine`) ou tabela
`pipeline_messages` (role='user' da fase 6).

---

## 3. Idempotencia (SPEC L1208-1212)

### Cenario 1 — Voltar para fase 4 apos lock

**Acao:** apos completar passo 9, resetar manualmente para fase 4 (botao
"Reset" da fase 4 — bloqueado se locked=true segundo regra
`DEVELOPMENT_V2_RESETABLE_PHASES_AFTER_LOCK`). Em vez disso, simular
"reabrir o app no meio do fluxo": fechar o app, abrir de novo, navegar para
o projeto, ir para fase 5 ou 6, voltar para fase 4 via UI.

**Esperado:**

- `<StudioView>` carrega direto. **Nao** recria `openDesignProjectId`,
  **nao** reenvia prompt.
- `createProject`/`createConversation`/`sendMessage` chamados 0× neste
  passo.

**Como verificar:** logs do main mostram `bootstrap.ensureSession` -> no-op
(idempotent re-entry).

### Cenario 2 — Trocar agente em SessionConfigView

**Acao:** clicar em "Reset session" / "Editar" no `<SessionConfigView>`.
Mudar `agentId` ou `model`. Salvar. Clicar "Iniciar sessao" novamente.

**Esperado:**

- `setSessionConfig` invalida `conversationId` e `initialPromptHash`.
- `ensureSession` cria conversa **nova** (preserva `openDesignProjectId`).
- Envia prompt **novo**.

**Como verificar:** DevTools renderer -> Console (antes e depois):

```js
const before = (await window.lionclaw.pipeline.list())[0];
before.config.openDesign.conversationId; // 'conv_X'

// ... trocar agente + iniciar ...

const after = (await window.lionclaw.pipeline.list())[0];
after.config.openDesign.openDesignProjectId === before.config.openDesign.openDesignProjectId; // true
after.config.openDesign.conversationId !== before.config.openDesign.conversationId; // true
after.config.openDesign.initialPromptHash !== before.config.openDesign.initialPromptHash; // true
```

---

## 4. Negative tests (SPEC L1213-1220)

### N1. R-NO-ENV — OPEN_DESIGN_ROOT ignorado

**Acao:**

```bash
export OPEN_DESIGN_ROOT=/tmp/inexistente
npm run dev
```

**Esperado:**

- Sidecar OD spawn com `cwd = <repoRoot>/vendor/open-design`, **nao**
  `/tmp/inexistente`.
- Logs do main mostram `manager.start` com `cwd` apontando para
  `vendor/open-design`.

**Como verificar:** logs do main em `manager.start`. Tambem coberto pelo
teste automatizado
`open-design-manager-start.test.ts > R-NO-ENV: ignores process.env.OPEN_DESIGN_ROOT`.

### N2. R-NO-ENV — OD_DATA_DIR shell ignorado

**Acao:**

```bash
export OD_DATA_DIR=/tmp/y
npm run dev
```

**Esperado:**

- Daemon usa `<userData>/open-design/runtime/.od`, **nao** `/tmp/y`.
- Database SQLite do OD criado em `<userData>/open-design/runtime/.od/`.

**Como verificar:**

```bash
lsof -p <pidDaemonOD> | grep '.od/'
# Deve apontar para <userData>/open-design/runtime/.od/, nao /tmp/y.
```

Tambem coberto pelo teste automatizado
`open-design-manager-start.test.ts > filters OD_/OPEN_DESIGN_/NEXT_ envs`.

### N3. Boot install failure + retry

**Acao:**

```bash
# Com o app fechado, corromper o lockfile:
mv vendor/open-design/pnpm-lock.yaml vendor/open-design/pnpm-lock.yaml.bak
echo "INVALID YAML CONTENT" > vendor/open-design/pnpm-lock.yaml
# Limpar a sentinela para forcar reinstall:
rm "<userData>/open-design/runtime/.install/lionclaw-install-ok"
rm -rf vendor/open-design/node_modules

npm run dev
```

**Esperado:**

- Sidebar mostra status `failed` (icone vermelho + tooltip + botao retry).
- Logs do main mostram `boot-installer` com `kind: 'exit', code: <nao-zero>`
  e `kind: 'failed'`.

**Acao 2:** restaurar o lockfile e clicar "Retry" na sidebar.

```bash
# (Com o app aberto)
mv vendor/open-design/pnpm-lock.yaml.bak vendor/open-design/pnpm-lock.yaml
# Clicar retry na sidebar
```

**Esperado:** instalacao recupera, sentinela escrita, status `ready`.

### N4. Sentinela ausente apos node_modules pleno

**Acao:**

```bash
# Garantir node_modules presente:
(cd vendor/open-design && npx -y pnpm@10.33.2 install --frozen-lockfile)
# Apagar so a sentinela:
rm "<userData>/open-design/runtime/.install/lionclaw-install-ok"

npm run dev
```

**Esperado:** `ensureVendorReady()` **nao** confia em `node_modules`
sozinho. Dispara reinstall + escreve sentinela. Status final `ready`.

**Como verificar:** logs do main mostram `boot-installer kind: 'start'`
seguido de `kind: 'exit', code: 0`. Sentinela aparece de novo.

Tambem coberto pelo teste automatizado
`open-design-boot-installer.test.ts > partial install (no sentinel) triggers reinstall`.

### N5. Lock UI bypass via DevTools

**Acao:** abrir DevTools do renderer (Ctrl+Shift+I) -> Console:

```js
window.lionclaw.openDesign.lock;
// Esperado: undefined
window.lionclaw.openDesign.lock?.('p_abc');
// Esperado: TypeError (lock is not a function)
```

**Esperado:**

- `window.lionclaw.openDesign.lock` eh `undefined`.
- Tentativa de invocar diretamente o canal IPC retorna erro fixo
  "Use pipeline:approve na fase 4; open-design:lock e interno do
  PipelineEngine":

```js
await window.lionclaw.electron?.invoke?.('open-design:lock', 'p_abc');
// (Se o invoke estiver exposto). Espera-se { error: '...' } ou TypeError.
```

Coberto pelo teste automatizado
`open-design-lock-pipeline.test.ts > public preload removal`.

### N6. Adapter HTTP timeout (daemon offline)

**Acao:** simular daemon offline. Forma facil: matar o processo do daemon
OD via `kill <pidDaemonOD>` enquanto o app esta rodando. Tentar criar uma
sessao nova (clicar "Iniciar sessao" na fase 4).

**Esperado:**

- `ensureSession` retorna `{ error: '...' }` com mensagem tecnica (timeout
  ou ECONNREFUSED). UI mostra erro tecnico.
- **NAO** simula clique em UI nativa do OD.

**Como verificar:** DevTools renderer -> Network ou Console. Deve aparecer
`{ error: 'fetch failed' }` ou similar.

Tambem coberto pelo teste automatizado
`open-design-adapter-http.test.ts > timeout (SPEC L806)`.

---

## 5. Runtime local DoD (SPEC L1127-1133)

| Item | Validacao |
|---|---|
| `npm run dev`/harness local abre sem `OPEN_DESIGN_ROOT` | Passo 1 do golden path. |
| Primeira execucao prepara motor em background | Passo 1-2 do golden path. |
| Fase 4 abre OD embedded em pt-BR sem Finalize/CLI | Passo 5-7 do golden path. |
| Bootstrap envia prompt inicial e gera artifact | Passo 5 do golden path + Passo 8. |
| "Travar Design e Continuar" roda pelo PipelineEngine, avanca para fase 6, paths existem | Passo 8-9 do golden path. |

---

## 6. O que sobra obrigatoriamente como smoke manual (decisao)

Os itens abaixo NAO podem ser cobertos sem subir Electron real, BrowserView,
sidecar HTTP e OAuth ao vivo. O smoke manual eh insubstituivel para eles:

1. **OAuth do OD via BrowserView** (`partition='persist:open-design'`).
   Browser controlado por Electron, OAuth real do provider — Vitest nao
   tem chrome embarcado. (SPEC L1165.)
2. **OD upstream onboarding global persiste entre runs.** Exige fechar e
   reabrir o app real, checar diretorio `<userData>/open-design/runtime/.od/`
   no disco. (SPEC L1203, L1152.)
3. **DOM real do OD no BrowserView** sem `Finalize design package` /
   `Continue in CLI`. Patch do vendor eh estatico (validado por grep no
   teste `open-design-embed-mode-vendor.test.ts`), mas o render final
   depende de Vite + React + bundler do `apps/web` do OD. (SPEC L1093.)
4. **Daemon 403 server-side** para `*/finalize/*` quando
   `OD_EMBED_HOST=lionclaw`. Coberto por grep do source-of-truth no teste
   automatizado, **mas** o smoke end-to-end (HTTP request real para o
   Express patchado) sobra como manual. (SPEC L1094.)
5. **Sentinela `<userData>/.../lionclaw-install-ok` no FS real.** Os testes
   mockam `fs.existsSync`. O smoke confirma que `boot-installer.ts` escreve
   no caminho real do Electron. (SPEC L1197.)
6. **Cascata `pnpm > corepack > npx` no shell real.** Testes mockam
   `execFile`. O smoke confirma a primeira execucao em uma maquina real
   (eventualmente sem `pnpm` global). (SPEC L1149.)
7. **PipelineEngine -> fase 5 lock -> fase 6 transition** com escrita real
   de 5 artefatos em disco. Logica testada em `open-design-lock-pipeline.test.ts`
   e `pipeline-engine-development-v2-paths.test.ts`, mas a transicao
   completa fim-a-fim com IPC + UI atualizada eh smoke manual.

---

## 7. Checklist de revisao humana

Antes de marcar a entrega como done, confirmar:

- [ ] Golden path passos 1-9 executados sem erro em maquina limpa.
- [ ] Idempotencia cenarios 1 e 2 confirmados.
- [ ] Negative tests N1-N6 confirmados.
- [ ] Sidebar mostra `BootInstallIndicator` apenas durante install (some
      depois).
- [ ] DevTools confirma `window.lionclaw.openDesign.lock === undefined`.
- [ ] Diretorio `<projectPath>/.lionclaw/pipelines/development-v2/<runId>/open-design/snapshots/latest/`
      contem os 5 outputs apos lock.
- [ ] `bash scripts/sprint5-gates.sh` retorna `PASS TODOS os 6 gates`.
- [ ] Vitest da suite open-design: 350+ tests passing.

---

## 8. Logs uteis para debug

```bash
# Onde olhar os logs do Pino (Electron main):
tail -f ~/.config/lionclaw*/logs/main.log

# Filtros uteis:
tail -f ~/.config/lionclaw*/logs/main.log | grep -E "boot-installer|manager|bootstrap|adapter|lock"
```

Em macOS o caminho de logs eh
`~/Library/Application Support/lionclaw*/logs/main.log`.
