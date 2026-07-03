<div align="center">
  <img src="LionLogoGit.png" alt="LionClaw logo" />
</div>

# LionClaw

Assistente pessoal de IA em app desktop Electron. Single-user, single-machine, com acesso ao terminal, filesystem, internet, MCPs locais e agentes especializados.

Versao atual do pacote: `v3.5.0` (`package.json`).

---

## Indice

1. [Visao Geral](#visao-geral)
2. [Novidades desta versao](#novidades-desta-versao)
3. [Pre-requisitos](#pre-requisitos)
4. [Instalacao do zero](#instalacao-do-zero)
5. [Atualizar da versao anterior](#atualizar-da-versao-anterior)
6. [Configuracao de Chaves](#configuracao-de-chaves)
7. [OpenRouter e Providers Externos](#openrouter-e-providers-externos)
8. [Codex CLI](#codex-cli)
9. [Pipelines](#pipelines)
10. [Open Design Studio](#open-design-studio)
11. [Funcionalidades](#funcionalidades)
12. [Permissoes](#permissoes)
13. [Arquitetura](#arquitetura)
14. [Boot Sequence](#boot-sequence)
15. [MCP Servers](#mcp-servers)
16. [Comandos](#comandos)
17. [Estrutura do Projeto](#estrutura-do-projeto)
18. [Empacotamento e Release](#empacotamento-e-release)
19. [Troubleshooting](#troubleshooting)
20. [Licenca](#licenca)
21. [v3.5.0](#v350)

---

## Visao Geral

LionClaw roda localmente como aplicativo desktop. Ele nao e um chatbot web: o main process do Electron orquestra agentes, banco SQLite, scheduler, MCPs, Knowledge Base, Telegram, Vault, CodeBurn e pipelines de implementacao. O renderer React so conversa com o main process via Electron IPC tipado.

Em producao nao existe servidor web separado nem API HTTP exposta. Dados ficam na maquina do usuario: `~/.lionclaw/`, SQLite local, keychain do sistema operacional para segredos e sqlite-vec para busca vetorial.

O orquestrador (o SDK que conduz o chat principal) usa **Quad-SDK**: 1 motor preservado de antes (Claude Agent SDK) + 3 novos. O usuario escolhe qual SDK conduz a conversa logo no primeiro setup:

| SDK | Status | Backend | Provedores |
|-----|--------|---------|------------|
| **Claude Agent SDK** | Preservado | `@anthropic-ai/claude-agent-sdk` | Anthropic direto |
| **Claude-compat SDK** | Novo | Mesmo engine do Claude SDK, em uma copia/funcao separada (`claude-compat-sdk/index.ts`) com env override do endpoint por chamada | Z.ai (GLM), MiniMax Token Plan |
| **Codex SDK** | Novo | Bridge para OpenAI Codex CLI via OAuth | OpenAI Codex |
| **Lion-SDK** | Novo | Adapters proprios (`lion-sdk/`) | Ollama, LM Studio, OpenAI-compat (Kimi global/China, Qwen, DeepSeek, MiniMax PAYG, Custom), Vertex AI via `@google/genai` |

> [!NOTE]
> "Claude-compat" nao e um SDK separado: e o mesmo executor do Claude oficial, numa funcao copiada de proposito, que so troca o endpoint via variavel de ambiente por chamada (`claude-compat-sdk/index.ts:1-25`).

Agentes individuais (sub-agentes, pipelines, harness) tambem podem usar runtimes proprios independentes do orquestrador:

- runtime `external` para OpenRouter, OpenAI direto e providers OpenAI-compatible;
- runtime `codex` via OpenAI Codex CLI autenticado por OAuth;
- runtime `local` para Ollama, LM Studio e endpoints locais compativeis.

Dois caminhos fazem o orquestrador propagar para os agentes:

- **Heranca implicita**: um sub-agente `cloud` com `model` igual a `default` herda o modelo do orquestrador em tempo de execucao (`orchestrator.ts:174`);
- **Sincronizacao em massa**: o botao "Sincronizar com orquestrador" em Sub-Agentes reescreve runtime, modelo e configs de todos os agentes (ou de um subconjunto filtrado) para alinhar com o SDK escolhido (`agent-sync.ts:331`). Ver [Funcionalidades > Sub-Agentes](#sub-agentes).

Trocar o SDK orquestrador depois do onboarding e feito em **Settings > Orquestrador**. Selecionar um modelo incompativel com o runtime escolhido retorna erro de validacao (`InvalidOrchestratorSelectionError`, `orchestrator-selection.ts`).

---

## Novidades desta versao

### Onboarding com escolha de SDK (Quad-SDK)

A primeira execucao agora abre um wizard de **escolha de SDK orquestrador** entre senha e credencial. O usuario decide qual runtime vai conduzir a conversa inicial e os agentes default:

| Opcao | Como autentica | Provedores |
|-------|----------------|------------|
| **Claude Agent SDK** | Anthropic API key (`sk-ant-...`) | Anthropic direto (recomendado) |
| **Codex SDK (OpenAI)** | OAuth via CLI (`codex login`) | OpenAI Codex, sem API key |
| **Claude-compat SDK** | API key do provider | Z.ai (GLM) ou MiniMax Token Plan |
| **Lion-SDK** | Varia por provider | Ollama local, LM Studio, OpenAI-compat (Kimi/Qwen/DeepSeek), Vertex AI |

O wizard valida CLI/conexao antes de prosseguir, persiste o flag `orchestratorSetupCompleted` e tem gate de recuperacao: se o usuario fechar o app entre senha e escolha de SDK, no proximo login retorna direto a tela de escolha sem perder a senha cadastrada. Detalhes em `SPEC-ONBOARDING-SDK-CHOICE.md`.

> [!NOTE]
> Instalacoes existentes com Anthropic ja configurada nao sao redirecionadas ao wizard, passam direto ao chat. So fresh installs e wizards interrompidos veem a tela.

Ao concluir o onboarding, o app dispara um sync best-effort one-shot que alinha os seed agents default ao SDK escolhido (`ipc-handlers.ts:1526-1562`). Esse mesmo sync pode ser reexecutado a qualquer momento pelo botao "Sincronizar com orquestrador" (ver [Sub-Agentes](#sub-agentes)).

### Voz e chat ao vivo

O chat agora tem **conversa por voz ao vivo**: orquestracao client-side com deteccao de fala (VAD), barge-in (voce interrompe o agente falando), transcricao em streaming e TTS em streaming. Nao e uma API duplex de servidor - e composto no renderer (`src/hooks/useVoiceConversation.ts`, `VoiceConversationPanel.tsx`).

- **STT** (fala -> texto): OpenAI (`whisper-1` / `gpt-4o-transcribe`, exige `OPENAI_API_KEY`) ou Whisper local (ver [Transcricao local](#5-transcricao-local-com-whisper-opcional)).
- **TTS** (texto -> fala): **ElevenLabs** (provider default do chat ao vivo, `ELEVENLABS_API_KEY`) ou **Cartesia** (TTS de baixa latencia, `CARTESIA_API_KEY`, `cartesia-engine.ts`). O provider, a voz e a velocidade sao escolhidos em Settings.

### Dreaming (manutencao automatica de memoria)

O **Dreaming** mantem a memoria do agente sem intervencao manual, em duas camadas:

- **Gate de Dreaming** (obrigatorio, com fail-safe): roda automaticamente nos pontos certos para revisar e consolidar memoria (`dreaming-gate.ts`). E fail-safe: se o passo de IA falhar, o fluxo principal nao quebra.
- **Turn-Based Dreaming** (opt-in): a cada N turnos do chat, dispara um ciclo de manutencao. Configurado em **Settings > Dreaming**: toggle (default OFF) e intervalo de turnos (10 a 500, default 20) (`dreaming-turn-engine.ts`, migration V74 `dreaming_state`). O Dreaming so faz operacoes REMOVE/UPDATE na memoria - nunca cria conteudo do nada.

> [!NOTE]
> O Turn-Based Dreaming herda a selecao de compactacao - roda na assinatura/credencial do orquestrador ativo (a mesma que o chat usa). A Anthropic API key (Sonnet 4.6) entra so como fallback. Nao existe mais campo de modelo dedicado por turno, e o setting `dreaming_turn_based_model` esta deprecado.

### Sincronizacao do orquestrador para os sub-agentes

Novo botao "Sincronizar com orquestrador" em Sub-Agentes: reescreve runtime, modelo e configs de todos os agentes (ou de um subconjunto filtrado) para o que o orquestrador usa, preservando tools, MCP servers e skills de cada agente (`agent-sync.ts:331`). Tem preview (dryRun) antes de aplicar. Ver [Sub-Agentes](#sub-agentes).

### Memory Graph

**Memory Graph** (mgraph): um vault de notas e relacionamentos, com pagina **Graph** dedicada e ingestao de documentos. Desligado por padrao; o toggle exige reinicio do app. Ver [Memory Graph](#memory-graph).

### Pipeline unificado

A tela **Pipeline** concentra cinco tipos de fluxo:

| Tipo | Uso |
|------|-----|
| `development` | Criar produto do zero: discovery, PRD, SPEC, planejamento e implementacao |
| `development-v2` | Pipeline 2.0 com **Open Design Studio** integrado (17 fases, design lock) |
| `feature` | Adicionar uma feature a um projeto existente |
| `security` | Auditoria multi-agente de seguranca e qualidade, gerando SPEC de correcao |
| `architecture-review` | Mapeamento arquitetural, triagem de alvo, diagnostico, decisoes e SPEC |

### Development V2 + Open Design Studio

Novo pipeline `development-v2` com 17 fases que adiciona um **Open Design Studio** conversacional entre o PRD e a parte tecnica (`src/types/pipeline.ts:127-145`):

- Fase 4 (Design Plan): fase auto que prepara o plano de design antes do estudio.
- Fase 5 (Open Design Studio): sessao conversacional com o agente `open-design-studio` que opera o sidecar local Open Design (`vendor/open-design/`). Saida e um `artifact.html` interativo + `design-contract.json` + `design-brief.md`.
- Fase 6 (Design Lock): congela o design aprovado em `<projectPath>/docs/Docs<pipelineDocsId>/design/`. Apos lock, fases 7 a 15 sao executaveis e as fases de design (4 e 5) ficam bloqueadas (exige escape hatch destrutivo com confirmacao para reabrir).
- Fases tecnicas (Database/Backend/Frontend/Security) recebem o `design-brief.md` como contexto.
- Sprints de UI carregam metadata `DevelopmentV2SprintMetadata` (`touchesUI`, `affectedScreenIds`, `affectedComponentIds`, `designArtifactPath`) para o coder respeitar o design lockado.

Artefatos de texto ficam em `<projectPath>/.lionclaw/pipelines/development-v2/<runId>/`; o snapshot do design lockado fica em `<projectPath>/docs/Docs<pipelineDocsId>/design/`. Detalhe completo em [Pipelines > Development V2](#development-v2-pipeline) e [Open Design Studio](#open-design-studio).

### Security Audit Pipeline

Novo pipeline de seguranca com Repo Profiler, sete auditores em paralelo limitado a 3 agentes, deduplicacao, validadores ceticos, SPEC, planner e ciclo Coder/Evaluator.

Auditores da fase 2:

- Secrets Scanner
- Auth Auditor
- Isolation Inspector
- Duplication Detector
- Logic Analyzer
- Standards Checker
- OWASP Scanner

O fluxo gera artefatos em `.lionclaw/Security/`, inclui `manifest.json`, relatorios parciais, relatorio consolidado, resumo executivo e `SecurityScan-*.json` para tracking de resolucao.

### Architecture Review Pipeline

Novo fluxo para entender uma codebase antes de implementar mudancas grandes:

1. Mapeamento arquitetural
2. Triagem de alvos
3. Diagnostico arquitetural
4. Entrevista de decisao
5. Spec Generation
6. Spec Validation
7. Spec Enricher
8. Planner
9. Sprint Validator
10. Coder
11. Evaluator

Os artefatos ficam em:

```text
<projectPath>/.lionclaw/pipelines/architecture-review/<runId>/
  manifest.json
  ArchitectureMap-<runId>.md
  ArchitectureMap-<runId>.json
  ArchitectureCandidates-<runId>.md
  ArchitectureCandidates-<runId>.json
  ArchitectureDiagnosis-<runId>.md
  ArchitectureDiagnosis-<runId>.json
  ArchitectureDecisions-<runId>.md
  ArchitectureDecisions-<runId>.json
  ArchitectureSpecSource-<runId>.md
  SPEC-<runId>.md
  sprints-<runId>.json
```

### OpenRouter e OpenAI externo

Agentes agora podem usar runtime `external` com providers OpenRouter, OpenAI direto ou qualquer endpoint OpenAI-compatible. As chaves ficam no Vault, nao em `.env`.

### Codex CLI

Agentes podem usar runtime `codex`, rodando o OpenAI Codex CLI por OAuth. Esse runtime usa ferramentas nativas do Codex, sandbox `workspace-write` por padrao e nao usa MCPs, Skills ou Knowledge Base do LionClaw durante a execucao.

### Codex no Windows

Existe um health check especifico para Windows para evitar falhas de `apply_patch` por CRLF e encoding PowerShell 5.1. O app pode preparar o repo com consentimento do usuario.

### CodeBurn

A tela **Usage** foi substituida por um terminal embutido do CodeBurn. O LionClaw inicia `codeburn report` via `node-pty` e renderiza no xterm.js.

### Seeds e DB atualizados

O boot garante todos os seed agents por uma chamada unica (`ensureAllSeedAgents`) e materializa snapshots em `~/.lionclaw/agents/<id>/config.json`. No boot, o app aplica todas as migrations pendentes do SQLite; atualmente a ultima e a **V114** (`electron/main/db.ts:74,981`).

---

## Pre-requisitos

| Ferramenta | Versao Minima | Como verificar | Como instalar |
|------------|---------------|----------------|---------------|
| **Node.js** | v24.x | `node --version` | [nodejs.org](https://nodejs.org/) |
| **npm** | v9+ | `npm --version` | Ja vem com o Node.js |
| **Python** | 3.10+ | `python --version` | [python.org](https://www.python.org/) |
| **Git** | qualquer versao recente | `git --version` | [git-scm.com](https://git-scm.com/) |

> [!IMPORTANT]
> **Node 24 e fortemente recomendado** por causa do vendor Open Design (`vendor/open-design/package.json` declara `engines.node: ~24`). O boot-installer **nao bloqueia por versao de Node** - ele apenas loga (`installer.ts:23-32`, `boot-installer.ts:72-103`). O risco real ao usar outro major e **ABI nativo invalido**: modulos como `better-sqlite3` ficam incompativeis e a fase Open Design Studio do `development-v2` pode nao subir. Se voce trocar o major do Node depois de instalar, o app detecta o drift de ABI e reinstala o vendor no proximo boot (ver "Primeiro boot" abaixo).

> [!NOTE]
> **Voce nao precisa instalar pnpm manualmente.** O vendor Open Design usa pnpm (10.33.2), mas o app resolve o binario por cascata pnpm > corepack > npx automaticamente (`pnpm-runner.ts:24-35`). So e preciso ter internet na primeira instalacao do vendor.

Modulos que podem exigir build nativo: `better-sqlite3`, `keytar`, `sqlite-vec` e `node-pty`. O vendor Open Design tambem usa `better-sqlite3` proprio, instalado pelo boot-installer.

Build tools por sistema:

| Sistema | Requisito |
|---------|-----------|
| macOS | Xcode Command Line Tools: `xcode-select --install` |
| Windows | Ver bloco abaixo. |
| Linux | `sudo apt install build-essential python3 libsecret-1-dev` |

### Setup Windows passo a passo

> [!IMPORTANT]
> Estas etapas sao **uma unica vez por maquina**. Faltar qualquer uma delas faz o `npm run rebuild:electron` falhar de um jeito diferente. Se ja tem dev Node nativo na maquina, provavelmente ja passou por isso - pule pra "Instalacao".

**1. Instale o Visual Studio Build Tools 2022 (versao 17)**

Baixe e rode: [aka.ms/vs/17/release/vs_BuildTools.exe](https://aka.ms/vs/17/release/vs_BuildTools.exe).

> [!WARNING]
> **Nao use VS 2026 / versao 18 (preview).** O `node-gyp` que vem com o Electron deste repo ainda nao reconhece esse layout e falha com `Could not find any Visual Studio installation to use`, mesmo com o instalador presente em `C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools`. Os dois podem conviver lado a lado em pastas distintas - instale o 2022 separado.

**2. Na aba "Cargas de trabalho", marque "Desenvolvimento para desktop com C++"**

No painel **Detalhes da instalacao** (lado direito), confirme que esto marcados:

- Ferramentas de Build do MSVC para x64/x86 (v143);
- SDK do Windows 10 ou 11;
- Ferramentas do CMake do C++ para Windows.

**3. Na aba "Componentes individuais", marque as bibliotecas com mitigacao Spectre**

A workload C++ padrao **nao** inclui as libs com mitigacao Spectre - elas sao componente opcional separado. Sem isso, o build do `node-pty` falha com:

```text
error MSB8040: as bibliotecas com Mitigacoes de Spectre sao necessarias para este projeto
```

Como marcar:

1. Va na aba **Componentes individuais** (nao "Cargas de trabalho").
2. Na barra de busca, digite: `spectre`.
3. Marque exatamente uma opcao: **Bibliotecas com mitigacao de Spectre do MSVC v143 - VS 2022 C++ x64/x86 (Mais recente)**.

Ignore as outras (ARM/ARM64 e as marcadas como `(Sem Suporte)`). Apos marcar, clique **Modificar** no canto inferior direito (baixa ~200MB).

**4. Configure o `node-gyp` para usar VS 2022**

> [!NOTE]
> Em npm 9+, `npm config set msvs_version 2022` falha com `'msvs_version' is not a valid npm option`. Use uma das alternativas abaixo.

Opcao A, variavel de ambiente na sessao atual:

```powershell
$env:GYP_MSVS_VERSION="2022"
$env:GYP_MSVS_OVERRIDE_PATH="C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools"
```

Opcao B, persistir nas variaveis do usuario (recomendado):

```powershell
[System.Environment]::SetEnvironmentVariable("GYP_MSVS_VERSION", "2022", "User")
[System.Environment]::SetEnvironmentVariable("GYP_MSVS_OVERRIDE_PATH", "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools", "User")
```

Depois feche e reabra o PowerShell.

Opcao C - via `.npmrc`:

Edite (ou crie) `C:\Users\<seu-usuario>\.npmrc` e adicione:

```ini
msvs_version=2022
```

O npm aceita pelo arquivo mesmo rejeitando no `set`.

**5. Rebuild dos modulos nativos para Electron**

```powershell
npx node-gyp cache clean
npm run rebuild:electron
```

Se falhar, ver [Troubleshooting](#node-gyp-nao-encontra-o-visual-studio-no-windows) para diagnostico.

---

## Instalacao do zero

### 1. Clonar o repositorio

```bash
git clone https://github.com/LionLabsCommunity/lionclawdeploy.git
cd lionclawdeploy
```

> [!NOTE]
> Esta e a URL do remote oficial de release (`git remote -v` = `lionclawdeploy.git`). Confirmar com o time qual repo deve ser publico para os usuarios finais.

### 2. Instalar dependencias

```bash
npm install
```

O `npm install` instala todas as dependencias, incluindo modulos nativos, e compila automaticamente todos os MCP servers via `postinstall` (`npm run build:mcps`). Se houver erro de compilacao, verifique os Build Tools acima.

> [!WARNING]
> **Para usuarios de Windows:** apos rodar `npm install`, e necessario recompilar as bibliotecas nativas para a versao interna de Node.js que o Electron utiliza. Caso contrario, o app pode falhar ao iniciar com `ERR_DLOPEN_FAILED`.
>
> Comando recomendado neste repo:
>
> ```bash
> npm run rebuild:electron
> ```
>
> Alternativa equivalente:
>
> ```bash
> npx electron-rebuild
> ```

### 3. Configurar a API Key

O LionClaw nao usa arquivos `.env` para segredos de usuario. Chaves sao armazenadas no keychain do sistema operacional.

Na primeira execucao, o app abre o fluxo de onboarding e pede sua API Key. Depois disso, as chaves podem ser configuradas no **Vault** dentro do app.

Chave obrigatoria:

| Chave | Para que serve |
|-------|----------------|
| `ANTHROPIC_API_KEY` | Agentes Claude via Claude Agent SDK |

Chaves opcionais principais:

| Chave | Para que serve |
|-------|----------------|
| `OPENAI_API_KEY` | Embeddings (`text-embedding-3-small`), Knowledge Base e transcricao (STT do chat ao vivo: `whisper-1` / `gpt-4o-transcribe`) |
| `HARNESS_OPENROUTER_KEY` | Agentes externos via OpenRouter |
| `HARNESS_OPENAI_KEY` | Agentes externos via OpenAI direto |
| `COHERE_API_KEY` | Reranking na Knowledge Base |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` + tokens OAuth | Google Calendar, Gmail, Drive, Sheets, YouTube |
| `ELEVENLABS_API_KEY` | TTS / provider default do chat de voz ao vivo |
| `CARTESIA_API_KEY` | TTS de baixa latencia (provider alternativo do chat de voz ao vivo) |
| `GOOGLE_GEMINI_API_KEY` | Geracao de imagens via Nano Banana |
| `SHOPIFY_STORE_URL` + credenciais | Integracao Shopify |

### 4. Rodar

```bash
npm run dev
```

Abre o app Electron com React dev server (Vite HMR), main process com auto-restart e DevTools.
No modo desenvolvimento, esse comando tambem roda `ensure:runtimes:dev`: ele prepara o FFmpeg da plataforma atual quando estiver ausente e avisa se o runtime local do Whisper ainda nao estiver pronto.

### 5. Transcricao local com Whisper opcional

Por padrao, a transcricao usa API (`whisper-1`). O Whisper local so e necessario se voce escolher um modelo `Local Whisper` em **Configuracoes > Orquestrador > Modelo de transcricao**.

O fluxo local tem duas partes separadas:

1. **Modelo**: arquivo `.bin` do Whisper, baixado pela UI para `~/.lionclaw/models/whisper/`.
2. **Runtime**: binario `whisper-cli` (whisper.cpp fixado na **v1.8.4**, `voice-engine.ts:25`), preparado pelo repo em `resources/whisper.cpp/<platform-arch>/` e copiado/usado pelo app em `~/.lionclaw/bin/whisper.cpp/`.

> [!NOTE]
> Em macOS e Linux, "Instalar runtime" **compila o whisper.cpp da fonte** (precisa de `git`, `cmake` e `make`/`build-essential`). No Windows, o script baixa o binario oficial pronto.

Tambem usamos FFmpeg para converter audio do navegador/Telegram em WAV. O repo prepara FFmpeg em `resources/ffmpeg/<platform-arch>/`.

#### Linux

Instale as ferramentas de build uma vez:

```bash
sudo apt update
sudo apt install -y git cmake build-essential
```

Prepare o runtime local:

```bash
npm run setup:voice-local
```

Isso prepara:

```text
resources/whisper.cpp/linux-x64/whisper-cli
resources/ffmpeg/linux-x64/ffmpeg
```

Se estiver em Linux ARM64, rode numa maquina ARM64 ou forneca um binario ARM64 via override:

```bash
LIONCLAW_WHISPER_RUNTIME_LINUX_ARM64=/path/to/whisper-cli npm run prepare:runtimes -- --target linux-arm64 --component whisper
```

#### macOS

Instale as ferramentas de build uma vez:

```bash
xcode-select --install
brew install cmake
```

Prepare o runtime local:

```bash
npm run setup:voice-local
```

Isso prepara o target da maquina atual:

```text
resources/whisper.cpp/darwin-arm64/whisper-cli
resources/ffmpeg/darwin-arm64/ffmpeg
```

ou, em Mac Intel:

```text
resources/whisper.cpp/darwin-x64/whisper-cli
resources/ffmpeg/darwin-x64/ffmpeg
```

Para preparar o outro target macOS, rode em uma maquina daquele target ou forneca o binario:

```bash
LIONCLAW_WHISPER_RUNTIME_DARWIN_X64=/path/to/whisper-cli npm run prepare:runtimes -- --target darwin-x64 --component whisper
LIONCLAW_WHISPER_RUNTIME_DARWIN_ARM64=/path/to/whisper-cli npm run prepare:runtimes -- --target darwin-arm64 --component whisper
```

#### Windows

O script baixa o binario oficial Windows do `whisper.cpp`; nao precisa compilar o Whisper.

```powershell
npm run setup:voice-local
```

Isso prepara:

```text
resources/whisper.cpp/win32-x64/whisper-cli.exe
resources/ffmpeg/win32-x64/ffmpeg.exe
```

Se bibliotecas nativas do Electron falharem depois do `npm install`, rode tambem:

```powershell
npm run rebuild:electron
```

#### Verificacao

Para verificar a plataforma atual:

```bash
npm run verify:runtimes
```

Para verificar grupos:

```bash
npm run verify:runtimes:linux
npm run verify:runtimes:mac
npm run verify:runtimes:win
```

#### Uso na UI

Depois do runtime pronto:

1. Abra **Configuracoes > Orquestrador > Modelo de transcricao**.
2. Escolha um modelo `Local Whisper`, por exemplo `Local Whisper large-v3-turbo`.
3. Clique **Baixar** para baixar o `.bin`.
4. Clique **Instalar runtime** se a UI ainda nao encontrar `whisper-cli`.

Se quiser usar um binario ja compilado sem passar pelo build, forneca o path por variavel de ambiente:

```bash
LIONCLAW_WHISPER_RUNTIME_LINUX_X64=/path/to/whisper-cli npm run prepare:runtimes -- --target linux-x64 --component whisper
```

### 6. Primeiro boot

Na primeira execucao, o app cria `~/.lionclaw/` com:

```text
~/.lionclaw/
  SOUL.md               Identidade e personalidade do agente
  RULES.md              Regras de seguranca e operacao
  USER.md               Perfil do usuario, preenchido no onboarding
  MEMORY.md             Memoria de trabalho
  BOOTSTRAP.md          Ritual de onboarding, usado na primeira sessao
  CLAUDE.md             Contexto consolidado, gerado automaticamente
  .claude/
    settings.json       Isolamento do SDK
  agents/               Configuracoes e snapshots de sub-agentes
  skills/               Skills default
  conversations/        Transcricoes arquivadas
  background/           CWD isolado para scheduler e Telegram
  data/
    lionclaw.db         Banco SQLite
    sessions/           Sessions do Agent SDK
```

O primeiro uso passa por **dois gates de onboarding independentes**, nesta ordem:

1. **Senha** (e TOTP opcional), criada na tela de Auth.
2. **Wizard de SDK orquestrador** (flag `orchestratorSetupCompleted`): escolhe e valida o SDK que conduz o chat. Se o app for fechado entre a senha e a escolha de SDK, o proximo login volta direto para esta tela, sem perder a senha.
3. **Entrevista inicial no chat** (flag `onboarding_completed`): conduzida pelo agente para conhecer o usuario e preencher `USER.md` / `SOUL.md`.

Os dois flags sao distintos: um governa o setup tecnico do SDK, o outro a entrevista de personalizacao (`App.tsx:139-147`, `onboarding.ts`, `orchestrator.ts`).

### Open Design vendor (boot-installer)

Na primeira execucao, o app detecta que `vendor/open-design/node_modules` esta ausente e dispara `pnpm install --frozen-lockfile` em background dentro do vendor. O download e da ordem de ~1.3 GB e o `node_modules` final ocupa ~3.5 GB em disco; leva 1-3 minutos dependendo da rede. O progresso aparece no indicador "Open Design" da UI; o restante do app fica funcional durante a instalacao - voce so precisa esperar para usar a fase **Open Design Studio** do pipeline `development-v2`.

O boot-installer tambem se auto-cura nos seguintes cenarios, sem comando manual:

- Upgrade da versao do Node (ex.: 22 -> 24, 24 -> 25) - modulos nativos como `better-sqlite3` ficam com ABI incompativel; o app detecta no proximo boot e reinstala.
- Pull com mudanca em `vendor/open-design/pnpm-lock.yaml` - drift de deps; o app detecta e reinstala.
- Instalacao parcial (crash no meio do install anterior), sentinela ausente; reinstala.

Se a instalacao falhar (rede off, ABI nativo invalido apos troca de major do Node, etc), o indicador mostra erro com botao **Tentar novamente**. Se reincidir, valide:

```bash
node --version          # recomendado 24.x
cd vendor/open-design
pnpm install --frozen-lockfile   # roda manualmente para ver o stderr real
```

---

## Atualizar da versao anterior

Se voce ja tem o LionClaw instalado e quer subir para esta release, o fluxo e basicamente `git pull` + reinstalar dependencias + rebuild nativo. **Nao existe um script unico de upgrade**; siga os passos do seu sistema.

> [!NOTE]
> O banco SQLite e o vendor Open Design se **auto-curam no boot**: as migrations pendentes (ate V114) sao aplicadas automaticamente e o boot-installer reinstala o vendor se detectar drift de ABI ou de lockfile. Voce nao roda migration na mao.

Antes de comecar, garanta que sua working tree esta limpa (`git status`) - o LionClaw nunca faz commit por voce.

### Passos comuns (todos os sistemas)

```bash
git pull
npm install            # reinstala deps + recompila MCP servers via postinstall
```

### macOS / Linux

```bash
npm run rebuild:electron   # recompila better-sqlite3 / node-pty para o Electron
npm run setup:voice-local  # SO se voce usa Whisper local (recompila da fonte)
npm run dev
```

### Windows

```powershell
npm run rebuild:electron   # obrigatorio: senao o app falha com ERR_DLOPEN_FAILED
npm run setup:voice-local  # SO se voce usa Whisper local (baixa binario pronto)
npm run dev
```

> [!IMPORTANT]
> Se voce trocou o **major** do Node (ex.: 22 -> 24) nesta atualizacao, o ABI nativo muda. Rode `npm run rebuild:electron` e, no primeiro boot apos a troca, deixe o boot-installer reinstalar o vendor Open Design (o indicador "Open Design" mostra o progresso). Nunca use `npm rebuild` cru para isso - sempre `rebuild:electron`.

No primeiro boot pos-upgrade:

- As migrations rodam ate V114.
- Os seed agents sao reconciliados (INSERT-ONLY; suas customizacoes sobrevivem).
- O vendor Open Design reinstala se necessario.

---

## Configuracao de Chaves

Segredos sao armazenados no keychain do sistema operacional via `node-keytar`. Se o keytar falhar, o LionClaw usa fallback criptografado local em `~/.lionclaw/data/.secrets`.

Abra **Vault** dentro do app e configure as chaves necessarias.

| Chave | Obrigatoria | Uso |
|-------|-------------|-----|
| `ANTHROPIC_API_KEY` | Condicional | Obrigatoria quando orquestrador = Claude Agent SDK |
| `ORCHESTRATOR_ZAI_API_KEY` | Condicional | Obrigatoria quando orquestrador = Claude-compat SDK / Z.ai (GLM) |
| `ORCHESTRATOR_MINIMAX_API_KEY` | Condicional | Obrigatoria quando orquestrador = Claude-compat SDK / MiniMax Token Plan |
| `ORCHESTRATOR_OPENAI_COMPAT_API_KEY` | Condicional | Obrigatoria quando orquestrador = Lion-SDK / OpenAI-compat (Kimi/Qwen/DeepSeek/Custom) |
| `ORCHESTRATOR_VERTEX_API_KEY` | Condicional | Obrigatoria quando orquestrador = Lion-SDK / Vertex AI |
| `OPENAI_API_KEY` | Nao | Embeddings `text-embedding-3-small` e transcricao |
| `HARNESS_OPENROUTER_KEY` | Nao | Agentes runtime `external` via OpenRouter |
| `HARNESS_OPENAI_KEY` | Nao | Agentes runtime `external` via OpenAI direto |
| `COHERE_API_KEY` | Nao | Reranking na Knowledge Base (`rerank-multilingual-v3.0`) |
| `ELEVENLABS_API_KEY` | Nao | TTS / provider default do chat de voz ao vivo |
| `CARTESIA_API_KEY` | Nao | TTS de baixa latencia (provider alternativo do chat de voz ao vivo) |
| `GOOGLE_GEMINI_API_KEY` | Nao | Nano Banana, geracao de imagens |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_ACCESS_TOKEN` | Nao | Gmail, Drive, Sheets, Calendar, YouTube |
| `SHOPIFY_STORE_URL`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | Nao | MCP Shopify |

> [!NOTE]
> Codex SDK como orquestrador NAO usa API key - autentica via `codex login` no terminal (OAuth). Ollama e LM Studio (Lion-SDK) tambem nao exigem key, so a URL do servidor local. As chaves `ORCHESTRATOR_*` sao gravadas pelo wizard de onboarding (ou pela tela Settings -> Orquestrador) e propagadas para `orchestrator_*_api_key_ref` em `settings`.

O app nao deve depender de chaves commitadas em `.env`. Para development local, `.env` pode existir para tooling auxiliar, mas segredos de usuario devem ir para o Vault.

---

## OpenRouter e Providers Externos

### Configurar OpenRouter

1. Crie uma API key no OpenRouter: [openrouter.ai/settings/keys](https://openrouter.ai/settings/keys).
2. No LionClaw, abra **Vault**.
3. Edite **OpenRouter API Key**.
4. Cole a chave no formato `sk-or-v1-...`.
5. Clique em **Testar conexao**.
6. Em **Sub-Agentes**, crie ou edite um agente.
7. Em **Runtime**, escolha `External`.
8. Em **Provider**, escolha `OpenRouter`.

Preset aplicado pelo app:

| Campo | Valor |
|-------|-------|
| Base URL | `https://openrouter.ai/api/v1` |
| Vault key | `HARNESS_OPENROUTER_KEY` |
| Test endpoint | `/auth/key` |
| Default model | `deepseek/deepseek-v4-pro` |
| Headers extras | `HTTP-Referer: https://lionclaw.app`, `X-Title: LionClaw` |

O runtime `external` chama endpoints OpenAI-compatible (`/v1/chat/completions`) e suporta tool calling quando o provider/modelo suporta.

Referencia oficial: [OpenRouter API Authentication](https://openrouter.ai/docs/api-keys).

### Modelos OpenRouter no catalogo

| Modelo | Label no app | Contexto |
|--------|--------------|----------|
| `deepseek/deepseek-v4-pro` | DeepSeek V4 Pro | 1M |
| `deepseek/deepseek-v4-flash` | DeepSeek V4 Flash | 1M |
| `moonshotai/kimi-k2.6` | Kimi K2.6 | 256K |
| `moonshotai/kimi-k2-thinking` | Kimi K2 Thinking | 256K |
| `qwen/qwen3.6-max-preview` | Qwen 3.6 Max Preview | 262K |
| `qwen/qwen3.6-plus` | Qwen 3.6 Plus | 262K |
| `minimax/minimax-m2.7` | MiniMax M2.7 | 196K |
| `minimax/minimax-m2.5` | MiniMax M2.5 | 196K |
| `minimax/minimax-m1` | MiniMax M1 | 1M |
| `z-ai/glm-4.7` | GLM 4.7 | 202K |
| `z-ai/glm-4.7-flash` | GLM 4.7 Flash | 202K |

### OpenAI direto

Provider `OpenAI` usa:

| Campo | Valor |
|-------|-------|
| Base URL | `https://api.openai.com/v1` |
| Vault key | `HARNESS_OPENAI_KEY` |
| Modelos | `gpt-5.5`, `gpt-5.5-pro` |

Essa chave e separada de `OPENAI_API_KEY`, que e usada para embeddings e audio.

### Custom OpenAI-compatible

Use provider `Custom (OpenAI-compatible)` para APIs locais ou de terceiros.

Campos:

- Base URL manual
- Model slug manual ou carregado via `/v1/models`
- Vault key no formato `HARNESS_CUSTOM_<SLUG>_KEY`
- Context window manual
- Headers extras em JSON

---

## Codex CLI

O runtime `codex` usa o OpenAI Codex CLI instalado na maquina do usuario. O LionClaw nao pede API key separada para esse runtime; ele usa a autenticacao local do CLI.

Referencias oficiais: [Codex CLI Getting Started](https://help.openai.com/en/articles/11096431-openai-codex-ci-getting-started) e [Codex CLI Sign in with ChatGPT](https://help.openai.com/en/articles/11381614).

### Instalar

```bash
npm install -g @openai/codex
```

### Versao do Codex CLI

> [!IMPORTANT]
> **Fixe o Codex CLI na versao `0.128.0`.** A `0.135.0` trava (hang) o runtime `codex` dentro do LionClaw: o chat (quando o orquestrador e Codex SDK) e as fases de pipeline que rodam agentes `codex` ficam sem resposta e sem streaming, ate estourar o timeout. Com o mesmo codigo do LionClaw, a `0.128.0` funciona e a `0.135.0` trava. A `0.128.0` e a versao testada e funcional, a `0.135.0` e quebrada, e versoes intermediarias nao foram testadas.

Confirme a versao instalada:

```bash
codex --version
```

Se estiver na `0.135.0`, volte para a `0.128.0` pelo mesmo metodo que voce usou para instalar.

**Via npm:**

```bash
npm install -g @openai/codex@0.128.0
```

**Via Homebrew (macOS).** O brew nao guarda versoes antigas de cask, entao reinstale a definicao da `0.128.0` a partir de um tap local:

```bash
# 1. baixa a definicao do cask na versao 0.128.0
curl -fsSL https://raw.githubusercontent.com/Homebrew/homebrew-cask/322c4d2172316c27f300da120015ecfca3b787ab/Casks/c/codex.rb -o /tmp/codex-0128.rb

# 2. cria um tap local e coloca o cask la (o brew exige cask dentro de um tap)
brew tap-new lionclaw/codexpin
mkdir -p "$(brew --repository lionclaw/codexpin)/Casks"
cp /tmp/codex-0128.rb "$(brew --repository lionclaw/codexpin)/Casks/codex.rb"

# 3. remove a versao atual e instala a 0.128.0 fixada
brew uninstall --cask --force codex
brew install --cask lionclaw/codexpin/codex

codex --version   # deve mostrar: codex-cli 0.128.0
```

Instalada a partir do tap local, a `0.128.0` fica fixada: um `brew upgrade` nao volta para a `0.135.0`.

> [!WARNING]
> Depois de fixar, nao rode `brew upgrade --cask codex` nem `npm update -g @openai/codex`, e recuse qualquer auto-update do proprio Codex CLI. Qualquer um deles puxa de volta a `0.135.0` e o hang retorna.

### Conectar no LionClaw

1. Abra **Settings**.
2. Va para **Codex CLI**.
3. Clique em **Conectar Codex**.
4. O app abre um terminal externo executando `codex login`.
5. Complete o login no browser.
6. Volte ao LionClaw e clique em **Testar conexao**.

O status checa:

- se o binario `codex` existe;
- a versao via `codex --version`;
- se existe `~/.codex/auth.json`;
- se `codex login status` retorna sucesso.

Se o binario nao estiver no `PATH`, configure **Path customizado do binario** em Settings. No Windows, o app tambem procura em `%APPDATA%\npm\codex.cmd` e caminhos equivalentes do usuario.

### Modelos Codex no app

| Modelo | Descricao no app |
|--------|------------------|
| `gpt-5.5` | Frontier, codex-tuned, recomendado |
| `gpt-5.4` | Generalista frontier |
| `gpt-5.4-mini` | Mais barato e rapido |
| `gpt-5.3-codex` | Variante codex-tuned legado |
| `gpt-5.2` | Anterior, generalista |

O agente Codex tambem tem `reasoningEffort`: `low`, `medium` ou `high`.

### Como criar um agente Codex

1. Abra **Sub-Agentes**.
2. Crie ou edite um agente.
3. Em **Runtime**, escolha `Codex`.
4. Escolha modelo e reasoning effort.
5. Salve.

Notas importantes:

- Codex usa sandbox `workspace-write` por padrao.
- Codex usa ferramentas nativas de read/write/exec do CLI.
- Tools, MCPs, Skills e Knowledge Base do LionClaw sao ignorados nesse runtime.
- O permission guard do LionClaw nao intermedeia as operacoes internas do Codex. A protecao vem do sandbox e das regras do Codex CLI.
- O pipeline captura metricas, comandos executados, arquivos alterados e falhas repetidas de patch.

### Windows Health Check do Codex

No Windows, o Codex CLI pode sofrer com CRLF e encoding do PowerShell 5.1. O LionClaw implementa um fluxo de preparo com consentimento.

O dialog aparece somente quando todas as condicoes abaixo sao verdadeiras:

- sistema operacional Windows;
- path do projeto resolve para um repo Git;
- Codex CLI esta instalado e autenticado;
- existe pelo menos um agente Codex ativo;
- o health check detecta issues acionaveis;
- o usuario ainda nao autorizou ou pulou a preparacao para aquela versao do prep.

Issues detectadas:

| Issue | Severidade | O que significa |
|-------|------------|-----------------|
| `autocrlf-true` | Alta | `core.autocrlf=true`, checkout pode converter LF para CRLF |
| `no-gitattributes` | Media | `.gitattributes` ausente ou sem regra `eol=lf` |
| `mixed-line-endings` | Media | index e working tree divergem em line endings |
| `powershell-5.1` | Baixa | informativo sobre encoding CP-1252 |

Ao clicar **Preparar**, o app executa:

```bash
git config core.autocrlf false
git add --renormalize .
git reset
```

E cria ou atualiza `.gitattributes` com:

```text
* text=auto eol=lf
```

Guardrails:

- nao roda fora do Windows;
- nao roda em repos com submodules;
- exige working tree limpo antes de aplicar;
- nao faz commit;
- permite **Agora nao** ou **Nunca para este projeto**;
- reemite warning se o problema persistir e o usuario nao tiver optado por pular.

Se o Codex acumular 3 falhas de `apply_patch verification failed`, o pipeline mostra um warning especifico sugerindo Health Check.

---

## Pipelines

### Development Pipeline

| Fase | Nome | Tipo |
|------|------|------|
| 1 | Discovery | Conversa |
| 2 | PRD Generator | Auto |
| 3 | PRD Validator | Conversa |
| 4 | PRD Completo | Auto |
| 5 | Database | Conversa |
| 6 | Backend | Conversa |
| 7 | Frontend | Conversa |
| 8 | Security | Conversa |
| 9 | Spec Generation | Auto |
| 10 | Spec Enricher | Conversa |
| 11 | Planner | Auto |
| 12 | Sprint Validator | Conversa |
| 13 | Coder | Loop |
| 14 | Evaluator | Loop |

Entry points disponiveis:

- Discovery: comecar do zero.
- Spec Builder: quando ja existe PRD e decisoes tecnicas.
- Planner: quando ja existe SPEC aprovada.

### Feature Pipeline

Versao do Development Pipeline voltada a um repositorio existente. Comeca por Feature Discovery e segue por PRD, tech review, SPEC, planner e implementacao.

Entry point atual: Feature Discovery.

### Security Pipeline

| Fase | Nome | Tipo |
|------|------|------|
| 1 | Repo Profiler | Auto |
| 2 | Security Audit | Auto multi-agente |
| 3 | Deduplicador | Auto |
| 4 | Skeptic Security | Conversa |
| 5 | Skeptic Quality | Conversa |
| 6 | SPEC Generator | Auto |
| 7 | SPEC Enricher | Conversa |
| 8 | Planner | Auto |
| 9 | Sprint Validator | Conversa |
| 10 | Coder | Loop |
| 11 | Evaluator | Loop |

Entry points:

- Scan Completo: profiling, auditoria, validacao e correcao automatizada.
- SPEC a partir de relatorio: quando ja existe um `Security-*.md`.

### Architecture Review Pipeline

| Fase | Nome | Tipo |
|------|------|------|
| 1 | Mapeamento Arquitetural | Auto |
| 2 | Triagem de Alvos | Conversa |
| 3 | Diagnostico Arquitetural | Auto |
| 4 | Entrevista de Decisao | Conversa |
| 5 | Spec Generation | Auto |
| 6 | Spec Validation | Conversa |
| 7 | Spec Enricher | Conversa |
| 8 | Planner | Auto |
| 9 | Sprint Validator | Conversa |
| 10 | Coder | Loop |
| 11 | Evaluator | Loop |

Entry point atual: Mapeamento Completo.

### Development V2 Pipeline

Evolucao do Development Pipeline com **Open Design Studio integrado** entre PRD e fases tecnicas. 17 fases (`src/types/pipeline.ts:127-145`):

| Fase | Nome | Tipo | Agente |
|------|------|------|--------|
| 1 | Discovery | Conversa | `discovery-agent` |
| 2 | User Stories | Auto | `prd-generator` |
| 3 | PRD Validator | Conversa | `prd-validator` |
| 4 | Design Plan | Auto | `design-plan` |
| 5 | Open Design Studio | Conversa | `open-design-studio` |
| 6 | Design Lock | Auto | `design-lock` |
| 7 | PRD Completo | Auto | `pipe2-prd-completo` |
| 8 | Database | Conversa | `tech-database` |
| 9 | Backend | Conversa | `tech-backend` |
| 10 | Frontend Tecnico | Conversa | `pipe2-tech-frontend` |
| 11 | Security | Conversa | `tech-security` |
| 12 | Spec Generation | Auto | `pipe2-spec-builder` |
| 13 | Spec Enricher | Conversa | `pipe2-spec-enricher` |
| 14 | Planner | Auto | `harness-planner` |
| 15 | Sprint Validator | Conversa | `sprint-validator` |
| 16 | Coder | Loop | `harness-coder` |
| 17 | Evaluator | Loop | `harness-evaluator` |

Caracteristicas exclusivas:

- **Design Plan** (fase 4): fase auto que prepara o plano de design antes do estudio.
- **Open Design Studio** (fase 5): sessao conversacional com sidecar local Open Design. Saida = `artifact.html` interativo + `design-contract.json` + `design-brief.md`.
- **Design Lock** (fase 6): congela o design aprovado em `<projectPath>/docs/Docs<pipelineDocsId>/design/` (`pipeline-paths.ts:119-162`, `lock.ts:79-86`). Antes do lock, as fases 1 a 5 sao resetaveis; apos o lock, as fases resetaveis sao 7 a 15 e as fases de design (4 e 5) ficam bloqueadas, reabertas so via escape hatch destrutivo (`open-design:destructive-unlock`, exige digitar a frase `DESBLOQUEAR DESIGN`). As fases 16 e 17 (loop) nunca sao resetaveis (`src/types/pipeline.ts:158,163`).
- **Sprint metadata UI**: sprints de UI carregam `DevelopmentV2SprintMetadata { touchesUI, affectedScreenIds, affectedComponentIds, designArtifactPath }` para o coder respeitar o design lockado.
- Identificadores: `runId` (`YYYYMMDD_HHmmss-<hex6>`), `pipelineDocsId` (sufixo de artefatos de texto), `designRevisionId` (apos unlock destrutivo, `rev-<ts>-<hex6>`).

> [!NOTE]
> As fases Planner/Coder/Evaluator (e a fase Spec Generation/Enricher quando faz loop interno) sao executadas pelo **HarnessEngine** compartilhado, o mesmo motor descrito em [Funcionalidades > Harness](#harness).

Artefatos de texto em `<projectPath>/.lionclaw/pipelines/development-v2/<runId>/`; snapshot do design em `<projectPath>/docs/Docs<pipelineDocsId>/design/`.

#### Codex-kill nos gates de aprovacao

Quando um pipeline usa o runtime **Codex** em alguma fase, o LionClaw mantem um pool de processos `codex mcp-server` vivos de proposito (processos Codex ociosos nao consomem rate-limit). Para evitar acumulo de processos orfaos que deixam o app lento, ha uma limpeza cirurgica nos **dois gates de acao humana** do pipeline: ao **Aprovar uma fase** (`pipeline:approve`) e ao **Iniciar Desenvolvimento** (`pipeline:confirm-development`). A limpeza roda no momento em que o projeto esta parado esperando o clique, antes da proxima fase nascer.

A limpeza so dispara quando **as 3 condicoes** abaixo sao todas verdadeiras (`pipeline-engine/index.ts:2079`, helper unico `maybeKillIdleCodexOnGate` compartilhado pelos dois gates):

1. **A fase deixada nao e fase de loop** (Coder/Evaluator). Fases loop nunca disparam o kill.
2. **REGRA MAXIMA: a fase deixada realmente usou Codex.** Verdadeiro quando o agente da fase tem `runtime === 'codex'`, ou quando ha uma sessao Codex rastreada para aquela fase no estado. Se a fase rodou em cloud (Opus), local ou external, nada e morto.
3. **Existe pelo menos um slot Codex vivo desse projeto** (guarda anti-no-op, `hasAliveCodexSlotForProject`, `codex-bridge.ts:1622`).

Quando dispara, chama `resetCodexPool(projectId)`, que e **escopado por projeto** e estruturalmente seguro:

- So mata processos com `slot.projectId === projectId`: pipelines de **outros projetos** ficam intocados;
- So mata slots `ownerKind === 'pipeline'`: sessoes Codex do **chat / orquestrador** (`ownerKind === 'chat'`) ficam intocadas;
- Mata apenas handles que o proprio LionClaw spawnou (`child.kill('SIGTERM')`). **Nao e `pkill`, nao varre o SO, nao casa por nome** - e impossivel tocar um Codex CLI aberto no terminal ou em outro app;
- Nao toca os runtimes cloud/local/external, nem o loop coder/evaluator do HarnessEngine, nem `advanceToNextPhase` (transicoes automaticas continuam sem matar nada).

A acao aparece no **log normal do Lion** ("maybeKillIdleCodexOnGate: pool Codex resetado no gate"). Apos a limpeza, a proxima fase Codex sobe com processo fresco. SPEC completa em `docs/codex-kill-on-approve/SPEC.md`.

### Reset, pausa e historico

A tela Pipeline suporta:

- pausar e abortar pipeline;
- retry de fase;
- reset de fase ou sprint com preview;
- historico por fase;
- preview de documentos gerados;
- metricas por fase e por agente;
- tracking de sprints, rounds, custo e duracao.

---

## Open Design Studio

Sidecar local em `vendor/open-design/` que gera artefatos visuais de design (HTML interativo + contrato JSON + briefing markdown) usados pelo pipeline `development-v2` nas fases de design (Open Design Studio e Design Lock).

### Como funciona

1. Na fase Open Design Studio (fase 5) do pipeline `development-v2`, o agente `open-design-studio` conversa com o usuario para iterar sobre o design.
2. O sidecar roda a partir do data dir do app - `<userData>/open-design/runtime/.od/` (`open-design/paths.ts:30-43`), exposto ao app por uma WebContentsView embutida. **Nao ha variavel `OPEN_DESIGN_ROOT`** (o env foi removido; o diretorio do sidecar `.od/projects/` pertence ao Open Design e nao entra nos artefatos do pipeline).
3. Os canais IPC `open-design:*` cobrem o ciclo de vida (lifecycle como `preflight`, `setup`, `start`, `stop`, `status`, `snapshot`), a ponte de view e o `destructive-unlock` (escape hatch). (confirmar contagem exata de canais; o preload registra >20 em `preload/index.ts:664-713`.)
4. Quando o usuario aprova o design, a fase Design Lock (fase 6) gera o snapshot no destino canonico `<projectPath>/docs/Docs<pipelineDocsId>/design/` (`pipeline-paths.ts:119-162`) com **5 arquivos** (`lock.ts:50-55`):
   - `manifest.json` - metadados do lock
   - `design-contract.json` - schema do design (telas, componentes, props)
   - `artifact.html` - artefato interativo (basename `artifact.html`; o layout legado era `artifact/index.html`)
   - `design-brief.md` - briefing textual que vai pro contexto das fases tecnicas
   - `design-lock-report.md` - relatorio do lock

### Seguranca do artifact HTML

O HTML gerado pelo modelo e **conteudo nao confiavel**. O artefato lockado e renderizado num iframe `sandbox="allow-scripts"` (sem `allow-same-origin`), carregado via protocolo custom `lionclaw-asset://host/locked-design/<projectId>` com CSP propria e path-scoping (`src/components/open-design/LockedDesignViewer.tsx:120-126`, `electron/main/index.ts`). Nunca acessa o DOM do renderer.

### Boot do vendor

Na primeira execucao, o boot-installer roda `pnpm install --frozen-lockfile` em `vendor/open-design/`. Recomenda-se **Node 24** (ver Pre-requisitos); o instalador nao bloqueia por versao, mas troca de major do Node invalida o ABI nativo. Se o pnpm falhar, a fase Open Design Studio do `development-v2` nao sobe - veja Troubleshooting > "Open Design daemon nao sobe".

---

## Funcionalidades

### Chat

Chat com streaming, tool calls visiveis, Markdown com GFM, anexos, imagens, audio, artefatos e slash commands. Sessoes e mensagens ficam no SQLite.

### Sub-Agentes

Cada agente tem configuracao propria:

- runtime: `cloud`, `local`, `external` ou `codex`;
- modelo;
- prompt;
- tools;
- MCP servers;
- skills;
- effort;
- thinking;
- max turns;
- max tool rounds;
- squad.

Agentes `cloud` rodam pelo Claude Agent SDK. Agentes `local` usam Ollama, LM Studio ou OpenAI-compatible local. Agentes `external` usam HTTP OpenAI-compatible. Agentes `codex` usam Codex CLI.

A pagina Sub-Agentes tem busca, filtro por modelo e abas (Workflow / Library / por squad) para navegar entre os agentes (`SubAgentsPage.tsx:124,277-297`).

**Sincronizar com orquestrador.** Um botao reescreve runtime, modelo e configs de todos os agentes (ou de um subconjunto filtrado) para casar com o SDK orquestrador atual, preservando tools, MCP servers e skills de cada agente (`agent-sync.ts:331-566`). Ha preview (dryRun) antes de aplicar. O sync fica indisponivel enquanto houver pipeline ativo, lock de projeto ou sessao enrich em andamento - nesse caso a UI mostra o motivo (`agent-sync.ts:90-95,344-401`). Um sub-agente `cloud` com `model = default` ja herda o modelo do orquestrador em runtime, sem precisar de sync (`orchestrator.ts:174`).

### Knowledge Base

Ingestao de **PDF, DOCX, TXT, Markdown e CSV** (`knowledge-engine.ts:210-221`). O sistema faz parse, chunking e embeddings, com limite de **100 MB** por arquivo.

- **Embeddings**: OpenAI `text-embedding-3-small` quando `OPENAI_API_KEY` existe, com fallback Ollama se configurado e se as dimensoes baterem (o default Ollama de 768 dims e rejeitado; ver Troubleshooting).
- **Busca hibrida**: combina BM25 (lexica) + vetorial e funde com **RRF (k=60)**; opcionalmente faz **rerank** via Cohere `rerank-multilingual-v3.0` e usa **HyDE** (geracao de documento hipotetico) para enriquecer a query (`knowledge-engine.ts:612,631,733,872`).
- **Chunking agentic**, **reprocessamento** de documentos e **config por agente** (cada agente pode ter sua KB e parametros) estao disponiveis na pagina Knowledge (`KnowledgePage.tsx:904,1147`).
- **Benchmark** de busca embutido para comparar estrategias (`knowledge-benchmark.ts`).

> [!NOTE]
> HyDE, chunking agentic e benchmark usam Claude (`ANTHROPIC_API_KEY`), alem da chave OpenAI usada para os embeddings.

### Memoria

O agente mantem uma **memoria de trabalho** em `~/.lionclaw/MEMORY.md`, injetada em todo prompt. Ela e organizada em quatro secoes e e atualizada por compactacao.

A **compactacao** (`memory-pipeline.ts` `runCompaction`) resume e consolida o historico. Ela e disparada manualmente, na troca de orquestrador, e na rotacao de sessao do Telegram - **nao ha cron**. Roda na assinatura/credencial do orquestrador ativo (a mesma que o chat usa), com a Anthropic API key (Sonnet 4.6) so como fallback de ultimo recurso. A pagina **Cerebro** (MemoryPage) permite inspecionar e editar a memoria.

Ver tambem [Dreaming](#dreaming-manutencao-automatica-de-memoria), que faz manutencao automatica REMOVE/UPDATE da memoria.

### Memory Graph

O **Memory Graph** (mgraph) e um vault de notas com relacionamentos, com pagina **Graph** dedicada (`mgraph-engine.ts`, `GraphPage.tsx`). E desligado por padrao; o toggle fica em Settings e **exige reiniciar o app** para valer (`SettingsPage.tsx:490,558`). Quando ligado (`mgraph_mode=true`), o MCP `graph-search` fica ativo.

O graph tambem ingere documentos (`graph-ingest.ts`): PDF, audio, video e URLs, com OCR, STT (transcricao) e ffmpeg. A ingestao de URL tem protecao contra SSRF. Depende das mesmas dependencias de midia (ffmpeg, STT) e so roda com `mgraph_mode=true`.

### Skills

Skills sao instrucoes em Markdown com frontmatter. O MCP `skills` expoe `list_skills`, `load_skill` e `get_skill_metadata`. Agentes com skills vinculadas recebem o MCP automaticamente.

### Enrich

Fluxo conversacional de duas fases para melhorar uma SPEC antes da implementacao:

1. Validator: cruza SPEC, PRD e codigo existente.
2. Enricher: adiciona edge cases, estados de UI, fluxos alternativos, tratamento de erros e permissoes.

### Harness

O **HarnessEngine** e o motor standalone do loop Planner -> Coder -> Evaluator (`harness-engine.ts`). Ele NAO e uma pagina navegavel na Sidebar; e um motor interno reusado pelos pipelines: as fases Planner, Coder e Evaluator de todos os pipelines (dev, feature, security, architecture-review, development-v2) sao executadas por esse mesmo HarnessEngine compartilhado (`pipeline-engine/index.ts`). O Coder implementa, o Evaluator valida contra criterios, e o loop repete ate o numero maximo de rounds.

### Scheduler e Tasks

Duas coisas diferentes:

- **Scheduled Tasks** (IA agendada): scheduler baseado em `cron-parser` que roda agentes em horario. Os cron sao avaliados em **UTC** (a UI converte do horario local para UTC), com poll a cada 30s (`scheduler.ts:15,199,433`). As execucoes rodam em **modo silent** (sessao isolada, vista via "Ver Sessao"). Nao existe "executar agora" - voce pode **pausar/retomar** uma task e **revisar** runs (`scheduler.ts:30-32`, `ipc-handlers.ts:972-1055`). Inclui historico de runs, calendario, kanban e filtros.
- **Personal Tasks** ("Minhas Tasks"): um kanban manual de to-do, **sem IA** (`TasksPage.tsx`).

### Canais (Telegram)

A pagina **Canais** integra o LionClaw a apps de mensagem. Hoje so o **Telegram** esta ativo; Slack, Discord e WhatsApp aparecem como "Em breve" (placeholders), com botao "Testar Conexao" (`ChannelsPage.tsx:171-190`).

O **Telegram** e uma bridge bidirecional via bot token, **single-user** (so o seu chat). Conversas sao roteadas para o orquestrador e retornam ao Telegram. E multimodal: aceita texto, **voz** (transcrita; exige `OPENAI_API_KEY`), fotos e documentos, e responde com texto, imagem e audio. Suporta comandos (`telegram-bridge.ts:117-211,395-448`). Setup: crie o bot no BotFather, pegue seu chat id no userinfobot e configure na pagina Canais.

### Vault

Vault com keychain do SO e fallback criptografado. A UI permite salvar, testar e apagar chaves conhecidas.

### CodeBurn

Dashboard de uso via CodeBurn embutido em terminal xterm.js (substitui a antiga tela Usage). O main process resolve o binario Node do sistema e executa `codeburn report`.

### Auth

Autenticacao local com bcrypt e TOTP. O app bloqueia a sessao em suspend e lock-screen. (A implementacao de TOTP e propria, sem `otplib`; `auth.ts:14-92`.)

---

## Permissoes

Configuravel em **Settings > Permissoes** (`SettingsPage.tsx:92-99,427-430`). A pagina tem dois blocos: o **toggle de bypass** e o **catalogo de ferramentas**.

> [!IMPORTANT]
> O **bypass total de permissoes vem LIGADO por padrao** (`db.ts:2515`). Com bypass ligado, o agente do **chat** executa acoes destrutivas (por exemplo `rm`, `sudo`, escrita em `.env`) **sem pedir confirmacao**. Desligue o toggle se quiser o guard com popups de confirmacao.

### Toggle de bypass

- Default: **ligado** (ausencia da chave = ligado). Mudar o toggle tem efeito imediato.
- O bypass e do guard de **chat** apenas. Ele **nao** afeta:
  - o **bloqueio total de git** (regra de produto independente, ver abaixo);
  - os **pipelines / harness / security**, que rodam com `PERM_BYPASS_NO_GUARD` e nem passam pelo guard de chat (`permission-profiles.ts:4-7`, `db.ts:2507-2509`). Desligar o bypass **nao** protege os pipelines.

### Catalogo de ferramentas

Cada ferramenta pode ser habilitada/desabilitada com nivel de risco (`PermissionsPage.tsx`, `db.ts:2665-2671`). Algumas vem **desligadas por padrao**: `WebSearch`, `WebFetch` e `NotebookEdit`. O `WebSearch` tem custo extra (~$0.01 por busca).

### Comandos Git bloqueados (deny total)

Comandos git que mudam o estado do repositorio sao **negados diretamente, sempre - mesmo com bypass ligado** (`permission-guard.ts:66-95,187-192`). A lista inclui: `commit`, `push` (e `push --force`), `reset`, `rebase`, `merge`, `rm`, `stash drop`, `tag`, `remote add/set-url/remove/rename`, `fetch --force`, `checkout -- <path>` e `clean -f`. O versionamento e **manual** - o LionClaw nunca commita por voce. Git read-only (`status`, `diff`, `log`) e permitido, e troca de branch (`git checkout main`, `git checkout -b`) nao e bloqueada.

### Acoes destrutivas e auditoria

Com o bypass **desligado**, acoes destrutivas exigem confirmacao via popup, com niveis de risco `medium`/`high`/`critical` (`permission-guard.ts:301-309,87-97`, `ConfirmDialog.tsx:11-21`). Durante a auditoria de seguranca, leitura direta de `.env*` e bloqueada: o agente deve verificar historico Git e `.gitignore` sem abrir secrets. Todas as tool calls geram audit trail.

---

## Arquitetura

```text
Renderer React + Vite
        |
        | Electron IPC via contextBridge
        v
Main Process Node.js + TypeScript
        |
        +-- Orchestrator
        +-- Agent Runtime Executors
        |     +-- cloud: Claude Agent SDK
        |     +-- local: Ollama, LM Studio, OpenAI-compatible
        |     +-- external: OpenRouter, OpenAI, custom HTTP
        |     +-- codex: OpenAI Codex CLI
        |
        +-- SQLite + sqlite-vec
        +-- PipelineEngine
        +-- HarnessEngine
        +-- KnowledgeEngine
        +-- Scheduler
        +-- MCP Manager
        +-- Telegram Bridge
        +-- Vault
```

Regras importantes:

- Renderer nunca acessa Node.js diretamente.
- Todo acesso a banco fica no main process.
- Todos os IPCs passam pelo preload.
- Todas as operacoes SQLite usam prepared statements.
- Segredos nunca ficam no banco nem em arquivos plaintext.
- MCPs rodam como subprocessos stdio.
- Pipelines gravam artefatos no projeto alvo, normalmente dentro de `.lionclaw/`.

---

## Boot Sequence

Sequencia do boot atual, na ordem real do `app.whenReady` (`electron/main/index.ts:984-1122`):

1. Registra handlers de excecao e shutdown e o protocolo `lionclaw-asset://`.
2. Cria arquivos base em `~/.lionclaw/` (`ensureLionClawFiles`).
3. Copia skills default se ainda nao existem (`copyDefaultSkills`).
4. Gera `CLAUDE.md` a partir de `SOUL.md`, `RULES.md`, `USER.md`, `MEMORY.md` e inicia o watcher desses arquivos.
5. Inicializa SQLite e aplica todas as migrations pendentes (atualmente ate **V114**).
6. Roda `seedToolDefaults`, `ensureAllSeedAgents` e `ensureDreamingSkillFrontmatter`.
7. Registra entradas do Vault para os providers externos.
8. Inicia Knowledge Bridge (UDS para o MCP subprocess).
9. Inicia watcher de ingestao graph quando `mgraph_mode=true`.
10. Instancia HarnessEngine e PipelineEngine e registra os IPC handlers.
11. Garante MCPs built-in (`ensureBuiltinMCPServers`).
12. Inicia o local IPC server (`startLocalIpcServer`) antes de spawnar os MCPs helper.
13. Restaura sessoes OAuth de MCP remoto a partir do Vault (`restoreHiggsfieldSessionFromVault`).
14. Inicia MCPs ativos (`startActiveMCPServers`).
15. Sincroniza o bloco `LIONCLAW_MANAGED` do Codex MCP config (`syncCodexMcpConfig`).
16. Descobre MCPs remotos do SDK em background (`discoverSDKMcpServers`).
17. Inicia o Scheduler.
18. Inicia o Telegram bot em background (fire-and-forget).
19. Cria a BrowserWindow e expoe a janela ao local IPC server (`registerWindowProvider`).
20. Dispara o boot-installer do Open Design em background (`ensureVendorReady`, idempotente).
21. Inicializa o auto-updater (somente fora de development).
22. Registra power monitor para auto-lock.

### Diretorio `~/.lionclaw`

```text
~/.lionclaw/
  SOUL.md
  RULES.md
  USER.md
  MEMORY.md
  BOOTSTRAP.md
  CLAUDE.md
  .claude/
    settings.json
  agents/
    <agent-id>/
      config.json
  skills/
  conversations/
  background/
  data/
    lionclaw.db
    sessions/
```

---

## MCP Servers

A pasta `mcp-servers/` traz **18 MCP servers standalone** (mais a lib interna `_shared/`). MCPs built-in sao registrados no banco no boot. Servidores que exigem chave podem ficar inativos ate a configuracao no Vault.

| ID | Ativo por padrao | Chaves | Uso |
|----|------------------|--------|-----|
| `memory-search` | Sim | `OPENAI_API_KEY`, `COHERE_API_KEY` opcionais | Busca em memoria semantica |
| `excalidraw` | Sim | Nenhuma | Diagramas e whiteboard |
| `local-llm` | Sim | Nenhuma | Ollama e modelos locais |
| `knowledge-base` | Sim | Nenhuma | Busca em documentos indexados |
| `skills` | Sim | Nenhuma | Carregamento de skills |
| `graph-search` | Condicional | Nenhuma | Knowledge graph quando `mgraph_mode=true` |
| `elevenlabs` | Nao | `ELEVENLABS_API_KEY` | Text-to-speech |
| `nano-banana` | Nao | `GOOGLE_GEMINI_API_KEY` | Geracao de imagens |
| `shopify` | Nao | Shopify | Integracao Shopify |
| `google-gmail` | Nao | Google OAuth | Gmail |
| `google-drive` | Nao | Google OAuth | Drive |
| `google-sheets` | Nao | Google OAuth | Sheets |
| `google-calendar` | Nao | Google OAuth | Calendar |
| `youtube` | Nao | Google OAuth | YouTube |

Helpers internos visiveis apenas para o orquestrador Codex (`visibleTo='codex-lion-only'`, seedados ativos, `seed-agents/index.ts:778-818`):

| ID | Uso |
|----|-----|
| `lionclaw-agents` | Expoe os sub-agentes do Lion ao Codex |
| `lionclaw-skills` | Expoe as skills do Lion ao Codex |
| `lionclaw-user-question` | Permite ao Codex fazer perguntas ao usuario |

### MCPs remotos (via mcp-remote)

Dois MCPs remotos (HTTP/SSE via `mcp-remote`) shipam no app como seed (`seed-mcps.ts:30-47`):

- `higgsfield`
- `blotato`

Auto-inject:

- `knowledge-base` e injetado quando o agente tem Knowledge Base habilitada e documentos indexados.
- `skills` e injetado quando o agente tem skills vinculadas.
- `local-agents` e injetado quando existe agente `runtime=local`/`external` (`orchestrator.ts:377-417`).
- `codex-agents` e criado **in-process** (sem pasta) quando existe agente `runtime=codex` ativo (`codex-agents-mcp.ts:34-35`).

---

## Comandos

| Comando | Descricao |
|---------|-----------|
| `npm run dev` | Inicia Electron + Vite em modo desenvolvimento |
| `npm run setup:voice-local` | Prepara Whisper local e FFmpeg para a plataforma atual |
| `npm run prepare:runtimes` | Prepara runtimes nativos por target/componente |
| `npm run verify:runtimes` | Verifica se os runtimes da plataforma atual existem |
| `npm run build` | Compila main e renderer |
| `npm run preview` | Preview do build Electron Vite |
| `npm run dist` | Build e empacotamento com electron-builder |
| `npm run dist:mac` | Empacota para macOS |
| `npm run dist:win` | Empacota para Windows |
| `npm run build:mcps` | Compila todos os MCP servers |
| `npm run build:excalidraw-bundle` | Gera bundle do Excalidraw |
| `npm run rebuild:electron` | Rebuild de `better-sqlite3` e `node-pty` para Electron |
| `npm run rebuild:node` | Rebuild de `better-sqlite3` e `node-pty` para Node |
| `npm run typecheck` | TypeScript geral |
| `npm run typecheck:main` | TypeScript main process |
| `npm run typecheck:renderer` | TypeScript renderer |
| `npm run test` | Vitest |
| `npm run test:watch` | Vitest em watch |

---

## Estrutura do Projeto

```text
LionClaw/
  electron/
    main/
      index.ts
      orchestrator.ts
      agent-runtime/
      pipeline-engine/
      harness-engine.ts
      security-audit-runner.ts
      repo-profiler.ts
      codex-bridge.ts
      codex-windows-prep.ts
      codeburn-pty.ts
      cartesia-engine.ts
      voice-engine.ts
      dreaming-gate.ts
      dreaming-turn-engine.ts
      agent-sync.ts
      memory-pipeline.ts
      mgraph-engine.ts
      graph-ingest.ts
      permission-guard.ts
      db.ts
      ipc-handlers.ts
      mcp-manager.ts
      knowledge-engine.ts
      scheduler.ts
      telegram-bridge.ts
      vault-registry.ts
      open-design/
      seed-agents/
    preload/
      index.ts
  src/
    App.tsx
    hooks/
      useVoiceConversation.ts
    pages/
      ChatPage.tsx
      SubAgentsPage.tsx
      PipelinePage.tsx
      KnowledgePage.tsx
      SettingsPage.tsx
      VaultPage.tsx
      PermissionsPage.tsx
      MemoryPage.tsx
      GraphPage.tsx
      ChannelsPage.tsx
      TasksPage.tsx
      SchedulerPage.tsx
    components/
      chat/
      agents/
      pipeline/
      settings/
    stores/
      app-store.ts
      chat-store.ts
      pipeline-store.ts
    types/
      index.ts
      pipeline.ts
  mcp-servers/
  resources/
  scripts/
  tests/
```

---

## Empacotamento e Release

| Comando | Saida |
|---------|-------|
| `npm run dist:mac` | macOS `.dmg` (x64 + arm64) |
| `npm run dist:win` | Windows `.exe` (NSIS, x64) |

> [!NOTE]
> **Nao ha target nem script de empacotamento para Linux** (`electron-builder.yml` so define `mac` e `win`; nao existe `dist:linux` em `package.json`). No Linux, rode a partir do source (`npm run dev` ou `npm run build`).

> [!IMPORTANT]
> O `dist:mac` empacota os dois targets darwin (x64 e arm64), entao a verificacao de runtimes (`verify:runtimes:mac`) exige binarios das duas arquiteturas; numa unica maquina ela falha sem o override `LIONCLAW_WHISPER_RUNTIME_DARWIN_*` (ver [Transcricao local > macOS](#macos)).

### Auto-update

O `electron-builder.yml` **nao tem bloco `publish:`** (sem feed de update configurado). Apesar do `auto-updater` ser inicializado em producao (`index.ts:1083-1117`), sem feed ele nao tem de onde baixar. Na pratica, **a atualizacao e manual** via [Atualizar da versao anterior](#atualizar-da-versao-anterior) (`git pull` + `npm install` + `rebuild:electron`). (confirmar com o time se vamos configurar `publish:` para esta release ou manter update manual.)

---

## Troubleshooting

### Chat nao funciona

Configure `ANTHROPIC_API_KEY` no Vault. Essa chave e obrigatoria para agentes Claude.

### OpenRouter falha

Verifique:

- `HARNESS_OPENROUTER_KEY` esta no Vault;
- a chave comeca com `sk-or-v1-`;
- o provider do agente e `OpenRouter`;
- a Base URL esta em `https://openrouter.ai/api/v1`;
- o teste de conexao no Vault passa.

### Open Design daemon nao sobe (`Falha ao iniciar sessao` na Fase 4)

Mensagens tipicas: `Open Design daemon did not become healthy in time` ou erro `NODE_MODULE_VERSION` nos logs do sidecar (`<projectPath>/.lionclaw/pipelines/development-v2/<runId>/open-design/runtime/logs/sidecar-*.log`).

Causa comum: drift de ABI do Node (modulos nativos como `better-sqlite3` compilados contra um Node diferente do atual). O boot-installer atual detecta esse cenario e reinstala automaticamente - **basta reiniciar o LionClaw**. Se mesmo assim falhar:

1. Confirme o Node (recomendado 24.x): `node --version`.
2. Confira o status do boot-installer no indicador "Open Design" da UI; clique **Tentar novamente** se estiver em failed.
3. Como ultima diagnose, rode `pnpm install --frozen-lockfile` dentro de `vendor/open-design/` no terminal e veja o stderr.

Paths uteis do Open Design (`open-design/paths.ts:30-43`):

- **Data dir do sidecar**: `<userData>/open-design/runtime/.od/`
- **Sentinela de install OK**: `<userData>/open-design/runtime/.install/lionclaw-install-ok`
- **Logs do sidecar**: `<projectPath>/.lionclaw/pipelines/development-v2/<runId>/open-design/runtime/logs/sidecar-*.log`

### Codex nao conecta

Verifique:

```bash
codex --version
```

Depois rode o login pelo app ou manualmente no terminal. Se a sua versao do CLI nao aceitar `codex login`, atualize:

```bash
npm install -g @openai/codex
```

Depois autentique com o comando indicado pelo proprio CLI e clique **Testar conexao** no LionClaw.

### Codex trava (hang) no chat e nas pipelines

Sintoma: o chat com orquestrador Codex SDK, ou uma fase de pipeline que roda agente `codex`, fica sem responder, sem streaming, ate estourar o timeout. Aparece depois de atualizar o Codex CLI para a `0.135.0`.

Causa: a versao `0.135.0` do Codex CLI quebra o runtime `codex` no LionClaw. A `0.128.0` funciona com o mesmo codigo.

Correcao: fixe o Codex CLI na `0.128.0`. Passo a passo para npm e Homebrew em [Versao do Codex CLI](#versao-do-codex-cli).

### Codex no Windows falha em patches

Use o Health Check do Pipeline. O preparo exige working tree limpo. Se houver mudancas locais, commit ou stash antes. Repos com submodules sao pulados por seguranca.

### `node-gyp` nao encontra o Visual Studio no Windows

Sintomas tipicos durante `npm install` ou `npm run rebuild:electron`:

```text
Error: Could not find any Visual Studio installation to use
    at VisualStudioFinder.fail (...\node_modules\node-gyp\lib\find-visualstudio.js)
...
node-gyp failed to rebuild '...\node_modules\node-pty'
Rebuild Failed
```

O modulo `node-pty` (e outros nativos como `better-sqlite3`, `keytar`, `sqlite-vec`) precisa ser compilado contra a versao interna de Node usada pelo Electron. No Linux/macOS o compilador C++ ja vem no sistema. No Windows, e necessario o **MSVC** instalado via Visual Studio Build Tools - e o `node-gyp` so reconhece versoes estaveis suportadas (15 / 2017, 16 / 2019, 17 / 2022).

#### Causas mais comuns

1. **Build Tools nao instalados.** Falta a workload C++.
2. **Apenas VS 2026 / versao 18 (preview) instalado.** Voce ve `C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools` no Locais de instalacao. O `node-gyp` que vem com o Electron deste repo nao conhece esse layout ainda e ignora a instalacao, retornando o erro acima. Esse e o caso mais sorrateiro: o instalador esta presente, mas o gyp nao enxerga.
3. **Build Tools instalados sem a workload "Desktop development with C++".** Faltam MSVC, Windows SDK ou CMake.
4. **`msvs_version` apontando pra versao errada.**

#### Solucao recomendada

Siga o passo a passo completo em [Setup Windows passo a passo](#setup-windows-passo-a-passo) (5 etapas: instalar VS 2022 17, marcar workload C++, marcar Spectre libs em Componentes individuais, configurar `GYP_MSVS_VERSION`, rodar `npm run rebuild:electron`).

Os erros mais comuns mapeiam para cada etapa pulada:

| Erro | Etapa que falta |
|------|-----------------|
| `Could not find any Visual Studio installation to use` | (1) VS 2022 nao instalado, ou so VS 18 preview presente |
| `error MSB8040: as bibliotecas com Mitigacoes de Spectre sao necessarias` | (3) componente individual Spectre nao marcado |
| `'msvs_version' is not a valid npm option` | (4) tentou `npm config set` em vez de env var / .npmrc |

#### Verificacoes uteis

```powershell
# Versao do node-gyp interno (Electron usa essa)
npx node-gyp --version

# Qual msvs_version o npm vai pedir
npm config get msvs_version

# Onde o Windows acha o compilador (deve mostrar algum cl.exe)
where /r "C:\Program Files (x86)\Microsoft Visual Studio" cl.exe

# Variavel setada pelo "Developer Command Prompt for VS 2022"
$env:VCINSTALLDIR
```

Se `cl.exe` nao aparece em nenhum lugar abaixo de `Microsoft Visual Studio\2022\`, a workload C++ nao foi marcada - abra o instalador, clique **Modificar** e marque "Desenvolvimento para desktop com C++".

#### E se eu so quiser manter a versao 18 preview?

Da pra funcionar, mas e fragil. Voce precisaria atualizar manualmente o `node-gyp` interno e exportar overrides toda vez:

```powershell
npm install --save-dev node-gyp@latest
$env:GYP_MSVS_VERSION="2026"
$env:GYP_MSVS_OVERRIDE_PATH="C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools"
npm run rebuild:electron
```

Nem todos os modulos nativos do stack respeitam o override (`better-sqlite3` e `sqlite-vec` ja deram problema). Pra evitar dor de cabeca, mantenha o 2022 instalado em paralelo e use-o como toolchain default.

### CodeBurn nao abre

Verifique:

- `npm install` foi executado;
- `node` esta no PATH do sistema;
- `node-pty` foi recompilado para Electron com `npm run rebuild:electron`.

### MCP nao inicia

Rode:

```bash
npm run build:mcps
```

Depois veja logs na pagina **Logs**.

### Knowledge Base nao retorna resultados

Verifique se os documentos estao com status `completed`. Para embeddings, o caminho recomendado e configurar `OPENAI_API_KEY` (`text-embedding-3-small`). O fallback Ollama exige um modelo que retorne **1536 dimensoes**; o default Ollama `nomic-embed-text` (768 dims) e **rejeitado** porque nao bate com a dimensao esperada (`embedding-provider.ts:89,111-117`).

### Erro de keytar no Linux

Instale:

```bash
sudo apt install libsecret-1-dev
```

Se o keytar ainda falhar, o app usa fallback criptografado local.

---

## Licenca

UNLICENSED - Proprietary (LionLabs)

## v3.5.0

Esta secao reune as features que entraram nesta release e ainda nao tinham entrada propria nas secoes acima. O que ja esta coberto em outras secoes (pipeline unificado, Development V2 + Open Design, Security e Architecture Review, voz/chat ao vivo, Dreaming, sincronizacao do orquestrador, Memory Graph, Knowledge Base) nao e repetido aqui.

### Repositorio no orquestrador (Repo Mode)

Vincula uma pasta de codigo local a uma conversa do chat e disponibiliza o code graph (CodeGraph) desse repositorio aos agentes, so para leitura, para que eles consultem a estrutura do codigo antes de `Glob`/`Grep`/`Read` brutos. A indexacao roda 100% local (provider CodeGraph via CLI, sem API externa) e o indice fica em `.codegraph/` dentro do proprio repositorio. Distinto do `graphify`, que e tooling de desenvolvimento do proprio LionClaw, e do `graph-search` do Memory Graph (`README.md:1250`).

- Como usar no chat: nos controles da conversa, "Vincular repositorio" abre o dialog de pasta do sistema, valida e canonicaliza o caminho (realpath + git toplevel) via `validateRepoRootPath` e anexa o repo a sessao (`src/components/chat/RepoSelectorControl.tsx:46`, `electron/main/repo-graph/validate-root.ts:49` chamado de `electron/main/repo-graph/engine.ts:158`, anexo da sessao em `electron/main/repo-graph/engine.ts:211`). O vinculo e 1:1 por conversa (re-anexar troca o repo) e "Remover" desfaz so naquela conversa.
- Consentimento explicito: criar ou atualizar o graph SEMPRE exige acao do usuario. Ao ativar um repo sem graph, um dialog oferece "Criar agora", "Agora nao" (suprime o aviso na sessao) e "Nao perguntar de novo neste repo" (flag global do repo). Agentes nao tem tool de build/update: o engine so expoe a visao de leitura (`asReader()`) ao caminho agent-facing, e build/update sao alcancaveis apenas pelos handlers IPC da UI (`electron/main/repo-graph/engine.ts:599`, `electron/main/ipc/repo-graph.ts:226`).
- Estado e badge no chat: uma badge mostra 8 estados (sem repo, graph ausente, indexando, pronto, usado neste turno, desatualizado, erro, runtime limitado), derivados em `badgeState()` (`src/stores/repo-graph-store.ts:240`, visuais em `src/components/chat/RepoGraphBadge.tsx:9`). "desatualizado" (stale) nunca bloqueia, apenas sinaliza que vale atualizar (`electron/main/repo-graph/engine.ts:240`); "runtime limitado" aparece quando o runtime ativo do chat nao suporta as tools `repo_graph_*` (flag por turno `markRuntimeLimited`, `src/stores/repo-graph-store.ts:237,249`).
- Tools dos agentes: 7 tools read-only `repo_graph_*` (status, search, minimal_context, impact, node, callers, callees) servidas pelo MCP `repo-graph` e despachadas ao RepoGraphReader do engine (`mcp-servers/repo-graph/src/index.ts:59`).
- Pagina Repositorios: ha uma area dedicada no menu lateral ("Repositorios") para gerenciar os repos registrados e ver metricas de economia (tool calls e tokens com e sem graph ativo) via `repo-graph:metrics` (`src/components/common/Sidebar.tsx:72`, `electron/main/ipc/repo-graph.ts:206`).

A superficie de preload e `window.lionclaw.repoGraph.*` (12 invokes + listener `onStatus` com cleanup; `electron/preload/index.ts:789`). Build e update rodam em background com run persistido em `repo_graph_runs`; o progresso chega pelo broadcast `repo-graph:on-status` (`electron/main/repo-graph/engine.ts:407`).

### CodeGraph

A peca que da ao Repo Mode o seu indice estrutural e o provider **CodeGraph**, que roda o CodeGraph como subprocesso de CLI (`@colbymchenry/codegraph`, pinado em `^0.9.9`). A lib embutida exige Node 22.5+ (`node:sqlite`) e o Electron 33 roda Node 20, entao o provider spawna o binario de `node_modules/.bin/codegraph` em vez de importar a lib (`electron/main/repo-graph/provider-codegraph.ts:6-21,81-96`, `package.json:39`). O indice fica em `<repo>/.codegraph/codegraph.db`, dentro da propria pasta do repositorio. Nao confundir com o grafo de desenvolvimento em `graphify-out/`.

- Onde fica: a pagina **Repositorios** na sidebar (`src/components/common/Sidebar.tsx:72`, `src/pages/RepositoriesPage.tsx`). La voce adiciona um repo, cria o indice (botao "Criar graph"), reindexa, faz update incremental ("Atualizar" = `codegraph sync`) e remove. Remover o repo do LionClaw nao apaga o `.codegraph/` local (`src/pages/RepositoriesPage.tsx:301`).
- No system prompt: quando o graph esta `ready` (ou `stale`), o app injeta uma secao condicional no system prompt anunciando as tools e pedindo usar `repo_graph_search`/`repo_graph_minimal_context` antes de busca bruta no repo (`electron/main/prompt-builder-repo-graph.ts:60-105`). Sem repo ativo o prompt fica byte-identico (zero overhead): `appendRepoGraphSection` retorna o prompt inalterado quando `getRepoGraphPromptSection()` e vazio (`electron/main/prompt-builder-repo-graph.ts:124-143`).
- Consentimento estrutural (Reader/Writer): o agente recebe apenas a visao read-only (`engine.asReader()`); build e update (Writer) so existem nos handlers IPC da UI. Nenhum runtime alcanca escrita do graph (`electron/main/repo-graph/engine.ts:8-10,599-615`).
- Comandos da CLI mapeados: `status` (probe do indice), `query` (search/node), `callers`, `callees`, `impact`, `files`, `init --index`, `index --force` e `sync`; `node` e um wrapper de `query --json` com match exato de nome (`electron/main/repo-graph/provider-codegraph.ts:292,308-408`).
- Staleness: o graph fica `stale` quando o `HEAD`/worktree muda apos o ultimo index, mas continua consultavel (badge amarela; staleness nunca bloqueia). A pagina mostra "Economia com CodeGraph", comparando tool calls e tokens por turno com e sem o graph (`src/pages/RepositoriesPage.tsx:136-205`).

### Telegram: notify proativo

A secao **Canais (Telegram)** (`README.md:1101-1105`) ja cobre o bot bidirecional single-user e multimodal. O que e novo nesta release e o **push proativo**: a tool `telegram_notify(message)` deixa o orquestrador te avisar no Telegram quando voce esta longe do PC (tarefa concluida, gate aguardando decisao). Ela e exposta pelo seam compartilhado `lionclaw-pipeline-control` (registrado com `visibleTo: 'all'`), logo alcancavel pelos quatro runtimes pelo mesmo MCP que expoe as tools `pipeline_*` (`mcp-servers/lionclaw-pipeline-control/src/index.ts:276-281`, `electron/main/index.ts:797`).

- Gate anti-spam (armar/desarmar): por padrao o push fica **DESARMADO** (setting global `telegram:armed`; ausencia da chave = desarmado; `electron/main/db.ts:3124-3132`). So o **chip Telegram** no composer do chat (icone Megaphone/MegaphoneOff) arma o estado, fora do gate de sessao (`src/pages/ChatPage.tsx:852-866`), via os canais `tools:get-telegram-armed` / `tools:set-telegram-armed` (`electron/main/ipc/system.ts:208-222`) expostos como `window.lionclaw.tools.get/setTelegramArmed` (`electron/preload/index.ts:154-155`).
- Comportamento sem throw: desarmado, a tool retorna `{ sent: false, disarmed: true }` com instrucao em PT-BR para o agente pedir que voce acenda o icone; com o bot offline retorna `reason: 'bot-offline'`; armado e online, dispara `sendTelegramNotification` e retorna `{ sent: true }` (`electron/main/local-ipc/jsonrpc-methods.ts:1188-1218`).
- Push orchestrator-only: so o chat ativo empurra pelo seam compartilhado, nunca subagentes; o system prompt instrui o agente a respeitar `disarmed: true` em vez de insistir (`electron/main/prompt-builder.ts:308`).

Para receber avisos proativos, acenda o chip **Telegram** ao lado do chip Repo no chat. Separado disso, existe o `notifyDriveHandoff`, aviso de handoff do drive que so envia se a flag propria `notifyOnDriveHandoff` estiver ligada (`electron/main/telegram-bridge.ts:379-384`).

### Barra lateral de Atividade do orquestrador (Activity Log v2)

Painel lateral persistente no chat (`src/components/chat/ActivityPanel.tsx`) que mostra, agrupado por turno colapsavel, tudo que o orquestrador e seus sub-agentes executaram: chamadas de tool, sub-agentes e fases de pipeline/workflow, com detalhe e metricas. Fica no lado direito da pagina de Chat: colapsado vira um trilho fino com o icone Activity (botao flutuante no mobile) e abre sozinho na primeira atividade do turno. Cada bloco de turno traz titulo (primeira linha da mensagem do usuario), status agregado e totais (sub-agentes, tools, tokens, custo); abre em andamento e colapsa ao concluir.

- Sink central `recordActivity` (`electron/main/activity-log.ts:46`) emite o evento ao vivo e persiste no `activity_log` em try/catch (falha de DB nunca trava a UI). Instrumentado nos runtimes que dirigem o loop: Claude/orquestrador (`orchestrator.ts`), Claude-compat Z.ai/MiniMax (`claude-compat-sdk/index.ts`), Lion (`lion-sdk/stream-translator.ts`), Codex (`codex-sdk/stream-translator.ts`) e Kimi (`kimi-sdk/stream-translator.ts`).
- `deriveToolDetail` (`electron/main/activity-log.ts:129`) extrai o "o que chamou" por tipo de tool: arquivo (Read/Edit/Write/MultiEdit/NotebookEdit), comando (Bash), pattern (Grep/Glob), query (ToolSearch/WebSearch), url (WebFetch), descricao (Task) e um fallback generico para tools desconhecidas e MCP (nome com ":").
- Sub-agente exibe status em PT-BR, reloginho ao vivo (congela na duracao final), tokens in/out, custo e summary; tool de escrita ganha badge "alterou" vs "leu" (heuristica `isWriteTool`, `electron/main/activity-log.ts:78`). Fases de pipeline tem bloco proprio clicavel que abre o pipeline (via `project_id`, migration V81).
- Live update vs persistencia: o evento ao vivo viaja no proprio stream do chat como `StreamChunk { type: 'activity', activity: { ..., turnIndex } }`, emitido antes de qualquer escrita em disco (`electron/main/activity-log.ts:55`), sem canal IPC dedicado. A persistencia fica na tabela `activity_log` (migration V79, `electron/main/db-migrations/v79-activity-log.ts`), uma linha por `(session_id, turn_index, activity_id)` com upsert idempotente. Ao trocar de sessao o painel rehidrata via IPC `activity:get-blocks` (`electron/main/ipc/activity.ts`, exposto em `electron/preload/index.ts:50-53`); na compactacao (que cria sessao nova) os blocos sao zerados (clear-on-compaction, `src/stores/chat-store.ts`).

### Orquestrador dirigindo Pipelines

O orquestrador do chat pode CRIAR e DIRIGIR um pipeline de ponta a ponta, fazendo o papel do humano nas fases conversacionais. Voce conversa com o Lion ("quero construir tal feature"), ele oferece dirigir um pipeline e, com o seu ok, cuida das respostas, aprovacoes e gates por voce, narrando o progresso no chat. E aditivo sobre o pipeline existente (nao altera o pipeline-engine): as tools `pipeline_*` sao anunciadas ao orquestrador (Claude, Codex, Lion) e servidas pelo seam compartilhado `lionclaw-pipeline-control` (MCP registrado com `visibleTo: 'all'`, `mcp-servers/lionclaw-pipeline-control/src/index.ts:13`; anuncio canonico em `buildPipelineControlSection`, `electron/main/prompt-builder.ts:296-316`), um coordenador event-driven (`PipelineDriveCoordinator`, assina o bus de eventos do pipeline e enfileira um turno do orquestrador a cada estado acionavel, sem polling; `electron/main/pipeline-drive-coordinator.ts:794`) e estado persistido em `config.drive` (`DriveState`, `src/types/index.ts:2603-2639`).

- Inicio: o orquestrador chama `pipeline_create(projectPath, pipelineType, name, brief, drive?)` com `drive:"semi"|"full"` para criar e dirigir num passo, ou `pipeline_drive(id, mode)` para assumir um pipeline ja existente (`electron/main/prompt-builder.ts:302-303`, `electron/main/pipeline-control-core.ts:502-576`).
- Autonomia (semi/full): em `semi` ele escala os control gates (PRD, SPEC, validacao de sprints) com `pipeline_escalate` (resumo + pede seu ok) e conduz o resto; em `full` ele decide os gates lendo o artefato vs a intencao e so escala se divergir. Os gates de decisao do humano (o design no Development V2 e a escolha de alvo no Architecture Review) sao SEMPRE seus, mesmo no full (`electron/main/prompt-builder.ts:312`).
- Fases requiresHuman: o drive cede o volante (handoff temporario) e retoma sozinho na fase seguinte quando voce conclui.
- Resiliencia: no restart do app, drives que estavam dirigindo viram `awaiting-human` (nao retomam sozinhos) e pedem retomada no chat (`recoverInterruptedDrives`, `electron/main/pipeline-drive-coordinator.ts:1352-1385`).

Na UI, o avanco aparece no chat como um bloco de pipeline na barra de Atividade mais um chip indicador com relogio (`src/components/chat/BackgroundPipeIndicator.tsx`). Voce intervem a qualquer momento respondendo direto no chat (retoma o drive parado) ou pelos botoes do header do Pipeline (`src/components/pipeline/DriveControls.tsx`): Retomar, Parar e Assumir (handoff permanente que desliga o orquestrador daquele pipeline). O seletor semi/full fica no card do pipeline ativo na barra de Atividade. Os canais `drive:get-state | start | assumir | stop | resume | set-mode` cobrem essas acoes (`electron/main/ipc/drive.ts:31-179`).

### Workflows Dinamicos

Orquestra entregas de feature de ponta a ponta rodando um `workflow.js` sandboxado que coordena subagents. O script roda fora do processo principal em `utilityProcess.fork` dentro de um contexto `vm` limpo, sem acesso ao DOM nem ao global do host (`electron/main/dynamic-workflows/workflow-sandbox.ts:357`, `workflow-sandbox-child.ts:413`). O template embutido `adversarial-feature-delivery` (`electron/main/dynamic-workflows/templates/adversarial-feature-delivery.ts:7-11,413-415`) divide o run em tres fases: Planejamento (Sprint Planner -> 3 plan-validators adversariais em paralelo -> re-plan limitado), Desenvolvimento (por sprint, na ordem: coder especialista -> validadores adversariais em paralelo -> fix loop limitado com um refuter read-only que descarta ruido por evidencia) e Entrega (gate aprovado pelo humano ou pelo orquestrador, conforme a autonomia). Cada papel e um seed agent do squad `dynamic-workflow` (`electron/main/seed-agents/index.ts:393-406`).

- Como usar / onde fica: aba "Workflows Dinamicos" na sidebar (`src/components/common/Sidebar.tsx:71`, `src/App.tsx:199`). Em "Novo Workflow" voce informa o `projectPath` e cola/aponta a SPEC (texto ou arquivo `.md`), escolhe a politica de gate (Humano aprova / Orquestrador decide / Automatico (checks)) e a autonomia (`semi` default ou `full`) (`src/components/dynamic-workflow/NewDynamicWorkflowModal.tsx:44-48,81-83`). O proprio orquestrador do chat tambem cria e dirige runs pelas tools `dynamic_workflow_*`.
- Conducao por chat (Maestro): a tela do run tem o chat do Maestro a esquerda; falar com ele o roda de verdade e ele AGE pelas tools de conducao (aprovar gate, intervir, replanejar) conforme a autonomia (`electron/main/dynamic-workflows/run-maestro-chat.ts:4-15`).
- Cockpit: a direita, abas lazy Stream, Nodes, Artefatos, Custo, Manifest e Linha do tempo (`src/components/dynamic-workflow/DynamicWorkflowRunView.tsx:70`).
- Nunca perde trabalho: journal ordenado de chamadas (`appendJournalEntry`/`listJournalEntries`/`truncateJournalFrom`, `electron/main/dynamic-workflows/workflow-runner.ts:300-305`), checkpoints por node e resume idempotente recuperam runs interrompidos (`recoverInterruptedRuns`, `electron/main/dynamic-workflows/workflow-runner.ts:3948`); o codigo vive numa worktree dedicada por run, com sprints sequenciais (`electron/main/dynamic-workflows/workflow-worktree.ts:137`). Deletar e a unica acao destrutiva e pede confirmacao; Abortar so para e preserva tudo (`src/pages/DynamicWorkflowPage.tsx:158-180`).

O namespace IPC `dynamic-workflow:*` fica no preload (`electron/preload/index.ts:822-863`).

### Kimi (K2.7) como runtime CLI nativo

O runtime `kimi` roda agentes pela CLI nativa do Kimi (Moonshot) usando a sua assinatura: o LionClaw aproveita a sessao do `/login` do proprio CLI, sem API key separada (`electron/main/agent-runtime/kimi-availability.ts:270-294`). E um runtime "Campo B" (o CLI dirige o loop agentico): o executor faz spawn de `kimi acp`, conduz o handshake e o `session/prompt` via protocolo ACP e auto-responde permissoes, traduzindo os eventos ao vivo para os callbacks canonicos do agent-runtime (`electron/main/agent-runtime/execute.ts:98-99`, `electron/main/kimi-acp/acp-driver.ts:1-21`). E auth full assinatura: nao ha fallback por api-key; sem login o run falha com erro claro em vez de custo silencioso de US$ 0.

- Modelo: unico, `kimi-code/kimi-for-coding`, rotulado "Kimi K2.7 Code" (id namespaced exigido pelo CLI 0.15.0; `src/constants/kimi-models.ts:17-37`).
- Custo: estimativa PAYG-equivalente marcada `subscription-equivalent-payg`, calculada dentro do executor (`electron/main/agent-runtime/kimi-executor.ts:341-380`), no mesmo padrao do MiniMax Token Plan.
- Concorrencia: pool limitado de subprocessos `kimi acp` (`acquireKimiSlot`, `electron/main/agent-runtime/kimi-executor.ts:164-171`); um 429/quota degrada so aquele run, classificado como `KimiQuotaError` (`electron/main/agent-runtime/kimi-executor.ts:390-392`, definido em `electron/main/agent-runtime/kimi-concurrency.ts`), sem derrubar os demais.
- Tools: expostas ao CLI por uma bridge HTTP-MCP em loopback apenas no perfil agent-scoped; runs de pipeline e one-shot rodam sem tools externas (`electron/main/agent-runtime/kimi-executor.ts:229-240`).
- Onde fica na UI: card "Kimi CLI" em Settings > Provedores externos (`src/components/settings/ExternalProvidersPanel.tsx:195`), com status de instalacao/login, botao "Conectar Kimi" (device-auth via browser), "Testar conexao" e path custom do binario. Por agente, escolha o runtime "Kimi (assinatura via CLI)" no seletor de Runtime do formulario de sub-agente (`src/components/agents/AgentFormModal.tsx:815`). Os 4 canais IPC `kimi:*` (status, test, open-login, set-binary-path) ficam em `window.lionclaw.kimi` (`electron/preload/index.ts:690-695`).

Distinto do provider "Kimi (Moonshot)" OpenAI-compat do Lion-SDK / runtime `external` (HTTP por API key, `src/components/agents/AgentFormModal.tsx:64`) ja citado em outras secoes: este e um runtime CLI nativo com executor proprio.

### Codex oficial (App Server / novo SDK)

Alem do bridge legado (`legacy-bridge`, default) ja documentado na secao **Codex CLI**, o LionClaw tem um segundo driver para o runtime Codex: o `official-app-server`, que sobe um processo `codex app-server` por escopo de sessao e fala JSON-RPC sobre stdio (`initialize`/`initialized`, `thread/start`, `turn/start`, `turn/interrupt`, etc.), traduzindo os eventos do App Server de volta para o contrato congelado `CodexStreamCallbacks`/`CodexResponse` (`electron/main/codex-runtime/official-app-server-driver.ts:1`). A escolha entre os dois drivers vive em `getActiveCodexImplementation`, consumida por `createCodexDriver(...)`: com a flag desligada (padrao) ela sempre resolve o legacy-bridge (`electron/main/codex-runtime/factory.ts:21,34-38`). Como o bridge legado, o driver oficial usa a assinatura ChatGPT via OAuth do CLI (`codex login`), sem API key separada.

A selecao e por superficie e default-OFF, lida centralmente de 5 settings (`electron/main/codex-runtime/official-config.ts:59`):

| Setting | Default | O que faz |
|---------|---------|-----------|
| `codexOfficialEnabled` | `false` | Liga o driver oficial. Desligado, todo o fluxo Codex e byte-identico ao legado. |
| `codexOfficialDriver` | `official-app-server` | Nome do driver. A variante `official-sdk-ts` existe como valor de setting/tipo mas ainda nao e implementada (a factory lanca `CodexOfficialNotImplementedError`, `electron/main/codex-runtime/factory.ts:43-45`); a UI nao a expoe. |
| `codexOfficialSurfaces` | `` (vazio = todas) | CSV das superficies que usam o oficial: `chat`, `pipeline`, `one-shot`, `codex-agents-mcp`, `agent-scoped`. |
| `codexOfficialFallbackToBridge` | `true` | Se a criacao da sessao oficial falhar, cai para o bridge (`electron/main/agent-runtime/codex-session-factory.ts:275`). |
| `codexOfficialCanaryPercent` | `0` | Percentual de canary, apenas persistido/reservado. Ainda nao gateia a selecao: `isSurfaceOfficial` so olha `enabled` + `surfaces` e nao consome o canary (`electron/main/codex-runtime/official-config.ts:82-88`). |

Na UI fica em **Settings > Provedores externos > Codex CLI**, bloco "Driver Codex (avancado)" (`src/components/settings/CodexSection.tsx:276`). Ele mostra o driver ativo, fallback on/off, a saude do CLI e uma probe dedicada do driver oficial (`checkCodexOfficial`, `electron/main/provider-availability.ts:451`), mais um toggle de dois botoes Bridge (legado) / Oficial (App Server) que liga/desliga o driver oficial (`src/components/settings/CodexSection.tsx:324-351`). A troca persiste pelo canal `settings:update` e vale no proximo run do Codex, sem reiniciar (`src/components/settings/CodexSection.tsx:119`). Desligar o oficial fecha as sessoes oficiais ativas (escopos nao-chat) antes de voltar ao bridge, sem migration (`electron/main/ipc/settings.ts:466`).

### Claude Code CLI (config/diagnostico)

O Claude e o runtime nativo do LionClaw: o SDK cloud usa o `cli.js` empacotado do `@anthropic-ai/claude-agent-sdk` e autentica pela assinatura via `claude login` (OAuth em `~/.claude`) ou por `ANTHROPIC_API_KEY` (env ou Vault). Por isso ele era o unico runtime sem menu de config. A secao **Claude Code CLI** em **Settings > Provedores externos** (`src/components/settings/ClaudeCodeSection.tsx`) da paridade com as secoes de Codex e Kimi: status, versao, modo de auth, testar conexao, conectar e path customizado do binario. Toda a deteccao de auth e read-only e segue a ordem real do SDK (`ANTHROPIC_API_KEY` no env, senao `~/.claude`, senao API key no Vault) (`electron/main/ipc/claude-cli.ts:40-51`).

- Status: mostra se o binario resolve ("Claude Code CLI nao resolvido" / "Resolvido mas sem auth" / "Conectado"), a versao lida do `package.json` ao lado do `cli.js`, o `authMode` (`oauth` / `api-key` / `none`) e o path resolvido (`claude-cli:status`, `electron/main/ipc/claude-cli.ts:81-93`).
- Testar conexao: roda o binario com `--version` (timeout 10s) e reporta versao + modo de auth, ou o erro real (pega o caso `ENOENT` de `cli.js` em outro HD) (`claude-cli:test`, `electron/main/ipc/claude-cli.ts:97-151`).
- Conectar Claude: abre um terminal externo rodando `claude login` para OAuth via browser (`claude-cli:open-login`, `electron/main/ipc/claude-cli.ts:160-200`); depois use "Testar conexao".
- Path customizado (opcional): grava a setting `claude_cli_binary_path`. `getClaudeCodeExecutablePath()` so honra esse path quando preenchido E existente em disco; campo vazio mantem a resolucao automatica byte-identica, e um path quebrado cai no fallback automatico sem brickar o runtime (`electron/main/pipeline-shared/sdk-bootstrap.ts:45-68`). Util quando o `cli.js` empacotado nao resolve sozinho (ex: `node_modules` em outro HD/SSD).

Os 4 canais `claude-cli:{status,test,open-login,set-binary-path}` sao expostos no renderer como `window.lionclaw.claudeCli` (`electron/preload/index.ts:700-705`).
