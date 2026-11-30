/**
 * AI Gateway Proxy — proxy plane (design doc chapter 3)
 *
 * Responsibilities:
 *  1. Multi-protocol endpoints: /anthropic, /openai/v1, /codex/v1
 *  2. Virtual Key auth: the CLI inside the container only holds nm_xxxxxxxx; the gateway identifies the source container
 *  3. Real Key injection: replace the auth header before forwarding, so Keys can be swapped with zero changes on the container side
 *  4. Stream passthrough + Token metering + cost accounting
 *  5. Mock upstream: when no real Key is configured, generate protocol-compliant responses locally for integration testing and demos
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

/** The upstream finally selected for a request; when reason has a value, no upstream is available and a 503 should be returned with the explanation */
interface ResolvedUpstream {
  provider: ModelProvider | null;
  endpoint: ProviderEndpoint | null;
  realModel: string | null;
  pricing: Pricing | null;
  reason?: string;
}

/** How many CNY one USD is worth, from settings; falls back to 7.1 for abnormal values (used to convert USD pricing to CNY for accounting) */
function cnyPerUsd(): number {
  const r = Number(loadSettings().usdCnyRate);
  return Number.isFinite(r) && r >= 1 && r <= 20 ? r : 7.1;
}

/**
 * When an upstream returns 4xx, translate the error code into an actionable hint and write it to the activity feed.
 * The same provider + same error code is recorded only once every 10 minutes; otherwise CLI auto-retries would flood the activity feed.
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
  /** Whether this request matched usable pricing (false = no official price published, cost is for reference only) */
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
  // Root path compatibility: CLI points base_url directly at the gateway root
  if (pathname.startsWith('/v1/messages')) return { protocol: 'anthropic', upstreamPath: pathname, cli: 'claude' };
  if (pathname.startsWith('/v1/responses')) return { protocol: 'codex', upstreamPath: pathname, cli: 'codex' };
  if (pathname.startsWith('/v1/')) return { protocol: 'openai', upstreamPath: pathname, cli: 'openai' };
  return null;
}

/** Protocol name shown to users; use it in errors instead of the internal enum value */
const PROTOCOL_LABEL: Record<EndpointProtocol, string> = {
  anthropic: 'Anthropic Messages',
  openai: 'OpenAI Chat Completions',
  responses: 'Responses API',
};

/**
 * Join upstream URLs, avoiding duplicated or missing version segments.
 * Implementation and pitfall notes live in url.ts; re-exported here to keep callers unchanged.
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

/** Extract input text from the request body for fallback estimation */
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

    // Rewrite model uniformly: alias → real model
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
      // When no usable pricing exists, don't pretend it is 0; mark priced=false and show "unpriced" on the dashboard
      const priced = !!price && (price.inputPrice > 0 || price.outputPrice > 0);
      // Account uniformly in CNY: use CNY pricing directly, convert USD pricing to CNY at the configured rate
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
   * Mock-card hijack protection.
   *
   * When built-in presets are seeded they generate aliases like fast / strong / kimi-for-coding, and also occupy
   * common real model names like claude-haiku-4-5 / deepseek-v4-pro, all pointing at "mock upstream" cards.
   * If the user later fills a real Key into another card, requests still get taken by the mock card — this is
   * the root cause of "connection test passes, but every chat returns [Mock Upstream]".
   *
   * Rule: when the matched card has no real Key, as long as there is a card in the DB with "a real Key + support for this protocol",
   * redirect the request there. Mocking is only a fallback and must not hijack real traffic.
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
    // Prefer when the model name has an exact alias or a same-named real model on a real card, so multiple real cards won't be confused
    return candidates.find((p) => p.aliases.some((a) => a.alias === model || a.realModel === model)) ?? candidates[0];
  }

  /** Log a redirect to a real upstream only once in the activity feed, to avoid flooding on every request */
  private redirected = new Set<string>();
  private noteRedirect(model: string, from: string, to: string): void {
    const k = `${model}|${from}|${to}`;
    if (this.redirected.has(k)) return;
    this.redirected.add(k);
    logActivity('warn', 'gateway', `模型 ${model} 原本落在模拟卡「${from}」上，已改投真实上游「${to}」`);
  }

  /** When falling back to mock, explain clearly "why a real upstream wasn't used", so users don't think the Key didn't take effect */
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
   * Upstream selection = static ownership resolution + dynamic health circuit breaking.
   *
   * The static part only looks at configuration (aliases / endpoints / whether there is a Key); the dynamic part
   * temporarily swaps out cards that "just failed to connect". Without the latter, a card with a Key but an unreachable
   * upstream would keep swallowing all requests while a usable real card sits idle, and the user only sees a 502.
   */
  private resolveProvider(protocol: Protocol, model: string, req: http.IncomingMessage): ResolvedUpstream {
    const r = this.resolveProviderRaw(protocol, model, req);
    const preferHeader = req.headers['x-anm-provider'];
    const prefer = typeof preferHeader === 'string' ? preferHeader : undefined;
    return this.avoidDown(r, endpointProtocolOf(protocol), model, prefer);
  }

  /** Redirect after an upstream network failure triggers deprioritization: while switching cards, map the model name to one the new card recognizes, otherwise it is still a 403 */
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
   * Upstream selection: first look at model ownership, then at whether the provider really has the upstream capability this request needs.
   *
   * Key point: you can't look only at kind. kind only decides the auth header; whether responses requests are accepted depends on
   * whether provider.endpoints contains a responses endpoint. The old logic picked by "has a Key first",
   * which would send Codex's /v1/responses to a vendor that only speaks chat/completions; the user got a 404
   * with no clue that the wrong upstream had been chosen.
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
        // When an alias hits a mock card, redirect to a real upstream; otherwise "Key filled but still mock" is unresolvable
        const real = this.preferReal(hit.provider, need, model, prefer);
        const owner = real ?? hit.provider;
        const endpoint = providersStore.endpointFor(owner, need);
        if (!endpoint) {
          // This card can't handle this kind of request (e.g. using fast for responses): first find another that can, then error out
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

      // Directly specified real model name: look up the owning provider via real_model in the alias table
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
        // A same-named real model may also land on a mock card (built-in presets occupy many common model names); redirect to a real card here too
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

    // When a model name appears in a preset card's model list (e.g. qianfan-code-latest of a Qianfan plan), claim ownership by that list.
    // Without this step it falls through to "pick the first card with a Key" below, sending the request to a vendor that doesn't recognize the model at all,
    // and the user only sees "403 Request not allowed", making it hard to suspect the wrong upstream was chosen.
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
   * Fallback pricing: alias price → the model's official price in the preset → null (no guessing, no substituting another model's price).
   * Previously this fell back to aliases[0], which cross-wired prices for multi-model vendors and distorted cost directly.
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

  /** Real forwarding: replace the auth header, pass the stream through, and meter while forwarding */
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
    // The auth header is decided by the **endpoint protocol**, not the vendor's primary protocol: two endpoints of the same vendor authenticate differently
    const ep = ctx.endpoint;
    if (ep.protocol === 'anthropic') {
      headers['x-api-key'] = ctx.realKey;
      // Domestic vendors' anthropic endpoints accept both styles; when Claude Code uses ANTHROPIC_AUTH_TOKEN it is
      // Authorization: Bearer, so sending both covers both cases and avoids "right address but 401"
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
        // Getting response headers means the network is fine (4xx is an auth/model issue, not a dead upstream), so clear the deprioritization
        if (upStatus < 500) {
          const note = markSuccess(ctx.provider.id, ctx.provider.name);
          if (note) logActivity('info', 'gateway', note);
        }
        res.writeHead(upStatus, outHeaders);

        // Error response bodies are small, so save a copy to explain "why 401". Normal SSE streams are not cached, to avoid using memory.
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
            // 401/403 = this card has a Key but can't use it (Key filled in the wrong plan / model not allowed).
            // When another real card is available, deprioritize and redirect; don't leave the user staring at a 403.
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

  /** Mock upstream: generate protocol-compliant responses (SSE or JSON) so the whole chain can be integration-tested offline */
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
