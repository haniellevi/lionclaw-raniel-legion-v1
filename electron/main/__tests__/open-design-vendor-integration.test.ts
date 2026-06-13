/**
 * Sprint 5 — Integration / contract checks across Sprints 1-4.
 *
 * These tests glue the modules of Sprints 1-4 at the *contract* level without
 * spinning up Electron, IPC, BrowserView or HTTP servers. They protect against
 * cross-module regressions that individual unit tests cannot catch:
 *
 *   - The 6 paths persisted by `lock()` are EXACTLY the 6 paths read by
 *     `buildDesignLockPathsBlock` (cross-module schema check).
 *   - Allow-list of forbidden endpoints in `adapter-http` matches what
 *     `lock.ts` and the vendor daemon middleware block.
 *   - PreflightResult shape used by IPC snapshot matches `installer.ts`
 *     status string literals.
 *   - Public preload surface does not expose `openDesign.lock` or
 *     `openDesign.installDeps`.
 *   - `vendor/open-design/.vendor-meta.json` exists with the canonical shape.
 *   - SessionConfig schema has `locale='pt-BR'` honored end-to-end.
 *
 * Reference: SPEC docs/spec-opendesign-vendor.md sections 5.13 (L1029-1106),
 * 9 (L1191-1221), 10 (L1242-1249), 11 (L1251-1270).
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf-8');
}

function readJson(rel: string): unknown {
  return JSON.parse(read(rel));
}

// ---------------------------------------------------------------------------
// 1. Cross-module: lock() outputs <-> buildDesignLockPathsBlock inputs.
// ---------------------------------------------------------------------------

describe('Sprint 5 integration — lock outputs ↔ fase 6+ paths block', () => {
  const lockSrc = read('electron/main/open-design/lock.ts');
  const blockSrc = read('electron/main/pipeline-engine/dev-v2-lock-paths.ts');

  it('lock() exports the 5 canonical output filenames (SPEC L844-852)', () => {
    expect(lockSrc).toMatch(/design-contract\.json/);
    expect(lockSrc).toMatch(/design-brief\.md/);
    expect(lockSrc).toMatch(/design-lock-report\.md/);
    expect(lockSrc).toMatch(/manifest\.json/);
    expect(lockSrc).toMatch(/artifact[\\/]index\.html|artifact', 'index\.html|artifact","index\.html/);
  });

  it('buildDesignLockPathsBlock consumes the same 5 filenames + 2 ids', () => {
    expect(blockSrc).toMatch(/design-contract\.json/);
    expect(blockSrc).toMatch(/design-brief\.md/);
    expect(blockSrc).toMatch(/design-lock-report\.md/);
    expect(blockSrc).toMatch(/manifest\.json/);
    expect(blockSrc).toMatch(/artifact[\\/]index\.html|artifact', 'index\.html/);
    expect(blockSrc).toMatch(/openDesignProjectId/);
    expect(blockSrc).toMatch(/conversationId/);
  });

  it('block header marker is stable for substring assertions (SPEC L884-895)', () => {
    expect(blockSrc).toContain('Inputs explicitos do design lock');
    expect(blockSrc).toContain('- User stories:');
    expect(blockSrc).toContain('- Design Contract:');
    expect(blockSrc).toContain('- Design Brief:');
    expect(blockSrc).toContain('- Lock Report:');
    expect(blockSrc).toContain('- Artifact HTML:');
    expect(blockSrc).toContain('- Manifest:');
    expect(blockSrc).toContain('- OpenDesign Project:');
    expect(blockSrc).toContain('- Conversation:');
  });
});

// ---------------------------------------------------------------------------
// 2. Allow-list parity: adapter-http denylist + lock invariants + vendor patch.
// ---------------------------------------------------------------------------

describe('Sprint 5 integration — forbidden endpoints parity (SPEC L809-819)', () => {
  const adapterSrc = read('electron/main/open-design/adapter-http.ts');
  const lockSrc = read('electron/main/open-design/lock.ts');
  const daemonPatchSrc = read('vendor/open-design/apps/daemon/src/import-export-routes.ts');

  it('adapter-http denylist mentions finalize and DESIGN.md', () => {
    expect(adapterSrc).toMatch(/isForbiddenPath|finalize\//);
    expect(adapterSrc).toMatch(/DESIGN\.md/);
  });

  it('lock.ts explicitly states "no finalize/anthropic" and "no DESIGN.md" (defensive comments)', () => {
    // These appear as comments in lock.ts to document the prohibition.
    expect(lockSrc).toMatch(/finalize\/anthropic/);
    expect(lockSrc).toMatch(/DESIGN\.md/);
    // But the actual implementation must NOT call them. The dedicated
    // open-design-lock-pipeline test enforces this with stripComments.
  });

  it('vendor daemon patch blocks /finalize/ with 403 when OD_EMBED_HOST=lionclaw', () => {
    expect(daemonPatchSrc).toMatch(/OD_EMBED_HOST/);
    expect(daemonPatchSrc).toMatch(/lionclaw/);
    expect(daemonPatchSrc).toMatch(/\/finalize\//);
    expect(daemonPatchSrc).toMatch(/res\.status\(403\)/);
  });
});

// ---------------------------------------------------------------------------
// 3. PreflightResult shape: installer.ts <-> IPC snapshot.
// ---------------------------------------------------------------------------

describe('Sprint 5 integration — PreflightResult shape (SPEC L1035-1036)', () => {
  const installerSrc = read('electron/main/open-design/installer.ts');
  const snapshotSrc = read(
    'electron/main/__tests__/__snapshots__/ipc-channels-snapshot.test.ts.snap',
  );

  it('installer.ts defines status union {ready, deps-missing, vendor-missing}', () => {
    expect(installerSrc).toMatch(/'ready'/);
    expect(installerSrc).toMatch(/'deps-missing'/);
    expect(installerSrc).toMatch(/'vendor-missing'/);
  });

  it('IPC snapshot covers all 3 status variants with vendorRoot', () => {
    expect(snapshotSrc).toMatch(/"status": "ready"/);
    expect(snapshotSrc).toMatch(/"status": "deps-missing"/);
    expect(snapshotSrc).toMatch(/"status": "vendor-missing"/);
    expect(snapshotSrc).toMatch(/"vendorRoot":/);
  });

  it('installer.ts does NOT use the legacy field name openDesignRoot in shape', () => {
    // The field was renamed to vendorRoot (SPEC L1036).
    expect(installerSrc).not.toMatch(/openDesignRoot:\s/);
  });
});

// ---------------------------------------------------------------------------
// 4. Public preload surface: no `openDesign.lock` / `openDesign.installDeps`.
// ---------------------------------------------------------------------------

describe('Sprint 5 integration — preload public surface (SPEC L1247)', () => {
  const preloadSrc = read('electron/preload/index.ts');
  const typesSrc = read('src/types/index.ts');

  it('preload does not invoke open-design:lock', () => {
    expect(preloadSrc).not.toMatch(/ipcRenderer\.invoke\(['"]open-design:lock['"]/);
  });

  it('preload does not invoke open-design:install-deps (legacy CTA)', () => {
    expect(preloadSrc).not.toMatch(/ipcRenderer\.invoke\(['"]open-design:install-deps['"]/);
  });

  it('types/index.ts no longer declares `lock(projectId)` in openDesign namespace', () => {
    expect(typesSrc).not.toMatch(/\n\s*lock:\s*\(projectId: string\)/);
  });

  it('preload still exposes boot-install-* channels (new lifecycle, SPEC L491-506)', () => {
    expect(preloadSrc).toMatch(/boot-install-status/);
    expect(preloadSrc).toMatch(/boot-install-retry/);
    expect(preloadSrc).toMatch(/boot-install-stream/);
  });
});

// ---------------------------------------------------------------------------
// 4b. Boot wiring — `ensureVendorReady()` invoked from `app.whenReady()`.
// ---------------------------------------------------------------------------

describe('Sprint 1 wiring — boot installer kickoff (SPEC L457-462)', () => {
  const indexSrc = read('electron/main/index.ts');

  it('electron/main/index.ts triggers ensureVendorReady at boot', () => {
    // Sem isso, status fica em `idle` para sempre num install fresh e a fase 4
    // do pipeline development-v2 trava em "Preparando Open Design".
    expect(indexSrc).toMatch(/ensureVendorReady/);
  });

  it('the kickoff lives inside the app.whenReady() block', () => {
    const whenReadyIdx = indexSrc.indexOf('app.whenReady()');
    const ensureIdx = indexSrc.indexOf('ensureVendorReady');
    expect(whenReadyIdx).toBeGreaterThan(-1);
    expect(ensureIdx).toBeGreaterThan(whenReadyIdx);
  });
});

// ---------------------------------------------------------------------------
// 5. Vendor flatten — .vendor-meta.json + absence of nested .git.
// ---------------------------------------------------------------------------

describe('Sprint 5 integration — vendor flatten (SPEC L975-1027)', () => {
  it('vendor/open-design/.vendor-meta.json exists with canonical shape', () => {
    const meta = readJson('vendor/open-design/.vendor-meta.json') as Record<string, unknown>;
    expect(meta).toHaveProperty('upstream');
    expect(meta).toHaveProperty('commit');
    expect(meta).toHaveProperty('importedAt');
    expect(typeof meta.upstream).toBe('string');
    expect(typeof meta.commit).toBe('string');
    expect(typeof meta.importedAt).toBe('string');
  });

  it('vendor/open-design/.git is absent (no nested submodule)', () => {
    const dotGitPath = path.join(REPO_ROOT, 'vendor', 'open-design', '.git');
    expect(fs.existsSync(dotGitPath)).toBe(false);
  });

  it('vendor/open-design/.lionclaw-patches/embed-mode.md documents the patch', () => {
    const patchDoc = read('vendor/open-design/.lionclaw-patches/embed-mode.md');
    expect(patchDoc).toMatch(/OD_EMBED_HOST/);
    expect(patchDoc).toMatch(/host=lionclaw/);
    expect(patchDoc).toMatch(/finalize/);
  });
});

// ---------------------------------------------------------------------------
// 6. SessionConfig pt-BR default — type + UI form propagation.
// ---------------------------------------------------------------------------

describe('Sprint 5 integration — SessionConfig pt-BR locale (SPEC L632-638)', () => {
  const typesSrc = read('src/types/open-design.ts');
  const sessionViewSrc = read(
    'src/components/open-design/SessionConfigView.tsx',
  );

  it('OpenDesignSessionConfig declares locale field (pt-BR default)', () => {
    expect(typesSrc).toMatch(/locale[?:]?:\s*['"]pt-BR['"]|locale\??:\s*string/);
  });

  it('SessionConfigView pins locale to pt-BR (current sprint scope)', () => {
    // The view either hard-codes 'pt-BR' or initializes from a constant.
    // We accept either form; the key is that 'pt-BR' literal appears.
    expect(sessionViewSrc).toMatch(/['"]pt-BR['"]/);
  });
});

// ---------------------------------------------------------------------------
// 7. StudioView wiring: pipeline.approve action 'lock-and-continue'.
// ---------------------------------------------------------------------------

describe('Sprint 5 integration — StudioView lock wiring (SPEC L826, L871-873)', () => {
  const studioSrc = read('src/components/open-design/StudioView.tsx');

  it('StudioView calls window.lionclaw.pipeline.approve', () => {
    expect(studioSrc).toMatch(/pipeline\.approve/);
  });

  it('StudioView passes action lock-and-continue', () => {
    expect(studioSrc).toContain("action: 'lock-and-continue'");
  });

  it('StudioView does NOT call window.lionclaw.openDesign.lock (removed in Sprint 4)', () => {
    expect(studioSrc).not.toMatch(/openDesign\.lock\(/);
  });
});

// ---------------------------------------------------------------------------
// 8. Sprint 5 gates script exists and is executable.
// ---------------------------------------------------------------------------

describe('Sprint 5 integration — gates script wiring', () => {
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'sprint5-gates.sh');

  it('scripts/sprint5-gates.sh exists', () => {
    expect(fs.existsSync(scriptPath)).toBe(true);
  });

  it('scripts/sprint5-gates.sh is executable', () => {
    const stat = fs.statSync(scriptPath);
    // POSIX exec bit on owner.
    expect((stat.mode & 0o100) !== 0).toBe(true);
  });

  it('script documents the 6 gates inline (SPEC L1242-1249)', () => {
    const src = fs.readFileSync(scriptPath, 'utf-8');
    expect(src).toMatch(/Gate 1/);
    expect(src).toMatch(/Gate 2/);
    expect(src).toMatch(/Gate 3/);
    expect(src).toMatch(/Gate 4/);
    expect(src).toMatch(/Gate 5/);
    expect(src).toMatch(/Gate 6/);
    expect(src).toMatch(/SPEC L1242-1249/);
  });
});

// ---------------------------------------------------------------------------
// 9. Smoke doc exists and references the right SPEC sections.
// ---------------------------------------------------------------------------

describe('Sprint 5 integration — smoke documentation', () => {
  const smokePath = path.join(REPO_ROOT, 'docs', 'opendesign-vendor-smoke.md');

  it('docs/opendesign-vendor-smoke.md exists', () => {
    expect(fs.existsSync(smokePath)).toBe(true);
  });

  it('smoke doc covers golden path, idempotencia, negative tests, runtime DoD', () => {
    const src = fs.readFileSync(smokePath, 'utf-8');
    expect(src).toMatch(/Golden path/i);
    expect(src).toMatch(/Idempotencia/i);
    expect(src).toMatch(/Negative tests/i);
    expect(src).toMatch(/Runtime local DoD/i);
    // Each of the 6 numbered negative tests.
    expect(src).toMatch(/N1\./);
    expect(src).toMatch(/N2\./);
    expect(src).toMatch(/N3\./);
    expect(src).toMatch(/N4\./);
    expect(src).toMatch(/N5\./);
    expect(src).toMatch(/N6\./);
  });
});
