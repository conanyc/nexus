/**
 * AI Gateway Proxy —— 代理面（设计文档第 3 章）
 *
 * 职责：
 *  1. 多协议端点：/anthropic、/openai/v1、/codex/v1
 *  2. 虚拟 Key 鉴权：容器内 CLI 只持有 nm_xxxxxxxx，由网关识别来源容器
 *  3. 真实 Key 注入：转发前替换鉴权头，容器侧零改动即可换 Key
 *  4. 流式透传 + Token 计量 + 成本核算
 *  5. 模拟上游：未配置真实 Key 时本地生成合规响应，便于联调与演示
 */
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { providersStore } from '../config/store.ts';
import { findPreset, findPresetModel, endpointProtocolOf } from '../config/presets.ts';
import { containersRepo } from '../store/containers.repo.ts';
import { usageRepo } from '../usage/repo.ts';
import { emit, logActivity } from '../core/events.ts';
import { loadSettings } from '../core/config.ts';
import { explainUpstreamAuthError, upstreamErrorCode } from '../core/upstream-hints.ts';
import { costOf, UsageMeter, estimateTokens } from './meter.ts';
import { isDown, markFailure, markSuccess } from './health.ts';
import { targetUrl } from './url.ts';
import type { EndpointProtocol, ModelProvider, Protocol, ProviderEndpoint } from '../domain/types.ts';

interface Pricing {
  inputPrice: number;
  outputPrice: number;
  currency: 'USD' | 'CNY';
}

/** 一次请求最终选定的上游；reason 有值时表示没有可用上游，需要回 503 说明原因 */
interface ResolvedUpstream {
  provider: ModelProvider | null;
  endpoint: ProviderEndpoint | null;
  realModel: string | null;
  pricing: Pricing | null;
  reason?: string;
}

/** 1 美元兑多少人民币，取自设置；异常值兜底 7.1（用于把美元定价折算成人民币记账） */
function cnyPerUsd(): number {
  const r = Number(loadSettings().usdCnyRate);
  return Number.isFinite(r) && r >= 1 && r <= 20 ? r : 7.1;
}

/**
 * 上游 4xx 时把错误码翻译成「该怎么做」写进活动流。
 * 同一提供商 + 同一个错误码 10 分钟内只记一次，否则 CLI 自动重试会把活动流刷满。
 */
const lastHintAt = new Map<string, number>();
function explainOnce(providerId: string, providerName: string, bodyText: string): void {
  const hint = explainUpstreamAuthError(bodyText);
  if (!hint) return;
  const key = `${providerId}:${upstreamErrorCode(bodyText) ?? 'unknown'}`;
  const now = Date.now();
  if (now - (lastHintAt.get(key) ?? 0) < 10 * 60 * 1000) return;
  lastHintAt.set(key, now);
  logActivity('warn', 'gateway', `${providerName}：${hint.hint}`);
}

export interface GatewayRequestLog {
  id: string;
  ts: string;
  containerName: string;
  cliTool: string;
  protocol: Protocol;
  model: string;
  provider: string;
  status: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  /** 本次请求是否命中了可用定价（false = 官方没公开价格，成本仅供参考） */
  priced: boolean;
  simulated: boolean;
  streamed: boolean;
}

const MAX_BODY = 32 * 1024 * 1024;

function resolveRoute(pathname: string): { protocol: Protocol; upstreamPath: string; cli: string } | null {
  if (pathname === '/health') return null;
  if (pathname.startsWith('/anthropic')) {
    return { protocol: 'anthropic', upstreamPath: pathname.slice('/anthropic'.length) || '/v1/messages', cli: 'claude' };
  }
  if (pathname.startsWith('/openai')) {
    return { protocol: 'openai', upstreamPath: pathname.slice('/openai'.length) || '/v1/chat/completions', cli: 'openai' };
  }
  if (pathname.startsWith('/codex')) {
    return { protocol: 'codex', upstreamPath: pathname.slice('/codex'.length) || '/v1/responses', cli: 'codex' };
  }
  // 根路径兼容：CLI 直接把 base_url 指向网关根
  if (pathname.startsWith('/v1/messages')) return { protocol: 'anthropic', upstreamPath: pathname, cli: 'claude' };
  if (pathname.startsWith('/v1/responses')) return { protocol: 'codex', upstreamPath: pathname, cli: 'codex' };
  if (pathname.startsWith('/v1/')) return { protocol: 'openai', upstreamPath: pathname, cli: 'openai' };
  return null;
}

/** 给用户看的协议名，报错时用它而不是内部枚举值 */
const PROTOCOL_LABEL: Record<EndpointProtocol, string> = {
  anthropic: 'Anthropic Messages',
  openai: 'OpenAI Chat Completions',
  responses: 'Responses API',
};

/**
 * 拼接上游地址，避免版本段重复或缺失。
 * 实现与坑位说明放在 url.ts，这里 re-export 保持调用方不变。
 */
export { joinUrl, upstreamPathFor, targetUrl } from './url.ts';

function headerKey(headers: http.IncomingHttpHeaders): string | null {
  const x = headers['x-api-key'];
  if (typeof x === 'string' && x.trim()) return x.trim();
  const auth = headers['authorization'];
  if (typeof auth === 'string' && auth.trim()) return auth.replace(/^Bearer\s+/i, '').trim();
  const apiKey = headers['api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) return apiKey.trim();
  return null;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 从请求体里提取用于兜底估算的输入文本 */
function inputTextOf(protocol: Protocol, body: any): string {
  if (!body) return '';
  if (protocol === 'anthropic') {
    const sys = typeof body.system === 'string' ? body.system : JSON.stringify(body.system ?? '');
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const texts = msgs.map((m: any) =>
      typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((c: any) => c.text ?? '').join('') : '',
    );
    return [sys, ...texts].join('\n');
  }
  if (protocol === 'codex') {
    return typeof body.input === 'string' ? body.input : JSON.stringify(body.input ?? body.messages ?? '');
  }
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  return msgs.map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))).join('\n');
}

export class GatewayService {
  private server: http.Server | null = null;
  private startedAt: string | null = null;
  private requestCount = 0;
  private logs: GatewayRequestLog[] = [];
  private port = 0;
  private bind = '0.0.0.0';

  status() {
    const s = loadSettings();
    const p = this.port || s.gatewayPort;
    return {
      running: !!this.server,
      host: this.bind,
      port: p,
      publicHost: s.publicHost,
      startedAt: this.startedAt,
      requestCount: this.requestCount,
      requests: this.recentRequests(50),
      endpoints: [
        {
          protocol: 'anthropic' as Protocol,
          path: `http://${s.publicHost}:${p}/anthropic`,
          cli: 'Claude Code · ANTHROPIC_BASE_URL',
          note: 'Anthropic Messages API，支持 SSE 流式',
        },
        {
          protocol: 'openai' as Protocol,
          path: `http://${s.publicHost}:${p}/openai/v1`,
          cli: 'Kimi / GLM / 任意 OpenAI 兼容 CLI · OPENAI_BASE_URL',
          note: 'OpenAI Chat Completions 兼容',
        },
        {
          protocol: 'codex' as Protocol,
          path: `http://${s.publicHost}:${p}/codex/v1`,
          cli: 'Codex CLI · ~/.codex/config.toml',
          note: 'Responses API（wire_api = responses）',
        },
      ],
    };
  }

  recentRequests(limit = 50): GatewayRequestLog[] {
    return this.logs.slice(0, limit);
  }

  async start(): Promise<void> {
    if (this.server) return;
    const s = loadSettings();
    this.port = s.gatewayPort;
    this.bind = s.gatewayBind;

    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch((e) => {
        logActivity('error', 'gateway', `网关处理异常：${(e as Error).message}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'gateway_error', message: (e as Error).message } }));
        }
      });
    });
    this.server.keepAliveTimeout = 65_000;
    this.server.headersTimeout = 70_000;

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.port, this.bind, () => resolve());
    });
    this.startedAt = new Date().toISOString();
    logActivity('success', 'gateway', `网关已监听 ${this.bind}:${this.port}`);
    emit('gateway', this.status());
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
    this.startedAt = null;
    emit('gateway', this.status());
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify(body));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://localhost');
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === '/health') {
      this.json(res, 200, { ok: true, ...this.status() });
      return;
    }

    const route = resolveRoute(url.pathname);
    if (!route) {
      this.json(res, 404, {
        error: {
          type: 'not_found',
          message: `未知端点 ${url.pathname}。可用：/anthropic、/openai/v1、/codex/v1`,
        },
      });
      return;
    }

    const key = headerKey(req.headers);
    if (!key) {
      this.json(res, 401, {
        error: {
          type: 'missing_api_key',
          message: '缺少虚拟 Key。请在容器内配置 ANTHROPIC_API_KEY / OPENAI_API_KEY = nm_xxxxxxxx（由 Nexus 自动注入）',
        },
      });
      return;
    }
    const container = containersRepo.findByVirtualKey(key);
    if (!container) {
      this.json(res, 401, {
        error: {
          type: 'invalid_api_key',
          message: `虚拟 Key ${key.slice(0, 10)}… 未注册。请在 Nexus 中纳管该容器并完成配置注入。`,
        },
      });
      return;
    }

    const raw = await readBody(req);
    let body: any = null;
    try {
      body = raw.length ? JSON.parse(raw.toString('utf8')) : null;
    } catch {
      this.json(res, 400, { error: { type: 'invalid_json', message: '请求体不是合法 JSON' } });
      return;
    }

    const requestedModel: string = body?.model ?? body?.model_id ?? '';
    const resolved = this.resolveProvider(route.protocol, requestedModel, req);

    if (!resolved.provider || !resolved.endpoint) {
      this.json(res, 503, {
        error: {
          type: 'no_provider',
          message:
            resolved.reason ??
            `没有可用的 ${route.protocol} 上游。请在「提供商」页启用一个支持该协议的提供商。`,
        },
      });
      logActivity('warn', 'gateway', `${route.protocol} 请求被拒：${resolved.reason ?? '无可用上游'}`);
      return;
    }
    const { provider, endpoint } = resolved;
    const { realModel, pricing } = resolved;

    const startedAt = Date.now();
    const inputText = inputTextOf(route.protocol, body);
    const fallbackInput = estimateTokens(inputText);

    // 统一改写 model：别名 → 真实模型
    if (body && realModel && body.model !== realModel) body.model = realModel;

    const finish = (info: {
      status: number;
      inputTokens: number;
      outputTokens: number;
      model: string;
      streamed: boolean;
    }) => {
      const latencyMs = Date.now() - startedAt;
      const price = pricing ?? this.defaultPricing(provider, realModel);
      // 没有可用定价时不假装 0 元，而是标记 priced=false，看板上提示「未定价」
      const priced = !!price && (price.inputPrice > 0 || price.outputPrice > 0);
      // 统一以人民币记账：人民币定价直接用，美元定价按设置汇率折算成人民币
      const fx = price?.currency === 'USD' ? cnyPerUsd() : 1;
      const cost = price ? costOf(info.inputTokens, info.outputTokens, price.inputPrice, price.outputPrice) * fx : 0;
      usageRepo.insert({
        ts: new Date().toISOString(),
        containerId: container.id,
        containerName: container.name,
        virtualKey: key,
        cliTool: container.cliTool ?? route.cli,
        model: info.model || realModel || requestedModel || 'unknown',
        providerId: provider.id,
        endpoint: url.pathname,
        inputTokens: info.inputTokens,
        outputTokens: info.outputTokens,
        latencyMs,
        statusCode: info.status,
        estimatedCost: cost,
        streamed: info.streamed,
      });
      this.requestCount++;
      const log: GatewayRequestLog = {
        id: `req_${startedAt.toString(36)}`,
        ts: new Date().toISOString(),
        containerName: container.name,
        cliTool: container.cliTool ?? route.cli,
        protocol: route.protocol,
        model: info.model || realModel || requestedModel || 'unknown',
        provider: provider.name,
        status: info.status,
        latencyMs,
        inputTokens: info.inputTokens,
        outputTokens: info.outputTokens,
        cost,
        priced,
        simulated: provider.simulated,
        streamed: info.streamed,
      };
      this.logs.unshift(log);
      if (this.logs.length > 200) this.logs.length = 200;
      emit('usage', log);
    };

    if (provider.simulated) {
      this.respondSimulated(
        res,
        route.protocol,
        body,
        realModel || requestedModel || 'simulated',
        container.name,
        fallbackInput,
        finish,
        this.simulatedHint(endpointProtocolOf(route.protocol), realModel || requestedModel || ''),
      );
      return;
    }

    this.forward(req, res, {
      provider,
      endpoint,
      protocol: route.protocol,
      upstreamPath: route.upstreamPath + url.search,
      body,
      realKey: providersStore.realKey(provider.id),
      fallbackInput,
      finish,
    });
  }

  /**
   * 模拟卡截胡保护。
   *
   * 内置预设播种时会生成 fast / strong / kimi-for-coding 这类别名，也占住了
   * claude-haiku-4-5、deepseek-v4-pro 这类常见真实模型名，而它们全指向「模拟上游」卡。
   * 用户后来把真实 Key 填到另一张卡上，请求仍然被模拟卡接走 —— 这就是
   * 「测试链接通过、对话却一直返回【模拟上游】」的根因。
   *
   * 规则：命中的卡没有真实 Key 时，只要库里还有「有真实 Key + 具备该协议」的卡，
   * 就把请求改投过去。模拟只做兜底，不抢占真实流量。
   */
  private preferReal(
    current: ModelProvider,
    need: EndpointProtocol,
    model: string,
    prefer?: string,
  ): ModelProvider | null {
    if (!current.simulated && current.hasKey) return null;
    const candidates = providersStore
      .list()
      .filter(
        (p) =>
          p.enabled &&
          p.id !== current.id &&
          p.hasKey &&
          !p.simulated &&
          providersStore.supports(p, need) &&
          !isDown(p.id),
      );
    if (!candidates.length) return null;
    if (prefer) {
      const picked = candidates.find((p) => p.id === prefer);
      if (picked) return picked;
    }
    // 模型名在真卡上有精确别名或同名真实模型时优先，多张真卡才不会选错
    return candidates.find((p) => p.aliases.some((a) => a.alias === model || a.realModel === model)) ?? candidates[0];
  }

  /** 改投真实上游只记一次活动日志，避免每个请求都刷屏 */
  private redirected = new Set<string>();
  private noteRedirect(model: string, from: string, to: string): void {
    const k = `${model}|${from}|${to}`;
    if (this.redirected.has(k)) return;
    this.redirected.add(k);
    logActivity('warn', 'gateway', `模型 ${model} 原本落在模拟卡「${from}」上，已改投真实上游「${to}」`);
  }

  /** 走模拟时把「为什么没走真实上游」讲清楚，省得用户以为 Key 没生效 */
  private simulatedHint(need: EndpointProtocol, model: string): string {
    const withKey = providersStore.list().filter((p) => p.enabled && p.hasKey && !p.simulated);
    if (!withKey.length) return '当前没有任何提供商填入真实 API Key，请在「提供商」页填写。';
    const capable = withKey.filter((p) => providersStore.supports(p, need));
    if (!capable.length) {
      return `已有真实 Key 的提供商（${withKey.map((p) => p.name).join('、')}）都没有 ${PROTOCOL_LABEL[need]} 端点，接不了这类请求。`;
    }
    const names = capable.map((p) => p.name).join('、');
    return `有真实 Key 且支持 ${PROTOCOL_LABEL[need]} 的提供商：${names}。当前模型 ${model} 不在它们名下，可在「提供商」页给该卡加一条模型别名，或把 CLI 的模型名改成该卡支持的模型。`;
  }

  /**
   * 选上游 = 静态归属解析 + 动态健康熔断。
   *
   * 静态部分只看配置（别名 / 端点 / 有没有 Key）；动态部分把「刚刚连不上」的卡
   * 临时换掉。少了后半段，一张填了 Key 但上游不可达的卡会一直吃掉所有请求，
   * 而旁边能用的真卡闲着，用户只看到 502。
   */
  private resolveProvider(protocol: Protocol, model: string, req: http.IncomingMessage): ResolvedUpstream {
    const r = this.resolveProviderRaw(protocol, model, req);
    const preferHeader = req.headers['x-anm-provider'];
    const prefer = typeof preferHeader === 'string' ? preferHeader : undefined;
    return this.avoidDown(r, endpointProtocolOf(protocol), model, prefer);
  }

  /** 上游网络故障降权后改投：换卡的同时把模型名映射成新卡认得的，否则换过去也是 403 */
  private avoidDown(r: ResolvedUpstream, need: EndpointProtocol, model: string, prefer?: string): ResolvedUpstream {
    if (!r.provider || !r.endpoint || prefer || !isDown(r.provider.id)) return r;
    const candidates = providersStore
      .list()
      .filter(
        (p) =>
          p.enabled &&
          p.id !== r.provider!.id &&
          p.hasKey &&
          !p.simulated &&
          providersStore.supports(p, need) &&
          !isDown(p.id),
      );
    if (!candidates.length) return r;
    const alt =
      candidates.find((p) => p.aliases.some((a) => a.alias === model || a.realModel === model)) ??
      candidates.find((p) => (findPreset(p.presetKey)?.models ?? []).some((m) => m.id === model)) ??
      candidates[0];
    const realModel = this.modelForFailover(alt, model, r.realModel);
    this.noteFailover(model, r.provider.name, alt.name, realModel);
    return { ...r, provider: alt, endpoint: providersStore.endpointFor(alt, need), realModel };
  }

  private modelForFailover(alt: ModelProvider, model: string, current: string | null): string | null {
    if (!model) return current;
    const exact = alt.aliases.find((a) => a.alias === model || a.realModel === model);
    if (exact) return exact.realModel;
    if ((findPreset(alt.presetKey)?.models ?? []).some((m) => m.id === model)) return model;
    return findPreset(alt.presetKey)?.models?.[0]?.id ?? current;
  }

  private failovers = new Set<string>();
  private noteFailover(model: string, from: string, to: string, realModel: string | null): void {
    const k = `${model}|${from}|${to}`;
    if (this.failovers.has(k)) return;
    this.failovers.add(k);
    logActivity(
      'warn',
      'gateway',
      `上游「${from}」连接失败已降权，模型 ${model} 改投「${to}」${realModel && realModel !== model ? `（模型 ${realModel}）` : ''}`,
    );
  }

  /**
   * 选上游：先看模型归属，再看该提供商是否真的具备本次请求所需的上游能力。
   *
   * 关键点：不能只看 kind。kind 只决定鉴权头，能不能接 responses 请求取决于
   * provider.endpoints 里有没有 responses 端点。老逻辑按「有 Key 优先」挑，
   * 会把 Codex 的 /v1/responses 发给只会 chat/completions 的厂商，用户拿到 404
   * 却看不出是选错了上游。
   */
  private resolveProviderRaw(
    protocol: Protocol,
    model: string,
    req: http.IncomingMessage,
  ): ResolvedUpstream {
    const need = endpointProtocolOf(protocol);
    const label = PROTOCOL_LABEL[need];
    const preferHeader = req.headers['x-anm-provider'];
    const prefer = typeof preferHeader === 'string' ? preferHeader : undefined;

    const priceOf = (a: { inputPrice: number; outputPrice: number; currency: 'USD' | 'CNY' }): Pricing => ({
      inputPrice: a.inputPrice,
      outputPrice: a.outputPrice,
      currency: a.currency,
    });

    if (model) {
      const hit = providersStore.resolveAlias(model);
      if (hit) {
        if (!hit.provider.enabled) {
          return {
            provider: null,
            endpoint: null,
            realModel: null,
            pricing: null,
            reason: `模型 ${model} 所属的提供商「${hit.provider.name}」已停用，请在「提供商」页启用。`,
          };
        }
        // 别名命中模拟卡时改投真实上游，否则「填了 Key 却一直是模拟」无解
        const real = this.preferReal(hit.provider, need, model, prefer);
        const owner = real ?? hit.provider;
        const endpoint = providersStore.endpointFor(owner, need);
        if (!endpoint) {
          // 这张卡接不了这类请求（例如拿 fast 去吃 responses）：先找别家能接的，再报错
          const alt = providersStore.pick(need, prefer);
          const altEndpoint = alt ? providersStore.endpointFor(alt, need) : null;
          if (alt && altEndpoint) {
            this.noteRedirect(model, owner.name, alt.name);
            return { provider: alt, endpoint: altEndpoint, realModel: model, pricing: null };
          }
          return {
            provider: null,
            endpoint: null,
            realModel: null,
            pricing: null,
            reason: `提供商「${owner.name}」没有配置 ${label} 端点，接不了这次请求。请到「提供商」页补一条端点，或换成支持该协议的模型。`,
          };
        }
        if (real) {
          this.noteRedirect(model, hit.provider.name, real.name);
          const exact = real.aliases.find((a) => a.alias === model || a.realModel === model);
          return { provider: real, endpoint, realModel: exact?.realModel ?? model, pricing: exact ? priceOf(exact) : null };
        }
        return {
          provider: hit.provider,
          endpoint,
          realModel: hit.alias.realModel,
          pricing: priceOf(hit.alias),
        };
      }

      // 直接指定真实模型名：按别名表里的 real_model 反查所属提供商
      const missing: string[] = [];
      for (const p of providersStore.list()) {
        if (!p.enabled) continue;
        const a = p.aliases.find((x) => x.realModel === model);
        if (!a) continue;
        const endpoint = providersStore.endpointFor(p, need);
        if (!endpoint) {
          missing.push(p.name);
          continue;
        }
        // 同名真实模型也可能落在模拟卡上（内置预设占了不少常见模型名），同样改投真实卡
        const real = this.preferReal(p, need, model, prefer);
        if (real) {
          const realEndpoint = providersStore.endpointFor(real, need);
          if (realEndpoint) {
            this.noteRedirect(model, p.name, real.name);
            return { provider: real, endpoint: realEndpoint, realModel: model, pricing: priceOf(a) };
          }
        }
        return { provider: p, endpoint, realModel: model, pricing: priceOf(a) };
      }
      if (missing.length) {
        return {
          provider: null,
          endpoint: null,
          realModel: null,
          pricing: null,
          reason: `模型 ${model} 只在「${missing.join('、')}」上配置了，但这些提供商没有 ${label} 端点。请补端点或换模型。`,
        };
      }
    }

    // 模型名写在某个预设卡的模型清单里（例如千帆套餐的 qianfan-code-latest）时，按清单认领归属。
    // 少了这步就会掉到下面「挑第一张有 Key 的卡」，把请求发给根本不认识这个模型的厂商，
    // 用户只看到一句 403 Request not allowed，很难想到是选错了上游。
    if (model && !prefer) {
      const owners = providersStore
        .list()
        .filter((p) => p.enabled && providersStore.endpointFor(p, need))
        .filter((p) => (findPreset(p.presetKey)?.models ?? []).some((m) => m.id === model));
      const owner = owners.find((p) => p.hasKey && !p.simulated) ?? owners[0];
      if (owner) {
        return {
          provider: owner,
          endpoint: providersStore.endpointFor(owner, need),
          realModel: model,
          pricing: null,
        };
      }
    }
    const picked = providersStore.pick(need, prefer);    if (!picked) {
      return {
        provider: null,
        endpoint: null,
        realModel: model || null,
        pricing: null,
        reason: `没有启用中的 ${label} 上游。请在「提供商」页启用一个带该端点的提供商（OpenAI 兼容端点不能代替 Responses API）。`,
      };
    }
    return {
      provider: picked,
      endpoint: providersStore.endpointFor(picked, need),
      realModel: model || null,
      pricing: null,
    };
  }

  /**
   * 兜底定价：别名价 → 预设里该模型的官方价 → null（不猜，也不用别的模型的价格顶替）。
   * 以前这里会回落到 aliases[0]，多模型厂商会串价，成本直接失真。
   */
  private defaultPricing(provider: ModelProvider, model: string | null): Pricing | null {
    const exact = provider.aliases.find((x) => x.realModel === model);
    if (exact) return { inputPrice: exact.inputPrice, outputPrice: exact.outputPrice, currency: exact.currency };

    const preset = findPreset(provider.presetKey);
    const pm = preset && model ? findPresetModel(preset, model) : null;
    if (pm && (pm.input !== undefined || pm.output !== undefined)) {
      return { inputPrice: pm.input ?? 0, outputPrice: pm.output ?? 0, currency: preset!.currency };
    }
    return null;
  }

  /** 真实转发：替换鉴权头，透传流，边转发边计量 */
  private forward(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    ctx: {
      provider: ModelProvider;
      endpoint: ProviderEndpoint;
      protocol: Protocol;
      upstreamPath: string;
      body: any;
      realKey: string | null;
      fallbackInput: number;
      finish: (i: { status: number; inputTokens: number; outputTokens: number; model: string; streamed: boolean }) => void;
    },
  ): void {
    if (!ctx.realKey) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            type: 'upstream_key_missing',
            message: `提供商「${ctx.provider.name}」未配置真实 API Key，请到「提供商」页填入，或开启模拟上游。`,
          },
        }),
      );
      ctx.finish({ status: 502, inputTokens: 0, outputTokens: 0, model: '', streamed: false });
      return;
    }

    const target = new URL(targetUrl(ctx.endpoint, ctx.upstreamPath));
    const payload = Buffer.from(JSON.stringify(ctx.body), 'utf8');
    const headers: Record<string, string | number> = {
      'content-type': 'application/json',
      'content-length': payload.length,
      accept: (req.headers.accept as string) || 'application/json',
    };
    for (const h of ['anthropic-version', 'anthropic-beta', 'openai-beta', 'user-agent']) {
      const v = req.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    // 鉴权头按**端点协议**决定，不是按厂商主协议：同一厂商的两个端点鉴权方式不同
    const ep = ctx.endpoint;
    if (ep.protocol === 'anthropic') {
      headers['x-api-key'] = ctx.realKey;
      // 国产厂商的 anthropic 端点两种写法都收，Claude Code 走 ANTHROPIC_AUTH_TOKEN 时是
      // Authorization: Bearer，双发能覆盖两种情况，避免「地址对了但 401」
      if (ep.authStyle === 'both') headers.authorization = `Bearer ${ctx.realKey}`;
      if (typeof headers['anthropic-version'] !== 'string') headers['anthropic-version'] = '2023-06-01';
    } else {
      headers.authorization = `Bearer ${ctx.realKey}`;
      if (ep.authStyle === 'both') headers['x-api-key'] = ctx.realKey;
    }

    const mod = target.protocol === 'https:' ? https : http;
    const upstream = mod.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        method: 'POST',
        headers,
      },
      (up) => {
        const contentType = String(up.headers['content-type'] || '');
        const isSse = contentType.includes('text/event-stream');
        const meter = new UsageMeter(ctx.protocol, ctx.fallbackInput);

        const outHeaders: Record<string, string> = { 'content-type': contentType || 'application/json' };
        for (const h of ['cache-control', 'request-id', 'x-request-id']) {
          const v = up.headers[h];
          if (typeof v === 'string') outHeaders[h] = v;
        }
        outHeaders['access-control-allow-origin'] = '*';
        const upStatus = up.statusCode || 502;
        // 能拿到响应头就说明网络是通的（4xx 是鉴权/模型问题，不是上游死了），解除降权
        if (upStatus < 500) {
          const note = markSuccess(ctx.provider.id, ctx.provider.name);
          if (note) logActivity('info', 'gateway', note);
        }
        res.writeHead(upStatus, outHeaders);

        // 错误响应体很小，顺手存一份用来解释「为什么 401」。SSE 正常流不缓存，避免占内存。
        const errChunks: Buffer[] = [];
        let errSize = 0;
        const sniffError = upStatus >= 400 && !isSse;

        up.on('data', (chunk: Buffer) => {
          meter.feed(chunk, isSse);
          if (sniffError && errSize < 8192) {
            errChunks.push(chunk);
            errSize += chunk.length;
          }
          res.write(chunk);
        });
        up.on('end', () => {
          res.end();
          if (sniffError) {
            const errText = Buffer.concat(errChunks).toString('utf8');
            explainOnce(ctx.provider.id, ctx.provider.name, errText);
            // 401/403 = 这张卡虽然有 Key 但用不了（Key 填错方案 / 模型不放行）。
            // 有别家真卡时降权改投，别让用户对着一个 403 干瞪眼。
            if (upStatus === 401 || upStatus === 403) {
              const note = markFailure(
                ctx.provider.id,
                ctx.provider.name,
                `HTTP ${upStatus} ${errText.replace(/\s+/g, ' ').slice(0, 200)}`,
              );
              if (note) logActivity('warn', 'gateway', note);
            }
          }
          const u = meter.finish();
          ctx.finish({
            status: up.statusCode || 502,
            inputTokens: u.inputTokens,
            outputTokens: u.outputTokens,
            model: u.model ?? '',
            streamed: isSse,
          });
        });
        up.on('error', (e: Error) => {
          const note = markFailure(ctx.provider.id, ctx.provider.name, e?.message ?? '流式响应中断');
          if (note) logActivity('warn', 'gateway', note);
          res.end();
          ctx.finish({ status: 502, inputTokens: 0, outputTokens: 0, model: '', streamed: isSse });
        });
      },
    );

    upstream.on('error', (e) => {
      const message = `上游 ${ctx.provider.name} 连接失败：${e.message}`;
      const healthNote = markFailure(ctx.provider.id, ctx.provider.name, e.message);
      if (healthNote) logActivity('warn', 'gateway', healthNote);
      logActivity('error', 'gateway', message);
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'upstream_error', message } }));
      } else {
        res.end();
      }
      ctx.finish({ status: 502, inputTokens: 0, outputTokens: 0, model: '', streamed: false });
    });

    upstream.end(payload);
  }

  /** 模拟上游：生成协议合规的响应（SSE 或 JSON），让全链路可离线联调 */
  private respondSimulated(
    res: http.ServerResponse,
    protocol: Protocol,
    body: any,
    model: string,
    containerName: string,
    inputTokens: number,
    finish: (i: { status: number; inputTokens: number; outputTokens: number; model: string; streamed: boolean }) => void,
    hint?: string,
  ): void {
    const stream = !!body?.stream;
    const text =
      `【模拟上游】容器 ${containerName} 的请求已被 Nexus 网关接管。模型 ${model} 已就绪，写入真实 API Key 后即可转发到上游。` +
      (hint ? `\n\n${hint}` : '');
    const outTokens = estimateTokens(text);
    const id = `anm_${Math.random().toString(36).slice(2, 10)}`;

    if (protocol === 'anthropic') {
      if (!stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `msg_${id}`,
            type: 'message',
            role: 'assistant',
            model,
            content: [{ type: 'text', text }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: inputTokens, output_tokens: outTokens },
          }),
        );
        finish({ status: 200, inputTokens, outputTokens: outTokens, model, streamed: false });
        return;
      }
      const events = [
        ['message_start', {
          type: 'message_start',
          message: {
            id: `msg_${id}`,
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            stop_reason: null,
            usage: { input_tokens: inputTokens, output_tokens: 1 },
          },
        }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: outTokens } }],
        ['message_stop', { type: 'message_stop' }],
      ] as const;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      for (const [evt, data] of events) res.write(`event: ${evt}\ndata: ${JSON.stringify(data)}\n\n`);
      res.end();
      finish({ status: 200, inputTokens, outputTokens: outTokens, model, streamed: true });
      return;
    }

    if (protocol === 'codex') {
      const payload = {
        id: `resp_${id}`,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'completed',
        model,
        output: [
          {
            type: 'message',
            id: `msg_${id}`,
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text, annotations: [] }],
          },
        ],
        output_text: text,
        usage: { input_tokens: inputTokens, output_tokens: outTokens, total_tokens: inputTokens + outTokens },
      };
      if (!stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
        finish({ status: 200, inputTokens, outputTokens: outTokens, model, streamed: false });
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = (evt: string, data: unknown) => res.write(`event: ${evt}\ndata: ${JSON.stringify(data)}\n\n`);
      send('response.created', { type: 'response.created', response: { ...payload, status: 'in_progress', output: [] } });
      send('response.output_text.delta', { type: 'response.output_text.delta', item_id: `msg_${id}`, output_index: 0, content_index: 0, delta: text });
      send('response.completed', { type: 'response.completed', response: payload });
      res.end();
      finish({ status: 200, inputTokens, outputTokens: outTokens, model, streamed: true });
      return;
    }

    // OpenAI Chat Completions
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${id}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: inputTokens, completion_tokens: outTokens, total_tokens: inputTokens + outTokens },
        }),
      );
      finish({ status: 200, inputTokens, outputTokens: outTokens, model, streamed: false });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const base = { id: `chatcmpl-${id}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model };
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: inputTokens, completion_tokens: outTokens, total_tokens: inputTokens + outTokens } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    finish({ status: 200, inputTokens, outputTokens: outTokens, model, streamed: true });
  }
}

export const gateway = new GatewayService();
