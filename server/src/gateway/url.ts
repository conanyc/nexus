/**
 * 上游 URL 拼装（纯函数，无副作用，便于单测）
 *
 * 这里踩过两次坑，所以单独成文件并加了回归测试 scripts/test-url.mjs：
 *  1. base 带 /v2、path 带 /v1 时，旧实现只在「两边版本段相同」才裁剪，
 *     结果拼成 /v2/v1/chat/completions —— 千帆返回 404。
 *  2. 千帆套餐地址（/v2/coding、/v2/tokenplan/personal）本身已是完整前缀，
 *     不能再去掉 /v1 之外的东西，也不能补 /v1 —— 官方路径确实不带 v1。
 */
import type { ProviderEndpoint } from '../domain/types.ts';

/**
 * 拼接上游地址：
 *   base 已带版本段（/v1、/v2、/v1beta）→ 丢掉 path 自己的版本段
 *   否则 → 原样接在 base 后面
 */
export function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  const baseVer = b.match(/\/v\d+[a-z0-9]*$/i);
  const pathVer = path.match(/^\/v\d+[a-z0-9]*/i);
  if (baseVer && pathVer) return b + path.slice(pathVer[0].length);
  return b + (path.startsWith('/') ? path : `/${path}`);
}

/**
 * 按端点声明的 pathStyle 调整入站路径。
 *   bare：baseUrl 已是完整前缀，去掉 path 里的版本段
 *   其余：原样返回，交给 joinUrl
 */
export function upstreamPathFor(endpoint: ProviderEndpoint, path: string): string {
  if (endpoint.pathStyle !== 'bare') return path;
  const stripped = path.replace(/^\/v\d+[a-z0-9]*/i, '');
  return stripped.startsWith('/') ? stripped : `/${stripped}`;
}

/** 端点最终要请求的完整地址 */
export function targetUrl(endpoint: ProviderEndpoint, path: string): string {
  return joinUrl(endpoint.baseUrl, upstreamPathFor(endpoint, path));
}
