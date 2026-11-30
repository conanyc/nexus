/**
 * Usage queries (design doc 4.5)
 */
import { db } from '../db.ts';
import type { UsageRecord } from '../domain/types.ts';

interface UsageRow {
  id: number;
  ts: string;
  container_id: string;
  container_name: string;
  virtual_key: string;
  cli_tool: string;
  model: string;
  provider_id: string;
  endpoint: string;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  status_code: number;
  estimated_cost: number;
  streamed: number;
}

const toDomain = (r: UsageRow): UsageRecord => ({
  id: r.id,
  ts: r.ts,
  containerId: r.container_id,
  containerName: r.container_name,
  virtualKey: r.virtual_key,
  cliTool: r.cli_tool,
  model: r.model,
  providerId: r.provider_id,
  endpoint: r.endpoint,
  inputTokens: r.input_tokens,
  outputTokens: r.output_tokens,
  latencyMs: r.latency_ms,
  statusCode: r.status_code,
  estimatedCost: r.estimated_cost,
  streamed: !!r.streamed,
});

export type Range = '1h' | '24h' | '7d' | '30d' | 'all';

export function rangeStart(range: Range | string): string {
  const now = Date.now();
  const map: Record<string, number> = {
    '1h': 3600e3,
    '24h': 864e5,
    '7d': 7 * 864e5,
    '30d': 30 * 864e5,
  };
  const span = map[range] ?? 7 * 864e5;
  return new Date(range === 'all' ? 0 : now - span).toISOString();
}

export const usageRepo = {
  insert(r: Omit<UsageRecord, 'id'>): void {
    db.prepare(
      `INSERT INTO usage_records
       (ts, container_id, container_name, virtual_key, cli_tool, model, provider_id, endpoint,
        input_tokens, output_tokens, latency_ms, status_code, estimated_cost, streamed)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      r.ts,
      r.containerId,
      r.containerName,
      r.virtualKey,
      r.cliTool,
      r.model,
      r.providerId,
      r.endpoint,
      r.inputTokens,
      r.outputTokens,
      r.latencyMs,
      r.statusCode,
      r.estimatedCost,
      r.streamed ? 1 : 0,
    );
  },

  summary(range: Range | string) {
    const from = rangeStart(range);
    const row = db
      .prepare(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(input_tokens),0) AS input_tokens,
                COALESCE(SUM(output_tokens),0) AS output_tokens,
                COALESCE(SUM(estimated_cost),0) AS cost,
                COALESCE(AVG(latency_ms),0) AS avg_latency,
                COUNT(DISTINCT container_id) AS containers,
                COALESCE(SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END),0) AS errors
         FROM usage_records WHERE ts >= ?`,
      )
      .get(from) as Record<string, number>;
    return {
      requests: row.requests,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cost: row.cost,
      avgLatency: Math.round(row.avg_latency),
      containers: row.containers,
      errors: row.errors,
    };
  },

  /** Trend: hourly within 24h, daily for longer ranges; missing time buckets are zero-filled to keep the axis continuous */
  timeseries(range: Range | string) {
    const from = rangeStart(range);
    const bucket = range === '1h' || range === '24h' ? 'hour' : 'day';
    const expr = bucket === 'hour' ? "strftime('%Y-%m-%dT%H:00:00Z', ts)" : "strftime('%Y-%m-%d', ts)";
    const rows = db
      .prepare(
        `SELECT ${expr} AS bucket,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens),0) AS input_tokens,
                COALESCE(SUM(output_tokens),0) AS output_tokens,
                COALESCE(SUM(estimated_cost),0) AS cost
         FROM usage_records WHERE ts >= ?
         GROUP BY bucket ORDER BY bucket ASC`,
      )
      .all(from) as { bucket: string; requests: number; input_tokens: number; output_tokens: number; cost: number }[];

    const byKey = new Map(rows.map((r) => [r.bucket, r]));
    const points: typeof rows = [];
    const stepMs = bucket === 'hour' ? 3600e3 : 864e5;
    const now = Date.now();
    let cursor = new Date(from).getTime();
    if (range === 'all') cursor = now - 30 * 864e5;
    cursor = Math.floor(cursor / stepMs) * stepMs;

    for (let t = cursor; t <= now && points.length < 800; t += stepMs) {
      const key =
        bucket === 'hour' ? `${new Date(t).toISOString().slice(0, 13)}:00:00Z` : new Date(t).toISOString().slice(0, 10);
      const hit = byKey.get(key);
      points.push(
        hit ?? { bucket: key, requests: 0, input_tokens: 0, output_tokens: 0, cost: 0 },
      );
    }
    return { bucket, points };
  },

  breakdown(range: Range | string, dim: 'container' | 'model' | 'cli' | 'provider') {
    const from = rangeStart(range);
    const col = {
      container: 'container_name',
      model: 'model',
      cli: 'cli_tool',
      provider: 'provider_id',
    }[dim];
    return db
      .prepare(
        `SELECT ${col} AS key,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens),0) AS input_tokens,
                COALESCE(SUM(output_tokens),0) AS output_tokens,
                COALESCE(SUM(estimated_cost),0) AS cost
         FROM usage_records WHERE ts >= ?
         GROUP BY key ORDER BY cost DESC, requests DESC`,
      )
      .all(from) as { key: string; requests: number; input_tokens: number; output_tokens: number; cost: number }[];
  },

  records(opts: { range?: Range | string; containerId?: string; model?: string; limit?: number; offset?: number }) {
    const from = rangeStart(opts.range ?? '24h');
    const where = ['ts >= ?'];
    const vals: (string | number)[] = [from];
    if (opts.containerId) {
      where.push('container_id = ?');
      vals.push(opts.containerId);
    }
    if (opts.model) {
      where.push('model = ?');
      vals.push(opts.model);
    }
    const limit = Math.min(opts.limit ?? 100, 500);
    const rows = db
      .prepare(
        `SELECT * FROM usage_records WHERE ${where.join(' AND ')}
         ORDER BY ts DESC LIMIT ? OFFSET ?`,
      )
      .all(...vals, limit, opts.offset ?? 0) as UsageRow[];
    const total = (
      db.prepare(`SELECT COUNT(*) AS c FROM usage_records WHERE ${where.join(' AND ')}`).get(...vals) as { c: number }
    ).c;
    return { total, items: rows.map(toDomain) };
  },

  csv(range: Range | string): string {
    const from = rangeStart(range);
    const rows = db.prepare('SELECT * FROM usage_records WHERE ts >= ? ORDER BY ts DESC').all(from) as UsageRow[];
    const header = [
      'timestamp',
      'container_id',
      'container_name',
      'virtual_key',
      'cli_tool',
      'model',
      'provider',
      'endpoint',
      'input_tokens',
      'output_tokens',
      'latency_ms',
      'status_code',
      'estimated_cost_usd',
    ].join(',');
    const lines = rows.map((r) =>
      [
        r.ts,
        r.container_id.slice(0, 12),
        `"${r.container_name}"`,
        r.virtual_key,
        r.cli_tool,
        r.model,
        r.provider_id,
        r.endpoint,
        r.input_tokens,
        r.output_tokens,
        r.latency_ms,
        r.status_code,
        r.estimated_cost.toFixed(6),
      ].join(','),
    );
    return [header, ...lines].join('\n');
  },

  recentContainers() {
    return db
      .prepare(
        `SELECT container_id AS id, container_name AS name, MAX(ts) AS last_used
         FROM usage_records GROUP BY container_id ORDER BY last_used DESC LIMIT 20`,
      )
      .all() as { id: string; name: string; last_used: string }[];
  },
};
