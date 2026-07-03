/**
 * dynamic-workflows/templates/index.ts
 *
 * Registry de templates + seeder do artefato CANONICO (SPEC 22.4: "templates sao
 * artefatos seed versionados no repo, `.lionclaw/workflow-templates/`, semver").
 *
 * O bundle (`adversarial-feature-delivery.ts`) carrega o conteudo literal; ESTE
 * modulo materializa o artefato em disco em
 * `<root>/workflow-templates/<name>/` com:
 *
 *   workflow.js
 *   workflow.manifest.json
 *   schemas/{scout,impl,validator,gate}.schema.json
 *   template.json            ({ name, version, description, contentHash })
 *
 * Disciplina de seed (padrao do dominio, espirito INSERT-only do
 * reconcileSeedAgent): SEED-IF-MISSING. A edicao do usuario sobrevive. Upgrade de
 * versao SO quando o artefato semeado esta INTACTO - detectado comparando o
 * `contentHash` gravado no template.json com o hash recomputado do conteudo ON
 * DISK. Se o usuario editou (hash diverge), o seeder NAO sobrescreve, mesmo com
 * uma versao bundled maior; apenas registra o conflito.
 *
 * `rootDir` e INJETAVEL (default: `getLionClawHome()`) para os testes semearem
 * num tmpdir. Chamada LAZY por builder/create (S13) - sem wire de boot, sem tocar
 * onboarding/index.ts (containment da onda).
 *
 * A skill `compose-workflow` citada em 22.4 e SCOPE FUTURO (R2-F1): com 1 unico
 * template, o builder o referencia direto pelo registry. A skill passa a fazer
 * sentido quando houver multiplos templates.
 *
 * ABI-safe: zero import de db.ts / better-sqlite3 / electron. So node:fs/node:path
 * + helpers puros do dominio.
 */

import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '../../logger';
import { getLionClawHome } from '../../paths';
import { sha256Hex } from '../workflow-context-bundle';
import {
  WORKFLOW_JS_SOURCE,
  WORKFLOW_MANIFEST,
  WORKFLOW_SCHEMAS,
  TEMPLATE_JSON,
  ADVERSARIAL_FEATURE_DELIVERY_NAME,
  ADVERSARIAL_FEATURE_DELIVERY_VERSION,
  type TemplateMetaJson,
} from './adversarial-feature-delivery';

const logger = createLogger('dynamic-workflow-templates');

/** Subpasta canonica dos templates dentro de `.lionclaw` (22.4). */
export const WORKFLOW_TEMPLATES_SUBDIR = 'workflow-templates';

/** Nomes canonicos dos arquivos do pacote do template no disco (3.2/22.4). */
export const TEMPLATE_WORKFLOW_JS_FILE = 'workflow.js';
export const TEMPLATE_MANIFEST_FILE = 'workflow.manifest.json';
export const TEMPLATE_META_FILE = 'template.json';
export const TEMPLATE_SCHEMAS_SUBDIR = 'schemas';

/**
 * Descritor de um template no registry: conteudo BUNDLED (literal) que o seeder
 * materializa. Tudo serializavel; o `contentHash` e derivado deste conteudo.
 */
export interface WorkflowTemplateDescriptor {
  name: string;
  version: string;
  workflowJs: string;
  manifest: unknown;
  schemas: Record<string, unknown>;
  meta: TemplateMetaJson;
}

/**
 * Registry de templates BUNDLED. Com 1 template (o oficial), o builder o
 * referencia direto. Novos templates entram aqui (e a skill `compose-workflow`
 * passa a escolher entre eles - 22.4).
 */
export const WORKFLOW_TEMPLATE_REGISTRY: WorkflowTemplateDescriptor[] = [
  {
    name: ADVERSARIAL_FEATURE_DELIVERY_NAME,
    version: ADVERSARIAL_FEATURE_DELIVERY_VERSION,
    workflowJs: WORKFLOW_JS_SOURCE,
    manifest: WORKFLOW_MANIFEST,
    schemas: WORKFLOW_SCHEMAS,
    meta: TEMPLATE_JSON,
  },
];

/** Busca um descritor pelo nome (default: o template oficial). */
export function getWorkflowTemplate(
  name = ADVERSARIAL_FEATURE_DELIVERY_NAME,
): WorkflowTemplateDescriptor | undefined {
  return WORKFLOW_TEMPLATE_REGISTRY.find((t) => t.name === name);
}

/**
 * Hash do CONTEUDO do pacote (determinismo: workflow.js + manifest + schemas
 * ordenados + name/version). E o mesmo calculo para o conteudo bundled e para o
 * conteudo lido do disco - assim "intacto" = hash on-disk == contentHash gravado.
 *
 * Serializacao canonica: manifest e cada schema via JSON.stringify com 2 espacos
 * (mesma forma que o seeder grava), chaves de schema ordenadas. workflow.js
 * normaliza CRLF -> LF para nao falsar o hash por fim de linha do checkout.
 */
export function computeTemplateContentHash(input: {
  workflowJs: string;
  manifestJson: string;
  schemas: Record<string, string>;
  name: string;
  version: string;
}): string {
  const schemaNames = Object.keys(input.schemas).sort();
  const schemaBlob = schemaNames
    .map((n) => `${n}\n${input.schemas[n]}`)
    .join('\n');
  const payload = [
    `name:${input.name}`,
    `version:${input.version}`,
    `workflow.js:\n${input.workflowJs.replace(/\r\n/g, '\n')}`,
    `manifest:\n${input.manifestJson}`,
    `schemas:\n${schemaBlob}`,
  ].join('\n---\n');
  return sha256Hex(payload);
}

/** Serializa o pacote bundled na MESMA forma que o seeder grava em disco. */
function serializeDescriptor(t: WorkflowTemplateDescriptor): {
  workflowJs: string;
  manifestJson: string;
  schemas: Record<string, string>;
} {
  const manifestJson = JSON.stringify(t.manifest, null, 2);
  const schemas: Record<string, string> = {};
  for (const [fileName, schema] of Object.entries(t.schemas)) {
    schemas[fileName] = JSON.stringify(schema, null, 2);
  }
  return { workflowJs: t.workflowJs, manifestJson, schemas };
}

/** Le o conteudo do template ja semeado no disco (para comparar/consumir). */
function readSeededContent(dir: string):
  | {
      workflowJs: string;
      manifestJson: string;
      schemas: Record<string, string>;
      meta: TemplateMetaJson & { contentHash?: string };
    }
  | null {
  const metaPath = join(dir, TEMPLATE_META_FILE);
  const jsPath = join(dir, TEMPLATE_WORKFLOW_JS_FILE);
  const manifestPath = join(dir, TEMPLATE_MANIFEST_FILE);
  if (!existsSync(metaPath) || !existsSync(jsPath) || !existsSync(manifestPath)) {
    return null;
  }
  let meta: TemplateMetaJson & { contentHash?: string };
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8')) as TemplateMetaJson & {
      contentHash?: string;
    };
  } catch {
    return null;
  }
  const workflowJs = readFileSync(jsPath, 'utf8');
  const manifestJson = readFileSync(manifestPath, 'utf8');
  const schemas: Record<string, string> = {};
  const schemasDir = join(dir, TEMPLATE_SCHEMAS_SUBDIR);
  if (existsSync(schemasDir)) {
    for (const f of readdirSync(schemasDir)) {
      if (!f.endsWith('.json')) continue;
      schemas[f] = readFileSync(join(schemasDir, f), 'utf8');
    }
  }
  return { workflowJs, manifestJson, schemas, meta };
}

/** Compara duas strings de versao SEMVER (a > b => positivo). Lida com x.y.z. */
export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/** Acao tomada pelo seeder para um template. */
export type TemplateSeedAction =
  | 'seeded'
  | 'up-to-date'
  | 'upgraded'
  | 'skipped-user-edited';

/** Resultado por template do seeder. */
export interface TemplateSeedResult {
  name: string;
  /** Diretorio canonico do template (consumido pelo builder). */
  dir: string;
  action: TemplateSeedAction;
  /** Versao agora presente no disco. */
  version: string;
}

/** Caminho canonico de um template (consumo direto sem semear). */
export function workflowTemplateDir(
  name: string,
  rootDir: string = getLionClawHome(),
): string {
  return join(rootDir, WORKFLOW_TEMPLATES_SUBDIR, name);
}

/** Grava (ou sobrescreve) o pacote de um template no disco, com contentHash. */
function writeTemplate(dir: string, t: WorkflowTemplateDescriptor): void {
  const { workflowJs, manifestJson, schemas } = serializeDescriptor(t);
  const contentHash = computeTemplateContentHash({
    workflowJs,
    manifestJson,
    schemas,
    name: t.name,
    version: t.version,
  });

  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, TEMPLATE_SCHEMAS_SUBDIR), { recursive: true });

  writeFileSync(join(dir, TEMPLATE_WORKFLOW_JS_FILE), workflowJs, 'utf8');
  writeFileSync(join(dir, TEMPLATE_MANIFEST_FILE), manifestJson, 'utf8');
  for (const [fileName, schemaJson] of Object.entries(schemas)) {
    writeFileSync(
      join(dir, TEMPLATE_SCHEMAS_SUBDIR, fileName),
      schemaJson,
      'utf8',
    );
  }
  const meta: TemplateMetaJson & { contentHash: string } = {
    ...t.meta,
    name: t.name,
    version: t.version,
    contentHash,
  };
  writeFileSync(
    join(dir, TEMPLATE_META_FILE),
    JSON.stringify(meta, null, 2),
    'utf8',
  );
}

/**
 * Semeia (seed-if-missing) os templates BUNDLED no diretorio canonico (22.4).
 * Idempotente. Regras:
 *  - ausente -> grava (action `seeded`);
 *  - presente e o hash on-disk == contentHash gravado (INTACTO):
 *      - versao bundled > on-disk -> sobrescreve (action `upgraded`);
 *      - senao -> nao toca (action `up-to-date`);
 *  - presente mas o hash on-disk != contentHash gravado (EDITADO pelo usuario) ->
 *      NAO sobrescreve (action `skipped-user-edited`), mesmo com versao maior.
 *
 * Retorna um resultado por template (inclui o `dir` canonico para o builder
 * consumir o artefato semeado).
 */
export function ensureWorkflowTemplatesSeeded(
  rootDir: string = getLionClawHome(),
): TemplateSeedResult[] {
  const results: TemplateSeedResult[] = [];

  for (const t of WORKFLOW_TEMPLATE_REGISTRY) {
    const dir = workflowTemplateDir(t.name, rootDir);
    const existing = readSeededContent(dir);

    if (!existing) {
      writeTemplate(dir, t);
      logger.info({ name: t.name, dir, version: t.version }, 'template semeado');
      results.push({ name: t.name, dir, action: 'seeded', version: t.version });
      continue;
    }

    // Hash do conteudo ON DISK (mesma forma de serializacao do bundle).
    const onDiskHash = computeTemplateContentHash({
      workflowJs: existing.workflowJs,
      manifestJson: existing.manifestJson,
      schemas: existing.schemas,
      name: existing.meta.name ?? t.name,
      version: existing.meta.version ?? t.version,
    });
    const recordedHash = existing.meta.contentHash;
    const intact = recordedHash !== undefined && recordedHash === onDiskHash;

    if (!intact) {
      // Usuario editou o artefato (ou seed legado sem contentHash): preserva.
      logger.info(
        { name: t.name, dir },
        'template editado pelo usuario; seed preservado (nao sobrescreve)',
      );
      results.push({
        name: t.name,
        dir,
        action: 'skipped-user-edited',
        version: existing.meta.version ?? t.version,
      });
      continue;
    }

    // Intacto: upgrade so quando a versao bundled e maior.
    if (compareSemver(t.version, existing.meta.version ?? '0.0.0') > 0) {
      writeTemplate(dir, t);
      logger.info(
        { name: t.name, dir, from: existing.meta.version, to: t.version },
        'template atualizado para nova versao bundled',
      );
      results.push({ name: t.name, dir, action: 'upgraded', version: t.version });
      continue;
    }

    results.push({
      name: t.name,
      dir,
      action: 'up-to-date',
      version: existing.meta.version ?? t.version,
    });
  }

  return results;
}

/**
 * Conteudo de um template SEMEADO, pronto para o builder consumir como
 * esqueleto/few-shot e fallback deterministico (S13). Garante o seed antes de
 * ler (idempotente). Retorna null se o template nao existe no registry.
 */
export interface SeededTemplate {
  name: string;
  version: string;
  dir: string;
  workflowJs: string;
  manifestJson: string;
  manifest: unknown;
  schemas: Record<string, string>;
}

export function loadSeededTemplate(
  name = ADVERSARIAL_FEATURE_DELIVERY_NAME,
  rootDir: string = getLionClawHome(),
): SeededTemplate | null {
  const descriptor = getWorkflowTemplate(name);
  if (!descriptor) return null;
  ensureWorkflowTemplatesSeeded(rootDir);
  const dir = workflowTemplateDir(name, rootDir);
  const content = readSeededContent(dir);
  if (!content) return null;
  let manifest: unknown;
  try {
    manifest = JSON.parse(content.manifestJson) as unknown;
  } catch {
    manifest = descriptor.manifest;
  }
  return {
    name,
    version: content.meta.version ?? descriptor.version,
    dir,
    workflowJs: content.workflowJs,
    manifestJson: content.manifestJson,
    manifest,
    schemas: content.schemas,
  };
}
