/**
 * Upstream URL assembly (pure function, no side effects, easy to unit-test)
 *
 * We hit two pitfalls here, so it lives in its own file with regression tests in scripts/test-url.mjs:
 *  1. When base has /v2 and path has /v1, the old implementation only stripped the version segment when "both version segments matched",
 *     producing /v2/v1/chat/completions — Qianfan returned 404.
 *  2. Qianfan plan addresses (/v2/coding, /v2/tokenplan/personal) are already complete prefixes:
 *     nothing beyond /v1 may be stripped and /v1 must not be added — the official paths genuinely have no v1.
 */
import type { ProviderEndpoint } from '../domain/types.ts';

/**
 * Join an upstream address:
 *   base already has a version segment (/v1, /v2, /v1beta) → drop the path's own version segment
 *   otherwise → append the path to base as-is
 */
export function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  const baseVer = b.match(/\/v\d+[a-z0-9]*$/i);
  const pathVer = path.match(/^\/v\d+[a-z0-9]*/i);
  if (baseVer && pathVer) return b + path.slice(pathVer[0].length);
  return b + (path.startsWith('/') ? path : `/${path}`);
}

/**
 * Adjust the inbound path according to the endpoint's declared pathStyle.
 *   bare: baseUrl is already a complete prefix, so strip the version segment from the path
 *   otherwise: return unchanged and let joinUrl handle it
 */
export function upstreamPathFor(endpoint: ProviderEndpoint, path: string): string {
  if (endpoint.pathStyle !== 'bare') return path;
  const stripped = path.replace(/^\/v\d+[a-z0-9]*/i, '');
  return stripped.startsWith('/') ? stripped : `/${stripped}`;
}

/** Final full address the endpoint should request */
export function targetUrl(endpoint: ProviderEndpoint, path: string): string {
  return joinUrl(endpoint.baseUrl, upstreamPathFor(endpoint, path));
}
