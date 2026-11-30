#!/usr/bin/env node
/**
 * Qianfan model price sync: fetch official site → parse → update presets + database alias prices.
 *
 * Usage:
 *   node scripts/sync-qianfan-prices.mjs              # preview diff (default, no write)
 *   node scripts/sync-qianfan-prices.mjs --apply      # actually write presets.ts + database
 *   node scripts/sync-qianfan-prices.mjs --offline F  # test parsing with a local HTML file, no network
 *
 * Pricing: promotional price first + peak tier (as confirmed with user); unit unified as CNY per million tokens.
 * Scope: only update models already present in the three Qianfan presets; do not add new model entries.
 *
 * Two landing spots, both required:
 *   1) server/src/config/presets.ts —— official list price (applies to new seeds/new users)
 *   2) model_aliases of %APPDATA%/ai-node-manager/anm.db —— aliases already seeded for existing users
 *      (defaultPricing returns immediately on alias hit; a price of 0 masks the preset price, so must update in sync)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractQianfanPrices, normalizeModelId } from './lib/qianfan-price.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRESETS_FILE = path.join(ROOT, 'server/src/config/presets.ts');
const PRICE_URL = 'https://cloud.baidu.com/doc/qianfan/s/wmh4sv6ya';

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const offlineIdx = argv.indexOf('--offline');

/**
 * Mapping of preset id → official-site version name (after normalization).
 * The site uses version names with date suffixes (e.g. DeepSeek-V4-Pro-0813); presets use short names.
 * Only existing models are filled in; those absent from the site (ernie-4.5-turbo-128k / deepseek-v3.2 /
 * qwen3-235b / qianfan-code-latest) are left blank, no price guessed.
 */
const MODEL_MAP = {
  'ernie-5.5-flash-preview': 'ernie-5.5-flash-preview',
  'ernie-light-dt-1.0': 'ernie-light-dt-1.0',
  'ernie-5.1': 'ernie-5.1',
  'deepseek-v4-pro': 'deepseek-v4-pro-0813',
  'deepseek-v4-flash': 'deepseek-v4-flash-0731',
  'kimi-k2.6': 'kimi-k2.6（即将下线）',
  'glm-5.1': 'glm-5.1',
  'glm-5.2': 'glm-5.2',
};

async function fetchHtml() {
  if (offlineIdx >= 0) {
    const f = argv[offlineIdx + 1];
    if (!f) throw new Error('--offline 后需跟本地 HTML 文件路径');
    return fs.readFileSync(path.resolve(f), 'utf-8');
  }
  const res = await fetch(PRICE_URL, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36',
      'accept-language': 'zh-CN,zh;q=0.9',
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`抓取官网失败：HTTP ${res.status}`);
  return await res.text();
}

/** Parse the existing models (with current prices) of the three Qianfan presets from presets.ts for diff comparison */
function currentPresets(src) {
  // Rough parse using the same structure as presets.ts: locate the key and models array of each preset block
  const out = new Map();
  const presetPattern = /const\s+(QIANFAN\w*)\s*:\s*ProviderPreset\s*=\s*\{([\s\S]*?)\n\};/g;
  for (const m of src.matchAll(presetPattern)) {
    const body = m[2];
    const key = body.match(/key:\s*'([^']+)'/)?.[1];
    if (!key || !/^qianfan/.test(key)) continue;
    const models = new Map();
    // Support both single-line { id: 'x', ..., input: 2, output: 8 } and multi-line objects
    const objPattern = /\{([^{}]*?)\}/g;
    for (const o of body.matchAll(objPattern)) {
      const t = o[1];
      const id = t.match(/id:\s*'([^']+)'/)?.[1];
      if (!id) continue;
      const input = t.match(/input:\s*([0-9.]+)/)?.[1];
      const output = t.match(/output:\s*([0-9.]+)/)?.[1];
      models.set(id, { input: input ? Number(input) : null, output: output ? Number(output) : null });
    }
    out.set(key, models);
  }
  return out;
}

/** Build the diff list to be updated */
function buildDiff(parsed, presets) {
  const diff = [];
  for (const [presetId, officialId] of Object.entries(MODEL_MAP)) {
    const hit = parsed.get(normalizeModelId(officialId));
    if (!hit || hit.input == null || hit.output == null) {
      diff.push({ presetId, officialId, status: 'skip', reason: '官网未解析到完整价格' });
      continue;
    }
    // Any preset containing this model counts as one update
    for (const [presetKey, models] of presets) {
      if (!models.has(presetId)) continue;
      const cur = models.get(presetId);
      const changed = cur.input !== hit.input || cur.output !== hit.output;
      diff.push({
        presetKey,
        presetId,
        officialId,
        curInput: cur.input,
        curOutput: cur.output,
        newInput: hit.input,
        newOutput: hit.output,
        status: changed ? 'update' : 'same',
      });
    }
  }
  return diff;
}

/** Update presets.ts: only change the input/output values in existing model objects */
function patchPresets(src, diff) {
  const updates = diff.filter((d) => d.status === 'update');
  if (!updates.length) return { src, count: 0 };

  // Process by preset block to avoid affecting other blocks
  let out = src;
  const presetPattern = /const\s+(QIANFAN\w*)\s*:\s*ProviderPreset\s*=\s*\{[\s\S]*?\n\};/g;
  const blocks = [...out.matchAll(presetPattern)];
  // Replace from back to front to avoid offset invalidation
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    const key = block[0].match(/key:\s*'([^']+)'/)?.[1];
    if (!key) continue;
    const mine = updates.filter((u) => u.presetKey === key);
    if (!mine.length) continue;
    let body = block[0];
    for (const u of mine) {
      // Locate the object literal for this model (the {...} containing id: '...')
      const idEsc = u.presetId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const objRe = new RegExp(`\\{[^{}]*id:\\s*'${idEsc}'[^{}]*\\}`, 'g');
      const objs = [...body.matchAll(objRe)];
      if (!objs.length) continue;
      let obj = objs[0][0];
      const hasInput = /input:\s*[0-9.]+/.test(obj);
      const hasOutput = /output:\s*[0-9.]+/.test(obj);
      const priceField = `input: ${u.newInput}, output: ${u.newOutput}, `;
      if (hasInput || hasOutput) {
        obj = obj.replace(/input:\s*[0-9.]+,?\s*/, `input: ${u.newInput}, `);
        obj = obj.replace(/output:\s*[0-9.]+,?\s*/, `output: ${u.newOutput}, `);
      } else {
        // No price field: insert right after id
        obj = obj.replace(/(id:\s*'[^']+',\s*)/, `$1${priceField}`);
      }
      body = body.replace(objs[0][0], obj);
    }
    out = out.slice(0, block.index) + body + out.slice(block.index + block[0].length);
  }
  return { src: out, count: updates.length };
}

/** Get the database path (consistent with server/src/core/config.ts) */
function dbPath() {
  const appData = process.env.APPDATA;
  if (!appData) throw new Error('非 Windows 环境：请自行指定数据库路径');
  return path.join(appData, 'ai-node-manager', 'anm.db');
}

/** Update alias prices for all Qianfan providers in the database */
function patchDatabase(diff) {
  return import('node:sqlite').then(({ DatabaseSync: DB }) => {
    const updates = diff.filter((d) => d.status === 'update');
    if (!updates.length) return { count: 0, byProvider: [] };
    const file = dbPath();
    if (!fs.existsSync(file)) return { count: 0, byProvider: [], skipped: '数据库不存在' };
    const db = new DB(file);
    const byProvider = [];
    try {
      // Get all Qianfan providers (preset_key like qianfan%)
      const providers = db
        .prepare("SELECT id, preset_key FROM providers WHERE preset_key LIKE 'qianfan%'")
        .all();
      const byPreset = new Map();
      for (const u of updates) {
        if (!byPreset.has(u.presetKey)) byPreset.set(u.presetKey, []);
        byPreset.get(u.presetKey).push(u);
      }
      const stmt = db.prepare(
        'UPDATE model_aliases SET input_price = ?, output_price = ? WHERE provider_id = ? AND real_model = ?',
      );
      for (const p of providers) {
        const list = byPreset.get(p.preset_key) ?? [];
        let n = 0;
        for (const u of list) {
          const r = stmt.run(u.newInput, u.newOutput, p.id, u.presetId);
          n += r.changes;
        }
        if (n) byProvider.push({ providerId: p.id, presetKey: p.preset_key, rows: n });
      }
      return { count: byProvider.reduce((s, x) => s + x.rows, 0), byProvider };
    } finally {
      db.close();
    }
  });
}

async function main() {
  const html = await fetchHtml();
  const parsed = extractQianfanPrices(html);
  const src = fs.readFileSync(PRESETS_FILE, 'utf-8');
  const presets = currentPresets(src);
  const diff = buildDiff(parsed, presets);

  console.log(`千帆价格同步 · ${new Date().toLocaleString('zh-CN')}`);
  console.log(`官网解析到 ${parsed.size} 个模型，预设内匹配到 ${diff.filter((d) => d.status !== 'skip').length} 条\n`);
  console.log('预设'.padEnd(16), '模型'.padEnd(28), '原价 入/出'.padEnd(16), '新价 入/出', '状态');
  for (const d of diff) {
    if (d.status === 'skip') {
      console.log(String(d.presetId ?? '?').padEnd(16), String(d.officialId).padEnd(28), '—'.padEnd(16), '—', `跳过：${d.reason}`);
    } else {
      const cur = `${d.curInput ?? '—'}/${d.curOutput ?? '—'}`;
      const next = `${d.newInput}/${d.newOutput}`;
      console.log(
        d.presetKey.padEnd(16),
        d.presetId.padEnd(28),
        cur.padEnd(16),
        next.padEnd(12),
        d.status === 'update' ? '更新' : '一致',
      );
    }
  }

  if (!APPLY) {
    console.log('\n【预览模式】未写入任何文件。加 --apply 实际生效。');
    return;
  }

  const patched = patchPresets(src, diff);
  if (patched.count) {
    fs.writeFileSync(PRESETS_FILE, patched.src, 'utf-8');
  }
  const dbResult = await patchDatabase(diff);
  console.log(`\n【已生效】presets.ts 更新 ${patched.count} 处；数据库别名更新 ${dbResult.count} 行`);
  if (dbResult.byProvider?.length) {
    for (const p of dbResult.byProvider) console.log(`  - ${p.presetKey} (${p.providerId}): ${p.rows} 行`);
  }
  if (dbResult.skipped) console.log(`  - 数据库：${dbResult.skipped}`);
}

main().catch((e) => {
  console.error('同步失败：', e.message);
  process.exitCode = 1;
});
