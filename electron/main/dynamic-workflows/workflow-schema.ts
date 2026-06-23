/**
 * workflow-schema.ts (SPEC-010 S08)
 *
 * Camada de structured output do runner dinamico (SPEC 2.3, 8.7, AC-6). O schema
 * NAO vive no `agent-runtime` (`AgentExecutionRequest` nao tem `outputSchema`):
 * fica aqui, no wrapper do dynamic-workflow, que monta o prompt e valida o
 * retorno. Duas estrategias por runtime (matriz 8.7):
 *
 *  - Claude-compatible (cloud/zai/minimax-tp): FORCED structured-output tool via
 *    MCP stdio onde ha canal, validado na camada de TOOL-CALL, com retry guiado
 *    do modelo no mismatch (nao ha `tool_choice` forcado real, entao a validacao
 *    e na borda + reprompt);
 *  - codex/local/external: fallback PARSE + REPAIR de JSON (extrai o primeiro
 *    objeto JSON do texto, tenta consertar lixo comum) + reprompt guiado;
 *  - esgotou os retries -> erro `schema` (vira `failure_class: 'schema'` no
 *    classificador 10.4; AC-6: output fora do schema FALHA o node).
 *
 * Modulo PURO/folha: nao importa db.ts, executors nem o SDK. A "nova tentativa do
 * modelo" entra por INJECAO (`SchemaAttemptFn`): cada chamada devolve o texto cru
 * (e, opcionalmente, um objeto ja estruturado quando o runtime usou forced tool).
 * O validador de schema tambem e injetado (`SchemaValidator`) para nao acoplar a
 * uma lib especifica; o default e um checador minimo de shape.
 *
 * specRefs: 2.3, 8.7 (linha Schema/structured output), 9 (custo agregado por
 *           attempt); AC-6. Risco: schema tratado como falha de primeira classe.
 */

/** Estrategia de schema por runtime (8.7). */
export type SchemaStrategy = 'forced-tool' | 'parse-repair';

/** Runtimes do universo de NODE (espelha AgentConfig['runtime']). */
export type SchemaRuntime =
  | 'cloud'
  | 'local'
  | 'external'
  | 'codex'
  | 'kimi'
  | 'zai'
  | 'minimax-tp';

/**
 * Mapeia runtime -> estrategia de schema (8.7). Claude-compatible tem canal de
 * tool-call (forced tool via MCP stdio); codex/local/external fazem parse+repair.
 */
export function schemaStrategyForRuntime(runtime: SchemaRuntime): SchemaStrategy {
  switch (runtime) {
    case 'cloud':
    case 'zai':
    case 'minimax-tp':
      return 'forced-tool';
    case 'codex':
    case 'kimi':
    case 'local':
    case 'external':
      return 'parse-repair';
  }
}

/** Resultado de uma validacao de schema (injetavel). */
export interface SchemaValidationResult {
  ok: boolean;
  /** Mensagens de erro legiveis (usadas no reprompt guiado). */
  errors: string[];
}

/**
 * Validador de schema injetavel. Recebe o valor JA parseado e o schema (shape
 * livre - JSON Schema, zod compilado, etc) e diz se bate. Default em
 * `minimalShapeValidator`.
 */
export type SchemaValidator = (
  value: unknown,
  schema: WorkflowOutputSchema,
) => SchemaValidationResult;

/**
 * Schema de saida que o node declara (referenciado por `schemaRef` no manifest;
 * o arquivo real e resolvido pela S09). Aqui modelamos o subset que o validador
 * minimo entende: tipo objeto + chaves obrigatorias. Schemas mais ricos passam
 * por um `SchemaValidator` customizado injetado.
 */
export interface WorkflowOutputSchema {
  /** Identificador do schema (so para mensagens/erros). */
  name?: string;
  /** Quando 'object', exige um objeto JSON no topo. */
  type?: 'object';
  /** Chaves obrigatorias no objeto de topo. */
  required?: string[];
}

/**
 * Converte um JSON Schema (draft-07, como os arquivos do pacote em `schemas/`)
 * no `WorkflowOutputSchema` que o validador minimo consome. So extrai o subset
 * que o `minimalShapeValidator` entende (tipo objeto de topo + chaves `required`);
 * o resto do JSON Schema (properties/enum/items) e ignorado pelo validador minimo
 * (um validador mais rico pode ser injetado a parte). PURO: nao toca disco.
 *
 * `name` cai no `title`/`$id` do schema, senao no `refName` (basename do arquivo)
 * passado pelo chamador, so para mensagens de erro. Retorna `null` quando o input
 * nao e um objeto JSON Schema reconhecivel (o chamador trata como "sem schema").
 */
export function jsonSchemaToOutputSchema(
  raw: unknown,
  refName?: string,
): WorkflowOutputSchema | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const required = Array.isArray(obj.required)
    ? obj.required.filter((k): k is string => typeof k === 'string')
    : [];
  const name =
    typeof obj.title === 'string'
      ? obj.title
      : typeof obj.$id === 'string'
        ? obj.$id
        : refName;
  // Tratamos qualquer schema de topo como objeto (os schemas do dominio sao todos
  // `type:'object'`); o validador minimo so sabe checar objeto + required.
  return {
    ...(name !== undefined ? { name } : {}),
    type: 'object',
    required,
  };
}

/**
 * Uma tentativa do modelo. `attemptIndex` 0-based; `feedback` traz os erros da
 * tentativa anterior para o reprompt guiado (vazio na primeira). Retorna o texto
 * cru e, quando o runtime usou forced tool, o objeto ja estruturado capturado na
 * camada de tool-call (`structured`).
 */
export interface SchemaAttemptOutput {
  /** Texto cru retornado pelo modelo (sempre presente). */
  text: string;
  /**
   * Objeto ja estruturado capturado na camada de tool-call (forced tool). Quando
   * presente, e usado direto (sem parse de texto). codex/local/external deixam
   * undefined.
   */
  structured?: unknown;
}

/** Funcao injetada que executa UMA tentativa do modelo (reprompt no feedback). */
export type SchemaAttemptFn = (params: {
  attemptIndex: number;
  feedback: string[];
}) => Promise<SchemaAttemptOutput>;

export interface ResolveSchemaOptions {
  runtime: SchemaRuntime;
  schema: WorkflowOutputSchema;
  attempt: SchemaAttemptFn;
  /** Tentativas TOTAIS (1 inicial + retries). Default 3 (1 + 2 retries). */
  maxAttempts?: number;
  validator?: SchemaValidator;
}

export interface SchemaSuccess {
  ok: true;
  value: unknown;
  /** Quantas tentativas foram necessarias (1-based). */
  attempts: number;
  strategy: SchemaStrategy;
}

export interface SchemaFailure {
  ok: false;
  /** Sempre 'schema' (alimenta failure_class 'schema' do classificador 10.4). */
  failureClass: 'schema';
  message: string;
  /** Erros da ULTIMA tentativa. */
  errors: string[];
  attempts: number;
  strategy: SchemaStrategy;
}

export type SchemaResolution = SchemaSuccess | SchemaFailure;

const DEFAULT_MAX_ATTEMPTS = 3;

/**
 * Extrai o PRIMEIRO objeto JSON balanceado de um texto livre (parse-repair).
 * Varre procurando `{`, conta chaves respeitando strings/escapes, e tenta
 * `JSON.parse` do trecho. Tolera prosa antes/depois e blocos markdown ```json.
 * Retorna `undefined` quando nao acha objeto parseavel.
 */
export function extractFirstJsonObject(text: string): unknown {
  if (!text) return undefined;

  // Tenta o texto inteiro primeiro (caso ja seja JSON puro).
  const trimmed = text.trim();
  const directCandidate =
    trimmed.startsWith('{') || trimmed.startsWith('[') ? trimmed : null;
  if (directCandidate) {
    try {
      return JSON.parse(directCandidate);
    } catch {
      // segue para a varredura balanceada.
    }
  }

  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          try {
            return JSON.parse(candidate);
          } catch {
            // objeto malformado: tenta a proxima abertura de chave.
            break;
          }
        }
      }
    }
  }
  return undefined;
}

/**
 * Validador minimo de shape (default). Verifica que o valor e objeto (quando
 * `type: 'object'`) e que todas as chaves `required` estao presentes. Schemas
 * mais ricos devem injetar um `SchemaValidator` proprio.
 */
export function minimalShapeValidator(
  value: unknown,
  schema: WorkflowOutputSchema,
): SchemaValidationResult {
  const errors: string[] = [];
  const wantsObject = schema.type === undefined || schema.type === 'object';

  if (wantsObject) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      errors.push('output esperado: objeto JSON no topo');
      return { ok: false, errors };
    }
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in obj)) {
        errors.push(`chave obrigatoria ausente: "${key}"`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Resolve o structured output de um node com retry guiado (AC-6). Determinista
 * dado o `attempt` injetado (que encapsula a aleatoriedade do modelo).
 *
 * Fluxo:
 * 1. estrategia por runtime (forced-tool vs parse-repair);
 * 2. para cada tentativa (ate maxAttempts): roda `attempt` com o feedback da
 *    anterior; obtem o valor (forced tool -> `structured` direto; senao parse do
 *    texto); valida; se ok -> success; senao acumula erros e re-tenta;
 * 3. esgotou -> failure com `failureClass: 'schema'`.
 *
 * Observacao: parse falho (nenhum JSON no texto) conta como erro de schema da
 * tentativa, alimentando o reprompt ("retorne SO o objeto JSON do schema X").
 */
export async function resolveStructuredOutput(
  options: ResolveSchemaOptions,
): Promise<SchemaResolution> {
  const strategy = schemaStrategyForRuntime(options.runtime);
  const validate = options.validator ?? minimalShapeValidator;
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);

  let lastErrors: string[] = [];

  for (let attemptIndex = 0; attemptIndex < maxAttempts; attemptIndex++) {
    const out = await options.attempt({ attemptIndex, feedback: lastErrors });

    // Valor candidato: forced tool entrega `structured`; senao parse do texto.
    let candidate: unknown;
    if (strategy === 'forced-tool' && out.structured !== undefined) {
      candidate = out.structured;
    } else {
      candidate = extractFirstJsonObject(out.text);
      if (candidate === undefined) {
        lastErrors = [
          `nenhum objeto JSON valido no output (schema "${options.schema.name ?? 'sem-nome'}")`,
        ];
        continue;
      }
    }

    const result = validate(candidate, options.schema);
    if (result.ok) {
      return {
        ok: true,
        value: candidate,
        attempts: attemptIndex + 1,
        strategy,
      };
    }
    lastErrors = result.errors;
  }

  return {
    ok: false,
    failureClass: 'schema',
    message: `output fora do schema apos ${maxAttempts} tentativa(s)`,
    errors: lastErrors,
    attempts: maxAttempts,
    strategy,
  };
}
