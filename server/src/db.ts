/**
 * SQLite 持久化层（node:sqlite，零外部依赖）。
 * 表结构：
 *   containers     纳管容器的运行期状态（CLI 状态、虚拟 Key、最后探测时间）
 *   providers      模型提供商（真实 Key 加密存储）
 *   model_aliases  模型别名 → 真实模型 + 定价
 *   usage_records  网关计量流水
 *   activity       操作与事件日志（UI 活动流）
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
 * 轻量迁移：老版本库补列（SQLite 没有 IF NOT EXISTS 语法，先查 table_info）。
 * 只加列不改数据，失败也不阻塞启动。
 */
function ensureColumn(table: string, column: string, ddlType: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (cols.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddlType}`);
}

// 内置提供商标识：用于给界面提供模型清单，历史数据显示为空
ensureColumn('providers', 'preset_key', 'TEXT');
// 端点表（JSON）：一个厂商可有多条端点，共用同一把 Key
ensureColumn('providers', 'endpoints', 'TEXT');
// Key 作用域：general（按量付费）/ plan（套餐或会员专属 Key）
ensureColumn('providers', 'key_scope', "TEXT NOT NULL DEFAULT 'general'");
// 计价货币：USD / CNY（人民币按设置里的汇率折算成美元记账）
ensureColumn('model_aliases', 'currency', "TEXT NOT NULL DEFAULT 'USD'");
// 提供商默认模型：容器接入该厂商时默认钉这个模型
ensureColumn('providers', 'default_model', 'TEXT');
// 容器级模型覆盖（按 CLI 区分的 JSON map）
ensureColumn('containers', 'model_overrides', 'TEXT');

/** 清理 30 天前的流水与活动记录，避免单机库无限膨胀 */
export function pruneOldData(days = 90): void {
  const cutoff = new Date(Date.now() - days * 864e5).toISOString();
  db.prepare('DELETE FROM usage_records WHERE ts < ?').run(cutoff);
  db.prepare('DELETE FROM activity WHERE ts < ?').run(cutoff);
}

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * 一次性迁移：v1 的 estimated_cost 是美元口径（人民币模型先除以汇率），
 * v2 起统一人民币记账。用 meta 表打标记，保证只跑一次。
 * 历史流水未逐条记录当时汇率，按当前设置汇率统一换算（近似，误差仅在汇率变动期间）。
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
