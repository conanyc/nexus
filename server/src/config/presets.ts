import type { EndpointProtocol, ProviderEndpoint } from '../domain/types.ts';

/**
 * 内置提供商预设：端点、支持模型、官方价格、Key 作用域。
 *
 * 数据来源（2026-11 官方文档）：
 *   DeepSeek   https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 *   百度千帆    https://cloud.baidu.com/doc/qianfan-docs/s/7m95lyy43（模型列表）
 *              https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6（Token Plan 计费）
 *   Kimi Code  https://www.kimi.com/code/docs/（双协议 Base URL 与模型 ID）
 *   GLM        https://open.bigmodel.cn/pricing（Coding Plan 端点 /api/anthropic）
 *   Anthropic  https://docs.anthropic.com/en/docs/about-claude/models
 *   OpenAI     https://platform.openai.com/docs/models
 *
 * 三条约定：
 *   1. 一个厂商可以有**多条端点**（OpenAI 兼容 / Anthropic 兼容 / Responses），
 *      同一把 Key 能同时驱动它们——所以 endpoints 是数组，不是单个 baseUrl。
 *   2. 计费方案不同则 Key 不同（Token Plan / Coding Plan / 会员），这类拆成独立
 *      preset，用 keyScope 标出来，避免用户拿错 Key 得到 401。
 *   3. 价格单位是「每百万 Token」，货币由 currency 指定；CNY 按设置里的汇率折算成
 *      USD 记账。没有公开刊例价就不写（undefined），界面提示"未定价"，不编数字。
 */

export type Currency = 'USD' | 'CNY';

export type { EndpointProtocol, ProviderEndpoint };

export interface PresetModel {
  /** 请求体 model 字段要填的值 */
  id: string;
  label: string;
  /** 上下文长度，仅展示 */
  context: string;
  /** 每百万 Token 输入价（undefined = 官方未公开刊例价，或订阅制无单价） */
  input?: number;
  /** 每百万 Token 输出价 */
  output?: number;
  note?: string;
}

/**
 * 一个可接入端点。同一厂商可以并列多条，共用同一把 Key。
 * protocol 是上游能力（anthropic / openai / responses），与入站协议 codex 的
 * 换算见 endpointProtocolOf()。
 */
export type PresetEndpoint = ProviderEndpoint;

/** Key 适用范围：general = 按量付费通用 Key；plan = 套餐/会员专属 Key */
export type KeyScope = 'general' | 'plan';

/**
 * Key 形态识别：同一厂商的套餐 Key 有固定前缀，填错卡片时可以当场拦下来。
 * pattern 是正则（字符串形式，便于通过 /api/providers/presets 送到前端）。
 */
export interface KeyCrossHint {
  pattern: string;
  /** 这把 Key 实际该填到哪个方案 */
  suggestPreset: string;
  message: string;
}

export interface ProviderPreset {
  key: string;
  /** 归属厂商，界面按此把多个方案归到同一张卡片 */
  vendor: string;
  name: string;
  /** 主协议，决定默认鉴权头（x-api-key / Bearer），端点级仍以 endpoint.protocol 为准 */
  kind: 'openai' | 'anthropic';
  /** 主端点地址（= endpoints[0].baseUrl），保留给按地址反查与旧数据 */
  baseUrl: string;
  endpoints: PresetEndpoint[];
  keyScope: KeyScope;
  /** Key 作用域提示，界面上直接显示，避免 401 */
  keyScopeNote?: string;
  docsUrl: string;
  currency: Currency;
  /** Key 输入框的占位提示，按各家真实格式填 */
  keyPlaceholder: string;
  hint?: string;
  /** 填错卡片时的当场识别规则，见 KeyCrossHint */
  keyCrossHints?: KeyCrossHint[];
  models: PresetModel[];
}

const ANTHROPIC: ProviderPreset = {
  key: 'anthropic',
  vendor: 'anthropic',
  name: 'Anthropic',
  kind: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  endpoints: [{ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', label: 'Anthropic Messages' }],
  keyScope: 'general',
  docsUrl: 'https://docs.anthropic.com/en/docs/about-claude/models',
  currency: 'USD',
  keyPlaceholder: 'sk-ant-…',
  hint: '官方另有 OpenAI 兼容层，但只支持字段子集，本工具未内置（接了会静默丢字段，不如不接）。',
  models: [
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', context: '200K', input: 1, output: 5 },
    { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', context: '200K', input: 3, output: 15 },
  ],
};

const OPENAI: ProviderPreset = {
  key: 'openai',
  vendor: 'openai',
  name: 'OpenAI',
  kind: 'openai',
  baseUrl: 'https://api.openai.com',
  endpoints: [
    { protocol: 'openai', baseUrl: 'https://api.openai.com', label: 'Chat Completions' },
    { protocol: 'responses', baseUrl: 'https://api.openai.com', label: 'Responses API', note: 'Codex CLI 走这条' },
  ],
  keyScope: 'general',
  docsUrl: 'https://platform.openai.com/docs/models',
  currency: 'USD',
  keyPlaceholder: 'sk-…',
  models: [
    { id: 'gpt-5-mini', label: 'GPT-5 mini', context: '400K', input: 0.25, output: 2 },
    { id: 'gpt-5', label: 'GPT-5', context: '400K', input: 1.25, output: 10 },
  ],
};

const DEEPSEEK: ProviderPreset = {
  key: 'deepseek',
  vendor: 'deepseek',
  name: 'DeepSeek',
  kind: 'openai',
  baseUrl: 'https://api.deepseek.com',
  endpoints: [
    { protocol: 'openai', baseUrl: 'https://api.deepseek.com', label: 'OpenAI 兼容' },
    {
      protocol: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
      label: 'Anthropic 兼容',
      note: 'Claude Code 直连用这条，Key 与 OpenAI 端点相同',
      authStyle: 'both',
    },
  ],
  keyScope: 'general',
  docsUrl: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing',
  currency: 'CNY',
  keyPlaceholder: 'sk-…',
  hint: '同一把 Key 两个端点都能用，不需要填两遍。价格按高峰时段，空闲时段半价。',
  models: [
    {
      id: 'deepseek-flash',
      label: 'DeepSeek Flash（V4.1）',
      context: '1M / 输出 384K',
      input: 2,
      output: 8,
      note: '输入按缓存未命中价；命中缓存 0.04 元/M',
    },
    {
      id: 'deepseek-v4-pro',
      label: 'DeepSeek V4 Pro',
      context: '1M / 输出 384K',
      input: 9,
      output: 27,
      note: '输入按缓存未命中价；命中缓存 0.30 元/M',
    },
  ],
};

/** 千帆通用按量付费（控制台 API Key，走 /v2 与 /anthropic） */
const QIANFAN: ProviderPreset = {
  key: 'qianfan',
  vendor: 'qianfan',
  name: '百度千帆',
  kind: 'openai',
  baseUrl: 'https://qianfan.baidubce.com/v2',
  endpoints: [
    {
      protocol: 'openai',
      baseUrl: 'https://qianfan.baidubce.com/v2',
      label: 'OpenAI 兼容',
      note: '完整路径 /v2/chat/completions，不带 v1',
    },
    {
      protocol: 'anthropic',
      baseUrl: 'https://qianfan.baidubce.com/anthropic',
      label: 'Anthropic 兼容',
      note: 'Claude Code 直连用这条，Key 与 OpenAI 端点相同',
      authStyle: 'both',
    },
  ],
  keyScope: 'general',
  docsUrl: 'https://cloud.baidu.com/doc/qianfan-docs/s/7m95lyy43',
  currency: 'CNY',
  keyPlaceholder: 'bce-v3/ALTAK-…（按量付费 Key）',
  hint: '按量付费的 API Key，同一把 Key 两个端点都能用。Token Plan 的 Key 形如 bce-v3/ALTAKSP-…，填在这里会被上游拒绝（token_plan_person_api_key_not_allowed），那类 Key 要选下面的 Token Plan 方案。',
  // 实测：Token Plan 个人版 Key 固定以 bce-v3/ALTAKSP- 开头，与按量付费的 bce-v3/ALTAK- 可区分
  keyCrossHints: [
    {
      pattern: '^bce-v3/ALTAKSP-',
      suggestPreset: 'qianfan-plan',
      message: '这把 Key 是 Token Plan 个人版 Key，填在按量付费的「百度千帆」里会被上游拒绝。应改用「百度千帆 Token Plan」。',
    },
  ],
  models: [
    { id: 'ernie-5.5-flash-preview', label: 'ERNIE 5.5 Flash Preview', context: '1M', input: 1, output: 4, note: '忙时价，闲时 1 / 4 元' },
    { id: 'ernie-5.1', input: 4, output: 18, label: 'ERNIE 5.1', context: '128K / 输出 64K' },
    { id: 'ernie-light-dt-1.0', input: 8, output: 28, label: 'ERNIE Light DT（深度思考）', context: '1M / 输出 128K' },
    { id: 'ernie-4.5-turbo-128k', label: 'ERNIE 4.5 Turbo 128K', context: '128K / 输出 12K' },
    { id: 'deepseek-v4-pro', input: 9, output: 27, label: 'DeepSeek V4 Pro', context: '1M / 输出 131K' },
    { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', context: '1M / 输出 131K' },
    { id: 'deepseek-v3.2', label: 'DeepSeek V3.2', context: '128K / 输出 32K' },
    { id: 'qwen3-235b-a22b-instruct-2507', label: 'Qwen3 235B A22B', context: '128K / 输出 32K' },
    { id: 'kimi-k2.6', input: 6.5, output: 27, label: 'Kimi K2.6', context: '256K' },
    { id: 'glm-5.1', input: 6, output: 24, label: 'GLM 5.1', context: '198K / 输出 131K' },
  ],
};

/** 千帆 Token Plan：套餐专属 Key，OpenAI 与 Anthropic 双端点 */
const QIANFAN_PLAN: ProviderPreset = {
  key: 'qianfan-plan',
  vendor: 'qianfan',
  name: '百度千帆 Token Plan',
  kind: 'openai',
  baseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/personal',
  endpoints: [
    {
      protocol: 'openai',
      baseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/personal',
      label: 'Token Plan · OpenAI 兼容',
      note: '完整路径 /v2/tokenplan/personal/chat/completions，不带 v1',
      pathStyle: 'bare',
    },
    {
      protocol: 'anthropic',
      baseUrl: 'https://qianfan.baidubce.com/anthropic/tokenplan/personal',
      label: 'Token Plan · Anthropic 兼容',
      note: 'Claude Code 用这条，完整路径 …/personal/v1/messages',
      authStyle: 'both',
    },
  ],
  keyScope: 'plan',
  keyScopeNote: 'Token Plan 有专属 Key（控制台「我的订阅」里拿），与按量付费的 Key 不通用，拿错会 401。',
  docsUrl: 'https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6',
  currency: 'CNY',
  keyPlaceholder: 'bce-v3/ALTAKSP-…（Token Plan 个人版 Key）',
  hint: 'Token Plan 只放行白名单里的模型，且额度由控制台当前选中的模型决定——下面这几个是实测能用的，不在列表里的模型名会返回 403 token_plan_person_model_not_supported。上面的是个人版地址，企业版把路径里的 personal 换成 team。',
  models: [
    {
      id: 'qianfan-code-latest',
      label: '千帆 Coding 自动优选',
      context: '随控制台',
      note: '跟随控制台当前选中的模型，切模型约 1 分钟生效；不确定用哪个就用它',
    },
    { id: 'ernie-5.5-flash-preview', label: 'ERNIE 5.5 Flash Preview', context: '1M', input: 1, output: 4, note: '忙时价' },
    { id: 'deepseek-v4-pro', input: 9, output: 27, label: 'DeepSeek V4 Pro', context: '1M / 输出 131K' },
    { id: 'glm-5.2', input: 8, output: 28, label: 'GLM 5.2', context: '1M' },
    { id: 'glm-5.1', input: 6, output: 24, label: 'GLM 5.1', context: '198K / 输出 131K' },
  ],
};

/**
 * 千帆 Coding Plan：与 Token Plan 是两个独立订阅，专属 Key 只认 /v2/coding 与 /anthropic/coding。
 * 官方原文：OpenAI 完整路径 /v2/coding/chat/completions，Anthropic 完整路径 /anthropic/coding/v1/messages。
 */
const QIANFAN_CODING: ProviderPreset = {
  key: 'qianfan-coding',
  vendor: 'qianfan',
  name: '百度千帆 Coding Plan',
  kind: 'openai',
  baseUrl: 'https://qianfan.baidubce.com/v2/coding',
  endpoints: [
    {
      protocol: 'openai',
      baseUrl: 'https://qianfan.baidubce.com/v2/coding',
      label: 'Coding Plan · OpenAI 兼容',
      note: '完整路径 /v2/coding/chat/completions',
      pathStyle: 'bare',
    },
    {
      protocol: 'anthropic',
      baseUrl: 'https://qianfan.baidubce.com/anthropic/coding',
      label: 'Coding Plan · Anthropic 兼容',
      note: 'Claude Code 用这条，完整路径 /anthropic/coding/v1/messages',
      authStyle: 'both',
    },
  ],
  keyScope: 'plan',
  keyScopeNote: 'Coding Plan 专属 Key，只能用于 /v2/coding 与 /anthropic/coding；和按量付费、Token Plan 的 Key 都不通用。',
  docsUrl: 'https://cloud.baidu.com/doc/qianfan/s/imlg0beiu',
  currency: 'CNY',
  keyPlaceholder: 'bce-v3/ALTAK-…（Coding Plan 专属 Key）',
  hint: '套餐包月，模型由控制台「订阅管理」决定，改动约 1 分钟生效。',
  models: [
    { id: 'qianfan-code-latest', label: '千帆 Coding 自动优选', context: '随控制台', note: '控制台当前选定的模型' },
    { id: 'deepseek-v4-pro', input: 9, output: 27, label: 'DeepSeek V4 Pro', context: '1M / 输出 131K' },
    { id: 'glm-5.1', input: 6, output: 24, label: 'GLM 5.1', context: '198K / 输出 131K' },
  ],
};

/** Kimi Code：会员权益，双协议 + Responses，Key 在 code.kimi.com 控制台创建 */
const KIMI_CODE: ProviderPreset = {
  key: 'kimi-code',
  vendor: 'kimi',
  name: 'Kimi Code（会员）',
  kind: 'openai',
  baseUrl: 'https://api.kimi.com/coding/v1',
  endpoints: [
    { protocol: 'openai', baseUrl: 'https://api.kimi.com/coding/v1', label: 'OpenAI 兼容' },
    { protocol: 'responses', baseUrl: 'https://api.kimi.com/coding/v1', label: 'Responses API', note: 'Codex CLI 可直连' },
    {
      protocol: 'anthropic',
      baseUrl: 'https://api.kimi.com/coding',
      label: 'Anthropic 兼容',
      note: 'Claude Code 用这条',
      authStyle: 'both',
    },
  ],
  keyScope: 'plan',
  keyScopeNote: 'Key 在 code.kimi.com 控制台创建（最多 5 个），与开放平台 platform.kimi.com 的 Key 不通用。',
  docsUrl: 'https://www.kimi.com/code/docs/',
  currency: 'CNY',
  keyPlaceholder: 'sk-…（Kimi Code 控制台创建）',
  hint: '会员订阅制，按套餐额度计费，没有单 Token 单价，所以模型价格留空、成本记 0。海外节点把 api.kimi.com 换成 api.kimi.ai。',
  models: [
    { id: 'k3.1-pro', label: 'K3.1 Pro', context: '1M', note: '仅思考模式，默认 max' },
    { id: 'k3.1-pro-highspeed', label: 'K3.1 Pro 高速版', context: '1M', note: '额度消耗约 2 倍' },
    { id: 'k3', label: 'K3', context: '1M', note: '支持 low / high / max 思考强度' },
    { id: 'k3-256k', label: 'K3 256K', context: '256K', note: '日常开发够用，消耗约为 k3 一半' },
    { id: 'kimi-for-coding', label: 'K2.8 Preview', context: '1M' },
    { id: 'kimi-for-coding-highspeed', label: 'K2.7 Code 高速版', context: '256K' },
  ],
};

/** Kimi 开放平台：按量付费，只有 OpenAI 兼容 */
const MOONSHOT: ProviderPreset = {
  key: 'moonshot',
  vendor: 'kimi',
  name: 'Kimi 开放平台',
  kind: 'openai',
  baseUrl: 'https://api.moonshot.cn/v1',
  endpoints: [{ protocol: 'openai', baseUrl: 'https://api.moonshot.cn/v1', label: 'OpenAI 兼容' }],
  keyScope: 'general',
  docsUrl: 'https://platform.moonshot.cn/docs/pricing',
  currency: 'CNY',
  keyPlaceholder: 'sk-…',
  hint: '按量付费的开放平台 Key。会员制编程权益请选上面的 Kimi Code，两边的 Key 不通用。',
  models: [
    { id: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro', context: '1M' },
    { id: 'kimi-k2.6', label: 'Kimi K2.6', context: '256K' },
  ],
};

/** GLM 开放平台：按量付费，OpenAI 兼容 */
const ZHIPU: ProviderPreset = {
  key: 'zhipu',
  vendor: 'zhipu',
  name: 'GLM（智谱开放平台）',
  kind: 'openai',
  baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  endpoints: [{ protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', label: 'OpenAI 兼容' }],
  keyScope: 'general',
  docsUrl: 'https://open.bigmodel.cn/pricing',
  currency: 'CNY',
  keyPlaceholder: '…（id.secret 中的 API Key）',
  hint: '按量付费。订阅了 GLM Coding Plan 的话选下面那个方案，端点是 /api/anthropic。',
  models: [
    { id: 'glm-5.1', label: 'GLM 5.1', context: '198K / 输出 131K' },
    { id: 'glm-5-turbo', label: 'GLM 5 Turbo', context: '198K' },
    { id: 'glm-4.6', label: 'GLM 4.6', context: '200K' },
    { id: 'glm-4.5-air', label: 'GLM 4.5 Air', context: '128K' },
  ],
};

/** GLM Coding Plan：订阅套餐，只有 Anthropic 兼容端点 */
const ZHIPU_CODING: ProviderPreset = {
  key: 'zhipu-coding',
  vendor: 'zhipu',
  name: 'GLM Coding Plan',
  kind: 'anthropic',
  baseUrl: 'https://open.bigmodel.cn/api/anthropic',
  endpoints: [
    {
      protocol: 'anthropic',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      label: 'Anthropic 兼容',
      note: '不是通用端点的 /api/paas/v4，填错会 403',
      authStyle: 'both',
    },
  ],
  keyScope: 'plan',
  keyScopeNote: 'Coding Plan 用订阅后创建的 Key，端点必须是 /api/anthropic。用通用 Key 打这个端点会 403。',
  docsUrl: 'https://open.bigmodel.cn/pricing',
  currency: 'CNY',
  keyPlaceholder: '…（Coding Plan 套餐 Key）',
  hint: '会员订阅制，额度内调用无单 Token 单价，成本记 0；要精确成本请选开放平台按量付费方案。',
  models: [
    { id: 'glm-5.1', label: 'GLM 5.1', context: '198K / 输出 131K' },
    { id: 'glm-5-turbo', label: 'GLM 5 Turbo', context: '198K' },
    { id: 'glm-4.7', label: 'GLM 4.7', context: '200K' },
    { id: 'glm-4.6', label: 'GLM 4.6', context: '200K' },
    { id: 'glm-4.5-air', label: 'GLM 4.5 Air', context: '128K' },
  ],
};

export const PRESETS: ProviderPreset[] = [
  ANTHROPIC,
  OPENAI,
  DEEPSEEK,
  QIANFAN,
  QIANFAN_PLAN,
  QIANFAN_CODING,
  KIMI_CODE,
  MOONSHOT,
  ZHIPU,
  ZHIPU_CODING,
];

/** 首次启动自动播种的方案（其余方案在界面上按需添加） */
export const SEED_PRESET_KEYS = ['anthropic', 'openai', 'deepseek', 'qianfan', 'kimi-code', 'zhipu'];

export function findPreset(key: string | null | undefined): ProviderPreset | null {
  if (!key) return null;
  return PRESETS.find((p) => p.key === key) ?? null;
}

/**
 * 按 Base URL 反查预设（用于给历史数据补 preset_key）。
 * 先精确匹配；再按地址长度从长到短做前缀匹配，避免 /v2 抢走 /v2/tokenplan/personal。
 */
export function presetByBaseUrl(baseUrl: string): ProviderPreset | null {
  const norm = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();
  const target = norm(baseUrl);
  const all = PRESETS.flatMap((p) => p.endpoints.map((e) => ({ preset: p, url: norm(e.baseUrl) })));
  const exact = all.find((x) => x.url === target);
  if (exact) return exact.preset;
  const prefix = all
    .filter((x) => target.startsWith(x.url))
    .sort((a, b) => b.url.length - a.url.length)[0];
  return prefix?.preset ?? null;
}

export function findPresetModel(preset: ProviderPreset | null, modelId: string): PresetModel | null {
  if (!preset) return null;
  return preset.models.find((m) => m.id === modelId) ?? null;
}

/** 入站协议 → 上游端点协议（codex 在入站叫 codex，上游能力叫 responses） */
export function endpointProtocolOf(protocol: 'anthropic' | 'openai' | 'codex'): EndpointProtocol {
  return protocol === 'codex' ? 'responses' : protocol;
}
