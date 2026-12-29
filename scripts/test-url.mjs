/**
 * Pure-function regression tests (no network, no server startup)
 *
 * Covers three real-world pitfalls:
 *  - Qianfan /v2 + /v1/chat/completions being joined into /v2/v1/... (upstream 404)
 *  - Qianfan plan addresses like /v2/coding are already complete prefixes; OpenAI paths have no v1, Anthropic paths do
 *  - Upstream 401 error codes (e.g. token_plan_person_api_key_not_allowed) must be translated into actionable steps
 *
 * Usage: node scripts/test-url.mjs
 */
import { joinUrl, upstreamPathFor, targetUrl } from '../server/src/gateway/url.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearProjectBackup,
  dedupeRoots,
  findProjectConfigs,
  normalizeProjectRoot,
  projectConfigCandidates,
  readProjectBackup,
  saveProjectBackup,
} from '../server/src/cli/workbuddy-projects.ts';
import { explainUpstreamAuthError } from '../server/src/core/upstream-hints.ts';
import { findPreset, presetByBaseUrl } from '../server/src/config/presets.ts';
import { isLocalWindows, LOCAL_WINDOWS_ID, LOCAL_WINDOWS_KEY } from '../server/src/nodes/local-windows.ts';
import {
  extractQianfanPrices,
  normalizeModelId,
  pickPrice,
  toPerMillion,
} from './lib/qianfan-price.mjs';
import { WINDOWS_PROBE_SCRIPT } from '../server/src/cli/windows-service.ts';
import {
  __resetHealthForTest,
  healthSnapshot,
  isDown,
  isFailoverReason,
  markFailure,
  markSuccess,
} from '../server/src/gateway/health.ts';
import {
  isOverrideTool,
  overrideOf,
  OVERRIDE_TOOLS,
  providerDefaultModel,
} from '../server/src/cli/model-choice.ts';
import {
  buildProbeScript,
  CLAUDE_AUTO_MODE_KEY,
  CLAUDE_AUTO_MODE_OFF,
  claudeAutoModeBlock,
  codexConfig,
  CONTAINER_TOOLS,
  DSH_RUNTIME_PIN,
  ENV_TEMPLATES,
  envBlock,
  fileConfigOf,
  getTool,
  kimiConfig,
  mergeClaudeSettings,
  npmPlatformArgs,
  parseProbe,
  PROBE_SCRIPT,
  versionAtLeast,
  versionPair,
} from '../server/src/cli/catalog.ts';
import {
  baseUrlVariants,
  isResponsesEntry,
  isWorkbuddyManagedEntry,
  maskWorkbuddyKeys,
  parseWorkbuddyModels,
  serializeWorkbuddyModels,
  splitWorkbuddyEndpoint,
  workbuddyGatewayUrl,
} from '../server/src/cli/workbuddy.ts';
import { resolveRoute } from '../server/src/gateway/routes.ts';
import { nodeTargetFor } from '../server/src/cli/runtime.ts';
import {
  compareVersions,
  parseLatestRelease,
  RELEASES_API,
  UPDATE_REPO,
  versionFromTag,
} from '../server/src/api/updates.ts';
import { appVersion, versionInfo } from '../server/src/api/system.ts';
import {
  DSH_CRED_REL,
  DSH_HOME_LABEL,
  DSH_PATCH_REL,
  DSH_NPM_PACKAGES,
  DSH_PROFILE_ARTIFACTS,
  DSH_SHIMS,
  dshPathRemovals,
  isDshManaged,
  isDshPinned,
  dshRouteSnippet,
  mergeDshCredential,
  mergeDshModelPin,
  mergeDshProvider,
  removeDshCredential,
  removeDshModelPin,
  removeDshProvider,
} from '../server/src/cli/dshtui.ts';
import {
  NPM_OFFICIAL_REGISTRY,
  buildNpmAttempts,
  buildRegistryProbeScript,
  formatMs,
  npmCleanupPowerShell,
  npmCleanupScript,
  npmFailureHint,
  npmPackumentUrl,
  parseRegistryProbeOutput,
  parseRegistrySample,
  pickNpmSource,
  registryUsable,
  splitNpmPackage,
  tempUserconfigPreludePosix,
  withNpmFastFail,
  wrapWithTempUserconfigPowerShell,
} from '../server/src/cli/npm-source.ts';

let pass = 0;
let fail = 0;

function eq(actual, expected, name) {
  if (actual === expected) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}\n       期望 ${expected}\n       实际 ${actual}`);
  }
}

/** Default endpoint: no pathStyle, joined per the /v1 convention */
const plain = (baseUrl) => ({ protocol: 'openai', baseUrl, label: '' });
/** Qianfan plan endpoint: baseUrl is already a complete prefix */
const bare = (baseUrl) => ({ protocol: 'openai', baseUrl, label: '', pathStyle: 'bare' });

console.log('joinUrl');
eq(joinUrl('https://api.openai.com', '/v1/chat/completions'), 'https://api.openai.com/v1/chat/completions', 'OpenAI 无版本段 base');
eq(joinUrl('https://api.anthropic.com/', '/v1/messages'), 'https://api.anthropic.com/v1/messages', '末尾斜杠去掉');
eq(joinUrl('https://qianfan.baidubce.com/v2', '/v1/chat/completions'), 'https://qianfan.baidubce.com/v2/chat/completions', '千帆 /v2 去掉 path 的 /v1');
eq(joinUrl('https://api.deepseek.com/anthropic', '/v1/messages'), 'https://api.deepseek.com/anthropic/v1/messages', '非版本段 base 保留 /v1');
eq(joinUrl('https://x.test/v1beta', '/v1/messages'), 'https://x.test/v1beta/messages', '长版本段 /v1beta 整段裁剪');

console.log('upstreamPathFor');
eq(upstreamPathFor(plain('https://qianfan.baidubce.com/v2'), '/v1/chat/completions'), '/v1/chat/completions', '默认不改路径');
eq(upstreamPathFor(bare('https://qianfan.baidubce.com/v2/coding'), '/v1/chat/completions'), '/chat/completions', 'bare 去掉 /v1');
eq(upstreamPathFor(bare('https://qianfan.baidubce.com/v2/coding'), '/v1/models'), '/models', 'bare 探测路径');

console.log('targetUrl（千帆四个真实地址）');
eq(
  targetUrl(plain('https://qianfan.baidubce.com/v2'), '/v1/chat/completions'),
  'https://qianfan.baidubce.com/v2/chat/completions',
  '按量付费 · OpenAI',
);
eq(
  targetUrl({ protocol: 'anthropic', baseUrl: 'https://qianfan.baidubce.com/anthropic', label: '' }, '/v1/messages'),
  'https://qianfan.baidubce.com/anthropic/v1/messages',
  '按量付费 · Anthropic',
);
eq(
  targetUrl(bare('https://qianfan.baidubce.com/v2/coding'), '/v1/chat/completions'),
  'https://qianfan.baidubce.com/v2/coding/chat/completions',
  'Coding Plan · OpenAI',
);
eq(
  targetUrl({ protocol: 'anthropic', baseUrl: 'https://qianfan.baidubce.com/anthropic/coding', label: '' }, '/v1/messages'),
  'https://qianfan.baidubce.com/anthropic/coding/v1/messages',
  'Coding Plan · Anthropic',
);
eq(
  targetUrl(bare('https://qianfan.baidubce.com/v2/tokenplan/personal'), '/v1/chat/completions'),
  'https://qianfan.baidubce.com/v2/tokenplan/personal/chat/completions',
  'Token Plan · OpenAI',
);
eq(
  targetUrl(
    { protocol: 'anthropic', baseUrl: 'https://qianfan.baidubce.com/anthropic/tokenplan/personal', label: '' },
    '/v1/messages',
  ),
  'https://qianfan.baidubce.com/anthropic/tokenplan/personal/v1/messages',
  'Token Plan · Anthropic',
);

console.log('上游错误码解释');
{
  // Real captured response bodies (keys redacted), in both OpenAI and Anthropic wrapper formats
  const qianfanPlanWrongCard =
    '{"error":{"code":"token_plan_person_api_key_not_allowed","message":"Token Plan Person API key is not allowed for non-Token Plan Person requests","type":"invalid_request_error"},"id":"as-8jj20p1aix"}';
  const qianfanPlanWrongCardAnthropic =
    '{"type":"error","error":{"type":"api_error","message":"Error code: 401 - {\'error\': {\'code\': \'token_plan_person_api_key_not_allowed\', \'message\': \'Token Plan Person API key is not allowed for non-Token Plan Person requests\', \'type\': \'invalid_request_error\'}}"}}';
  const badKey =
    '{"error":{"code":"invalid_iam_token","message":"invalid_iam_token","type":"invalid_request_error"},"id":"as-j824idrxns"}';

  eq(
    explainUpstreamAuthError(qianfanPlanWrongCard)?.hint.includes('百度千帆 Token Plan'),
    true,
    'Token Plan Key 填错卡片 → 指向 Token Plan 方案（OpenAI 包装）',
  );
  eq(
    explainUpstreamAuthError(qianfanPlanWrongCardAnthropic)?.hint.includes('百度千帆 Token Plan'),
    true,
    'Token Plan Key 填错卡片 → 指向 Token Plan 方案（Anthropic 包装）',
  );
  // The UI uses suggestPreset to decide whether to show the "one-click switch" button, so it must be a key that actually exists in a preset
  eq(
    explainUpstreamAuthError(qianfanPlanWrongCard)?.suggestPreset,
    'qianfan-plan',
    'Token Plan 错填 → suggestPreset 指向 qianfan-plan',
  );
  eq(
    explainUpstreamAuthError(qianfanPlanWrongCard)?.suggestPreset
      ? findPreset(explainUpstreamAuthError(qianfanPlanWrongCard).suggestPreset)?.name
      : null,
    '百度千帆 Token Plan',
    'suggestPreset 能在预设表里解析出名字',
  );
  eq(
    explainUpstreamAuthError(
      '{"error":{"code":"coding_plan_api_key_not_allowed","message":"not allowed"}}',
    )?.suggestPreset,
    'qianfan-coding',
    'Coding Plan 错填 → suggestPreset 指向 qianfan-coding',
  );
  eq(
    explainUpstreamAuthError(
      '{"error":{"code":"token_plan_person_model_not_supported","message":"model not supported"}}',
    )?.suggestPreset,
    undefined,
    '模型不在套餐内 → 不给改填建议（换模型即可，Key 是好的）',
  );
  eq(explainUpstreamAuthError(badKey)?.hint.includes('复制不完整'), true, 'invalid_iam_token → 提示 Key 本身无效');
  eq(explainUpstreamAuthError('{"error":"something else"}'), null, '未知错误码不硬解释');
  eq(explainUpstreamAuthError(''), null, '空响应返回 null');
}

{
  // Key shape detection: catch a key entered into the wrong card on the spot, instead of waiting for "Test Connection"
  const qianfan = findPreset('qianfan');
  const planKey = 'bce-v3/ALTAKSP-6eHo348PmlvPBIe8fYgni/c6dae87c1e3225860d069aa9b939821f08c543bd';
  const generalKey = 'bce-v3/ALTAKH1a2b3c4d5e6f7g8h/9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b';

  eq(qianfan.keyCrossHints?.length, 1, '千帆按量付费方案配了 Key 形态识别');
  eq(
    qianfan.keyCrossHints?.some((h) => new RegExp(h.pattern).test(planKey)),
    true,
    'ALTAKSP- 开头的 Key 命中「这是 Token Plan Key」',
  );
  eq(
    qianfan.keyCrossHints?.some((h) => new RegExp(h.pattern).test(generalKey)),
    false,
    'ALTAK- 开头的按量付费 Key 不误报',
  );
  eq(
    qianfan.keyCrossHints?.[0]?.suggestPreset
      ? findPreset(qianfan.keyCrossHints[0].suggestPreset)?.name
      : null,
    '百度千帆 Token Plan',
    'Key 形态识别的目标方案存在',
  );

  // Token Plan only allows whitelisted models; adding back a 403 model to a preset turns red immediately
  const verified = ['qianfan-code-latest', 'ernie-5.5-flash-preview', 'deepseek-v4-pro', 'glm-5.2', 'glm-5.1'];
  const planModels = findPreset('qianfan-plan').models.map((m) => m.id);
  eq(
    planModels.every((id) => verified.includes(id)),
    true,
    `Token Plan 预设模型都在实测白名单内（当前 ${planModels.join(' / ')}）`,
  );
}

console.log('腾讯云 TokenHub 端点与 Key 形态');
{
  const tencent = findPreset('tencent');
  const plan = findPreset('tencent-plan');
  const byProto = (preset, proto) => preset.endpoints.find((e) => e.protocol === proto);

  eq(
    targetUrl(byProto(tencent, 'openai'), '/v1/chat/completions'),
    'https://tokenhub.tencentmaas.com/v1/chat/completions',
    '按量付费 · OpenAI 兼容',
  );
  eq(
    targetUrl(byProto(tencent, 'responses'), '/v1/responses'),
    'https://tokenhub.tencentmaas.com/v1/responses',
    '按量付费 · Responses API',
  );
  eq(
    targetUrl(byProto(tencent, 'anthropic'), '/v1/messages'),
    'https://tokenhub.tencentmaas.com/v1/messages',
    '按量付费 · Anthropic 兼容',
  );
  eq(
    targetUrl(byProto(plan, 'openai'), '/v1/chat/completions'),
    'https://tokenhub.tencentmaas.com/plan/v3/chat/completions',
    'Token Plan · OpenAI 兼容（bare，不带 v1）',
  );
  eq(
    targetUrl(byProto(plan, 'responses'), '/v1/responses'),
    'https://tokenhub.tencentmaas.com/plan/v3/responses',
    'Token Plan · Responses API',
  );
  eq(
    targetUrl(byProto(plan, 'anthropic'), '/v1/messages'),
    'https://tokenhub.tencentmaas.com/plan/anthropic/v1/messages',
    'Token Plan · Anthropic 兼容（带 /v1/messages）',
  );

  const tpKey = 'sk-tp-abcdef123456';
  const generalKey = 'sk-abcdef123456';
  eq(
    tencent.keyCrossHints?.some((h) => new RegExp(h.pattern).test(tpKey)),
    true,
    'sk-tp- 开头的套餐 Key 命中「改填到 Token Plan」',
  );
  eq(
    tencent.keyCrossHints?.some((h) => new RegExp(h.pattern).test(generalKey)),
    false,
    '按量付费 Key 不误报',
  );
  eq(
    tencent.keyCrossHints?.[0]?.suggestPreset
      ? findPreset(tencent.keyCrossHints[0].suggestPreset)?.name
      : null,
    '腾讯云 TokenHub Token Plan',
    'Key 形态识别的目标方案存在',
  );
  eq(presetByBaseUrl('https://tokenhub.tencentmaas.com/v1')?.key, 'tencent', '按量付费地址可反查');
  eq(presetByBaseUrl('https://tokenhub.tencentmaas.com/plan/v3')?.key, 'tencent-plan', 'Token Plan OpenAI 地址可反查');
  eq(
    presetByBaseUrl('https://tokenhub.tencentmaas.com/plan/anthropic')?.key,
    'tencent-plan',
    'Token Plan Anthropic 地址可反查',
  );
  eq(explainUpstreamAuthError('{"error":{"code":"401002","message":"invalid api key"}}')?.hint.includes('站点'), true, '401002 提示站点与 Key 不匹配');
  eq(explainUpstreamAuthError('{"error":{"code":"20033","message":"invalid model"}}')?.hint.includes('小写'), true, '20033 提示模型名与小写格式');
}

/* ---------------------------------------------------------------- */
/* CLI installation and runtime checks (real pitfall: 20 was judged as satisfying >= 22)              */
/* ---------------------------------------------------------------- */

console.log('运行时版本判定');
eq(versionAtLeast('v20.18.0', '22'), false, 'v20.18.0 不满足 >= 22');
eq(versionAtLeast('v22.19.0', '22'), true, 'v22.19.0 满足 >= 22');
eq(versionAtLeast('v22.0.1', '22.19'), false, 'v22.0 不满足 >= 22.19');
eq(versionAtLeast('Python 3.10.12', '3.12'), false, 'Python 3.10 不满足 >= 3.12');
eq(versionAtLeast('Python 3.13.0', '3.12'), true, 'Python 3.13 满足 >= 3.12');
eq(versionAtLeast(null, undefined), true, '没写最低要求时一律放行');
eq(versionAtLeast('', '22'), false, '版本探测为空不能算满足');
eq(JSON.stringify(versionPair('22')), '[22,0]', '只写主版本时次版本按 0 补');

console.log('Kimi 安装与配置方式');
const kimi = getTool('kimi');
eq(kimi.install.manager, 'script', 'Kimi 走官方单二进制脚本（PyPI 包已归档）');
eq(kimi.requiresRuntime, 'none', 'Kimi 不依赖容器内的 Node/Python');
eq(kimi.configType, 'file', 'Kimi 配置落文件（官方不读环境变量）');
const kimiToml = kimiConfig('http://host.docker.internal:8899', 'nm_abc12345');
eq(kimiToml.includes('type = "openai"'), true, 'config.toml 声明 openai provider');
eq(kimiToml.includes('api_key = "nm_abc12345"'), true, 'config.toml 内联虚拟 Key');
eq(kimiToml.includes('/openai/v1'), true, 'config.toml 指向网关 OpenAI 端点');
eq(kimiToml.includes('max_context_size'), true, 'config.toml 带 model 必需字段');

console.log('探测脚本覆盖');
const probeScript = buildProbeScript();
eq(probeScript.includes('.kimi-code/bin/kimi'), true, '探测覆盖 Kimi 官方安装目录');
eq(probeScript.includes('ANMO|pkg|'), true, '探测输出包管理器（供自动补装选源）');

console.log('parseProbe 解析');
const sampleProbe = [
  'ANM|kimi|',
  'ANM|kimi|/root/.kimi-code/bin/kimi',
  'ANM|node|/usr/local/bin/node',
  'ANM|npm|/usr/local/bin/npm',
  'ANM|pip3|',
  'ANMV|node|v20.18.0',
  'ANMV|npm|10.8.2',
  'ANMV|python3|Python 3.10.12',
  'ANMO|os|ubuntu',
  'ANMO|pkg|apt-get',
  'ANMO|arch|x86_64',
  'ANMO|libc|glibc',
].join('\n');
const parsedKimi = parseProbe(kimi, sampleProbe, null, 'http://host.docker.internal:8899');
eq(parsedKimi.installed, true, '空路径不会覆盖后面的有效路径');
eq(parsedKimi.binPath, '/root/.kimi-code/bin/kimi', '兜底安装目录被识别');
eq(parsedKimi.runtimeVersions.node, 'v20.18.0', '解析出 Node 版本');
eq(parsedKimi.host.pkg, 'apt-get', '解析出包管理器');

console.log('配置指向网关的判定');
const base = 'http://host.docker.internal:8899';
const codexCfg = `base_url = "${base}/codex/v1"\nenv_key = "ANM_API_KEY"\n`;
eq(parseProbe(getTool('codex'), '', codexCfg, base).configMatchesGateway, true, 'Codex 用 env_key 也算已接网关');
eq(parseProbe(getTool('codex'), '', codexCfg, '').configMatchesGateway, false, '网关地址为空时不能判为已接');
eq(getTool('codex').mirrorRegistry, 'https://registry.npmmirror.com', 'Codex 也是 npm 分发，同样配了镜像源');
eq(getTool('codex').fallbackCommand, undefined, 'Codex 没有官方原生脚本兜底（npm 之外没别的分发）');
eq(parseProbe(kimi, '', kimiToml, base).configMatchesGateway, true, 'Kimi config.toml 被识别为已接网关');
eq(parseProbe(kimi, '', kimiConfig('http://other:1', 'nm_x'), base).configMatchesGateway, false, '地址不符不能判为已接');

console.log('模型名与真实上游对齐（真实踩坑：配置写死模拟卡模型名，请求永远走模拟）');
const gbase = 'http://host.docker.internal:8899';
const claudeBlock = envBlock('claude', gbase, 'nm_abc12345', 'qianfan-code-latest');
eq(claudeBlock.includes('ANTHROPIC_MODEL="qianfan-code-latest"'), true, 'Claude 注入的模型名钉到真实上游');
eq(claudeBlock.includes('ANTHROPIC_DEFAULT_SONNET_MODEL="qianfan-code-latest"'), true, 'Sonnet 槽位也钉住');
eq(claudeBlock.includes('ANTHROPIC_BASE_URL="http://host.docker.internal:8899/anthropic"'), true, 'BASE_URL 仍指向网关');
const claudeNative = envBlock('claude', gbase, 'nm_abc12345');
eq(claudeNative.includes('ANTHROPIC_MODEL'), false, '原生 Anthropic 上游不钉模型（保持 CLI 自选）');
eq(claudeNative.includes('ANTHROPIC_API_KEY="nm_abc12345"'), true, '不钉模型时 Key 仍要注入');
eq(envBlock('claude', gbase, 'nm_x', '').includes('ANTHROPIC_MODEL'), false, '模型为空不能注入空字符串');

const kimiPinned = kimiConfig(gbase, 'nm_abc12345', 'qianfan-code-latest');
eq(kimiPinned.includes('default_model = "anm/qianfan-code-latest"'), true, 'Kimi 默认模型按真实上游生成');
eq(kimiPinned.includes('kimi-for-coding'), false, '不再写死 kimi-for-coding');
eq(fileConfigOf('kimi', gbase, 'nm_abc12345', 'glm-5.1').includes('anm/glm-5.1'), true, 'fileConfigOf 透传模型名');
eq(fileConfigOf('kimi', gbase, 'nm_abc12345', null).includes('kimi-for-coding'), true, '无真实上游时回落内置名');
eq(codexConfig(gbase, 'gpt-5').includes('model = "gpt-5"'), true, 'Codex 模型名可定制');

console.log('模型选择：容器覆盖 > 提供商默认 > 别名推断');
const fakeProvider = (defaultModel, aliases, presetKey) => ({
  id: 'p1', name: '测试卡', defaultModel, aliases, presetKey,
});
const aliasA = [{ realModel: 'first-alias-model', alias: 'a' }];
eq(providerDefaultModel(fakeProvider('chosen-model', aliasA, 'qianfan')), 'chosen-model', '勾选了默认模型时优先用它');
eq(providerDefaultModel(fakeProvider(null, aliasA, 'qianfan')), 'first-alias-model', '没勾默认模型时回退到第一个别名');
eq(providerDefaultModel(fakeProvider(null, [], 'qianfan-plan')), 'qianfan-code-latest', '别名也没有时回退到预设首个模型');
eq(providerDefaultModel(fakeProvider(null, [], 'custom')), null, '自定义卡无别名无默认时返回 null');
// Two containers connected to the same provider keep their choices independent
const c1 = { claude: 'qianfan-code-latest' };
const c2 = { claude: 'ernie-5.5-flash-preview' };
eq(overrideOf(c1, 'claude'), 'qianfan-code-latest', '容器1选中模型A');
eq(overrideOf(c2, 'claude'), 'ernie-5.5-flash-preview', '容器2选中模型B（与容器1不同）');
eq(overrideOf(c1, 'kimi'), null, '容器1未给 kimi 选模型时返回 null（走默认）');
eq(overrideOf({ claude: '  spaced-model  ' }, 'claude'), 'spaced-model', '覆盖值去掉首尾空格');
eq(overrideOf({ claude: '' }, 'claude'), null, '空串视为未覆盖');
eq(overrideOf(null, 'claude'), null, '无覆盖对象时返回 null');
// Regression: every new tool must be added to ONE list. The PATCH writer and the repo deserializer used to
// spell the tool ids out separately, so dsh-tui's selection saved fine and was then dropped on read — the UI
// showed "follow provider default" no matter what the user picked.
eq(OVERRIDE_TOOLS.includes('dsh-tui'), true, '可覆盖模型清单含 dsh-tui');
eq(overrideOf({ 'dsh-tui': 'deepseek-reasoner' }, 'dsh-tui'), 'deepseek-reasoner', 'dsh-tui 的选择能读回');
eq(overrideOf({ workbuddy: 'x' }, 'workbuddy'), null, 'workbuddy 按条目记模型，不属于节点级覆盖');
eq(isOverrideTool('dsh-tui'), true, 'isOverrideTool 认得 dsh-tui');
eq(isOverrideTool('nope'), false, 'isOverrideTool 拒绝未知 id');
{
  const src = fs.readFileSync(new URL('../server/src/store/containers.repo.ts', import.meta.url), 'utf8');
  eq(src.includes('OVERRIDE_TOOLS'), true, 'repo 反序列化用统一清单');
  const api = fs.readFileSync(new URL('../server/src/api/http.ts', import.meta.url), 'utf8');
  eq(api.includes('OVERRIDE_TOOLS'), true, 'PATCH 写入用统一清单');
}

console.log('Claude Code 一键自动安装（源切换 / 原生脚本兜底 / settings.json）');
const claudeTool = getTool('claude');
eq(claudeTool.install.manager, 'npm', 'Claude 仍以 npm 为主安装方式');
eq(claudeTool.mirrorRegistry, 'https://registry.npmmirror.com', 'npm 官方源不通时有国内镜像可用');
eq(String(claudeTool.fallbackCommand ?? '').includes('claude.ai/install.sh'), true, 'npm 全失败时兜底官方原生脚本');
eq(claudeTool.settingsPath, '~/.claude/settings.json', '会写 settings.json');
eq((claudeTool.binPaths ?? []).some((p) => p.includes('.local/bin/claude')), true, '原生脚本装到 ~/.local/bin 也能探测到');

const fresh = JSON.parse(mergeClaudeSettings(null, gbase, 'nm_abc12345', 'qianfan-code-latest'));
eq(fresh.hasCompletedOnboarding, true, '跳过首启引导（否则 claude 一启动就卡在交互向导）');
eq(fresh.includeCoAuthoredBy, false, '默认关闭 Co-Authored-By');
eq(fresh.env.ANTHROPIC_BASE_URL, `${gbase}/anthropic`, 'settings.json 的 env 也指向网关');
eq(fresh.env.ANTHROPIC_API_KEY, 'nm_abc12345', 'settings.json 内联虚拟 Key');
eq(fresh.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1', '关闭非必要流量');
eq(fresh.env.ANTHROPIC_MODEL, 'qianfan-code-latest', '模型名钉住真实上游');

const prevUser = JSON.stringify({
  permissions: { allow: ['Bash(git:*)'] },
  includeCoAuthoredBy: true,
  env: { MY_OWN: 'keep', ANTHROPIC_MODEL: 'old-model' },
});
const merged = JSON.parse(mergeClaudeSettings(prevUser, gbase, 'nm_abc12345', null));
eq(merged.permissions.allow[0], 'Bash(git:*)', '用户自己的设置项原样保留');
eq(merged.includeCoAuthoredBy, true, '用户显式设置的开关不覆盖');
eq(merged.env.MY_OWN, 'keep', '用户自定义 env 保留');
eq(merged.env.ANTHROPIC_MODEL, undefined, '切回原生上游后要清掉旧模型名');
const broken = JSON.parse(mergeClaudeSettings('{ this is not json', gbase, 'nm_x', null));
eq(broken.env.ANTHROPIC_API_KEY, 'nm_x', '原文件损坏时重建而不是报错');

console.log('npm 平台裁剪（不裁剪会把 darwin/win32 二进制全下一遍）');
eq(npmPlatformArgs('10.8.2', 'x86_64', 'glibc'), ' --os=linux --cpu=x64 --libc=glibc', 'x64 + glibc 正确映射');
eq(npmPlatformArgs('10.8.2', 'aarch64', 'musl'), ' --os=linux --cpu=arm64 --libc=musl', 'arm64 + musl 正确映射');
eq(npmPlatformArgs('9.6.7', 'x86_64', 'glibc'), '', 'npm 9 不认识这些参数，不能传');
eq(npmPlatformArgs('10.8.2', null, 'glibc'), '', '架构未知时不裁剪');

console.log('npm 安装源选择（坏网络下先走镜像，重试前清残留）');
// 探测样本：curl -w "%{http_code} %{time_total}" 的输出
eq(parseRegistrySample('200 0.412').ms, 412, '耗时秒数换算成毫秒');
eq(parseRegistrySample('200 0.412').code, '200', '状态码原样保留');
eq(parseRegistrySample('000 0').ms, 0, '连不上时耗时为 0');
eq(parseRegistrySample('').code, '000', '没有输出视为不可用');
eq(parseRegistrySample('200 1.5').ms, 1500, '1.5s → 1500ms');
eq(parseRegistrySample('000 8.001\n000 0').ms, 8001, '多行输出取第一行合法样本');
eq(parseRegistrySample('  \n 200 0.5 \n').ms, 500, '忽略空行与首尾空白');
eq(formatMs(412), '412ms', '毫秒显示');
eq(formatMs(1500), '1.5s', '秒级显示');
eq(registryUsable({ code: '200', ms: 20 }), true, '2xx 且测到耗时才算可用');
eq(registryUsable({ code: '000', ms: 0 }), false, '超时不可用');
eq(registryUsable({ code: '404', ms: 30 }), false, '404 不可用');

eq(pickNpmSource({ code: '200', ms: 200 }, { code: '200', ms: 100 }).mirrorFirst, false, '官方源不慢时不绕镜像');
eq(pickNpmSource({ code: '200', ms: 4000 }, { code: '200', ms: 200 }).mirrorFirst, true, '官方源慢一个数量级时先走镜像');
eq(pickNpmSource({ code: '000', ms: 0 }, { code: '200', ms: 300 }).mirrorFirst, true, '官方源不可达时先走镜像');
eq(pickNpmSource({ code: '000', ms: 0 }, { code: '200', ms: 300 }).reason.includes('官方源不可达'), true, '不可达原因写清楚');
eq(pickNpmSource({ code: '200', ms: 3000 }, { code: '000', ms: 0 }).mirrorFirst, false, '镜像不可用时仍先试官方源');
eq(pickNpmSource({ code: '200', ms: 3000 }, null).mirrorFirst, false, '没配镜像就只走官方源');
eq(pickNpmSource({ code: '200', ms: 1600 }, { code: '200', ms: 900 }).mirrorFirst, false, '只慢一点、未过水位线时不折腾');

eq(npmPackumentUrl('https://registry.npmjs.org', '@anthropic-ai/claude-code'), 'https://registry.npmjs.org/@anthropic-ai%2fclaude-code', 'scope 斜杠必须编码');
eq(npmPackumentUrl('https://registry.npmmirror.com/', 'codex'), 'https://registry.npmmirror.com/codex', '尾部斜杠不重复');
// 带标签的 spec 直接拼进 URL 会让两个源都回 404，探测随即误判「镜像不可达」
eq(npmPackumentUrl('https://registry.npmjs.org', '@deepseek-harness-tui/dsh-tui@latest'), 'https://registry.npmjs.org/@deepseek-harness-tui%2fdsh-tui', '标签不进元数据地址');
eq(npmPackumentUrl('https://registry.npmjs.org', 'cowsay@1.6.0').endsWith('/cowsay'), true, '无 scope 的版本号同样剥掉');
const regProbe = buildRegistryProbeScript('https://a/x', 'https://b/x');
eq(regProbe.includes('ANM_REG_OFF=') && regProbe.includes('ANM_REG_MIR='), true, '两个源都探测');
eq(regProbe.includes('curl') && regProbe.includes('wget'), true, 'curl 优先、wget 兜底');
const probedOut = parseRegistryProbeOutput('noise\nANM_REG_OFF=200 0.900\nANM_REG_MIR=200 0.120\n');
eq(probedOut.official.ms, 900, '解析官方源耗时');
eq(probedOut.mirror.ms, 120, '解析镜像耗时');

const fastFail = withNpmFastFail('npm install -g @anthropic-ai/claude-code');
eq(fastFail.includes('--fetch-timeout=60000'), true, '加单请求超时，否则一条死连接吃掉整个任务超时');
eq(fastFail.includes('--fetch-retries=1'), true, '减少默认的 3 次重试');
eq(withNpmFastFail(fastFail).includes('--fetch-timeout=60000'), true, '重复调用不叠加参数');
eq(withNpmFastFail('curl -fsSL https://claude.ai/install.sh | bash').includes('--fetch'), false, '脚本路线不加 npm 参数');

const plan = buildNpmAttempts({
  baseCmd: 'npm install -g @anthropic-ai/claude-code',
  mirrorRegistry: 'https://registry.npmmirror.com',
  fallbackCommand: 'curl -fsSL https://claude.ai/install.sh | bash',
});
eq(plan.length, 4, '官方 → 镜像 → 镜像改配置 → 原生脚本');
eq(plan[0].label, 'npm 官方源', '默认先官方源');
eq(plan[0].cmd.includes('--fetch-timeout=60000'), true, '每条 npm 路线都带快速失败参数');
eq(plan[1].cmd.includes('--registry=https://registry.npmmirror.com'), true, '第二条用 --registry 切镜像');
eq(plan[2].pinRegistry, 'https://registry.npmmirror.com', '第三条用临时 userconfig 钉住镜像');
eq(plan[2].cmd.includes('--registry='), false, '临时 userconfig 路线不重复传 --registry');
eq(plan[3].script, true, '原生脚本路线标记为脚本类');
const mirrorPlan = buildNpmAttempts({
  baseCmd: 'npm install -g @anthropic-ai/claude-code',
  mirrorRegistry: 'https://registry.npmmirror.com',
  mirrorFirst: true,
  fallbackCommand: 'curl -fsSL https://claude.ai/install.sh | bash',
});
eq(mirrorPlan[0].label.startsWith('国内镜像'), true, '官方源慢时镜像提前');
eq(mirrorPlan[2].label, 'npm 官方源', '官方源退到其后仍保留（镜像装不上还有一次机会）');
const soloPlan = buildNpmAttempts({ baseCmd: 'npm install -g @openai/codex' });
eq(soloPlan.length, 1, '没有镜像/兜底时只有一条路线');

const cleanSh = npmCleanupScript('@anthropic-ai/claude-code');
eq(cleanSh.includes('npm root -g'), true, '按全局前缀定位');
eq(cleanSh.includes('claude-code"') && cleanSh.includes('claude-code-*'), true, '包目录与平台子包都清');
eq(cleanSh.includes('.staging/@anthropic-ai'), true, '.staging 残留会让重试撞 ENOTEMPTY');
const cleanPs = npmCleanupPowerShell('@anthropic-ai/claude-code');
eq(cleanPs.includes('npm root -g') && cleanPs.includes('Remove-Item'), true, 'Windows 侧同样清理');
eq(cleanPs.includes('@anthropic-ai'), true, 'Windows 侧定位到 scope 目录');

eq(splitNpmPackage('@anthropic-ai/claude-code').name, 'claude-code', '拆出包名');
eq(splitNpmPackage('codex').scope, '', '无 scope 时为空');

const prelude = tempUserconfigPreludePosix('https://registry.npmmirror.com', '/tmp/anm-npmrc-$$').join('\n');
eq(prelude.includes("grep -v -i"), true, '保留用户 npmrc 的其它配置（代理/私有源鉴权）');
eq(prelude.includes('registry=https://registry.npmmirror.com'), true, '临时 npmrc 里钉住镜像');
eq(prelude.includes('> "$ANM_TMPRC"'), true, '写到临时文件，不碰 ~/.npmrc');
const psTemp = wrapWithTempUserconfigPowerShell('npm install -g @anthropic-ai/claude-code', 'https://registry.npmmirror.com');
eq(psTemp.includes('"--userconfig=$tmp"'), true, 'Windows 用 --userconfig 生效');
eq(psTemp.includes('Remove-Item -LiteralPath $tmp'), true, '装完删掉临时 npmrc');
eq(psTemp.includes('Set-Content -LiteralPath $tmp'), true, '临时 npmrc 由当前用户 npmrc 派生');
const hint = npmFailureHint('@anthropic-ai/claude-code', 'https://registry.npmmirror.com');
eq(hint.includes('npm config set registry https://registry.npmmirror.com'), true, '全失败时给出用户实测有效的手工命令');
eq(hint.includes('npm config set registry https://registry.npmjs.org'), true, '并提醒把源改回去');
eq(String(getTool('claude').fallbackCommandWindows ?? '').includes('install.ps1'), true, 'Windows 兜底用 PowerShell 原生脚本');

console.log('上游健康熔断（不可用的卡降权、收到响应后恢复）');
__resetHealthForTest();
eq(isFailoverReason('connect ETIMEDOUT 160.79.104.10:443'), true, '网络超时算故障');
eq(isFailoverReason('socket hang up'), true, '连接被重置算故障');
eq(isFailoverReason('HTTP 403 Request not allowed'), true, '上游 403 也算这张卡不可用');
eq(isFailoverReason('hello world'), false, '无关文本不降权');
eq(markFailure('p2', 'X', 'hello world'), null, '无法判断的错误不降权');
eq(isDown('p2'), false, '未降权的卡仍可用');
eq(typeof markFailure('p1', 'Anthropic', 'HTTP 403 Request not allowed'), 'string', '403 返回日志说明');
eq(isDown('p1'), true, '403 后卡被降权');
eq(healthSnapshot().length, 1, '健康快照能看到被降权的卡');
eq(markSuccess('p1', 'Anthropic') !== null, true, '恢复时返回日志说明');
eq(isDown('p1'), false, '收到响应后取消降权');
eq(markSuccess('p1', 'Anthropic'), null, '未降权的卡不重复记日志');

console.log('Claude 网关配置只落 settings.json（网关 env 不写 ~/.bashrc）');
eq(getTool('claude').settingsPath, '~/.claude/settings.json', 'Claude 有原生配置文件路径');
const settingsEnv = JSON.parse(mergeClaudeSettings(null, gbase, 'nm_abc12345', 'qianfan-code-latest')).env;
for (const t of ENV_TEMPLATES.claude) {
  const expected = t.value
    .replaceAll('{base}', gbase)
    .replaceAll('{key}', 'nm_abc12345')
    .replaceAll('{model}', 'qianfan-code-latest');
  eq(settingsEnv[t.key], expected, `settings.json 覆盖 ${t.key}`);
}

console.log('Claude auto mode 服务端检查开关（网关中转必须关闭）');
eq(CLAUDE_AUTO_MODE_KEY, 'CLAUDE_CODE_AUTO_MODE_SERVER', '开关变量名固定');
eq(CLAUDE_AUTO_MODE_OFF, '0', '关闭值为 0');
const autoBlock = claudeAutoModeBlock();
eq(autoBlock.includes('export CLAUDE_CODE_AUTO_MODE_SERVER=0'), true, 'shell 块写入了 export ...=0');
eq(autoBlock.includes('ai-node-manager:claude-automode'), true, 'auto mode 块用独立标记，不与网关 env 块冲突');
const autoModeEnv = JSON.parse(mergeClaudeSettings(null, gbase, 'nm_abc12345', null)).env;
eq(autoModeEnv.CLAUDE_CODE_AUTO_MODE_SERVER, '0', 'settings.json env 同步写入（非交互 exec 兜底）');
// If the user defined a same-named env var manually (e.g. set to 1), force-correct it to 0 when connecting to the gateway
const forcedOff = JSON.parse(mergeClaudeSettings(
  JSON.stringify({ env: { CLAUDE_CODE_AUTO_MODE_SERVER: '1' } }),
  gbase, 'nm_abc12345', null,
)).env;
eq(forcedOff.CLAUDE_CODE_AUTO_MODE_SERVER, '0', '用户误设的值被纠正为 0');

console.log('Windows 本机节点');
eq(LOCAL_WINDOWS_ID, 'local-windows', '本机节点固定 ID');
eq(LOCAL_WINDOWS_KEY, 'nm_localwin', '本机虚拟 Key 固定');
eq(isLocalWindows('local-windows'), true, '能识别本机节点');
eq(isLocalWindows('abc123456789'), false, '容器不会被误判为本机');
eq(WINDOWS_PROBE_SCRIPT.includes('USERPROFILE'), true, '探测脚本用用户目录而非 $HOME');
eq(WINDOWS_PROBE_SCRIPT.includes('"ANM|" + $b + "|"'), true, '探测输出格式与容器版一致，可复用 parseProbe');
eq(WINDOWS_PROBE_SCRIPT.includes('/bin/sh'), false, '本机脚本不含 sh 语法');
const winProbe = parseProbe(getTool('claude'), 'ANM|claude|C:\\Users\\me\\claude.cmd\nANMV|node|v22.22.2\nANMO|os|windows', null, 'http://127.0.0.1:8899');
eq(winProbe.installed, true, 'Windows 路径能被 parseProbe 识别');
eq(winProbe.host.os, 'windows', '本机探测标记 os=windows');
const staleAuth = JSON.parse(mergeClaudeSettings(
  JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'sk-user', ANTHROPIC_BASE_URL: 'https://other.com', KEEP_ME: '1' } }),
  'http://127.0.0.1:8899', 'nm_localwin', null,
)).env;
eq(staleAuth.ANTHROPIC_AUTH_TOKEN, undefined, '接入网关时清掉用户旧鉴权 Key');
eq(staleAuth.KEEP_ME, '1', '无关的用户环境变量保留');
eq(staleAuth.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8899/anthropic', '本机网关地址用回环');

console.log('千帆官网价格解析（活动价·忙时 / 单位换算 / rowspan）');
eq(pickPrice('活动价：0.001 原价：0.002'), 0.001, '活动价优先于原价');
eq(pickPrice('0.008'), 0.008, '纯数字直接取价');
eq(pickPrice('活动价：0.0001</br>原价：0.0002'), 0.0001, '带 HTML 标签时仍能取到活动价');
eq(pickPrice('-'), null, '占位符不是价格');
eq(toPerMillion(0.001, '元/千tokens'), 1, '元/千tokens 换算成元/百万');
eq(toPerMillion(8, '元/百万tokens'), 8, '元/百万tokens 保持不变');
eq(toPerMillion(0.18, '元/页'), null, '非 token 计价不适用');
eq(normalizeModelId(' ERNIE-5.5-Flash-Preview '), 'ernie-5.5-flash-preview', '模型 id 归一化');

const miniPricePage = `
<h3>文本生成</h3><h4>按量后付费</h4>
<table><thead><tr><th>模型名称</th><th>版本名称</th><th>服务内容</th><th>子项</th><th>在线推理</th><th>批量推理</th><th>单位</th></tr></thead>
<tbody>
<tr><td rowspan="4" class="model-name">ERNIE-5.5-Flash</td><td rowspan="4" class="version-name">ERNIE-5.5-Flash-Preview</td><td rowspan="4">推理服务</td>
<td>输入（高峰时段：8:00-22:00）</td><td>活动价：0.001</br>原价：0.002</td><td>-</td><td>元/千tokens</td></tr>
<tr><td>输出（高峰时段：8:00-22:00）</td><td>活动价：0.004</br>原价：0.008</td><td>-</td><td>元/千tokens</td></tr>
<tr><td>输入（空闲时段：22:00-次日8:00）</td><td>活动价：0.0005</br>原价：0.001</td><td>-</td><td>元/千tokens</td></tr>
<tr><td>输出（空闲时段：22:00-次日8:00）</td><td>活动价：0.002</br>原价：0.004</td><td>-</td><td>元/千tokens</td></tr>
</tbody></table>
<h3>视觉理解</h3><h4>按量后付费</h4><table><tbody><tr><td>无关</td></tr></tbody></table>
`;
const miniPrices = extractQianfanPrices(miniPricePage);
eq(miniPrices.size, 1, '只解析文本生成/深度思考章节');
eq(miniPrices.get('ernie-5.5-flash-preview')?.input, 1, 'rowspan 继承 + 活动价忙时输入 0.001 千 → 1 百万');
eq(miniPrices.get('ernie-5.5-flash-preview')?.output, 4, '活动价忙时输出 0.004 千 → 4 百万，未被空闲档覆盖');

console.log('WorkBuddy models.json 解析与改写');
{
  const arrayDoc = JSON.stringify([
    {
      id: 'deepseek-flash',
      name: 'DeepSeek-V4.1-Flash',
      vendor: 'DeepSeek',
      url: 'https://api.deepseek.com/chat/completions',
      apiKey: 'sk-real-123456',
      supportsToolCall: true,
    },
  ]);
  const parsedArray = parseWorkbuddyModels(arrayDoc);
  eq(parsedArray?.shape, 'array', '数组形态识别');
  eq(parsedArray?.models.length, 1, '读取条目数');
  eq(parsedArray?.models[0].supportsToolCall, true, '未知字段保留在条目里');

  const objectDoc = JSON.stringify({
    availableModels: ['gpt-5'],
    models: [{ id: 'gpt-5', url: 'https://api.openai.com/v1', apiKey: 'sk-a' }],
  });
  const parsedObject = parseWorkbuddyModels(objectDoc);
  eq(parsedObject?.shape, 'object', '对象形态识别');
  const round = serializeWorkbuddyModels(parsedObject);
  eq(JSON.parse(round).availableModels[0], 'gpt-5', '序列化保留顶层 availableModels');
  eq(round.endsWith('\n'), true, '序列化末尾换行');
  eq(parseWorkbuddyModels('{bad json'), null, '非法 JSON 返回 null');
  eq(parseWorkbuddyModels(null), null, '空文件返回 null');
  eq(parseWorkbuddyModels('[]')?.models.length, 0, '空数组可解析');

  eq(
    JSON.stringify(splitWorkbuddyEndpoint('https://api.deepseek.com/chat/completions')),
    JSON.stringify({ protocol: 'openai', baseUrl: 'https://api.deepseek.com' }),
    'DeepSeek 完整端点 → 根 base',
  );
  eq(
    splitWorkbuddyEndpoint('https://api.openai.com/v1/chat/completions')?.baseUrl,
    'https://api.openai.com/v1',
    'OpenAI 端点保留 /v1 到 base',
  );
  eq(
    splitWorkbuddyEndpoint('https://qianfan.baidubce.com/v2/chat/completions')?.baseUrl,
    'https://qianfan.baidubce.com/v2',
    '千帆 /v2 不被误裁剪',
  );
  eq(splitWorkbuddyEndpoint('https://api.openai.com/v1/responses')?.protocol, 'responses', 'Responses 端点识别');
  eq(splitWorkbuddyEndpoint('https://api.anthropic.com/v1/messages')?.protocol, 'anthropic', 'Anthropic 端点识别');
  eq(splitWorkbuddyEndpoint('https://x.test/v1')?.baseUrl, 'https://x.test/v1', '只写 base 时原样保留');
  eq(splitWorkbuddyEndpoint('not-a-url'), null, '非 http(s) 地址返回 null');
  eq(splitWorkbuddyEndpoint('')?.baseUrl, undefined, '空地址返回 null');

  eq(baseUrlVariants('https://api.openai.com/v1')[1], 'https://api.openai.com', '匹配候选包含去掉版本段的 base');
  eq(baseUrlVariants('https://qianfan.baidubce.com/v2')[0], 'https://qianfan.baidubce.com/v2', '首个候选始终是原值');

  eq(isResponsesEntry({ api: 'responses' }, 'openai'), true, 'api=responses 识别为 Responses');
  eq(isResponsesEntry({}, 'responses'), true, 'url 后缀为 responses 时识别为 Responses');
  eq(isResponsesEntry({}, 'openai'), false, '普通 Chat Completions 不误判');

  const gatewayBase = 'http://127.0.0.1:8899';
  eq(workbuddyGatewayUrl(`${gatewayBase}/`), `${gatewayBase}/workbuddy/v1`, '网关地址拼接');
  eq(isWorkbuddyManagedEntry({ url: `${gatewayBase}/workbuddy/v1`, apiKey: 'nm_localwin' }, gatewayBase, 'nm_localwin'), true, '已纳管条目识别');
  eq(isWorkbuddyManagedEntry({ url: `${gatewayBase}/workbuddy/v1`, apiKey: 'sk-real' }, gatewayBase, 'nm_localwin'), false, 'Key 不匹配不算已纳管');

  const masked = maskWorkbuddyKeys(arrayDoc);
  eq(masked.includes('sk-real-123456'), false, '真实 Key 不回传前端');
  eq(masked.includes('sk-…3456'), true, '真实 Key 仅保留可辨识片段');
  eq(maskWorkbuddyKeys('not json'), 'not json', '无法解析时原样返回');
}

console.log('WorkBuddy 网关路由');
eq(resolveRoute('/workbuddy/v1/chat/completions')?.protocol, 'openai', '/workbuddy chat 走 openai');
eq(resolveRoute('/workbuddy/v1/chat/completions')?.upstreamPath, '/v1/chat/completions', '/workbuddy chat 上游路径');
eq(resolveRoute('/workbuddy/v1/chat/completions')?.cli, 'workbuddy', '/workbuddy 归属 workbuddy');
eq(resolveRoute('/workbuddy/v1/responses')?.protocol, 'codex', '/workbuddy responses 走 codex');
eq(resolveRoute('/workbuddy/v1/responses')?.upstreamPath, '/v1/responses', '/workbuddy responses 上游路径');
eq(resolveRoute('/workbuddy/v1')?.upstreamPath, '/v1/chat/completions', '只写到 /v1 时默认 chat');
eq(resolveRoute('/workbuddy')?.upstreamPath, '/v1/chat/completions', '只写到前缀时默认 chat');
eq(resolveRoute('/openai/v1/chat/completions')?.cli, 'openai', '原有 openai 路由不受影响');
eq(resolveRoute('/anthropic/v1/messages')?.cli, 'claude', '原有 anthropic 路由不受影响');
eq(resolveRoute('/health'), null, 'health 不是代理路由');

console.log('WorkBuddy 工具元数据');
eq(getTool('workbuddy')?.scope, 'local', 'WorkBuddy 仅本机');
eq(getTool('workbuddy')?.installable, false, 'WorkBuddy 不支持一键安装');
eq(getTool('workbuddy')?.configPath, '~/.workbuddy/models.json', '配置路径指向 models.json');
eq(CONTAINER_TOOLS.some((t) => t.id === 'workbuddy'), false, '容器探测不包含 WorkBuddy');
eq(WINDOWS_PROBE_SCRIPT.includes('ANM|workbuddy|'), true, 'Windows 探测脚本报告 WorkBuddy 配置');

console.log('WorkBuddy 项目级配置');
eq(normalizeProjectRoot('D:\\work\\demo\\'), 'D:\\work\\demo', '去掉尾部反斜杠');
eq(normalizeProjectRoot('D:/work/demo//'), 'D:/work/demo', '去掉尾部重复斜杠');
eq(normalizeProjectRoot('D:\\'), 'D:\\', '盘符根目录保留分隔符');
eq(normalizeProjectRoot('   '), '', '空白路径归一化为空');

const candidates = projectConfigCandidates('D:/work/demo');
eq(candidates.length, 2, '每个项目探测两个候选目录');
eq(candidates[0].dirName, '.workbuddy', '.workbuddy 优先');
eq(candidates[0].file, path.join('D:/work/demo', '.workbuddy', 'models.json'), '候选路径拼接');
eq(candidates[1].dirName, '.codebuddy', '兼容 .codebuddy 目录');
eq(projectConfigCandidates('').length, 0, '空路径没有候选');

eq(dedupeRoots(['D:\\a', ' d:/A/ ', 'D:\\b']).length, 2, '大小写与尾部斜杠去重');
eq(dedupeRoots(['', '   ']).length, 0, '空路径不参与去重');

const projectTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anm-wbproj-'));
try {
  fs.mkdirSync(path.join(projectTmp, '.workbuddy'), { recursive: true });
  fs.writeFileSync(path.join(projectTmp, '.workbuddy', 'models.json'), '[]\n', 'utf8');
  const found = findProjectConfigs([projectTmp, `${projectTmp}${path.sep}`, path.join(projectTmp, 'nope')]);
  eq(found.length, 1, '只收实际存在的项目级文件');
  eq(found[0].dirName, '.workbuddy', '记录命中的目录名');
  eq(fs.existsSync(found[0].file), true, '文件路径可直接读取');

  // Backup lives outside the project (Nexus data dir), so taking a project over leaves no artifact in the repo
  process.env.ANM_DATA_DIR = path.join(projectTmp, 'data');
  saveProjectBackup(found[0].file, '{"models":[]}');
  eq(readProjectBackup(found[0].file)?.content, '{"models":[]}', '项目级原文件可备份并读回');
  clearProjectBackup(found[0].file);
  eq(readProjectBackup(found[0].file), null, '备份可清除');
} finally {
  fs.rmSync(projectTmp, { recursive: true, force: true });
}

console.log('dsh-TUI 网关路由');
eq(resolveRoute('/dsh/v1/chat/completions')?.protocol, 'openai', '/dsh chat 走 openai');
eq(resolveRoute('/dsh/v1/chat/completions')?.upstreamPath, '/v1/chat/completions', '/dsh chat 上游路径');
eq(resolveRoute('/dsh/v1/chat/completions')?.cli, 'dsh-tui', '/dsh 归属 dsh-tui');
eq(resolveRoute('/dsh/v1/responses')?.protocol, 'codex', '/dsh responses 走 codex');
eq(resolveRoute('/dsh/v1')?.upstreamPath, '/v1/chat/completions', '只写到 /dsh/v1 时默认 chat');
eq(resolveRoute('/dsh')?.upstreamPath, '/v1/chat/completions', '只写到 /dsh 时默认 chat');
eq(resolveRoute('/dsh/v1/models')?.upstreamPath, '/v1/models', '/dsh 其它子路径按 openai 透传');
eq(resolveRoute('/dsh/v1/models')?.protocol, 'openai', '/dsh 其它子路径协议仍是 openai');

console.log('dsh-TUI 工具元数据');
eq(getTool('dsh-tui')?.scope, undefined, 'dsh-TUI 容器与本机都支持');
eq(CONTAINER_TOOLS.some((t) => t.id === 'dsh-tui'), true, '容器探测包含 dsh-TUI');
eq(getTool('dsh-tui')?.configType, 'file', '按文件类型纳管');
eq(getTool('dsh-tui')?.minRuntime, '24.9', 'Node 最低版本按 DSH 运行时要求取 24.9');
eq(nodeTargetFor('24.9'), '24.9.0', '要求 24.9 时下载 Node 24.9');
eq(nodeTargetFor('22.19'), '22.19.0', '要求 22.19 时仍下载 Node 22.19');
eq(nodeTargetFor('18'), '22.19.0', '更低要求沿用默认目标');
eq(nodeTargetFor(undefined), '22.19.0', '未声明时沿用默认目标');
eq(getTool('dsh-tui')?.install.command.includes('@deepseek-ai/dsh'), true, '安装命令含 DSH 运行时');
// The TUI's dsh adapter only validates a hardcoded runtime list, narrower than its own peer range,
// so the runtime must be pinned instead of following @latest
eq(getTool('dsh-tui')?.install.command.includes(`@deepseek-ai/dsh@${DSH_RUNTIME_PIN}`), true, 'DSH 运行时按适配器校验清单钉版');
eq(getTool('dsh-tui')?.install.command.includes('@deepseek-ai/dsh@latest'), false, 'DSH 运行时不再跟随 @latest');
// The first `dsh-tui update` bootstraps the profile through `dsh plugin`, which forwards to pnpm
eq(getTool('dsh-tui')?.install.command.includes('pnpm'), true, '安装命令带上 profile 自举所需的 pnpm');
eq(PROBE_SCRIPT.includes('dsh-tui dst'), true, '容器探测脚本查找 dsh-tui 与 dst');
eq(WINDOWS_PROBE_SCRIPT.includes('"dsh-tui","dst"'), true, 'Windows 探测脚本查找 dsh-tui 与 dst');
// A fresh `npm i -g` lands in %APPDATA%\npm, which is often absent from PATH: Get-Command alone reported
// "not installed" right after a successful install, so the probe asks npm for its real global prefix
eq(WINDOWS_PROBE_SCRIPT.includes('npm prefix -g'), true, 'Windows 探测问 npm 全局前缀，不只信 PATH');
eq(WINDOWS_PROBE_SCRIPT.includes('"dsh-tui","dst","dsh"'), true, 'Windows 探测在 npm 全局目录里找 dsh-TUI 的 shim');
// A process-local PATH only lasts for the install step: typing `dsh-tui` in the user's own shell still failed
// with CommandNotFoundException, so the directory has to go into the persistent user PATH. Reads the source
// rather than importing the service, which would drag in the DB layer.
{
  const src = fs.readFileSync(new URL('../server/src/cli/windows-service.ts', import.meta.url), 'utf8');
  eq(src.includes('SetEnvironmentVariable("Path"'), true, '收尾步骤写入持久化用户 PATH');
  eq(src.includes('ANM_DSH_PATH_BROKEN'), true, '收尾步骤报告粘连的 PATH 条目');
}
// The three paths are relative to $DSH_HOME; printing them bare produced "~/profiles/...", a file the client never reads
eq(`${DSH_HOME_LABEL}/${DSH_PATCH_REL}`, '~/.dsh/profiles/dsh-tui/cordis.patch.yml', '提示里的 patch 路径带 .dsh 前缀');
eq(`${DSH_HOME_LABEL}/${DSH_CRED_REL}`, '~/.dsh/.credentials.yaml', '提示里的凭据路径带 .dsh 前缀');

console.log('dsh-TUI provider 路由写入');
const dshBase = 'http://127.0.0.1:8899';
const dshEmpty = mergeDshProvider(null, dshBase, ['qwen-max']);
eq(dshEmpty.action, 'created', '没有 patch 时新建 llm-pi-ai 行');
eq(dshEmpty.content.includes('- id: llm-pi-ai'), true, '新建行 id 正确');
eq(dshEmpty.content.includes(`baseURL: "http://127.0.0.1:8899/dsh/v1"`), true, 'baseURL 指向网关 /dsh/v1');
eq(dshEmpty.content.includes('apiKeyEnv: NEXUS_API_KEY'), true, '密钥走凭据引用而非明文');
eq(dshEmpty.content.includes('api: openai-completions'), true, '协议声明 openai-completions');
eq(dshEmpty.content.includes('- id: "qwen-max"'), true, '模型写入 models 列表');
eq(dshEmpty.content.includes('nm_'), false, 'patch 里不出现虚拟 Key 明文');
eq(isDshManaged(dshEmpty.content, dshBase), true, '新建后判定为已纳管');
eq(isDshManaged(dshEmpty.content, 'http://other:1'), false, '网关地址不符时不算已纳管');

const dshUserRow = [
  '- id: system-prompt',
  '  config: !!js >-',
  "    (() => 'hi')()",
  '- id: llm-pi-ai',
  '  config:',
  '    providers:',
  '      deepseek:',
  '        baseURL: https://api.deepseek.com/v1',
  '        apiKeyEnv: DEEPSEEK_API_KEY',
  '- id: web',
  '  config:',
  '    searchProvider: x',
  '',
].join('\n');
const dshMerged = mergeDshProvider(dshUserRow, dshBase, ['qwen-max']);
eq(dshMerged.action, 'merged', '已有 llm-pi-ai 行时合并而非追加');
eq(dshMerged.content.includes('deepseek:\n        baseURL: https://api.deepseek.com/v1'), true, '用户已有 provider 原样保留');
eq(dshMerged.content.includes("config: !!js >-\n    (() => 'hi')()"), true, '!!js 表达式不被改写');
eq((dshMerged.content.match(/- id: llm-pi-ai/g) ?? []).length, 1, '不产生重复的 llm-pi-ai 行');
eq(isDshManaged(dshMerged.content, dshBase), true, '合并后判定为已纳管');

const dshTwice = mergeDshProvider(dshMerged.content, dshBase, ['qwen-plus']);
eq((dshTwice.content.match(/^\s+nexus:$/gm) ?? []).length, 1, '重复配置只保留一条 nexus 路由');
eq(dshTwice.content.includes('qwen-max'), false, '模型列表被整条替换');
eq(dshTwice.content.includes('qwen-plus'), true, '新模型已写入');
eq(dshTwice.content.includes('nexus-gateway'), true, '条目带可识别标记注释');

const dshSwitched = mergeDshProvider(dshTwice.content, 'http://host:9999', ['m1']);
eq(dshSwitched.content.includes('http://host:9999/dsh/v1'), true, '换网关地址后 baseURL 更新');
eq(dshSwitched.content.includes('127.0.0.1:8899'), false, '旧网关地址不残留');

const dshRemoved = removeDshProvider(dshMerged.content);
eq(dshRemoved === dshUserRow, true, '移除后与用户原始内容逐字节一致');
eq(removeDshProvider(dshEmpty.content), null, '仅由我们创建的文件移除后为空');
eq(isDshManaged(dshRemoved, dshBase), false, '移除后不再判定为已纳管');
eq(removeDshProvider(null), null, '没有文件时移除是空操作');

const dshSnippet = dshRouteSnippet(dshMerged.content);
eq(dshSnippet?.includes('nexus:') ?? false, true, '片段只展示我们的路由');
eq(dshSnippet?.includes('deepseek:') ?? true, false, '片段不包含用户的其它 provider');

try {
  mergeDshProvider('- id: llm-pi-ai\n  config: { providers: {} }\n', dshBase, ['m1']);
  eq(true, false, '单行写法应明确报错');
} catch (e) {
  eq(String(e.message).includes('单行写法'), true, '单行写法给出可操作提示');
}

console.log('dsh-TUI 安装包与清理');
eq(splitNpmPackage('@deepseek-harness-tui/dsh-tui@latest').name, 'dsh-tui', '清理时包目录名不含版本标签');
eq(splitNpmPackage(`@deepseek-ai/dsh@${DSH_RUNTIME_PIN}`).name, 'dsh', '清理时钉版号不被当成包名的一部分');
eq(splitNpmPackage('@deepseek-ai/dsh@latest').scope, '@deepseek-ai', '带标签仍能解析 scope');
eq(splitNpmPackage('@anthropic-ai/claude-code').name, 'claude-code', '无标签时保持原样');

console.log('dsh-TUI 完整卸载（删二进制/安装目录/PATH，但保用户数据与共享目录）');
eq(DSH_NPM_PACKAGES.includes('@deepseek-ai/dsh'), true, '卸载清单含 harness 运行时');
eq(DSH_NPM_PACKAGES.some((p) => p.includes('pnpm')), false, '不删 pnpm（可能与其它工具共用）');
eq(DSH_PROFILE_ARTIFACTS.includes('node_modules'), true, '删 profile 里的自举产物');
eq(DSH_PROFILE_ARTIFACTS.includes('cordis.patch.yml'), false, '保留用户的 patch 文件');
eq(DSH_SHIMS.includes('dst.cmd'), true, '删短别名 shim');
eq(DSH_SHIMS.includes('dsh-tui.ps1'), true, '删 PowerShell shim');
const npmShared = ['C:\\Users\\x\\AppData\\Roaming\\npm'];
const otherCli = ['claude', 'codex', 'kimi'];
// Shared dir still hosting Claude must stay on PATH; dsh-only dirs may go
eq(dshPathRemovals(npmShared, { [npmShared[0]]: ['claude.cmd', 'dsh-tui.cmd'] }, otherCli).length, 0, '仍有 Claude 的共享目录不从 PATH 移除');
eq(dshPathRemovals(npmShared, { [npmShared[0]]: ['dst.ps1'] }, otherCli).length, 1, '只剩 dsh 产物的目录可移除');
eq(dshPathRemovals(npmShared, {}, otherCli).length, 1, '空目录可移除');
eq(dshPathRemovals([npmShared[0], npmShared[0]], {}, otherCli).length, 1, '候选目录去重');
eq(dshPathRemovals([''], {}, otherCli).length, 0, '空目录名被忽略');
{
  const ws = fs.readFileSync(new URL('../server/src/cli/windows-service.ts', import.meta.url), 'utf8');
  eq(ws.includes('ANM_DSH_PATH_DROPPED'), true, '本机卸载报告 PATH 移除结果');
  eq(ws.includes('Remove-Item'), true, '本机卸载实际删除文件');
}
{
  const svc = fs.readFileSync(new URL('../server/src/cli/service.ts', import.meta.url), 'utf8');
  eq(svc.includes('dshUninstallScript()'), true, '容器卸载调用完整清理脚本');
}

console.log('dsh-TUI 凭据与模型钉选');
const dshCred = mergeDshCredential('DEEPSEEK_API_KEY: sk-abc\n', 'nm_localwin');
eq(dshCred.includes('DEEPSEEK_API_KEY: sk-abc'), true, '凭据文件里用户已有条目保留');
eq(dshCred.includes('NEXUS_API_KEY: nm_localwin'), true, '写入虚拟 Key');
eq(mergeDshCredential(dshCred, 'nm_localwin'), dshCred, '重复写入凭据幂等');
eq(mergeDshCredential(dshCred, 'nm_next').includes('nm_next'), true, '换 Key 时覆盖旧值');
eq(removeDshCredential(dshCred)?.trim(), 'DEEPSEEK_API_KEY: sk-abc', '移除后只剩用户条目');
eq(removeDshCredential(mergeDshCredential(null, 'nm_x')), null, '仅由我们创建的凭据文件移除后为空');

const dshPin = mergeDshModelPin(null, 'qwen-max');
eq(JSON.parse(dshPin).provider, 'nexus', 'model.json 钉到 nexus 路由');
eq(JSON.parse(dshPin).model, 'qwen-max', 'model.json 记录模型名');
eq(JSON.parse(mergeDshModelPin('{"theme":"dark"}', 'm1')).theme, 'dark', 'model.json 其它键保留');
eq(removeDshModelPin(dshPin), null, '移除钉选后只剩我们的内容时清空');
eq(removeDshModelPin('{"provider":"deepseek-official","model":"deepseek-chat"}')?.includes('deepseek-official'), true, '用户自己的路由不动');
eq(isDshPinned(dshPin), true, '识别已钉选');
eq(isDshPinned('{"provider":"deepseek-official","model":"x"}'), false, '别的路由不算已钉选');

console.log('版本读取（源码态 / 打包态）');
{
  // Read the expected value from the manifest instead of pinning a literal: the version changes every
  // release, and a hardcoded expectation turns a routine bump into a false failure.
  const manifestVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const original = process.env.ANM_VERSION;
  try {
    delete process.env.ANM_VERSION;
    eq(appVersion(), manifestVersion, '源码态从 package.json 读到版本');
    process.env.ANM_VERSION = '9.8.7';
    eq(appVersion(), '9.8.7', '打包态用主进程传入的 ANM_VERSION');
    process.env.ANM_VERSION = '  9.8.7  ';
    eq(appVersion(), '9.8.7', '环境变量去掉首尾空格');
    process.env.ANM_VERSION = '   ';
    eq(appVersion(), manifestVersion, '空白环境变量被忽略并回退到文件');
    eq(typeof versionInfo().electron === 'string' || versionInfo().electron === null, true, 'versionInfo 不抛异常');
  } finally {
    if (original === undefined) delete process.env.ANM_VERSION;
    else process.env.ANM_VERSION = original;
  }
  const desktop = fs.readFileSync(new URL('../desktop/main.cjs', import.meta.url), 'utf8');
  eq(desktop.includes('ANM_VERSION: app.getVersion()'), true, '主进程把权威版本传给服务端');
}

console.log('GitHub Release 更新检查');
eq(UPDATE_REPO, 'conanyc/nexus', '仓库常量与发版脚本的 origin 一致');
eq(RELEASES_API.includes('/releases/latest'), true, '查 latest 而非全部 release（草稿/预发布不参与）');
eq(compareVersions('0.1.0', '0.1.1'), -1, '小版本落后');
eq(compareVersions('0.1.1', '0.1.0'), 1, '小版本领先');
eq(compareVersions('1.0.0', '1.0.0'), 0, '版本相等');
eq(compareVersions('v0.2.0', '0.1.9'), 1, '容忍 v 前缀');
eq(compareVersions('1.10.0', '1.9.9'), 1, '按数值而非字符串比较');
eq(compareVersions('abc', '1.0.0'), null, '非法版本号返回 null');
eq(versionFromTag('v0.1.1'), '0.1.1', '从 tag 剥 v');
eq(versionFromTag('0.1.1'), '0.1.1', '无 v 也接受');
eq(versionFromTag('release-x'), null, '非版本 tag 拒绝');
const relPayload = {
  tag_name: 'v0.1.1',
  html_url: 'https://github.com/conanyc/nexus/releases/tag/v0.1.1',
  published_at: '2026-12-14T00:00:00Z',
  body: 'release notes',
  assets: [
    { name: 'Nexus-Setup-0.1.1.exe', size: 1000, browser_download_url: 'https://x/setup.exe' },
    { name: 'blockmap', size: 10, browser_download_url: 'https://x/blockmap' },
    { name: 'no-url' },
  ],
};
const rel = parseLatestRelease(relPayload, '0.1.0');
eq(rel.available, true, '有更新');
eq(rel.latest, '0.1.1', '最新版本去掉 v');
eq(rel.tag, 'v0.1.1', '保留原始 tag 供展示');
eq(rel.assets.length, 2, '只收集有名字与下载链接的资产');
eq(rel.assets[0].downloadUrl, 'https://x/setup.exe', '下载链接映射');
eq(rel.notes, 'release notes', 'Release 说明保留');
eq(parseLatestRelease(relPayload, '0.1.1').available, false, '当前版本已最新');
eq(parseLatestRelease({ ...relPayload, draft: true }, '0.1.0').error !== null, true, '草稿被跳过');
eq(parseLatestRelease({ ...relPayload, prerelease: true }, '0.1.0').error !== null, true, '预发布被跳过');
eq(parseLatestRelease({ tag_name: 'bad-tag' }, '0.1.0').error !== null, true, '非法 tag 不进入结果');
eq(parseLatestRelease(null, '0.1.0').error !== null, true, '空数据不抛异常');
{
  const ui = fs.readFileSync(new URL('../web/src/pages/Settings.tsx', import.meta.url), 'utf8');
  eq(ui.includes('/api/system/update-check'), true, '关于页调用更新检查接口');
  eq(ui.includes('target="_blank"'), true, '下载链接在系统浏览器打开');
}
{
  const apiSrc = fs.readFileSync(new URL('../server/src/api/http.ts', import.meta.url), 'utf8');
  eq(apiSrc.includes('/api/system/update-check'), true, '后端注册更新检查路由');
}

console.log(`\n${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
