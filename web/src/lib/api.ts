import { tr, trt } from './i18n.ts';
/** 管理面 API 客户端：统一错误提取与 JSON 处理 */

type Init = Omit<RequestInit, 'body'> & { body?: unknown };

async function request<T>(path: string, init: Init = {}): Promise<T> {
  const { body, headers, ...rest } = init;
  const res = await fetch(path, {
    ...rest,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(headers ?? {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    let message = trt`请求失败（HTTP ${res.status}）`;
    if (data && typeof data === 'object' && 'error' in data) {
      const raw = (data as { error: unknown }).error;
      if (typeof raw === 'string' && raw) message = raw;
    }
    throw new Error(message);
  }
  return data as T;
}

export const api = {
  get: <T,>(path: string) => request<T>(path),
  post: <T,>(path: string, body?: unknown) => request<T>(path, { method: 'POST', body }),
  patch: <T,>(path: string, body?: unknown) => request<T>(path, { method: 'PATCH', body }),
  del: <T,>(path: string, body?: unknown) => request<T>(path, { method: 'DELETE', body }),
};

/** 订阅 SSE（活动流 / 网关请求 / 容器状态） */
export function subscribeEvents(onEvent: (evt: { type: string; payload: unknown }) => void): () => void {
  let source: EventSource | null = null;
  let closed = false;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    source = new EventSource('/api/events');
    source.onmessage = (e) => {
      try {
        onEvent(JSON.parse(e.data));
      } catch {
        /* 忽略心跳 */
      }
    };
    source.onerror = () => {
      source?.close();
      if (!closed) retry = setTimeout(connect, 3000);
    };
  };
  connect();

  return () => {
    closed = true;
    if (retry) clearTimeout(retry);
    source?.close();
  };
}
