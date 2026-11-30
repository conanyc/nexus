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
import { explainUpstreamAuthError } from '../server/src/core/upstream-hints.ts';
import { findPreset } from '../server/src/config/presets.ts';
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
  overrideOf,
  providerDefaultModel,
} from '../server/src/cli/model-choice.ts';
import {
  buildProbeScript,
  CLAUDE_AUTO_MODE_KEY,
  CLAUDE_AUTO_MODE_OFF,
  claudeAutoModeBlock,
  codexConfig,
  ENV_TEMPLATES,
  envBlock,
  fileConfigOf,
  getTool,
  kimiConfig,
  mergeClaudeSettings,
  npmPlatformArgs,
  parseProbe,
  versionAtLeast,
  versionPair,
} from '../server/src/cli/catalog.ts';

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

console.log(`\n${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
