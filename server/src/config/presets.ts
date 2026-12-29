import type { EndpointProtocol, ProviderEndpoint } from '../domain/types.ts';

/**
 * Built-in provider presets: endpoints, supported models, official prices, Key scope.
 *
 * Data sources (November 2026 official docs):
 *   DeepSeek   https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 *   Baidu Qianfan https://cloud.baidu.com/doc/qianfan-docs/s/7m95lyy43 (model list)
 *              https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6 (Token Plan pricing)
 *   Kimi Code  https://www.kimi.com/code/docs/ (dual-protocol Base URL and model IDs)
 *   GLM        https://open.bigmodel.cn/pricing (Coding Plan endpoint /api/anthropic)
 *   Anthropic  https://docs.anthropic.com/en/docs/about-claude/models
 *   OpenAI     https://platform.openai.com/docs/models
 *   Tencent TokenHub https://cloud.tencent.com/document/product/1823/130079 (models & endpoints)
 *                    https://cloud.tencent.com/document/product/1823/130055 (Guangzhou pricing)
 *                    https://cloud.tencent.com/document/product/1823/130060 (Token Plan)
 *
 * Three conventions:
 *   1. A vendor can have **multiple endpoints** (OpenAI-compatible / Anthropic-compatible / Responses),
 *      and the same Key can drive them all — so endpoints is an array, not a single baseUrl.
 *   2. Different billing plans mean different Keys (Token Plan / Coding Plan / membership); these are split into separate
 *      presets, marked with keyScope, to avoid users grabbing the wrong Key and getting a 401.
 *   3. Price unit is "per million Tokens", with the currency given by currency; CNY is converted to
 *      USD for accounting at the rate in settings. No published list price means leave it out (undefined); the UI shows "unpriced" — don't invent numbers.
 */

export type Currency = 'USD' | 'CNY';

export type { EndpointProtocol, ProviderEndpoint };

export interface PresetModel {
  /** Value to put in the model field of the request body */
  id: string;
  label: string;
  /** Context length, display only */
  context: string;
  /** Input price per million Tokens (undefined = no official list price published, or subscription has no per-Token price) */
  input?: number;
  /** Output price per million Tokens */
  output?: number;
  note?: string;
}

/**
 * A connectable endpoint. A single vendor may have several in parallel, sharing the same Key.
 * protocol is the upstream capability (anthropic / openai / responses); its conversion with the inbound protocol codex
 * is in endpointProtocolOf().
 */
export type PresetEndpoint = ProviderEndpoint;

/** Key scope: general = general pay-as-you-go Key; plan = plan/member-only Key */
export type KeyScope = 'general' | 'plan';

/**
 * Key shape recognition: a vendor's plan Keys have a fixed prefix, so a wrong card can be rejected on the spot.
 * pattern is a regex (as a string, so it can be sent to the frontend via /api/providers/presets).
 */
export interface KeyCrossHint {
  pattern: string;
  /** Which plan this Key actually belongs in */
  suggestPreset: string;
  message: string;
}

export interface ProviderPreset {
  key: string;
  /** Owning vendor; the UI uses this to group multiple plans into the same card */
  vendor: string;
  name: string;
  /** Primary protocol, decides the default auth header (x-api-key / Bearer); at endpoint level endpoint.protocol still takes precedence */
  kind: 'openai' | 'anthropic';
  /** Primary endpoint URL (= endpoints[0].baseUrl), kept for reverse lookup by URL and legacy data */
  baseUrl: string;
  endpoints: PresetEndpoint[];
  keyScope: KeyScope;
  /** Key scope hint, shown directly in the UI to avoid 401s */
  keyScopeNote?: string;
  docsUrl: string;
  currency: Currency;
  /** Placeholder hint for the Key input, using each vendor's real format */
  keyPlaceholder: string;
  hint?: string;
  /** On-the-spot recognition rule for a Key filled in the wrong card, see KeyCrossHint */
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

/** Qianfan general pay-as-you-go (console API Key, uses /v2 and /anthropic) */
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
  // Verified in practice: personal Token Plan Keys always start with bce-v3/ALTAKSP-, distinguishable from the pay-as-you-go bce-v3/ALTAK-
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

/** Qianfan Token Plan: plan-only Key, dual OpenAI and Anthropic endpoints */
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
 * Qianfan Coding Plan: a separate subscription from Token Plan; its dedicated Key only works with /v2/coding and /anthropic/coding.
 * Official text: full OpenAI path /v2/coding/chat/completions, full Anthropic path /anthropic/coding/v1/messages.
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

/** Kimi Code: membership benefit, dual protocol + Responses, Key created in the code.kimi.com console */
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

/** Kimi open platform: pay-as-you-go, OpenAI-compatible only */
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

/** GLM open platform: pay-as-you-go, OpenAI-compatible */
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

/** GLM Coding Plan: subscription plan, Anthropic-compatible endpoint only */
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

/** Tencent Cloud TokenHub pay-as-you-go: one Key drives OpenAI / Responses / Anthropic (Guangzhou) */
const TENCENT: ProviderPreset = {
  key: 'tencent',
  vendor: 'tencent',
  name: '腾讯云 TokenHub',
  kind: 'openai',
  baseUrl: 'https://tokenhub.tencentmaas.com/v1',
  endpoints: [
    { protocol: 'openai', baseUrl: 'https://tokenhub.tencentmaas.com/v1', label: 'OpenAI 兼容' },
    { protocol: 'responses', baseUrl: 'https://tokenhub.tencentmaas.com/v1', label: 'Responses API', note: 'Codex CLI 走这条' },
    {
      protocol: 'anthropic',
      baseUrl: 'https://tokenhub.tencentmaas.com/v1',
      label: 'Anthropic 兼容',
      note: 'Claude Code 用这条，Key 与上面两条相同',
      authStyle: 'both',
    },
  ],
  keyScope: 'general',
  docsUrl: 'https://cloud.tencent.com/document/product/1823/130079',
  currency: 'CNY',
  keyPlaceholder: 'sk-…（TokenHub API Key 管理页创建）',
  hint: '广州地域地址，价格按广州刊例价；新加坡地域换成 tokenhub-intl.tencentmaas.com，两地 Key 不互通。模型要先在控制台开通，否则返回 402。办了 Token Plan 的话选下面那个方案。',
  keyCrossHints: [
    {
      pattern: '^sk-tp-',
      suggestPreset: 'tencent-plan',
      message: '这把 Key 是 Token Plan 套餐 Key，填在按量付费的「腾讯云 TokenHub」里会被上游拒绝。应改用「腾讯云 TokenHub Token Plan」。',
    },
  ],
  models: [
    { id: 'hy4-flash', label: 'Hy4.1 flash', context: '1M / 输出 64K', input: 0.5, output: 2, note: 'Hy4 flash 已静默升级为 Hy4.1 flash；缓存命中 0.02 元/M' },
    { id: 'hy4', label: 'Hy4', context: '1M / 输出 64K', input: 6, output: 18, note: '2026-12-31 前按目录价 5 折结算；缓存命中 0.3 元/M' },
    { id: 'hy3', label: 'Hy3', context: '256K / 输出 128K', input: 1, output: 4, note: '缓存命中 0.25 元/M' },
    { id: 'deepseek/deepseek-flash', label: 'DeepSeek V4.1 Flash 1214（原厂直供）', context: '1M / 输出 384K', input: 2, output: 8, note: '高峰价；闲时 1 / 4 元/M' },
    { id: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro 0813（原厂直供）', context: '1M / 输出 384K', input: 9, output: 27, note: '高峰价；闲时 4.5 / 13.5 元/M' },
    { id: 'deepseek-v4.1-flash-1214', label: 'DeepSeek V4.1 Flash 1214', context: '1M / 输出 384K', input: 2, output: 8, note: '高峰价；闲时 1 / 4 元/M' },
    { id: 'deepseek-v4-pro-0813', label: 'DeepSeek V4 Pro 0813', context: '1M / 输出 384K', input: 9, output: 27, note: '高峰价；闲时 4.5 / 13.5 元/M' },
    { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', context: '1M / 输出 384K', input: 12, output: 24, note: '不分峰谷' },
    { id: 'glm-5.4', label: 'GLM-5.4', context: '1M / 输出 128K', input: 8, output: 28 },
    { id: 'glm-5.3', label: 'GLM-5.3', context: '1M / 输出 128K', input: 8, output: 28 },
    { id: 'glm-5.3-flash', label: 'GLM-5.3-Flash', context: '1M / 输出 128K', input: 0.8, output: 2.8 },
    { id: 'glm-5.3-flashx', label: 'GLM-5.3-FlashX', context: '1M / 输出 128K', input: 2, output: 7 },
    { id: 'glm-5.2', label: 'GLM-5.2', context: '1M / 输出 128K', input: 8, output: 28 },
    { id: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro', context: '1M', input: 13, output: 68 },
    { id: 'kimi-k3.1-pro-highspeed', label: 'Kimi K3.1 Pro HighSpeed', context: '1M', input: 26, output: 136 },
    { id: 'kimi-k3', label: 'Kimi K3', context: '1M', input: 20, output: 100 },
    { id: 'kimi-k2.8-preview', label: 'Kimi K2.8 Preview', context: '1M', input: 6.5, output: 27 },
    { id: 'kimi-k2.6', label: 'Kimi K2.6', context: '256K', input: 6.5, output: 27 },
    { id: 'minimax-m4', label: 'MiniMax-M4', context: '1M / 输出 256K', input: 5, output: 20 },
    { id: 'minimax-m4-highspeed', label: 'MiniMax-M4-Highspeed', context: '1M / 输出 256K', input: 10, output: 40 },
    { id: 'minimax-m3.1-flash', label: 'MiniMax-M3.1-Flash', context: '1M / 输出 512K', input: 1, output: 4 },
    { id: 'mimo-v2.6-pro', label: 'MiMo-V2.6-Pro', context: '1M / 输出 128K', input: 3, output: 6 },
    { id: 'mimo-v2.6-flash', label: 'MiMo-V2.6-Flash', context: '1M / 输出 128K', input: 1, output: 2 },
    { id: 'step-5', label: 'Step 5', context: '1M / 输出 64K', input: 7, output: 20 },
  ],
};

/** Tencent Cloud Token Plan: subscription key (sk-tp-), AI tools only, separate /plan/v3 and /plan/anthropic paths */
const TENCENT_PLAN: ProviderPreset = {
  key: 'tencent-plan',
  vendor: 'tencent',
  name: '腾讯云 TokenHub Token Plan',
  kind: 'openai',
  baseUrl: 'https://tokenhub.tencentmaas.com/plan/v3',
  endpoints: [
    {
      protocol: 'openai',
      baseUrl: 'https://tokenhub.tencentmaas.com/plan/v3',
      label: 'Token Plan · OpenAI 兼容',
      note: '完整路径 /plan/v3/chat/completions，不带 v1',
      pathStyle: 'bare',
    },
    {
      protocol: 'responses',
      baseUrl: 'https://tokenhub.tencentmaas.com/plan/v3',
      label: 'Token Plan · Responses API',
      note: '完整路径 /plan/v3/responses',
      pathStyle: 'bare',
    },
    {
      protocol: 'anthropic',
      baseUrl: 'https://tokenhub.tencentmaas.com/plan/anthropic',
      label: 'Token Plan · Anthropic 兼容',
      note: 'Claude Code 用这条，完整路径 /plan/anthropic/v1/messages',
      authStyle: 'both',
    },
  ],
  keyScope: 'plan',
  keyScopeNote: 'Token Plan 专属 Key（sk-tp- 开头），通用版与 Hy 版共用一把；只允许在 AI 工具里用，禁止脚本或后端自动化调用。按量付费 Key 在这里会被 401。',
  docsUrl: 'https://cloud.tencent.com/document/product/1823/130119',
  currency: 'CNY',
  keyPlaceholder: 'sk-tp-…（Token Plan 套餐 Key）',
  hint: '订阅制按积分扣额度，没有单 Token 单价，成本记 0。套餐内的模型会动态调整，以控制台当前展示为准；Model ID 必须全小写。',
  models: [
    { id: 'hy4-flash', label: 'Hy4.1 flash', context: '1M / 输出 64K' },
    { id: 'hy4', label: 'Hy4', context: '1M / 输出 64K' },
    { id: 'tc-code-latest', label: 'Auto（智能路由）', context: '随套餐', note: '仅通用 Token Plan；系统自动匹配模型' },
    { id: 'deepseek/deepseek-flash', label: 'DeepSeek V4.1 Flash 1017（原厂直供）', context: '1M / 输出 384K' },
    { id: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro 正式版（原厂直供）', context: '1M / 输出 384K' },
    { id: 'deepseek-v4.1-flash-1214', label: 'DeepSeek V4.1 Flash 1214', context: '1M / 输出 384K' },
    { id: 'deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash 1017', context: '1M / 输出 384K' },
    { id: 'deepseek-v4-pro-0813', label: 'DeepSeek V4 Pro 0813', context: '1M / 输出 384K' },
    { id: 'glm-5.4', label: 'GLM-5.4', context: '1M / 输出 128K' },
    { id: 'glm-5.3', label: 'GLM-5.3', context: '1M / 输出 128K' },
    { id: 'glm-5.3-flash', label: 'GLM-5.3-Flash', context: '1M / 输出 128K' },
    { id: 'glm-5.2', label: 'GLM-5.2', context: '1M / 输出 128K' },
    { id: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro', context: '1M' },
    { id: 'kimi-k3', label: 'Kimi K3', context: '1M' },
    { id: 'kimi-k2.8-preview', label: 'Kimi K2.8 Preview', context: '1M' },
    { id: 'kimi-k2.7-code', label: 'Kimi K2.7 Code', context: '256K', note: '2027-01-07 下线' },
    { id: 'minimax-m4', label: 'MiniMax-M4', context: '1M / 输出 256K' },
    { id: 'minimax-m4-highspeed', label: 'MiniMax-M4-Highspeed', context: '1M / 输出 256K' },
    { id: 'minimax-m3.1-flash', label: 'MiniMax-M3.1-Flash', context: '1M / 输出 512K' },
    { id: 'minimax-m3', label: 'MiniMax-M3', context: '1M / 输出 512K' },
    { id: 'mimo-v2.6-flash', label: 'MiMo-V2.6-Flash', context: '1M / 输出 128K' },
    { id: 'step-5', label: 'Step 5', context: '1M / 输出 64K' },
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
  TENCENT,
  TENCENT_PLAN,
];

/** Plans auto-seeded on first startup (the rest are added on demand in the UI) */
export const SEED_PRESET_KEYS = ['anthropic', 'openai', 'deepseek', 'qianfan', 'kimi-code', 'zhipu', 'tencent'];

export function findPreset(key: string | null | undefined): ProviderPreset | null {
  if (!key) return null;
  return PRESETS.find((p) => p.key === key) ?? null;
}

/**
 * Reverse-lookup a preset by Base URL (used to fill preset_key for legacy data).
 * First try an exact match; then prefix-match by URL length from longest to shortest, to avoid /v2 stealing /v2/tokenplan/personal.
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

/** Inbound protocol → upstream endpoint protocol (codex is called codex inbound, and responses as an upstream capability) */
export function endpointProtocolOf(protocol: 'anthropic' | 'openai' | 'codex'): EndpointProtocol {
  return protocol === 'codex' ? 'responses' : protocol;
}
