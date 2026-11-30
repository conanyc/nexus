/**
 * 上游端点健康探测（供管理面「测试连接」和 CLI 配置时的自动择良共用）。
 *
 * 探的是**真实业务路径**（/v1/messages、/v1/chat/completions、/v1/responses），
 * 故意发一个空壳请求：
 *   400/422 —— 路径对了，请求体被上游驳回（预期结果，不产生计费）
 *   401/403 —— 端点存在，但 Key 不被接受（该端点的 Key 作用域填错了）
 *   404/405 —— 路径不存在，基本可以断定端点地址写错
 * 早先版本探 /v1/models，很多厂商不开放这个接口，404 会被误判成"可达"，
 * 掩盖地址拼错的问题（千帆套餐地址就踩过）。
 */
import { targetUrl } from '../gateway/url.ts';
import { findPreset } from '../config/presets.ts';
import { explainUpstreamAuthError, upstreamErrorCode } from './upstream-hints.ts';
import type { ModelProvider, ProviderEndpoint } from '../domain/types.ts';

const probeBody = (protocol: string, model: string): unknown => {
  if (protocol === 'anthropic') return { model, max_tokens: 1, messages: [] };
  if (protocol === 'responses') return { model, input: [] };
  return { model, messages: [] };
};

/** 单个端点的探测结果；suggestPreset 有值时界面会显示「一键改填到 XX 方案」 */
export interface ProbeResult {
  label: string;
  protocol: string;
  status: number | null;
  ok: boolean;
  message: string;
  latencyMs: number;
  /** 上游原始错误码，用于判断要不要换模型重探 */
  code?: string;
  suggestPreset?: string;
}

export async function probeEndpoint(ep: ProviderEndpoint, key: string, model: string): Promise<ProbeResult> {
  const started = Date.now();
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  // 与转发保持一致的鉴权方式：国产 anthropic 端点两种写法都收，双发才能验出 Key 作用域问题
  if (ep.protocol === 'anthropic') headers['x-api-key'] = key;
  else headers.authorization = `Bearer ${key}`;
  if (ep.authStyle === 'both') {
    if (ep.protocol === 'anthropic') headers.authorization = `Bearer ${key}`;
    else headers['x-api-key'] = key;
  }
  if (ep.protocol === 'anthropic') headers['anthropic-version'] = '2023-06-01';

  const probePath =
    ep.protocol === 'anthropic' ? '/v1/messages' : ep.protocol === 'responses' ? '/v1/responses' : '/v1/chat/completions';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(targetUrl(ep, probePath), {
      method: 'POST',
      headers,
      body: JSON.stringify(probeBody(ep.protocol, model)),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const latencyMs = Date.now() - started;
    if (res.ok) {
      return { label: ep.label, protocol: ep.protocol, status: res.status, ok: true, message: '端点可达（实现了空请求）', latencyMs };
    }
    // 非 2xx 时读一下响应体：上游的错误码比 HTTP 状态码有用得多
    const bodyText = await res.text().catch(() => '');
    const hint = explainUpstreamAuthError(bodyText);
    const code = upstreamErrorCode(bodyText) ?? undefined;
    if (hint) {
      return {
        label: ep.label,
        protocol: ep.protocol,
        status: res.status,
        ok: false,
        message: hint.hint,
        code,
        suggestPreset: hint.suggestPreset,
        latencyMs,
      };
    }
    if (res.status === 400 || res.status === 422) {
      return {
        label: ep.label,
        protocol: ep.protocol,
        status: res.status,
        ok: true,
        message: `路径正确，Key 有效（上游按预期拒绝了空请求，HTTP ${res.status}）`,
        latencyMs,
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        label: ep.label,
        protocol: ep.protocol,
        status: res.status,
        ok: false,
        message: `端点存在，但这个 Key 不被接受（HTTP ${res.status}）：${bodyText.slice(0, 160) || '上游没返回错误详情'}`,
        latencyMs,
      };
    }
    if (res.status === 404 || res.status === 405) {
      return {
        label: ep.label,
        protocol: ep.protocol,
        status: res.status,
        ok: false,
        message: `路径不存在（HTTP ${res.status}），端点地址可能拼错了：${targetUrl(ep, probePath)}`,
        latencyMs,
      };
    }
    return {
      label: ep.label,
      protocol: ep.protocol,
      status: res.status,
      ok: false,
      message: `上游返回 HTTP ${res.status}`,
      latencyMs,
    };
  } catch (e) {
    clearTimeout(timer);
    return {
      label: ep.label,
      protocol: ep.protocol,
      status: null,
      ok: false,
      message: `连接失败：${(e as Error).message}`,
      latencyMs: Date.now() - started,
    };
  }
}

/**
 * 探针用哪个模型名。
 *
 * 必须用**真实模型名**：拿 `probe` 这种假名字去探，网关侧看着是 401/403，
 * 实际是上游在说「这个模型不归你的套餐管」（千帆 token_plan_person_model_not_supported）。
 * 用真模型 + 空 messages，上游会在校验参数时返回 400「messages cannot be empty」，
 * 既不产生计费，又同时证明了「地址对、Key 对、模型可用」。
 */
export function probeModelFor(p: ModelProvider): string {
  const fromAlias = p.aliases.find((a) => a.realModel)?.realModel;
  if (fromAlias) return fromAlias;
  const preset = findPreset(p.presetKey);
  const fromPreset = preset?.models[0]?.id;
  return fromPreset ?? 'probe';
}

/**
 * 只探某个协议的那条端点（配置 CLI 时用，不需要全端点扫描）。
 *
 * model 可由调用方指定：容器/提供商选了具体模型时，必须探那个模型本身——
 * 用别名首项去探会出现「探测通过、实际用的模型不在套餐内」的错位。
 */
export async function probeProtocol(
  p: ModelProvider,
  key: string,
  protocol: string,
  model?: string,
): Promise<{ ok: boolean; model: string; message: string; endpoint?: string }> {
  const ep = p.endpoints.find((e) => e.protocol === protocol);
  const probeModel = model?.trim() || probeModelFor(p);
  if (!ep) return { ok: false, model: probeModel, message: `没有 ${protocol} 端点` };
  const r = await probeEndpoint(ep, key, probeModel);
  return { ok: r.ok, model: probeModel, message: r.message, endpoint: `HTTP ${r.status ?? '—'}` };
}
