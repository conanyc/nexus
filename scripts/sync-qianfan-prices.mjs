#!/usr/bin/env node
/**
 * 千帆模型价格同步：抓官网 → 解析 → 更新预设 + 数据库别名价格。
 *
 * 用法：
 *   node scripts/sync-qianfan-prices.mjs              # 预览差异（默认，不写）
 *   node scripts/sync-qianfan-prices.mjs --apply      # 实际写入 presets.ts + 数据库
 *   node scripts/sync-qianfan-prices.mjs --offline F  # 用本地 HTML 文件测试解析，不联网
 *
 * 口径：活动价优先 + 高峰档（与用户确认一致）；单位统一为 元/百万 Token。
 * 范围：只更新三个千帆预设里【已有】的模型，不新增模型条目。
 *
 * 落地两处，缺一不可：
 *   1) server/src/config/presets.ts —— 官方刊例价（新播种/新用户生效）
 *   2) %APPDATA%/ai-node-manager/anm.db 的 model_aliases —— 老用户已播种的别名
 *      （defaultPricing 命中别名即返回，价格 0 会遮蔽预设价，所以必须同步更新）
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
 * 预设 id → 官网版本名的映射（归一化后）。
 * 官网用带日期后缀的版本名（如 DeepSeek-V4-Pro-0813），预设用短名。
 * 这里只补现有模型；官网没有的（ernie-4.5-turbo-128k / deepseek-v3.2 /
 * qwen3-235b / qianfan-code-latest）留空，不猜价。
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

/** 从 presets.ts 里解析出三个千帆预设的现有模型（含当前价格），供差异对比 */
function currentPresets(src) {
  // 用与 presets.ts 相同的结构粗解析：定位每个 preset 块的 key 与 models 数组
  const out = new Map();
  const presetPattern = /const\s+(QIANFAN\w*)\s*:\s*ProviderPreset\s*=\s*\{([\s\S]*?)\n\};/g;
  for (const m of src.matchAll(presetPattern)) {
    const body = m[2];
    const key = body.match(/key:\s*'([^']+)'/)?.[1];
    if (!key || !/^qianfan/.test(key)) continue;
    const models = new Map();
    // 支持单行 { id: 'x', ..., input: 2, output: 8 } 与多行对象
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

/** 生成待更新的差异列表 */
function buildDiff(parsed, presets) {
  const diff = [];
  for (const [presetId, officialId] of Object.entries(MODEL_MAP)) {
    const hit = parsed.get(normalizeModelId(officialId));
    if (!hit || hit.input == null || hit.output == null) {
      diff.push({ presetId, officialId, status: 'skip', reason: '官网未解析到完整价格' });
      continue;
    }
    // 三个预设里凡是包含该模型的，都算一条更新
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

/** 更新 presets.ts：只改已存在模型对象里的 input/output 数值 */
function patchPresets(src, diff) {
  const updates = diff.filter((d) => d.status === 'update');
  if (!updates.length) return { src, count: 0 };

  // 按 preset 块分段处理，避免跨块误伤
  let out = src;
  const presetPattern = /const\s+(QIANFAN\w*)\s*:\s*ProviderPreset\s*=\s*\{[\s\S]*?\n\};/g;
  const blocks = [...out.matchAll(presetPattern)];
  // 从后往前替换，避免偏移失效
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    const key = block[0].match(/key:\s*'([^']+)'/)?.[1];
    if (!key) continue;
    const mine = updates.filter((u) => u.presetKey === key);
    if (!mine.length) continue;
    let body = block[0];
    for (const u of mine) {
      // 定位该模型的对象字面量（id: '...' 所在的 {...}）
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
        // 无价格字段：插到 id 后
        obj = obj.replace(/(id:\s*'[^']+',\s*)/, `$1${priceField}`);
      }
      body = body.replace(objs[0][0], obj);
    }
    out = out.slice(0, block.index) + body + out.slice(block.index + block[0].length);
  }
  return { src: out, count: updates.length };
}

/** 获取数据库路径（与 server/src/core/config.ts 一致） */
function dbPath() {
  const appData = process.env.APPDATA;
  if (!appData) throw new Error('非 Windows 环境：请自行指定数据库路径');
  return path.join(appData, 'ai-node-manager', 'anm.db');
}

/** 更新数据库里所有千帆提供商的别名价格 */
function patchDatabase(diff) {
  return import('node:sqlite').then(({ DatabaseSync: DB }) => {
    const updates = diff.filter((d) => d.status === 'update');
    if (!updates.length) return { count: 0, byProvider: [] };
    const file = dbPath();
    if (!fs.existsSync(file)) return { count: 0, byProvider: [], skipped: '数据库不存在' };
    const db = new DB(file);
    const byProvider = [];
    try {
      // 取所有千帆提供商（preset_key like qianfan%）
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
