/**
 * Upstream endpoint health probe (shared by the management-plane "Test connection" and automatic best-upstream selection during CLI configuration).
 *
 * It probes **real business paths** (/v1/messages, /v1/chat/completions, /v1/responses),
 * deliberately sending an empty shell request:
 *   400/422 - path is correct, but the request body was rejected by the upstream (expected result, no billing)
 *   401/403 - endpoint exists but the Key is not accepted (wrong Key scope for this endpoint)
 *   404/405 - path does not exist; the endpoint address is almost certainly wrong
 * Earlier versions probed /v1/models, which many vendors do not expose; a 404 was misjudged as "reachable",
 * masking misspelled addresses (the Qianfan plan address hit this).
 *
 * Network-layer failures (timeout/disconnect) are retried once: upstream CDNs generally have two nodes, so an occasional
 * one-sided glitch should not be judged "endpoint unavailable". HTTP status errors are deterministic and are not retried.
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

/** Probe result for a single endpoint; when suggestPreset has a value, the UI shows "one-click change to the XX plan" */
export interface ProbeResult {
  label: string;
  protocol: string;
  status: number | null;
  ok: boolean;
  message: string;
  latencyMs: number;
  /** Raw upstream error code, used to decide whether to retry with a different model */
  code?: string;
  suggestPreset?: string;
}

const PROBE_TIMEOUT_MS = 8000;

export async function probeEndpoint(ep: ProviderEndpoint, key: string, model: string): Promise<ProbeResult> {
  const started = Date.now();
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  // Use the same auth style as forwarding: domestic anthropic endpoints accept both forms, so send both to detect Key scope issues
  if (ep.protocol === 'anthropic') headers['x-api-key'] = key;
  else headers.authorization = `Bearer ${key}`;
  if (ep.authStyle === 'both') {
    if (ep.protocol === 'anthropic') headers.authorization = `Bearer ${key}`;
    else headers['x-api-key'] = key;
  }
  if (ep.protocol === 'anthropic') headers['anthropic-version'] = '2023-06-01';

  const probePath =
    ep.protocol === 'anthropic' ? '/v1/messages' : ep.protocol === 'responses' ? '/v1/responses' : '/v1/chat/completions';
  const url = targetUrl(ep, probePath);

  /** Single probe pass: an HTTP response goes to the result branch; network-layer exceptions (timeout/disconnect) are left to the outer retry */
  const runOnce = async (): Promise<
    { kind: 'result'; result: ProbeResult } | { kind: 'network'; error: Error; aborted: boolean }
  > => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(probeBody(ep.protocol, model)),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const latencyMs = Date.now() - started;
      if (res.ok) {
        return {
          kind: 'result',
          result: { label: ep.label, protocol: ep.protocol, status: res.status, ok: true, message: '端点可达（实现了空请求）', latencyMs },
        };
      }
      // On non-2xx, read the response body: upstream error codes are far more useful than HTTP status codes
      const bodyText = await res.text().catch(() => '');
      const hint = explainUpstreamAuthError(bodyText);
      const code = upstreamErrorCode(bodyText) ?? undefined;
      if (hint) {
        return {
          kind: 'result',
          result: {
            label: ep.label,
            protocol: ep.protocol,
            status: res.status,
            ok: false,
            message: hint.hint,
            code,
            suggestPreset: hint.suggestPreset,
            latencyMs,
          },
        };
      }
      if (res.status === 400 || res.status === 422) {
        return {
          kind: 'result',
          result: {
            label: ep.label,
            protocol: ep.protocol,
            status: res.status,
            ok: true,
            message: `路径正确，Key 有效（上游按预期拒绝了空请求，HTTP ${res.status}）`,
            latencyMs,
          },
        };
      }
      if (res.status === 401 || res.status === 403) {
        return {
          kind: 'result',
          result: {
            label: ep.label,
            protocol: ep.protocol,
            status: res.status,
            ok: false,
            message: `端点存在，但这个 Key 不被接受（HTTP ${res.status}）：${bodyText.slice(0, 160) || '上游没返回错误详情'}`,
            latencyMs,
          },
        };
      }
      if (res.status === 404 || res.status === 405) {
        return {
          kind: 'result',
          result: {
            label: ep.label,
            protocol: ep.protocol,
            status: res.status,
            ok: false,
            message: `路径不存在（HTTP ${res.status}），端点地址可能拼错了：${url}`,
            latencyMs,
          },
        };
      }
      return {
        kind: 'result',
        result: { label: ep.label, protocol: ep.protocol, status: res.status, ok: false, message: `上游返回 HTTP ${res.status}`, latencyMs },
      };
    } catch (e) {
      clearTimeout(timer);
      return { kind: 'network', error: e as Error, aborted: ctrl.signal.aborted };
    }
  };

  // Network-layer failures are retried once: under dual-node CDNs, an occasional one-sided glitch (timeout/disconnect) is smoothed out by one retry.
  // HTTP status errors (401/404/plan-not-supported, etc.) are deterministic and are not retried, avoiding repeated requests to real upstreams.
  let netFail: { error: Error; aborted: boolean } | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await runOnce();
    if (r.kind === 'result') return r.result;
    netFail = r;
  }
  const latencyMs = Date.now() - started;
  const message = netFail!.aborted
    ? `连接超时（${PROBE_TIMEOUT_MS / 1000} 秒无响应，自动重试 1 次仍超时）。多为上游瞬时抖动或本机网络波动，稍后重新测试通常可恢复`
    : `连接失败：${netFail!.error.message}`;
  return {
    label: ep.label,
    protocol: ep.protocol,
    status: null,
    ok: false,
    message,
    latencyMs,
  };
}

/**
 * Which model name the probe uses.
 *
 * It must be a **real model name**: probing with a fake name like `probe` appears as 401/403 on the gateway side,
 * when in fact the upstream is saying "this model is not covered by your plan" (Qianfan token_plan_person_model_not_supported).
 * With a real model plus empty messages, the upstream returns 400 "messages cannot be empty" during parameter validation,
 * producing no billing while simultaneously proving "correct address, valid Key, usable model".
 */
export function probeModelFor(p: ModelProvider): string {
  const fromAlias = p.aliases.find((a) => a.realModel)?.realModel;
  if (fromAlias) return fromAlias;
  const preset = findPreset(p.presetKey);
  const fromPreset = preset?.models[0]?.id;
  return fromPreset ?? 'probe';
}

/**
 * Probe only the endpoint for a given protocol (used when configuring a CLI, where a full endpoint scan is unnecessary).
 *
 * model may be supplied by the caller: when a container/provider has selected a specific model, that model itself must be probed -
 * probing with the first alias can lead to a mismatch where the probe passes but the actually used model is not in the plan.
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
