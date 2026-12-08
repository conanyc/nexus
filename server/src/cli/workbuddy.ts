/**
 * WorkBuddy custom model config (~/.workbuddy/models.json).
 *
 * Format (verified against WorkBuddy 5.12):
 *   - Root is either a bare array of model entries, or an object `{ models: [...], availableModels?: string[] }`.
 *   - Each entry carries its own endpoint and credential: `{ id, name, vendor, url, apiKey, api?, supports*… }`.
 *     `url` may be a bare base (`…/v1`) or the full endpoint (`…/v1/chat/completions`); the client normalizes it to
 *     `/chat/completions` before sending, so writing a base URL is enough.
 *   - WorkBuddy watches this file and reloads models on change; no restart is needed.
 *
 * Unlike Claude/Codex/Kimi, this is a per-model credential model: taking it over means rewriting every entry to the
 * gateway and importing each entry's real Key as a provider, not injecting a single base URL + key.
 *
 * This module is deliberately pure (string/JSON in, string/JSON out) so the rewrite rules can be unit-tested without
 * touching the user's disk or the database.
 */

export type WorkbuddyProtocol = 'openai' | 'responses' | 'anthropic';

export interface WorkbuddyModel {
  id?: string;
  name?: string;
  vendor?: string;
  url?: string;
  apiKey?: string;
  /** Upstream API flavor; `responses` selects the Responses API for a given entry */
  api?: string;
  [key: string]: unknown;
}

export interface WorkbuddyModelsFile {
  shape: 'array' | 'object';
  models: WorkbuddyModel[];
  /** Original root object, kept so unknown top-level fields survive a rewrite */
  root: Record<string, unknown> | WorkbuddyModel[];
}

/** Gateway path prefix dedicated to WorkBuddy; keeps usage attribution separate from Kimi on /openai */
export const WORKBUDDY_GATEWAY_PREFIX = '/workbuddy';
/** Base URL written into models.json (the client appends /chat/completions or /v1/responses) */
export const WORKBUDDY_GATEWAY_BASE_PATH = '/workbuddy/v1';

/**
 * Parse a models.json document. Returns null when the text is not JSON or the root shape is unusable,
 * so callers can report "file missing/corrupt" instead of silently writing a config that wipes the user's models.
 */
/**
 * Pull the JSON document out of captured output.
 * PowerShell may prepend or append CLIXML progress records and warnings, so neither end of the text is trusted;
 * the document is located by its first bracket and, if trailing noise remains, cut at the last closing bracket.
 */
function extractJsonDocument(raw: string): string | null {
  const start = raw.search(/[[{]/);
  if (start < 0) return null;
  const candidate = raw.slice(start).trim();
  try {
    JSON.parse(candidate);
    return candidate;
  } catch {
    /* trailing noise: cut it off below */
  }
  const end = Math.max(candidate.lastIndexOf(']'), candidate.lastIndexOf('}'));
  if (end <= 0) return null;
  const cut = candidate.slice(0, end + 1);
  try {
    JSON.parse(cut);
    return cut;
  } catch {
    return null;
  }
}

export function parseWorkbuddyModels(raw: string | null | undefined): WorkbuddyModelsFile | null {
  if (!raw || !raw.trim()) return null;
  const text = extractJsonDocument(raw);
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    const models = parsed.filter((m): m is WorkbuddyModel => !!m && typeof m === 'object' && !Array.isArray(m));
    return { shape: 'array', models, root: parsed as WorkbuddyModel[] };
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const models = Array.isArray(obj.models)
      ? obj.models.filter((m): m is WorkbuddyModel => !!m && typeof m === 'object' && !Array.isArray(m))
      : null;
    // An object without a models array is not a document we understand; refuse instead of guessing
    if (!models) return null;
    return { shape: 'object', models, root: obj };
  }
  return null;
}

/** Serialize back in the same shape, 2-space indent (matches what WorkBuddy writes itself) */
export function serializeWorkbuddyModels(file: WorkbuddyModelsFile): string {
  if (file.shape === 'array') return `${JSON.stringify(file.models, null, 2)}\n`;
  // Spread keeps the original key order; overriding `models` therefore does not move it to the end
  return `${JSON.stringify({ ...(file.root as Record<string, unknown>), models: file.models }, null, 2)}\n`;
}

const ENDPOINT_SUFFIXES: { suffix: string; protocol: WorkbuddyProtocol }[] = [
  { suffix: '/chat/completions', protocol: 'openai' },
  { suffix: '/responses', protocol: 'responses' },
  { suffix: '/messages', protocol: 'anthropic' },
];

/**
 * Split a configured url into upstream protocol + base URL.
 *
 * The version segment is NOT stripped: vendors differ (Qianfan's base is `…/v2`, others are `…/v1`),
 * and stripping it would turn `…/v2` into the wrong base. Callers that need to match an existing provider
 * should also try the version-stripped variant (see `baseUrlVariants`).
 */
export function splitWorkbuddyEndpoint(url: string | null | undefined): { protocol: WorkbuddyProtocol; baseUrl: string } | null {
  const value = (url ?? '').trim();
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  let path = parsed.pathname.replace(/\/+$/, '');
  let protocol: WorkbuddyProtocol = 'openai';
  for (const item of ENDPOINT_SUFFIXES) {
    if (path.toLowerCase().endsWith(item.suffix)) {
      protocol = item.protocol;
      path = path.slice(0, path.length - item.suffix.length).replace(/\/+$/, '');
      break;
    }
  }
  return { protocol, baseUrl: `${parsed.origin}${path}` };
}

/** Candidate base URLs for provider matching: as-is first, then with a trailing version segment removed */
export function baseUrlVariants(baseUrl: string): string[] {
  const norm = baseUrl.trim().replace(/\/+$/, '');
  const stripped = norm.replace(/\/v\d+(?:beta\d*)?$/i, '');
  return stripped && stripped !== norm ? [norm, stripped] : [norm];
}

/** Gateway URL that replaces an imported entry's upstream url */
export function workbuddyGatewayUrl(gatewayBase: string): string {
  return `${gatewayBase.replace(/\/+$/, '')}${WORKBUDDY_GATEWAY_BASE_PATH}`;
}

/** An entry already points at our gateway with the node's virtual key */
export function isWorkbuddyManagedEntry(entry: WorkbuddyModel, gatewayBase: string, virtualKey: string): boolean {
  const url = typeof entry.url === 'string' ? entry.url.trim() : '';
  const key = typeof entry.apiKey === 'string' ? entry.apiKey.trim() : '';
  return url.startsWith(workbuddyGatewayUrl(gatewayBase)) && key === virtualKey;
}

/** Whether the entry asks for the Responses API (by url suffix or the explicit `api` field) */
export function isResponsesEntry(entry: WorkbuddyModel, protocol: WorkbuddyProtocol): boolean {
  if (protocol === 'responses') return true;
  const api = typeof entry.api === 'string' ? entry.api.trim().toLowerCase() : '';
  return api === 'responses' || api === 'responses_api' || api === 'openai-responses';
}

/**
 * Mask real credentials before sending the raw config to the browser.
 * Nexus' admin UI is loopback-only, but a real Key should still never leave the server in plaintext.
 * Virtual keys (nm_…) are not secrets — they are already shown on the node page — so they stay readable.
 */
export function maskWorkbuddyKeys(raw: string | null | undefined): string | null {
  if (!raw) return raw ?? null;
  const file = parseWorkbuddyModels(raw);
  if (!file) return raw;
  for (const model of file.models) {
    const key = typeof model.apiKey === 'string' ? model.apiKey : '';
    if (!key || key.startsWith('nm_')) continue;
    model.apiKey = key.length > 8 ? `${key.slice(0, 3)}…${key.slice(-4)}` : '••••';
  }
  return serializeWorkbuddyModels(file);
}
