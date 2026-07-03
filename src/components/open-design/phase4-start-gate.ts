/**
 * phase4-start-gate.ts
 *
 * (A2-bis / A3) Decisao PURA do Phase4Container: dado o estado de boot/sessao e
 * os predicados canonicos do main (open-design:get-start-status), resolve se a
 * fase OD deve auto-iniciar a geracao, mostrar o CTA "Iniciar sessao de design"
 * ou apenas esperar (boot/sessao ainda nao prontos).
 *
 * Extraido para um modulo puro porque o ambiente de teste do vitest e `node`
 * (sem testing-library): o useEffect do componente consome esta funcao e o teste
 * exercita a logica direto, sem montar React.
 *
 * Contrato (decisao do dono, D-4 / A3):
 *  - SOB DRIVE ENGAJADO com o GO ainda pendente (driveEngaged && startPending):
 *    'show-cta'. NUNCA auto-dispara: so o clique do dono (ensureSession direto)
 *    ou o GO do orquestrador (que zera startPending no re-fetch) iniciam.
 *  - FORA de drive, ou drive parado/assumido (driveEngaged false): 'auto-ensure'
 *    quando boot e sessao estao prontos (fluxo humano intocado).
 *  - boot install nao pronto, sessionConfig ausente, ou bootstrap fora de 'idle':
 *    'wait' (nada a decidir ainda).
 *
 * Anti-race de boot (TOCTOU): o canal get-start-status e um fetch async paralelo
 * aos fetches de bootInstall/sessionConfig. Enquanto ele NAO resolveu
 * (startStatusLoaded false), NUNCA retornar 'auto-ensure' — devolver 'wait'. O
 * autostart config-only semeia sessionConfig de proposito (drive-autostart.ts),
 * entao bootInstallReady + sessionConfigPresent + bootstrapIdle podem ficar todos
 * true antes de driveEngaged chegar; sem essa guarda o componente auto-iniciaria a
 * geracao sob drive (viola A3). "Engajado-ate-provar-contrario" ate o canal
 * responder.
 *
 * `driveEngaged` vem APENAS do canal get-start-status (predicado canonico
 * isDriveEngaged). Nunca recomputar do drive-store.
 */

export type Phase4StartAction = 'auto-ensure' | 'show-cta' | 'wait';

export interface Phase4StartGateInput {
  /** isDriveEngaged do main (driver === 'orchestrator' && status !== 'stopped'). */
  driveEngaged: boolean;
  /** isDriveStartPending do main (drive engajado E GO ainda nao dado). */
  startPending: boolean;
  /**
   * O canal get-start-status JA resolveu (driveEngaged/startPending sao confiaveis).
   * Enquanto false, nunca auto-iniciar: a decisao espera ('wait') ate o predicado
   * canonico chegar — anti-race de boot (TOCTOU). Ver doc do modulo.
   */
  startStatusLoaded: boolean;
  /** boot install do motor de design pronto. */
  bootInstallReady: boolean;
  /** sessionConfig presente (semeado pelo autostart ou pelo form humano). */
  sessionConfigPresent: boolean;
  /** estado do bootstrap no componente; so 'idle' habilita a decisao de inicio. */
  bootstrapIdle: boolean;
}

/**
 * Resolve a acao de inicio da fase OD. Funcao pura, sem efeitos colaterais.
 */
export function resolvePhase4StartAction(input: Phase4StartGateInput): Phase4StartAction {
  const {
    driveEngaged,
    startPending,
    startStatusLoaded,
    bootInstallReady,
    sessionConfigPresent,
    bootstrapIdle,
  } = input;

  // Pre-condicoes de "ha o que iniciar": sem boot pronto / sem sessionConfig /
  // bootstrap nao-idle, nao ha decisao a tomar ainda.
  if (!bootInstallReady || !sessionConfigPresent || !bootstrapIdle) {
    return 'wait';
  }

  // Anti-race de boot (TOCTOU): enquanto o canal get-start-status NAO resolveu,
  // driveEngaged/startPending ainda sao os defaults e NAO refletem o main. Nunca
  // auto-iniciar nesse estado (auto-iniciaria sob drive antes do GO = viola A3);
  // esperar o predicado canonico chegar. So 'show-cta' nao depende disso (e a
  // direcao segura), mas como o sinal ainda nao chegou, 'wait' cobre os dois.
  if (!startStatusLoaded) {
    return 'wait';
  }

  // Drive engajado com GO pendente: NAO auto-dispara; mostra o CTA. O GO do
  // orquestrador (re-fetch zera startPending) ou o clique do dono iniciam.
  if (driveEngaged && startPending) {
    return 'show-cta';
  }

  // Fora de drive (ou drive parado/assumido, ou GO ja dado): auto-inicia.
  return 'auto-ensure';
}
