/**
 * Upstream health circuit breaker (in-process state, zero dependencies)
 *
 * Treat "switching to another card fixes it" failures as demotion-worthy:
 *  - Network unreachable: ETIMEDOUT / ECONNREFUSED / ENOTFOUND / socket hang up / TLS failure
 *  - Explicit upstream rejection: 401 / 403 (Key entered for the wrong plan, or this card does not allow the model)
 * Other business errors (wrong model name, rate limits, etc.) may not be fixed by switching cards; leave them to explainUpstreamAuthError and do not demote.
 *
 * Why: the library may hold both a real card "with a Key but an unreachable official domain" and one that "actually works";
 * selecting cards purely by model alias ownership keeps sending requests to the dead one, leaving the user with a 502 and no idea what to change.
 *
 * Policy: a single connection failure triggers demotion (network timeouts can take tens of seconds, so users should not wait twice);
 * after a 5-minute cooldown the card returns to the candidate pool for re-probing; any single <500 response during that window restores it immediately.
 */
export const HEALTH_COOLDOWN_MS = 5 * 60 * 1000;

const FAILOVER_REASON =
  /ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNRESET|EPIPE|socket hang up|TLS|certificate|timeout|连接超时|网络不可达|HTTP 40[13]|Request not allowed|not allowed|invalid api key|authentication|unauthorized|forbidden/i;

interface HealthState {
  failures: number;
  downUntil: number;
  reason: string;
}

const state = new Map<string, HealthState>();

/** Whether this is a failure that "switching to another card fixes" */
export function isFailoverReason(message: string): boolean {
  return FAILOVER_REASON.test(message);
}

/** Return a note to write to the activity log; null means the error should not trigger demotion (switching cards would not help) */
export function markFailure(providerId: string, providerName: string, message: string): string | null {
  if (!isFailoverReason(message)) return null;
  const prev = state.get(providerId);
  state.set(providerId, {
    failures: (prev?.failures ?? 0) + 1,
    downUntil: Date.now() + HEALTH_COOLDOWN_MS,
    reason: message,
  });
  return `上游「${providerName}」${message}；已临时降权，后续请求自动改投其他可用上游（${HEALTH_COOLDOWN_MS / 60000} 分钟后重试）`;
}

export function markSuccess(providerId: string, providerName: string): string | null {
  if (!state.delete(providerId)) return null;
  return `上游「${providerName}」连接恢复，已取消降权`;
}

export function isDown(providerId: string): boolean {
  const h = state.get(providerId);
  if (!h) return false;
  if (h.downUntil <= Date.now()) {
    state.delete(providerId);
    return false;
  }
  return true;
}

/** Show currently demoted cards to the management UI (optional, for troubleshooting) */
export function healthSnapshot(): { providerId: string; failures: number; retryAt: string; reason: string }[] {
  const now = Date.now();
  return [...state.entries()]
    .filter(([, h]) => h.downUntil > now)
    .map(([providerId, h]) => ({
      providerId,
      failures: h.failures,
      retryAt: new Date(h.downUntil).toISOString(),
      reason: h.reason,
    }));
}

/** Clear state for unit tests only */
export function __resetHealthForTest(): void {
  state.clear();
}
