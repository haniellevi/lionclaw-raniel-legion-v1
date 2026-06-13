// SPEC-003 §9.4 lines 514-583: JSON Schema -> Google Schema converter for
// Vertex Gemini function declarations.
//
// LionClaw's `LION_TOOL_SCHEMAS` use a JSON-Schema-flavored shape (the same
// dialect Anthropic's tool input_schema uses). Google's `FunctionDeclaration`
// expects an OpenAPI-style `Schema` keyed by the `Type` enum. This file does
// the recursive translation WITHOUT mutating the source registry.
//
// Hard rules:
//   - ONLY these JSON Schema fields are forwarded:
//       type, description, enum, properties, required, items
//     Everything else (default, format, minimum, additionalProperties, ...)
//     is stripped silently. SPEC §9.4 lines 549-557.
//   - The converter is RECURSIVE: it walks `properties` (sub-object) and
//     `items` (array element schema). LION_TOOL_SCHEMAS contains nested
//     shapes like array -> object -> properties (`TodoWrite`) and
//     array -> object -> array -> object (`AskUserQuestion`) -- both must
//     round-trip without flattening. SPEC §9.4 lines 559-565.
//   - Empty tool list -> `config.tools` must be OMITTED, never sent as `[]`.
//     SPEC §9.4 lines 567-570.
//   - `toGoogleSafeName` is a passthrough today. Reserved for an adapter-local
//     reversible mapping if Google rejects uppercase function names in live
//     smoke; `LION_TOOL_SCHEMAS` keeps canonical names regardless. SPEC §9.4
//     lines 572-585.
//
// Used by:
//   - electron/main/lion-sdk/adapters/google-genai.ts (Sprint 2).
//   - electron/main/lion-sdk/adapters/__tests__/google-genai-schema.test.ts (Sprint 4).

import {
  Type,
  type FunctionDeclaration,
  type GenerateContentConfig,
  type Schema,
} from '@google/genai';

import type { LionToolSchema } from '../tool-registry';

// ---- Internal helpers ----

/**
 * Map a JSON Schema primitive `type` string to the Google `Type` enum value.
 *
 * `null` and unknown types fall through to `undefined` so the resulting Schema
 * omits the `type` field entirely (Google then treats it as a wildcard).
 */
function mapJsonTypeToGoogleType(jsonType: unknown): Type | undefined {
  if (typeof jsonType !== 'string') return undefined;
  switch (jsonType.toLowerCase()) {
    case 'string':
      return Type.STRING;
    case 'number':
      return Type.NUMBER;
    case 'integer':
      return Type.INTEGER;
    case 'boolean':
      return Type.BOOLEAN;
    case 'array':
      return Type.ARRAY;
    case 'object':
      return Type.OBJECT;
    default:
      return undefined;
  }
}

/**
 * Coerce arbitrary `enum` values into the `string[]` shape Google's Schema
 * requires. JSON Schema allows mixed scalar enums (numbers, booleans); Google
 * only accepts strings, so we stringify and drop nullish entries.
 */
function normalizeEnumValues(values: unknown): string[] | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const out: string[] = [];
  for (const v of values) {
    if (v === null || v === undefined) continue;
    out.push(String(v));
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Recursive JSON Schema -> Google Schema converter.
 *
 * Strips anything that is not in the SPEC §9.4 lines 549-557 allowlist:
 *   type, description, enum, properties, required, items.
 *
 * For object types we recurse into every `properties[key]`; for array types we
 * recurse into `items`. Required arrays are forwarded verbatim when they are a
 * `string[]`.
 */
export function convertJsonSchemaToGoogleSchema(node: unknown): Schema {
  if (node === null || typeof node !== 'object') {
    // Defensive: the SPEC never expects non-object schema nodes, but tool
    // authors occasionally hand-write bare booleans. Treat as empty schema.
    return {};
  }
  const src = node as Record<string, unknown>;
  const out: Schema = {};

  const googleType = mapJsonTypeToGoogleType(src.type);
  if (googleType !== undefined) {
    out.type = googleType;
  }

  if (typeof src.description === 'string' && src.description.length > 0) {
    out.description = src.description;
  }

  const normalizedEnum = normalizeEnumValues(src.enum);
  if (normalizedEnum) {
    out.enum = normalizedEnum;
  }

  if (Array.isArray(src.required)) {
    const requiredStrings = src.required.filter((r): r is string => typeof r === 'string');
    if (requiredStrings.length > 0) {
      out.required = requiredStrings;
    }
  }

  // Recurse into nested object properties.
  if (
    src.properties !== null &&
    typeof src.properties === 'object' &&
    !Array.isArray(src.properties)
  ) {
    const propsIn = src.properties as Record<string, unknown>;
    const propsOut: Record<string, Schema> = {};
    for (const [key, value] of Object.entries(propsIn)) {
      propsOut[key] = convertJsonSchemaToGoogleSchema(value);
    }
    out.properties = propsOut;
  }

  // Recurse into array element schema.
  if (src.items !== undefined && src.items !== null) {
    out.items = convertJsonSchemaToGoogleSchema(src.items);
  }

  return out;
}

// ---- Public API ----

/**
 * Optional function-name guard. Today it is a passthrough; reserved for an
 * adapter-local reversible mapping if Google rejects uppercase function names
 * in live testing (SPEC §9.4 lines 572-585). The rest of Lion-SDK keeps seeing
 * canonical `LION_TOOL_SCHEMAS` names; mapping stays local to this adapter.
 */
export function toGoogleSafeName(name: string): string {
  return name;
}

/**
 * Convert one Lion tool schema to a Google `FunctionDeclaration`.
 *
 * The Lion `input_schema` is `{ type: 'object', required?, properties }`,
 * which always maps to `Type.OBJECT` at the top level. We let the recursive
 * converter handle that without special-casing.
 */
export function convertLionToolToGoogleFunctionDeclaration(
  tool: LionToolSchema,
): FunctionDeclaration {
  const parameters = convertJsonSchemaToGoogleSchema(tool.input_schema);
  const decl: FunctionDeclaration = {
    name: toGoogleSafeName(tool.name),
    parameters,
  };
  if (typeof tool.description === 'string' && tool.description.length > 0) {
    decl.description = tool.description;
  }
  return decl;
}

/**
 * Build the `config.tools` payload from a Lion tool array.
 *
 * Returns `undefined` (NOT `[]`) when there are no tools, so the adapter can
 * omit `config.tools` entirely -- Vertex rejects empty `functionDeclarations`.
 * SPEC §9.4 lines 567-570.
 */
export function buildGoogleToolConfig(
  tools: LionToolSchema[] | undefined,
): GenerateContentConfig['tools'] | undefined {
  if (!tools || tools.length === 0) return undefined;
  const functionDeclarations = tools.map(convertLionToolToGoogleFunctionDeclaration);
  return [{ functionDeclarations }];
}
