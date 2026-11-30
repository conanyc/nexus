/**
 * SQLite persistence layer (node:sqlite, zero external dependencies).
 * Tables:
 *   containers     runtime state of managed containers (CLI status, virtual key, last probe time)
 *   providers      model providers (real keys stored encrypted)
 *   model_aliases  model aliases → real models + pricing
 *   usage_records  gateway metering records
 *   activity       operation and event logs (UI activity feed)
 */
import { DatabaseSync } from 'node:sqlite';
import { paths, loadSettings } from './core/config.ts';

export const db = new DatabaseSync(paths.db);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS containers (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  image         TEXT NOT NULL DEFAULT '',
  node_id       TEXT NOT NULL DEFAULT 'local',
  managed       INTEGER NOT NULL DEFAULT 0,
  cli_tool      TEXT,
  cli_status    TEXT NOT NULL DEFAULT 'unknown',
  virtual_key   TEXT,
  gateway_configured INTEGER NOT NULL DEFAULT 0,
  matched_by    TEXT,
  last_probe_at TEXT,
  /** 容器级模型覆盖：{ "claude": "真实模型名", "codex": "...", "kimi": "..." } */
  model_overrides TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  base_url    TEXT NOT NULL,
  api_key_enc TEXT,
  simulated   INTEGER NOT NULL DEFAULT 0,
  enabled     INTEGER NOT NULL DEFAULT 1,
  /** 该提供商的默认真实模型名；容器未单独指定时用这个 */
  default_model TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_aliases (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id  TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  alias        TEXT NOT NULL,
  real_model   TEXT NOT NULL,
  input_price  REAL NOT NULL DEFAULT 0,
  output_price REAL NOT NULL DEFAULT 0,
  UNIQUE(provider_id, alias)
);

CREATE TABLE IF NOT EXISTS usage_records (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  ts             TEXT NOT NULL,
  container_id   TEXT NOT NULL,
  container_name TEXT NOT NULL,
  virtual_key    TEXT NOT NULL,
  cli_tool       TEXT NOT NULL,
  model          TEXT NOT NULL,
  provider_id    TEXT NOT NULL,
  endpoint       TEXT NOT NULL,
  input_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  latency_ms     INTEGER NOT NULL DEFAULT 0,
  status_code    INTEGER NOT NULL DEFAULT 200,
  estimated_cost REAL NOT NULL DEFAULT 0,
  streamed       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_records(ts);
CREATE INDEX IF NOT EXISTS idx_usage_container ON usage_records(container_id);

CREATE TABLE IF NOT EXISTS activity (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           TEXT NOT NULL,
  level        TEXT NOT NULL DEFAULT 'info',
  kind         TEXT NOT NULL,
  message      TEXT NOT NULL,
  container_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_activity_ts ON activity(ts);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`);

/**
 * Lightweight migration: add missing columns to older databases (SQLite has no IF NOT EXISTS for columns, so check table_info first).
 * Only adds columns, never changes data, and failures do not block startup.
 */
function ensureColumn(table: string, column: string, ddlType: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (cols.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddlType}`);
}

// Built-in provider identifier: used to supply the model list to the UI; shown empty for historical data
ensureColumn('providers', 'preset_key', 'TEXT');
// Endpoints column (JSON): one provider may have multiple endpoints sharing the same key
ensureColumn('providers', 'endpoints', 'TEXT');
// Key scope: general (pay-as-you-go) / plan (subscription or member-only key)
ensureColumn('providers', 'key_scope', "TEXT NOT NULL DEFAULT 'general'");
// Pricing currency: USD / CNY (CNY is converted to USD for accounting using the rate in settings)
ensureColumn('model_aliases', 'currency', "TEXT NOT NULL DEFAULT 'USD'");
// Provider default model: pinned by default when a container connects to this provider
ensureColumn('providers', 'default_model', 'TEXT');
// Container-level model overrides (JSON map keyed by CLI)
ensureColumn('containers', 'model_overrides', 'TEXT');

/** Prune metering records and activity older than 30 days to prevent unbounded growth of the local database */
export function pruneOldData(days = 90): void {
  const cutoff = new Date(Date.now() - days * 864e5).toISOString();
  db.prepare('DELETE FROM usage_records WHERE ts < ?').run(cutoff);
  db.prepare('DELETE FROM activity WHERE ts < ?').run(cutoff);
}

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * One-time migration: in v1, estimated_cost was denominated in USD (CNY-priced models were first divided by the exchange rate);
 * from v2 onward everything is accounted in CNY. A marker in the meta table ensures this runs only once.
 * Historical records did not store the rate per row, so a uniform conversion uses the current rate from settings (approximate; error limited to periods when the rate changed).
 */
(function migrateCostCurrencyToCny(): void {
  const KEY = 'cost_currency';
  if (db.prepare('SELECT value FROM meta WHERE key = ?').get(KEY)) return;
  const raw = Number(loadSettings().usdCnyRate);
  const rate = Number.isFinite(raw) && raw >= 1 && raw <= 20 ? raw : 7.1;
  db.prepare('UPDATE usage_records SET estimated_cost = estimated_cost * ? WHERE estimated_cost <> 0').run(rate);
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
    KEY,
    `CNY@${rate}@${new Date().toISOString()}`,
  );
})();
