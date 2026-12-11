/**
 * Inbound endpoint resolution for the gateway.
 *
 * Kept in its own module (no db/store imports) so the mapping can be unit-tested without opening the real database.
 */
import type { Protocol } from '../domain/types.ts';

export function resolveRoute(pathname: string): { protocol: Protocol; upstreamPath: string; cli: string } | null {
  if (pathname === '/health') return null;
  /**
   * WorkBuddy custom models. It always appends the endpoint to the configured base, so both
   * /workbuddy/v1/chat/completions and /workbuddy/v1/responses arrive here. A dedicated prefix keeps
   * WorkBuddy traffic attributed separately from Kimi/other OpenAI-compatible clients on /openai.
   */
  if (pathname.startsWith('/workbuddy')) {
    const rest = pathname.slice('/workbuddy'.length);
    if (rest.startsWith('/v1/responses') || rest.startsWith('/responses')) {
      return { protocol: 'codex', upstreamPath: rest.startsWith('/v1') ? rest : `/v1${rest}`, cli: 'workbuddy' };
    }
    // Bare base (models.json url written as …/workbuddy/v1): default to chat completions
    if (!rest || rest === '/' || rest === '/v1' || rest === '/v1/') {
      return { protocol: 'openai', upstreamPath: '/v1/chat/completions', cli: 'workbuddy' };
    }
    return { protocol: 'openai', upstreamPath: rest, cli: 'workbuddy' };
  }
  /**
   * dsh-TUI provider routes. The client appends the endpoint to the configured baseURL, so the route registered in
   * cordis.patch.yml points at …/dsh/v1 and requests arrive as /dsh/v1/chat/completions. A dedicated prefix keeps
   * dsh-TUI traffic attributed separately from Kimi/other OpenAI-compatible clients sharing /openai.
   */
  if (pathname.startsWith('/dsh')) {
    const rest = pathname.slice('/dsh'.length);
    const path = rest.startsWith('/v1') ? rest : `/v1${rest}`;
    if (path.startsWith('/v1/responses')) return { protocol: 'codex', upstreamPath: path, cli: 'dsh-tui' };
    // Bare base (route written as …/dsh or …/dsh/v1): default to chat completions
    if (!rest || rest === '/' || rest === '/v1' || rest === '/v1/') {
      return { protocol: 'openai', upstreamPath: '/v1/chat/completions', cli: 'dsh-tui' };
    }
    return { protocol: 'openai', upstreamPath: path, cli: 'dsh-tui' };
  }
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
