/**
 * dsh-TUI (DeepSeek Harness terminal front end) gateway takeover.
 *
 * Unlike Claude Code / Codex / Kimi, dsh-TUI has no single "base URL + key" pair. A provider route is registered in
 * the profile patch layer (`$DSH_HOME/profiles/dsh-tui/cordis.patch.yml`) under `llm-pi-ai.providers.<route>`, its
 * key is stored in `$DSH_HOME/.credentials.yaml` under the env-style ref named by `apiKeyEnv`, and the active route
 * is persisted in `~/.dsh-tui/model.json` (a `{provider, model}` pair, which outranks the profile default).
 *
 * The patch file is a user-owned YAML layer: it may hold `!!js` expressions and unrelated rows, and the runtime
 * rewrites it whenever the user touches `/provider`. Parsing and re-serializing it would put all of that at risk,
 * so every function here works on lines and splices exactly one mapping entry, leaving the remaining bytes intact.
 * Structures we cannot splice safely (flow-style `config: {...}`) raise a readable error instead of gambling.
 */

/** Provider route name registered in the patch layer; also the `provider` value pinned in model.json */
export const DSH_ROUTE = 'nexus';
/** Credential ref the route points at (`apiKeyEnv`), stored in the DSH credential store */
export const DSH_KEY_REF = 'NEXUS_API_KEY';
/** Inbound prefix the route's baseURL points at */
export const DSH_GATEWAY_PREFIX = '/dsh';
/** Wire protocol declared to pi-ai; the gateway's /dsh prefix speaks OpenAI chat completions */
export const DSH_API = 'openai-completions';
/** Marker written as a YAML comment above our entry, and used to recognise files we already own */
export const DSH_MARKER = 'nexus-gateway';
/** Fallback model when no upstream with a real key is available yet (mirrors the other clients' placeholder) */
export const DSH_FALLBACK_MODEL = 'deepseek-chat';

/** Paths relative to `$DSH_HOME`, which defaults to `~/.dsh` */
export const DSH_PATCH_REL = 'profiles/dsh-tui/cordis.patch.yml';
export const DSH_CRED_REL = '.credentials.yaml';
/** The `/model` picker's persisted choice; deliberately outside `$DSH_HOME` */
export const DSH_MODEL_REL_HOME = '.dsh-tui/model.json';

/**
 * Install artifacts to remove when the user asks for a full uninstall.
 *
 * Deliberately excludes `~/.dsh-tui/` as a whole: it holds session history, usage and settings that
 * outlive any one install. Only the `model.json` fields we wrote are removed (see removeDshModelPin).
 * Likewise the patch layer is edited in place by removeDshProvider — the user's own rows stay.
 */
export const DSH_PROFILE_DIR = 'profiles/dsh-tui';
/** Files inside the profile directory that belong to the bootstrapped install, not to the user's config */
export const DSH_PROFILE_ARTIFACTS = ['node_modules', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.plugin-manager'] as const;
/** npm global shims created by the two dsh packages; the extensionless name is the bash/sh variant */
export const DSH_SHIMS = ['dsh-tui', 'dsh-tui.cmd', 'dsh-tui.ps1', 'dst', 'dst.cmd', 'dst.ps1', 'dsh', 'dsh.cmd', 'dsh.ps1'] as const;
/** npm packages installed for dsh-TUI (pnpm excluded: other tools may rely on it) */
export const DSH_NPM_PACKAGES = ['@deepseek-harness-tui/dsh-tui', '@deepseek-ai/dsh'] as const;

/**
 * Decide which PATH entries may be removed after uninstalling dsh-TUI.
 *
 * The directories we added are npm's global prefix and `%APPDATA%\npm`, both of which are SHARED with
 * Claude / Codex / Kimi. Removing one while another CLI's shim still lives there would break that CLI.
 * So an entry is removed only when the shims remaining in it belong to dsh-TUI alone (or nothing at all).
 */
export function dshPathRemovals(
  candidates: readonly string[],
  occupants: Record<string, readonly string[]>,
  otherCliShims: readonly string[],
): string[] {
  return [...new Set(candidates.filter(Boolean))].filter((dir) => {
    const present = occupants[dir] ?? [];
    return !present.some((name) => otherCliShims.some((cli) => name === cli || name.startsWith(`${cli}.`)));
  });
}

/**
 * What to show the user for `$DSH_HOME` in detail messages.
 * The paths above are relative to it, so they must never be printed on their own — that produced
 * "~/profiles/dsh-tui/cordis.patch.yml", pointing at a file the client never reads.
 */
export const DSH_HOME_LABEL = '~/.dsh';

/** Base URL written into the provider route */
export function dshGatewayUrl(base: string): string {
  return `${base}${DSH_GATEWAY_PREFIX}/v1`;
}

function pad(indent: number, text: string): string {
  return `${' '.repeat(indent)}${text}`;
}

function indentOf(line: string): number {
  return line.match(/^ */)?.[0].length ?? 0;
}

/** Blank and comment lines carry no structure and never terminate a block */
function ignorable(line: string): boolean {
  const t = line.trim();
  return t === '' || t.startsWith('#');
}

/** One provider route entry, unindented */
export function dshProviderLines(base: string, models: readonly string[]): string[] {
  const list = models.length ? models : [DSH_FALLBACK_MODEL];
  return [
    `# ${DSH_MARKER}: written by Nexus; reconfiguring replaces this entry`,
    `${DSH_ROUTE}:`,
    `  apiKeyEnv: ${DSH_KEY_REF}`,
    `  baseURL: ${JSON.stringify(dshGatewayUrl(base))}`,
    `  api: ${DSH_API}`,
    '  models:',
    ...list.map((m) => `    - id: ${JSON.stringify(m)}`),
  ];
}

interface RowRange {
  start: number;
  /** Exclusive */
  end: number;
}

/** Locate the top-level `- id: llm-pi-ai` row; other rows are left to the user */
function findLlmRow(lines: readonly string[]): RowRange | null {
  const rowRe = /^-\s+id:\s*['"]?llm-pi-ai['"]?\s*(?:#.*)?$/;
  for (let i = 0; i < lines.length; i++) {
    if (!rowRe.test(lines[i])) continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^-\s/.test(lines[j])) {
        end = j;
        break;
      }
    }
    return { start: i, end };
  }
  return null;
}

interface ProvidersSpot {
  /** Index of the `providers:` line inside the row */
  index: number;
  indent: number;
}

function findProviders(row: readonly string[]): ProvidersSpot | null {
  for (let i = 0; i < row.length; i++) {
    const m = row[i].match(/^(\s+)providers:\s*(?:#.*)?$/);
    if (m) return { index: i, indent: m[1].length };
  }
  return null;
}

/** Throw rather than rewrite a flow-style block we cannot splice line-wise */
function assertBlockStyle(row: readonly string[], key: string): void {
  const re = new RegExp(`^\\s+${key}:\\s*[{\\[]`);
  const flow = row.find((l) => re.test(l));
  if (flow) {
    throw new Error(
      `cordis.patch.yml 里的 ${key} 使用了单行写法（${flow.trim().slice(0, 40)}…），Nexus 不会改写这种结构。` +
        '请先在 dsh-tui 里用 /provider 增删一次让它变成展开写法，或手工把该行改成多行后再接入。',
    );
  }
}

/** Remove our route entry, whatever indentation the user's file ended up with */
function stripRouteEntry(row: string[], spot: ProvidersSpot): void {
  let start = -1;
  let entryIndent = spot.indent + 2;
  for (let i = spot.index + 1; i < row.length; i++) {
    if (ignorable(row[i])) continue;
    if (indentOf(row[i]) <= spot.indent) break;
    const m = row[i].match(/^(\s+)nexus\s*:/);
    if (m) {
      start = i;
      entryIndent = m[1].length;
      break;
    }
  }
  if (start < 0) return;
  // Entry body runs until the next line at or above the entry's own indent (blank/comment lines stay inside)
  let end = row.length;
  for (let i = start + 1; i < row.length; i++) {
    if (ignorable(row[i])) continue;
    if (indentOf(row[i]) <= entryIndent) {
      end = i;
      break;
    }
  }
  // Keep the user's separating blank line / trailing comment out of the delete range
  while (end > start + 1 && ignorable(row[end - 1])) end -= 1;
  // Take the marker comment above the entry with it, so re-running "connect" does not pile up comments
  while (start > spot.index + 1) {
    const prev = row[start - 1];
    if (prev.trim().startsWith('#') && prev.includes(DSH_MARKER)) start -= 1;
    else break;
  }
  row.splice(start, end - start);
}

/** Does the `providers:` mapping still hold any entry? */
function providersEmpty(row: readonly string[], spot: ProvidersSpot): boolean {
  for (let i = spot.index + 1; i < row.length; i++) {
    if (ignorable(row[i])) continue;
    return indentOf(row[i]) <= spot.indent;
  }
  return true;
}

/** Does the row's `config:` mapping still hold anything besides our (now removed) `providers:` key? */
function configEmpty(row: readonly string[]): boolean {
  const idx = row.findIndex((l) => /^\s+config:\s*(?:#.*)?$/.test(l));
  if (idx < 0) return true;
  const indent = indentOf(row[idx]);
  for (let i = idx + 1; i < row.length; i++) {
    if (ignorable(row[i])) continue;
    return indentOf(row[i]) <= indent;
  }
  return true;
}

function blockWithIndent(indent: number, body: readonly string[]): string[] {
  return body.map((l) => pad(indent, l));
}

export type DshPatchAction = 'created' | 'merged';

export interface DshPatchMerge {
  content: string;
  action: DshPatchAction;
}

/**
 * Register (or refresh) our provider route in the patch layer.
 *
 * A row that already exists keeps every other provider and every unrelated key; only the `nexus` entry is replaced,
 * so re-running "connect to gateway" after switching the upstream model is idempotent.
 */
export function mergeDshProvider(patch: string | null, base: string, models: readonly string[]): DshPatchMerge {
  const body = dshProviderLines(base, models);
  const text = patch ?? '';
  const lines = text.trim() ? text.replace(/\r\n/g, '\n').split('\n') : [];
  const range = findLlmRow(lines);

  if (range) {
    const row = lines.slice(range.start, range.end);
    assertBlockStyle(row, 'config');
    assertBlockStyle(row, 'providers');
    const spot = findProviders(row);
    if (spot) {
      stripRouteEntry(row, spot);
      // Recompute: stripping may have removed the entry the spot pointed at, but the key line itself stays
      const fresh = findProviders(row)!;
      row.splice(fresh.index + 1, 0, ...blockWithIndent(fresh.indent + 2, body));
    } else {
      const cfg = row.findIndex((l) => /^\s+config:\s*(?:#.*)?$/.test(l));
      if (cfg >= 0) {
        const indent = indentOf(row[cfg]);
        row.splice(cfg + 1, 0, pad(indent + 2, 'providers:'), ...blockWithIndent(indent + 4, body));
      } else {
        // A row without any config block: append one after the row's own keys instead of pushing them down
        let tail = row.length;
        while (tail > 1 && ignorable(row[tail - 1])) tail -= 1;
        row.splice(tail, 0, '  config:', '    providers:', ...blockWithIndent(6, body));
      }
    }
    lines.splice(range.start, range.end - range.start, ...row);
    return { content: `${trimTrailingBlank(lines).join('\n')}\n`, action: 'merged' };
  }

  // No llm-pi-ai row yet: append a fresh one, separated from the user's rows by exactly one blank line
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  if (lines.length) lines.push('');
  lines.push('- id: llm-pi-ai', '  config:', '    providers:', ...blockWithIndent(6, body));
  return { content: `${lines.join('\n')}\n`, action: 'created' };
}

function trimTrailingBlank(lines: string[]): string[] {
  const out = [...lines];
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  return out;
}

/**
 * Remove our route entry. Returns the remaining patch text, or null when nothing of ours was there (or when the
 * file is left empty, which the caller turns into "delete the file we created").
 */
export function removeDshProvider(patch: string | null): string | null {
  if (!patch || !patch.trim()) return null;
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  const range = findLlmRow(lines);
  if (!range) return patch;
  const row = lines.slice(range.start, range.end);
  const spot = findProviders(row);
  if (!spot) return patch;
  const before = row.join('\n');
  stripRouteEntry(row, spot);
  if (row.join('\n') === before) return patch;

  const fresh = findProviders(row);
  if (fresh && providersEmpty(row, fresh)) {
    row.splice(fresh.index, 1);
    if (configEmpty(row)) {
      // The row only existed because of us: drop it entirely, plus the separator line we added with it
      lines.splice(range.start, range.end - range.start);
      if (range.start > 0 && lines[range.start - 1]?.trim() === '') lines.splice(range.start - 1, 1);
      const rest = trimTrailingBlank(lines).join('\n');
      return rest.trim() ? `${rest}\n` : null;
    }
  }
  lines.splice(range.start, range.end - range.start, ...row);
  const rest = trimTrailingBlank(lines).join('\n');
  return rest.trim() ? `${rest}\n` : null;
}

/** Whether the patch layer holds a managed route pointing at `base` (base omitted: any gateway URL) */
export function isDshManaged(patch: string | null, base?: string): boolean {
  if (!patch) return false;
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  const range = findLlmRow(lines);
  if (!range) return false;
  const row = lines.slice(range.start, range.end);
  const spot = findProviders(row);
  if (!spot) return false;
  const hasRoute = row.some((l, i) => i > spot.index && /^\s+nexus\s*:/.test(l));
  if (!hasRoute) return false;
  if (!base) return true;
  return patch.includes(dshGatewayUrl(base)) || patch.includes(`${base}${DSH_GATEWAY_PREFIX}`);
}

/** The provider route we wrote, dedented, for the UI's config preview. Null when the route is absent. */
export function dshRouteSnippet(patch: string | null): string | null {
  if (!patch) return null;
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  const range = findLlmRow(lines);
  if (!range) return null;
  const row = lines.slice(range.start, range.end);
  const spot = findProviders(row);
  if (!spot) return null;
  let start = -1;
  let entryIndent = spot.indent + 2;
  for (let i = spot.index + 1; i < row.length; i++) {
    if (ignorable(row[i])) continue;
    if (indentOf(row[i]) <= spot.indent) break;
    const m = row[i].match(/^(\s+)nexus\s*:/);
    if (m) {
      start = i;
      entryIndent = m[1].length;
      break;
    }
  }
  if (start < 0) return null;
  const out = [row[start].slice(entryIndent)];
  for (let i = start + 1; i < row.length; i++) {
    if (ignorable(row[i])) {
      out.push('');
      continue;
    }
    if (indentOf(row[i]) <= entryIndent) break;
    out.push(row[i].slice(entryIndent));
  }
  const head = `# $DSH_HOME/${DSH_PATCH_REL} · llm-pi-ai.providers.${DSH_ROUTE}`;
  return [head, ...trimTrailingBlank(out)].join('\n');
}

/** Model ids listed under our route, used to show what was pinned */
export function dshRouteModels(patch: string | null): string[] {
  const snippet = dshRouteSnippet(patch);
  if (!snippet) return [];
  return [...snippet.matchAll(/^\s*-\s*id:\s*"?([^"\n]+)"?\s*$/gm)].map((m) => m[1].trim());
}

/**
 * Set the credential the route's `apiKeyEnv` points at.
 *
 * The file is a flat `NAME: value` mapping owned by DSH; other entries (subscription tokens, the user's own provider
 * keys) are preserved byte for byte, and only our single line is replaced.
 */
export function mergeDshCredential(text: string | null, key: string): string {
  const lineRe = new RegExp(`^${DSH_KEY_REF}\\s*:.*$`, 'm');
  const entry = `${DSH_KEY_REF}: ${key}`;
  const body = text ?? '';
  if (lineRe.test(body)) return `${body.replace(/\r\n/g, '\n').replace(lineRe, entry).replace(/\n*$/, '')}\n`;
  const base = body.replace(/\r\n/g, '\n').replace(/\n*$/, '');
  return base ? `${base}\n${entry}\n` : `${entry}\n`;
}

/** Drop our credential line; null when the file would be left empty */
export function removeDshCredential(text: string | null): string | null {
  if (!text) return null;
  const lineRe = new RegExp(`^${DSH_KEY_REF}\\s*:.*\\n?`, 'm');
  const next = text.replace(/\r\n/g, '\n').replace(lineRe, '');
  const rest = trimTrailingBlank(next.split('\n')).join('\n');
  return rest.trim() ? `${rest}\n` : null;
}

/**
 * Pin the gateway route as the `/model` choice.
 *
 * `model.json` is a small `{provider, model}` JSON written by the TUI; anything else the user stored there (older
 * versions kept only this pair, but the file is not ours) is preserved.
 */
export function mergeDshModelPin(text: string | null, model: string): string {
  let obj: Record<string, unknown> = {};
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>;
    } catch {
      obj = {};
    }
  }
  obj.provider = DSH_ROUTE;
  obj.model = model;
  return `${JSON.stringify(obj, null, 2)}\n`;
}

/** Remove our pin. Returns the remaining JSON, or null when the file only held our pair. */
export function removeDshModelPin(text: string | null): string | null {
  if (!text) return null;
  let obj: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text;
    obj = parsed as Record<string, unknown>;
  } catch {
    return text;
  }
  if (obj.provider !== DSH_ROUTE) return text;
  delete obj.provider;
  delete obj.model;
  const rest = Object.keys(obj);
  return rest.length ? `${JSON.stringify(obj, null, 2)}\n` : null;
}

/** Whether model.json currently points at our route */
export function isDshPinned(text: string | null): boolean {
  if (!text) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    return !!parsed && typeof parsed === 'object' && (parsed as { provider?: unknown }).provider === DSH_ROUTE;
  } catch {
    return false;
  }
}

/** Markers that identify a file/segment as written by us, for backup decisions and restore detection */
export const DSH_MARKERS = {
  patch: `${DSH_MARKER}|${DSH_KEY_REF}|${DSH_GATEWAY_PREFIX}/v1`,
  credentials: DSH_KEY_REF,
  /** model.json has no comments, so the pinned provider name is the marker */
  model: `"provider"\\s*:\\s*"${DSH_ROUTE}"`,
};
