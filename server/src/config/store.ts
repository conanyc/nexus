/**
 * 模型与网关配置中心（设计文档 4.4）
 * 真实 Key 加密落库，读取时解密后仅用于网关转发，绝不返回前端明文。
 *
 * 端点模型：一个 provider 记录 = 一把 Key + 一组端点。
 * 同一厂商的双协议端点共用一把 Key，所以并列在 endpoints 里；
 * 计费方案不同（按量 / Token Plan / Coding Plan / 会员）Key 也不同，
 * 那就拆成两条 provider 记录，各自持有自己的 endpoints。
 */
import { db, nowIso } from '../db.ts';
import { decrypt, encrypt } from '../core/crypto.ts';
import { logActivity } from '../core/events.ts';
import { loadSettings, saveSettings } from '../core/config.ts';
import { findPreset, findPresetModel, PRESETS, SEED_PRESET_KEYS, presetByBaseUrl } from './presets.ts';
import type { EndpointProtocol, ProviderPreset } from './presets.ts';
import type { ModelAlias, ModelProvider, ProviderEndpoint } from '../domain/types.ts';

/**
 * 内置端点的刷新版本。改动 presets.ts 里的端点地址或 pathStyle 后把它 +1，
 * 老库会在下次启动时按新预设刷新一次 endpoints 列。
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
 * 端点解析：优先读 endpoints 列；读不到就用预设补；再不行按主协议推导一条。
 * 老库升级后第一次读就会走「用预设补」这条路，用户不需要手动改任何东西。
 */
function deriveEndpoints(r: ProviderRow): ProviderEndpoint[] {
  if (r.endpoints) {
    try {
      const parsed = JSON.parse(r.endpoints) as ProviderEndpoint[];
      if (Array.isArray(parsed) && parsed.length && parsed.every((e) => e && e.baseUrl && e.protocol)) {
        return parsed;
      }
    } catch {
      // 坏数据落到下面推导，不让一条脏记录卡住整个列表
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
  /** 内置预设标识：填了就忽略 name/kind/baseUrl/endpoints，直接用预设里的值 */
  presetKey?: string | null;
  /** 自定义提供商可以自己给端点；不填则按 kind + baseUrl 生成一条 */
  endpoints?: ProviderEndpoint[];
  keyScope?: 'general' | 'plan';
  /** 默认真实模型名；内置预设未指定时取预设的第一个模型 */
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

  /** 仅网关内部调用：取解密后的真实 Key */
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
      // 端点整体替换：主地址跟着第一条走，保持 base_url 与 endpoints 一致
      const eps = patch.endpoints.map((e) => ({ ...e, baseUrl: trimSlash(e.baseUrl) }));
      sets.push('endpoints = ?', 'base_url = ?');
      vals.push(JSON.stringify(eps), trimSlash(eps[0].baseUrl));
    } else if (patch.baseUrl !== undefined) {
      // 只改地址：把唯一端点的地址同步过去，多条端点的场景请整体提交 endpoints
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
    // 显式传空串/null = 清除默认模型，回退到别名推断
    if (patch.defaultModel !== undefined) {
      sets.push('default_model = ?');
      vals.push(patch.defaultModel?.trim() || null);
    }
    if (patch.apiKey !== undefined && patch.apiKey !== '') {
      sets.push('api_key_enc = ?', 'simulated = 0');
      vals.push(encrypt(patch.apiKey.trim()));
    }
    // 显式传空字符串 = 清掉已存的 Key，退回模拟上游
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

  /** 全局别名索引：alias → { provider, realModel, pricing } */
  resolveAlias(model: string): { provider: ModelProvider; alias: ModelAlias } | null {
    const row = db.prepare('SELECT * FROM model_aliases WHERE alias = ?').get(model) as AliasRow | undefined;
    if (!row) return null;
    const provider = this.get(row.provider_id);
    if (!provider) return null;
    return { provider, alias: aliasToDomain(row) };
  },

  /** 该提供商是否具备某种上游能力（anthropic / openai / responses） */
  supports(provider: ModelProvider, protocol: EndpointProtocol): boolean {
    return provider.endpoints.some((e) => e.protocol === protocol);
  },

  /** 取该协议对应的端点；没有就返回 null，由网关给出明确错误而不是静默 404 */
  endpointFor(provider: ModelProvider, protocol: EndpointProtocol): ProviderEndpoint | null {
    return provider.endpoints.find((e) => e.protocol === protocol) ?? null;
  },

  /**
   * 按上游能力挑选可用上游：只挑真正具备该协议的提供商，
   * 避免「有 Key 优先」把 Codex 的 responses 请求发给只会 chat/completions 的厂商。
   */
  pick(protocol: EndpointProtocol, preferProviderId?: string): ModelProvider | null {
    const all = this.list().filter((p) => p.enabled && this.supports(p, protocol));
    if (preferProviderId) {
      const hit = all.find((p) => p.id === preferProviderId);
      if (hit) return hit;
    }
    return all.find((p) => p.hasKey && !p.simulated) ?? all.find((p) => p.simulated) ?? all[0] ?? null;
  },

  /** 首次启动播种内置提供商（全部为模拟上游，配置真实 Key 后自动切换） */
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
   * 老库升级用：
   * 1) 给已有提供商按 Base URL 补上 preset_key 与 endpoints（界面据此给出模型下拉和多端点）；
   * 2) 把用户还从未见过的内置供应商补进来（只补一次，之后删掉不会再长回来）。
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
          // 老记录没有 endpoints 列的值，顺手把预设的端点写进去
          db.prepare('UPDATE providers SET preset_key = ?, endpoints = ?, key_scope = ? WHERE id = ?').run(
            hit.key,
            JSON.stringify(hit.endpoints),
            hit.keyScope,
            r.id,
          );
        }
        continue;
      }
      // 有 preset_key 但 endpoints 为空的老记录：按预设回填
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
      // 只自动补这两家；其余保持用户自己的增删结果
      if (preset.key !== 'deepseek' && preset.key !== 'qianfan' && preset.key !== 'kimi-code') continue;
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

    // DeepSeek 把模型名改成了 deepseek-flash / deepseek-v4-pro，老版本种子数据指向的
    // deepseek-chat / deepseek-reasoner 已经调不通了，一次性改过来（含人民币计价）。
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

    // Kimi 开放平台的老种子指向 kimi-k2 / kimi-k2-turbo，官方已经推到 K2.6 → K3.1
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
            // 新模型没公开刊例价就沿用原来的价格，别把用户填的数抹成 0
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

    // 智谱：glm-4.6-air 已下线，别名重指到 glm-4.5-air；
    // 另外这批别名当初按美元记的价，人民币厂商的价格口径要改成 CNY（数值不动，只改单位）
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
          // 只在预设里确实有官方价时才覆盖，否则保留用户自己填的价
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

    // 端点定义以内置预设为准（界面不提供端点编辑，用户改的是 Key 和开关）。
    // 预设里的地址形状变化时，老库的 endpoints JSON 会停在旧值 —— 比如千帆套餐地址
    // 实测确认「OpenAI 兼容不带 v1」，旧值会把请求打到 /personal/v1/... 拿 404。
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

/** 给内置供应商预置几个别名，容器里的 CLI 不用先建别名就能跑 */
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
