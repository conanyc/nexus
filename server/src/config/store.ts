/**
 * Model and gateway configuration center (design doc 4.4)
 * Real Keys are stored encrypted; on read they are decrypted and used only for gateway forwarding, never returned to the frontend in plaintext.
 *
 * Endpoint model: one provider record = one Key + a set of endpoints.
 * A vendor's dual-protocol endpoints share one Key, so they are listed side by side in endpoints;
 * different billing plans (pay-as-you-go / Token Plan / Coding Plan / membership) also use different Keys,
 * so they are split into two provider records, each holding its own endpoints.
 */
import { db, nowIso } from '../db.ts';
import { decrypt, encrypt } from '../core/crypto.ts';
import { logActivity } from '../core/events.ts';
import { loadSettings, saveSettings } from '../core/config.ts';
import { findPreset, findPresetModel, PRESETS, SEED_PRESET_KEYS, presetByBaseUrl } from './presets.ts';
import type { EndpointProtocol, ProviderPreset } from './presets.ts';
import type { ModelAlias, ModelProvider, ProviderEndpoint } from '../domain/types.ts';

/**
 * Refresh version for built-in endpoints. After changing endpoint addresses or pathStyle in presets.ts, increment it by 1,
 * and old databases will refresh the endpoints column once on next startup according to the new presets.
 */
const ENDPOINTS_REV = 2;

interface ProviderRow {
  id: string;
  name: string;
  kind: 'anthropic' | 'openai';
  base_url: string;
  api_key_enc: string | null;
  simulated: number;
  enabled: number;
  preset_key: string | null;
  endpoints: string | null;
  key_scope: string;
  default_model: string | null;
  created_at: string;
  updated_at: string;
}

interface AliasRow {
  id: number;
  provider_id: string;
  alias: string;
  real_model: string;
  input_price: number;
  output_price: number;
  currency: string;
}

const aliasToDomain = (r: AliasRow): ModelAlias => ({
  id: r.id,
  providerId: r.provider_id,
  alias: r.alias,
  realModel: r.real_model,
  inputPrice: r.input_price,
  outputPrice: r.output_price,
  currency: r.currency === 'CNY' ? 'CNY' : 'USD',
});

const trimSlash = (u: string) => u.trim().replace(/\/+$/, '');

/**
 * Endpoint resolution: first read the endpoints column; if unavailable, fall back to presets; if still unavailable, derive one from the primary protocol.
 * On first read after upgrading an old database, the "fall back to presets" path is used; users need not change anything manually.
 */
function deriveEndpoints(r: ProviderRow): ProviderEndpoint[] {
  if (r.endpoints) {
    try {
      const parsed = JSON.parse(r.endpoints) as ProviderEndpoint[];
      if (Array.isArray(parsed) && parsed.length && parsed.every((e) => e && e.baseUrl && e.protocol)) {
        return parsed;
      }
    } catch {
      // Bad data falls through to the derivation below, so one dirty record does not block the entire list
    }
  }
  const preset = findPreset(r.preset_key);
  if (preset && trimSlash(preset.baseUrl).toLowerCase() === trimSlash(r.base_url).toLowerCase()) {
    return preset.endpoints;
  }
  return [{ protocol: r.kind === 'anthropic' ? 'anthropic' : 'openai', baseUrl: r.base_url, label: r.kind }];
}

const toDomain = (r: ProviderRow, aliases: ModelAlias[]): ModelProvider => {
  const endpoints = deriveEndpoints(r);
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    baseUrl: endpoints[0]?.baseUrl ?? r.base_url,
    endpoints,
    keyScope: r.key_scope === 'plan' ? 'plan' : 'general',
    presetKey: r.preset_key,
    defaultModel: r.default_model || null,
    hasKey: !!r.api_key_enc,
    simulated: !!r.simulated,
    enabled: !!r.enabled,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    aliases,
  };
};

export interface ProviderInput {
  name: string;
  kind: 'anthropic' | 'openai';
  baseUrl: string;
  apiKey?: string;
  simulated?: boolean;
  /** Built-in preset identifier: when set, name/kind/baseUrl/endpoints are ignored and the preset's values are used directly */
  presetKey?: string | null;
  /** Custom providers may supply their own endpoints; if omitted, one is generated from kind + baseUrl */
  endpoints?: ProviderEndpoint[];
  keyScope?: 'general' | 'plan';
  /** Default real model name; when not specified by the built-in preset, the preset's first model is used */
  defaultModel?: string | null;
}

export const providersStore = {
  list(): ModelProvider[] {
    const rows = db.prepare('SELECT * FROM providers ORDER BY created_at ASC').all() as ProviderRow[];
    const aliases = db.prepare('SELECT * FROM model_aliases ORDER BY id ASC').all() as AliasRow[];
    return rows.map((r) => toDomain(r, aliases.filter((a) => a.provider_id === r.id).map(aliasToDomain)));
  },

  get(id: string): ModelProvider | null {
    const row = db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as ProviderRow | undefined;
    if (!row) return null;
    const aliases = (db.prepare('SELECT * FROM model_aliases WHERE provider_id = ? ORDER BY id').all(id) as AliasRow[]).map(
      aliasToDomain,
    );
    return toDomain(row, aliases);
  },

  /** For internal gateway use only: retrieve the decrypted real Key */
  realKey(id: string): string | null {
    const row = db.prepare('SELECT api_key_enc FROM providers WHERE id = ?').get(id) as
      | { api_key_enc: string | null }
      | undefined;
    if (!row?.api_key_enc) return null;
    try {
      return decrypt(row.api_key_enc);
    } catch (e) {
      logActivity('error', 'config', `提供商 ${id} 的 Key 解密失败：${(e as Error).message}`);
      return null;
    }
  },

  create(input: ProviderInput): ModelProvider {
    const id = `prov_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const ts = nowIso();
    const preset = findPreset(input.presetKey);
    const name = (preset?.name ?? input.name).trim();
    const kind = preset?.kind ?? input.kind;
    const endpoints: ProviderEndpoint[] = preset
      ? preset.endpoints
      : input.endpoints?.length
        ? input.endpoints
        : [{ protocol: kind === 'anthropic' ? 'anthropic' : 'openai', baseUrl: trimSlash(input.baseUrl), label: kind }];
    const baseUrl = trimSlash(endpoints[0]?.baseUrl ?? input.baseUrl);
    const keyScope = preset?.keyScope ?? input.keyScope ?? 'general';
    const defaultModel = input.defaultModel?.trim() || preset?.models?.[0]?.id || null;
    db.prepare(
      `INSERT INTO providers (id, name, kind, base_url, api_key_enc, simulated, enabled, preset_key, endpoints, key_scope, default_model, created_at, updated_at)
       VALUES (?,?,?,?,?,?,1,?,?,?,?,?,?)`,
    ).run(
      id,
      name,
      kind,
      baseUrl,
      input.apiKey ? encrypt(input.apiKey.trim()) : null,
      input.apiKey ? 0 : 1,
      preset?.key ?? null,
      JSON.stringify(endpoints),
      keyScope,
      defaultModel,
      ts,
      ts,
    );
    logActivity('success', 'config', `新增提供商 ${name}`);
    return this.get(id)!;
  },

  update(id: string, patch: Partial<ProviderInput> & { enabled?: boolean }): ModelProvider {
    const cur = this.get(id);
    if (!cur) throw new Error('提供商不存在');
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (patch.name !== undefined) {
      sets.push('name = ?');
      vals.push(patch.name.trim());
    }
    if (patch.endpoints !== undefined && patch.endpoints.length) {
      // Replace all endpoints: the primary address follows the first one, keeping base_url consistent with endpoints
      const eps = patch.endpoints.map((e) => ({ ...e, baseUrl: trimSlash(e.baseUrl) }));
      sets.push('endpoints = ?', 'base_url = ?');
      vals.push(JSON.stringify(eps), trimSlash(eps[0].baseUrl));
    } else if (patch.baseUrl !== undefined) {
      // Address-only change: sync the address to the single endpoint; for multiple endpoints, submit endpoints as a whole
      const eps = cur.endpoints.map((e, i) => (i === 0 ? { ...e, baseUrl: trimSlash(patch.baseUrl!) } : e));
      sets.push('base_url = ?', 'endpoints = ?');
      vals.push(trimSlash(patch.baseUrl), JSON.stringify(eps));
    }
    if (patch.kind !== undefined) {
      sets.push('kind = ?');
      vals.push(patch.kind);
    }
    if (patch.keyScope !== undefined) {
      sets.push('key_scope = ?');
      vals.push(patch.keyScope);
    }
    // Explicit empty string/null = clear the default model and fall back to alias inference
    if (patch.defaultModel !== undefined) {
      sets.push('default_model = ?');
      vals.push(patch.defaultModel?.trim() || null);
    }
    if (patch.apiKey !== undefined && patch.apiKey !== '') {
      sets.push('api_key_enc = ?', 'simulated = 0');
      vals.push(encrypt(patch.apiKey.trim()));
    }
    // Explicit empty string = clear the stored Key and fall back to mock upstream
    if (patch.apiKey === '') {
      sets.push('api_key_enc = NULL', 'simulated = 1');
    }
    if (patch.simulated !== undefined) {
      sets.push('simulated = ?');
      vals.push(patch.simulated ? 1 : 0);
    }
    if (patch.enabled !== undefined) {
      sets.push('enabled = ?');
      vals.push(patch.enabled ? 1 : 0);
    }
    if (sets.length) {
      sets.push('updated_at = ?');
      vals.push(nowIso());
      db.prepare(`UPDATE providers SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    }
    logActivity('info', 'config', `更新提供商 ${cur.name}（配置热更新，下一次请求即生效）`);
    return this.get(id)!;
  },

  remove(id: string): void {
    const p = this.get(id);
    db.prepare('DELETE FROM providers WHERE id = ?').run(id);
    if (p) logActivity('warn', 'config', `删除提供商 ${p.name}`);
  },

  upsertAlias(input: {
    providerId: string;
    alias: string;
    realModel: string;
    inputPrice: number;
    outputPrice: number;
    currency?: 'USD' | 'CNY';
  }): ModelAlias {
    db.prepare(
      `INSERT INTO model_aliases (provider_id, alias, real_model, input_price, output_price, currency)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(provider_id, alias) DO UPDATE SET
         real_model = excluded.real_model,
         input_price = excluded.input_price,
         output_price = excluded.output_price,
         currency = excluded.currency`,
    ).run(
      input.providerId,
      input.alias.trim(),
      input.realModel.trim(),
      input.inputPrice,
      input.outputPrice,
      input.currency === 'CNY' ? 'CNY' : 'USD',
    );
    const row = db
      .prepare('SELECT * FROM model_aliases WHERE provider_id = ? AND alias = ?')
      .get(input.providerId, input.alias.trim()) as AliasRow;
    return aliasToDomain(row);
  },

  removeAlias(providerId: string, alias: string): void {
    db.prepare('DELETE FROM model_aliases WHERE provider_id = ? AND alias = ?').run(providerId, alias);
  },

  /** Global alias index: alias → { provider, realModel, pricing } */
  resolveAlias(model: string): { provider: ModelProvider; alias: ModelAlias } | null {
    const row = db.prepare('SELECT * FROM model_aliases WHERE alias = ?').get(model) as AliasRow | undefined;
    if (!row) return null;
    const provider = this.get(row.provider_id);
    if (!provider) return null;
    return { provider, alias: aliasToDomain(row) };
  },

  /** Whether the provider has a certain upstream capability (anthropic / openai / responses) */
  supports(provider: ModelProvider, protocol: EndpointProtocol): boolean {
    return provider.endpoints.some((e) => e.protocol === protocol);
  },

  /** Get the endpoint for the protocol; return null if none, so the gateway gives a clear error instead of a silent 404 */
  endpointFor(provider: ModelProvider, protocol: EndpointProtocol): ProviderEndpoint | null {
    return provider.endpoints.find((e) => e.protocol === protocol) ?? null;
  },

  /**
   * Select an available upstream by capability: only pick providers that actually support the protocol,
   * avoiding a "has-Key-first" policy that would send Codex responses requests to vendors that only handle chat/completions.
   */
  pick(protocol: EndpointProtocol, preferProviderId?: string): ModelProvider | null {
    const all = this.list().filter((p) => p.enabled && this.supports(p, protocol));
    if (preferProviderId) {
      const hit = all.find((p) => p.id === preferProviderId);
      if (hit) return hit;
    }
    return all.find((p) => p.hasKey && !p.simulated) ?? all.find((p) => p.simulated) ?? all[0] ?? null;
  },

  /**
   * Match an external config's base URL against existing providers (used when importing WorkBuddy custom models).
   * Several candidates are accepted so `…/v1` and `…` resolve to the same card; trailing slashes are ignored.
   */
  findByBaseUrl(candidates: string[]): ModelProvider | null {
    const norm = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();
    const targets = new Set(candidates.map(norm).filter(Boolean));
    if (!targets.size) return null;
    const all = this.list();
    for (const p of all) {
      for (const e of p.endpoints) {
        if (targets.has(norm(e.baseUrl))) return p;
      }
    }
    for (const p of all) {
      if (targets.has(norm(p.baseUrl))) return p;
    }
    return null;
  },

  /** Seed built-in providers on first startup (all mock upstreams, auto-switch once a real Key is configured) */
  seed(): void {
    const count = (db.prepare('SELECT COUNT(*) AS c FROM providers').get() as { c: number }).c;
    if (count > 0) return;

    for (const preset of PRESETS) {
      if (!SEED_PRESET_KEYS.includes(preset.key)) continue;
      const p = this.create({
        presetKey: preset.key,
        name: preset.name,
        kind: preset.kind,
        baseUrl: preset.baseUrl,
      });
      seedAliases(p, preset);
    }
    logActivity(
      'info',
      'config',
      `已初始化 ${SEED_PRESET_KEYS.length} 个内置提供商（模拟上游，填入真实 Key 后自动切换为真实转发）`,
    );
    saveSettings({ seededPresets: [...SEED_PRESET_KEYS] });
  },

  /**
   * For upgrading old databases:
   * 1) Add preset_key and endpoints to existing providers by Base URL (the UI uses these for the model dropdown and multi-endpoint support);
   * 2) Add built-in providers the user has never seen (only once; after deletion they will not reappear).
   */
  ensurePresets(): void {
    const rows = db.prepare('SELECT id, base_url, preset_key, endpoints, kind FROM providers').all() as {
      id: string;
      base_url: string;
      preset_key: string | null;
      endpoints: string | null;
      kind: 'anthropic' | 'openai';
    }[];
    for (const r of rows) {
      if (!r.preset_key) {
        const hit = presetByBaseUrl(r.base_url);
        if (hit) {
          // Old records have no endpoints column value, so write the preset's endpoints in as well
          db.prepare('UPDATE providers SET preset_key = ?, endpoints = ?, key_scope = ? WHERE id = ?').run(
            hit.key,
            JSON.stringify(hit.endpoints),
            hit.keyScope,
            r.id,
          );
        }
        continue;
      }
      // Old records with a preset_key but empty endpoints: backfill from the preset
      if (!r.endpoints) {
        const preset = findPreset(r.preset_key);
        if (preset) {
          db.prepare('UPDATE providers SET endpoints = ?, key_scope = ? WHERE id = ?').run(
            JSON.stringify(preset.endpoints),
            preset.keyScope,
            r.id,
          );
        }
      }
    }

    const done = new Set(loadSettings().seededPresets ?? []);
    for (const preset of PRESETS) {
      // Only auto-add these; leave the rest as the user's own additions/deletions
      if (!['deepseek', 'qianfan', 'kimi-code', 'tencent'].includes(preset.key)) continue;
      if (done.has(preset.key)) continue;
      done.add(preset.key);
      const exists = (db.prepare('SELECT COUNT(*) AS c FROM providers WHERE preset_key = ?').get(preset.key) as {
        c: number;
      }).c;
      if (exists) continue;
      const p = this.create({ presetKey: preset.key, name: preset.name, kind: preset.kind, baseUrl: preset.baseUrl });
      seedAliases(p, preset);
      logActivity('info', 'config', `已加入内置供应商 ${preset.name}（端点、模型和地址已内置，填 Key 即可用）`);
    }

    // DeepSeek renamed its models to deepseek-flash / deepseek-v4-pro; the old seed data pointed to
    // deepseek-chat / deepseek-reasoner, which no longer work — update them once (including CNY pricing).
    if (!done.has('deepseek-model-rename')) {
      done.add('deepseek-model-rename');
      const p = (db.prepare("SELECT id FROM providers WHERE preset_key = 'deepseek'").get() as { id: string } | undefined)
        ?.id;
      const preset = findPreset('deepseek');
      if (p && preset) {
        const rename: Record<string, string> = { 'deepseek-chat': 'deepseek-flash', 'deepseek-reasoner': 'deepseek-v4-pro' };
        const rows = db.prepare('SELECT alias, real_model FROM model_aliases WHERE provider_id = ?').all(p) as {
          alias: string;
          real_model: string;
        }[];
        for (const r of rows) {
          const next = rename[r.real_model];
          if (!next) continue;
          const m = findPresetModel(preset, next);
          if (!m) continue;
          this.upsertAlias({
            providerId: p,
            alias: r.alias,
            realModel: m.id,
            inputPrice: m.input ?? 0,
            outputPrice: m.output ?? 0,
            currency: preset.currency,
          });
          logActivity('warn', 'config', `DeepSeek 别名 ${r.alias} 由 ${r.real_model} 更新为 ${m.id}（官方已改名）`);
        }
      }
    }

    // Old seed data for Kimi Open Platform pointed to kimi-k2 / kimi-k2-turbo; the official versions have advanced to K2.6 → K3.1
    if (!done.has('moonshot-model-refresh')) {
      done.add('moonshot-model-refresh');
      const p = (db.prepare("SELECT id FROM providers WHERE preset_key = 'moonshot'").get() as { id: string } | undefined)
        ?.id;
      const preset = findPreset('moonshot');
      if (p && preset) {
        const fresh = preset.models[0];
        if (fresh) {
          const before = db
            .prepare('SELECT input_price, output_price FROM model_aliases WHERE provider_id = ? AND alias = ?')
            .get(p, 'kimi') as { input_price: number; output_price: number } | undefined;
          this.upsertAlias({
            providerId: p,
            alias: 'kimi',
            realModel: fresh.id,
            // If the new model has no published list price, keep the original price; do not zero out the user's value
            inputPrice: fresh.input !== undefined ? fresh.input : (before?.input_price ?? 0),
            outputPrice: fresh.output !== undefined ? fresh.output : (before?.output_price ?? 0),
            currency: preset.currency,
          });
          db.prepare('DELETE FROM model_aliases WHERE provider_id = ? AND real_model IN (?, ?)').run(
            p,
            'kimi-k2',
            'kimi-k2-turbo',
          );
          logActivity('warn', 'config', `Kimi 开放平台别名已更新到 ${fresh.id}（kimi-k2 / kimi-k2-turbo 已下线）`);
        }
      }
    }

    // Zhipu: glm-4.6-air has been retired; point its alias to glm-4.5-air instead;
    // also, these aliases were originally priced in USD; switch the currency to CNY for this CNY-based vendor (values unchanged, only the unit changes)
    if (!done.has('zhipu-model-refresh')) {
      done.add('zhipu-model-refresh');
      const p = (db.prepare("SELECT id FROM providers WHERE preset_key = 'zhipu'").get() as { id: string } | undefined)
        ?.id;
      const preset = findPreset('zhipu');
      if (p && preset) {
        const rows = db
          .prepare('SELECT alias, real_model, input_price, output_price, currency FROM model_aliases WHERE provider_id = ?')
          .all(p) as { alias: string; real_model: string; input_price: number; output_price: number; currency: string }[];
        for (const r of rows) {
          const nextId = r.real_model === 'glm-4.6-air' ? 'glm-4.5-air' : r.real_model;
          const m = findPresetModel(preset, nextId);
          const realModel = m ? m.id : nextId;
          const changed = realModel !== r.real_model || r.currency !== 'CNY';
          if (!changed) continue;
          // Only override when the preset actually has an official price; otherwise keep the user's own value
          this.upsertAlias({
            providerId: p,
            alias: r.alias,
            realModel,
            inputPrice: m?.input !== undefined ? m.input : r.input_price,
            outputPrice: m?.output !== undefined ? m.output : r.output_price,
            currency: preset.currency,
          });
          logActivity('warn', 'config', `智谱别名 ${r.alias} 已更新（${r.real_model} → ${realModel}，货币改为人民币）`);
        }
      }
    }

    // Endpoint definitions follow the built-in presets (the UI offers no endpoint editing; users change the Key and switches).
    // When the address shape in a preset changes, old databases keep stale endpoints JSON — for example, the Qianfan plan address
    // was confirmed to have no /v1 for OpenAI compatibility, while the old value would send requests to /personal/v1/... and get a 404.
    if (Number(loadSettings().endpointsRev ?? 0) < ENDPOINTS_REV) {
      const rows = db.prepare('SELECT id, preset_key FROM providers WHERE preset_key IS NOT NULL').all() as {
        id: string;
        preset_key: string;
      }[];
      let touched = 0;
      for (const r of rows) {
        const preset = findPreset(r.preset_key);
        if (!preset) continue;
        db.prepare('UPDATE providers SET endpoints = ?, key_scope = ? WHERE id = ?').run(
          JSON.stringify(preset.endpoints),
          preset.keyScope,
          r.id,
        );
        touched++;
      }
      if (touched) logActivity('info', 'config', `已按最新预设刷新 ${touched} 个提供商的端点定义`);
      saveSettings({ endpointsRev: ENDPOINTS_REV });
    }

    saveSettings({ seededPresets: [...done] });
  },
};

/** Preseed a few aliases for built-in providers so CLIs in containers work without creating aliases first */
function seedAliases(provider: ModelProvider, preset: ProviderPreset): void {
  const seeds: Record<string, [string, string][]> = {
    anthropic: [['fast', 'claude-haiku-4-5'], ['strong', 'claude-sonnet-4-5']],
    openai: [['openai-fast', 'gpt-5-mini'], ['openai-strong', 'gpt-5']],
    deepseek: [['deepseek-flash', 'deepseek-flash'], ['deepseek-pro', 'deepseek-v4-pro']],
    qianfan: [['ernie', 'ernie-5.5-flash-preview'], ['qianfan-deepseek', 'deepseek-v4-pro']],
    'qianfan-plan': [['qianfan-plan', 'qianfan-code-latest']],
    'kimi-code': [['kimi-code', 'kimi-for-coding'], ['kimi-pro', 'k3.1-pro']],
    moonshot: [['kimi', 'kimi-k3.1-pro']],
    zhipu: [['glm', 'glm-5.1']],
    'zhipu-coding': [['glm-coding', 'glm-5.1']],
    tencent: [['hy4-flash', 'hy4-flash'], ['hy4', 'hy4']],
    'tencent-plan': [['tencent-plan', 'hy4-flash']],
  };
  for (const [alias, modelId] of seeds[preset.key] ?? []) {
    const m = findPresetModel(preset, modelId);
    if (!m) continue;
    providersStore.upsertAlias({
      providerId: provider.id,
      alias,
      realModel: m.id,
      inputPrice: m.input ?? 0,
      outputPrice: m.output ?? 0,
      currency: preset.currency,
    });
  }
}
