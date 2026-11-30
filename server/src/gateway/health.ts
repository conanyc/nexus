/**
 * 上游健康熔断（进程内状态，零依赖）
 *
 * 把「换一张卡就能用」的故障纳入降权：
 *  - 网络层连不上：ETIMEDOUT / ECONNREFUSED / ENOTFOUND / socket hang up / TLS 失败
 *  - 上游明确拒绝：401 / 403（Key 填错方案、该卡不放行这个模型）
 * 其它业务错误（模型名写错、限流等）换卡未必有用，交给 explainUpstreamAuthError 解释，不降权。
 *
 * 为什么需要：库里可能同时有「填了 Key 但官方域连不通」和「实际可用」两张真卡，
 * 只按模型别名归属选卡会把请求一直投给死掉的那张，用户看到 502 却不知道该改哪里。
 *
 * 策略：一次连接失败即降权（网络超时动辄几十秒，不该让用户连等两次）；
 * 冷却 5 分钟后自动放回候选池重新探测；期间只要收到一次 <500 的响应就立即恢复。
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

/** 是否属于「换一张卡就能用」的故障 */
export function isFailoverReason(message: string): boolean {
  return FAILOVER_REASON.test(message);
}

/** 返回需要写进活动日志的说明；null 表示该错误不该降权（换卡也解决不了） */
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

/** 给管理面展示当前被降权的卡（可选，便于排障） */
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

/** 仅供单元测试清空状态 */
export function __resetHealthForTest(): void {
  state.clear();
}
