// SPEC-001 §12.7 (SP-11.6): shared base-URL normalization for Lion-SDK adapters.
//
// All adapters MUST strip a trailing `/v1` or `/v1/` before composing endpoints,
// so the same baseUrl works whether the user typed "http://localhost:1234" or
// "http://localhost:1234/v1" or "http://localhost:1234/v1/".

export function normalizeBaseUrl(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  // Strip trailing slash, then trailing /v1.
  return trimmed.replace(/\/+$/, '').replace(/\/v1$/, '');
}
