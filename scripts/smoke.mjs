#!/usr/bin/env node
/**
 * End-to-end smoke test
 *   Virtual Key auth → protocol adaptation → Token metering → cost accounting → SQLite persistence
 *
 * Providers with a real Key take priority: use their model names against the real upstream; only fall back to the mock upstream when there is none.
 * Previously we hard-coded built-in aliases like fast / openai-fast. Once a user configured a real Key, those aliases would be
 * rerouted to the real upstream, which does not recognize those names, making the smoke test fail for no obvious reason.
 *
 * Usage: npm run smoke   (run npm start or npm run dev first)
 */
import process from 'node:process';

const API = process.env.ANM_API || 'http://127.0.0.1:8789';
const GW = process.env.ANM_GATEWAY || 'http://127.0.0.1:8899';

let pass = 0;
let fail = 0;

const results = [];

function ok(name, detail = '') {
  pass++;
  results.push(`  \x1b[32m✓\x1b[0m ${name}${detail ? `  \x1b[90m${detail}\x1b[0m` : ''}`);
}

function bad(name, detail = '') {
  fail++;
  results.push(`  \x1b[31m✗\x1b[0m ${name}${detail ? `  \x1b[31m${detail}\x1b[0m` : ''}`);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    ok(name, detail);
  } catch (e) {
    bad(name, e.message);
  }
}

async function getJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

const main = async () => {
  let container = null;
  let key = null;
  let baseline = 0;

  await check('管理面健康检查 /api/health', async () => {
    const r = await getJson(`${API}/api/health`);
    if (r.status !== 200 || !r.body.ok) throw new Error(`status=${r.status}`);
    return 'ok';
  });

  await check('节点发现：Docker Engine 在线', async () => {
    const r = await getJson(`${API}/api/overview`);
    if (!r.body.node || r.body.node.status !== 'online') throw new Error('节点离线');
    return `Docker ${r.body.node.dockerVersion} · ${r.body.containers.length} 个容器`;
  });

  await check('纳管容器存在且已分配虚拟 Key', async () => {
    const r = await getJson(`${API}/api/containers`);
    container = r.body.find((c) => c.managed && c.virtualKey);
    if (!container) throw new Error('没有已纳管容器（先在容器页纳管一个）');
    key = container.virtualKey;
    return `${container.name} → ${key}`;
  });

  await check('网关健康检查 /health', async () => {
    const r = await getJson(`${GW}/health`);
    if (r.status !== 200 || !r.body.running) throw new Error(`status=${r.status}`);
    return `端口 ${r.body.port}`;
  });

  await check('鉴权：缺少虚拟 Key 返回 401', async () => {
    const r = await getJson(`${GW}/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fast', messages: [] }),
    });
    if (r.status !== 401) throw new Error(`期望 401，实际 ${r.status}`);
    return r.body.error.type;
  });

  await check('鉴权：伪造虚拟 Key 返回 401', async () => {
    const r = await getJson(`${GW}/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'nm_deadbeef' },
      body: JSON.stringify({ model: 'fast', messages: [] }),
    });
    if (r.status !== 401) throw new Error(`期望 401，实际 ${r.status}`);
    return r.body.error.type;
  });

  // Starting point for metering checks: this script sends 4 billable requests, so we assert on the before/after delta to avoid relying on historical data
  const usageBefore = (await getJson(`${API}/api/usage/summary?range=24h`)).body.requests;

  /** Pick a "model name recognized by the real upstream" for a protocol; fall back to a built-in alias (mock route) when no real upstream exists */
  const providersResp = await getJson(`${API}/api/providers`);
  const providerList = Array.isArray(providersResp.body) ? providersResp.body : [];
  const presetsResp = await getJson(`${API}/api/providers/presets`);
  const presetList = Array.isArray(presetsResp.body) ? presetsResp.body : [];

  // The smoke test verifies the gateway path, not a vendor's public reachability. The library may contain both
  // a real card "with a Key but an unreachable upstream" and one that "actually works", so probe endpoints before choosing,
  // otherwise a single ETIMEDOUT turns an unrelated item red.
  const probeCache = new Map();
  const probeProvider = async (p) => {
    if (probeCache.has(p.id)) return probeCache.get(p.id);
    let v = null;
    try {
      v = (await getJson(`${API}/api/providers/${p.id}/test`, { method: 'POST' })).body;
    } catch {
      v = null;
    }
    probeCache.set(p.id, v);
    return v;
  };
  const skipped = [];
  const realModelFor = async (protocol, fallback) => {
    for (const p of providerList) {
      if (!p.enabled || !p.hasKey || p.simulated) continue;
      if (!(p.endpoints ?? []).some((e) => e.protocol === protocol)) continue;
      const probe = await probeProvider(p);
      if (!probe?.ok || !(probe.endpoints ?? []).some((e) => e.protocol === protocol && e.ok)) {
        skipped.push(`${p.name}（${protocol} 端点不可达）`);
        continue;
      }
      const alias = (p.aliases ?? []).find((a) => a.realModel);
      if (alias) return { model: alias.realModel, provider: p.name };
      const preset = presetList.find((x) => x.key === p.presetKey);
      const id = preset?.models?.[0]?.id;
      if (id) return { model: id, provider: p.name };
    }
    return { model: fallback, provider: null };
  };
  const M_ANTHROPIC = await realModelFor('anthropic', 'fast');
  const M_OPENAI = await realModelFor('openai', 'openai-fast');
  const M_CODEX = await realModelFor('responses', 'openai-strong');
  if (skipped.length) {
    results.push(`  \x1b[90m· 上游筛选：跳过 ${[...new Set(skipped)].join('、')}\x1b[0m`);
  }
  const where = (m) => `${m.model}${m.provider ? ` @ ${m.provider}` : '（模拟）'}`;
  const upstreamNote = (status) => (status === 403 ? '（上游拒绝了这个模型，网关链路是通的）' : '');

  await check('Anthropic 协议（非流式）', async () => {
    const r = await getJson(`${GW}/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: M_ANTHROPIC.model, max_tokens: 64, messages: [{ role: 'user', content: '冒烟测试' }] }),
    });
    if (r.status !== 200) throw new Error(`status=${r.status} ${JSON.stringify(r.body).slice(0, 120)}${upstreamNote(r.status)}`);
    if (!r.body.usage) throw new Error('响应缺少 usage 字段');
    return `input ${r.body.usage.input_tokens} / output ${r.body.usage.output_tokens} · ${where(M_ANTHROPIC)}`;
  });

  await check('Anthropic 协议（SSE 流式）', async () => {
    const res = await fetch(`${GW}/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: M_ANTHROPIC.model, stream: true, max_tokens: 64, messages: [{ role: 'user', content: '流式冒烟' }] }),
    });
    const text = await res.text();
    if (res.status !== 200) throw new Error(`status=${res.status}${upstreamNote(res.status)}`);
    if (!text.includes('message_stop')) throw new Error('SSE 缺少 message_stop');
    if (!text.includes('message_delta')) throw new Error('SSE 缺少 usage 事件');
    return `${text.split('\n\n').filter(Boolean).length} 个事件 · ${where(M_ANTHROPIC)}`;
  });

  await check('OpenAI 兼容协议（/openai/v1）', async () => {
    const r = await getJson(`${GW}/openai/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: M_OPENAI.model, max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] }),
    });
    if (r.status !== 200) throw new Error(`status=${r.status} ${JSON.stringify(r.body).slice(0, 120)}${upstreamNote(r.status)}`);
    if (!r.body.choices?.length) throw new Error('缺少 choices');
    return `usage ${JSON.stringify(r.body.usage)} · ${where(M_OPENAI)}`;
  });

  await check('Codex Responses API（/codex/v1）', async () => {
    const r = await getJson(`${GW}/codex/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: M_CODEX.model, input: 'ping' }),
    });
    if (r.status !== 200) throw new Error(`status=${r.status} ${JSON.stringify(r.body).slice(0, 120)}${upstreamNote(r.status)}`);
    if (r.body.object !== 'response' && !r.body.output) throw new Error('响应结构不符');
    return `object=${r.body.object ?? 'n/a'} · ${where(M_CODEX)}`;
  });

  await check('计量落库：用量记录增加', async () => {
    const after = await getJson(`${API}/api/usage/summary?range=24h`);
    baseline = after.body.requests;
    const delta = baseline - usageBefore;
    // 4 billable requests in total: anthropic non-streaming / anthropic streaming / openai / codex
    if (delta < 4) throw new Error(`本应新增 4 条，实际新增 ${delta} 条（${usageBefore} → ${baseline}）`);
    const cost = after.body.cost;
    if (cost < 0) throw new Error('成本为负');
    return `新增 ${delta} 条（累计 ${baseline}） · 成本 ¥${cost.toFixed(5)} · 平均延迟 ${after.body.avgLatency}ms`;
  });

  // P0 regression: Codex responses requests must not be silently sent to a vendor that only handles chat/completions,
  // otherwise the user gets an upstream 404 and the gateway side shows no sign that the wrong upstream was chosen.
  await check('协议分路：缺少 Responses 端点时明确拒绝', async () => {
    const r = await getJson(`${GW}/codex/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'deepseek-flash', input: 'ping' }),
    });
    if (r.status !== 503) throw new Error(`期望 503，实际 ${r.status}`);
    const msg = String(r.body?.error?.message ?? '');
    if (!msg.includes('Responses')) throw new Error(`错误信息没说明缺 Responses 端点：${msg.slice(0, 80)}`);
    return msg.slice(0, 52) + '…';
  });

  await check('用量趋势补齐时间桶', async () => {
    const r = await getJson(`${API}/api/usage/timeseries?range=7d`);
    if (r.body.points.length < 7) throw new Error(`只有 ${r.body.points.length} 个桶`);
    return `${r.body.bucket} · ${r.body.points.length} 个桶`;
  });

  await check('CSV 导出', async () => {
    const r = await fetch(`${API}/api/usage/export.csv?range=7d`);
    const text = (await r.text()).replace(/^\uFEFF/, '');
    if (!text.startsWith('timestamp')) throw new Error(`表头不符：${text.slice(0, 40)}`);
    return `${text.split('\n').length - 1} 行 · ${(r.headers.get('content-type') || '').split(';')[0]}`;
  });

  await check('提供商列表与模型别名', async () => {
    const r = await getJson(`${API}/api/providers`);
    if (!Array.isArray(r.body) || !r.body.length) throw new Error('没有提供商');
    const aliases = r.body.reduce((n, p) => n + p.aliases.length, 0);
    if (r.body.some((p) => 'apiKey' in p || 'api_key_enc' in p)) throw new Error('接口泄漏了 Key 字段');
    return `${r.body.length} 个提供商 · ${aliases} 个别名 · 无明文 Key 泄漏`;
  });

  await check('设置读写', async () => {
    const r = await getJson(`${API}/api/settings`);
    if (!r.body.keywords?.length) throw new Error('缺少纳管关键词');
    return `${r.body.keywords.length} 个关键词 · 网关 :${r.body.gatewayPort}`;
  });

  await check('容器内探测（真实 docker exec）', async () => {
    if (!container) throw new Error('跳过：无纳管容器');
    const r = await getJson(`${API}/api/containers/${container.id}/cli`);
    if (r.status !== 200) throw new Error(`status=${r.status} ${r.body.error ?? ''}`);
    const runtimes = r.body.tools[0]?.result.runtimes ?? {};
    return `主 CLI=${r.body.primary ?? '无'} · 状态=${r.body.status} · npm=${!!runtimes.npm}`;
  });

  console.log('\nNexus 冒烟校验\n' + '─'.repeat(64));
  for (const line of results) console.log(line);
  console.log('─'.repeat(64));
  console.log(`  通过 ${pass} 项，失败 ${fail} 项\n`);
  process.exit(fail ? 1 : 0);
};

main().catch((e) => {
  console.error('冒烟校验异常：', e.message);
  process.exit(1);
});
