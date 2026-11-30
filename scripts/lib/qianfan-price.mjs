/**
 * Price parser for the Qianfan "Model Service Billing" page (zero dependencies, pure functions).
 *
 * Official page: https://cloud.baidu.com/doc/qianfan/s/wmh4sv6ya
 * The page is server-rendered and prices are static HTML tables, so no browser is needed.
 *
 * Table characteristics:
 *  - Model name / version name / service content span multiple rows via rowspan and must be inherited downward;
 *  - The "Online Inference" column holds "promo price: X regular price: Y" or a single number;
 *  - Sub-items distinguish input / output / cache hits, and may include peak/off-peak periods and context tiers;
 *  - Units include CNY/thousand tokens, CNY/million tokens, CNY/page, etc., all normalized to CNY per million tokens.
 *
 * This module only handles "parsing + price selection by convention": no file writes, no database access, easy to unit test.
 */

/** Normalize a model id: lowercase, remove spaces, to align with preset ids */
export function normalizeModelId(s) {
  return String(s ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

/** Clean text inside an HTML cell into plain text (strip tags and &nbsp;, collapse whitespace) */
function cellText(html) {
  return String(html ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pick the price from a numeric price cell by convention.
 * Convention: promotional price first (promo · peak tier).
 *  - "promo price: 0.001 regular price: 0.002" → take 0.001
 *  - "0.008" → take 0.008
 * Returns number | null (null for non-numeric values or placeholders)
 */
export function pickPrice(text, { preferPromo = true } = {}) {
  const s = String(text ?? '');
  const promo = s.match(/活动价\s*[:：]\s*([0-9.]+)/);
  const regular = s.match(/原价\s*[:：]\s*([0-9.]+)/);
  let raw;
  if (preferPromo && promo) raw = promo[1];
  else if (regular) raw = regular[1];
  else {
    // Plain number: exclude placeholders such as -, --, CNY/page, etc.
    const plain = s.match(/(?:^|\s)([0-9]+(?:\.[0-9]+)?)(?=\s|$)/);
    raw = plain?.[1];
  }
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Unit conversion: convert CNY/thousand tokens etc. to CNY per million tokens.
 *  - CNY/thousand tokens → ×1000
 *  - CNY/million tokens → ×1
 *  - Others (CNY/page, CNY/request, CNY/image) → not applicable, return null
 */
export function toPerMillion(value, unit) {
  if (value == null) return null;
  const u = String(unit ?? '');
  if (/千\s*tokens/i.test(u)) return value * 1000;
  if (/百万\s*tokens/i.test(u) || /m\s*tokens/i.test(u)) return value;
  return null;
}

function isInput(sub) {
  return /^输入/.test(sub) && !/缓存/.test(sub);
}
function isOutput(sub) {
  return /^输出/.test(sub) && !/缓存/.test(sub);
}
function isOffPeak(sub) {
  return /空闲|闲时/.test(sub);
}

/** Extract all <td> cells from a <tr> as { html, attrs, rowspan } */
function cellsOf(tr) {
  return [...tr.matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/gi)].map((m) => {
    const attrs = m[1] ?? '';
    const rs = attrs.match(/rowspan\s*=\s*["']?(\d+)/i);
    return { text: cellText(m[2]), rowspan: rs ? Number(rs[1]) : 1 };
  });
}

/**
 * Parse the pay-as-you-go tables in the "Text Generation / Deep Thinking" sections.
 * The first 3 columns (model name, version name, service content) use rowspan counts for downward inheritance;
 * remaining columns appear on every row. This keeps rows aligned even when their td counts differ.
 *
 * Returns Map<modelId, { id, label, input, output, source }>, with prices in CNY per million tokens.
 * Convention: promotional price first + peak tier; rows with a single period are used directly; for tiers, take the first.
 */
export function extractQianfanPrices(pageHtml) {
  const result = new Map();

  const h3s = [...pageHtml.matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>/gi)];
  for (const h3 of h3s) {
    const title = cellText(h3[1]);
    if (!/文本生成|深度思考/.test(title)) continue;
    const after = pageHtml.slice(h3.index);
    const h4 = after.match(/<h4[^>]*>([\s\S]*?)<\/h4>/i);
    if (!h4 || !/按量后付费/.test(cellText(h4[1]))) continue;
    const tableStart = after.indexOf('<table', h4.index);
    if (tableStart < 0) continue;
    const tableEnd = after.indexOf('</table>', tableStart);
    if (tableEnd < 0) continue;
    const tableHtml = after.slice(tableStart, tableEnd + '</table>'.length);

    // Table header: find the fixed indexes of the "Online Inference" and "Unit" columns (by td position relative to the first three columns)
    const headMatch = tableHtml.match(/<thead>([\s\S]*?)<\/thead>/i);
    const headers = headMatch
      ? [...headMatch[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cellText(m[1]))
      : ['模型名称', '版本名称', '服务内容', '子项', '在线推理', '批量推理', '单位'];
    const fixedCols = 3; // model name / version name / service content
    const onlinePos = headers.findIndex((h) => h === '在线推理') - fixedCols; // offset after the sub-item column: should be 1
    const unitHead = headers.findIndex((h) => h.includes('单位'));
    // Per-row td cells (after the 3 inherited columns): [sub-item, online inference, batch inference..., unit]
    const onlineRel = onlinePos >= 0 ? onlinePos : 1;

    // rowspan inheritance state: first three columns + unit column (the unit column often shares the first column's rowspan and is merged at the end)
    const carry = [
      { text: '', remain: 0 },
      { text: '', remain: 0 },
      { text: '', remain: 0 },
    ];
    let carryUnit = { text: '', remain: 0 };

    const trs = tableHtml.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
    for (const tr of trs) {
      // Some rows omit <tr> (e.g. DeepSeek off-peak input rows); group by <td> as a fallback:
      // here we simply follow cellsOf's result; missing rows are absorbed by the previous carry into the next row,
      // occasional HTML flaws on the official site do not affect the "take the first available price" result.
      const cells = cellsOf(tr);
      if (!cells.length) continue;

      // Fill the first three columns from carry; the rest are this row's own td cells
      const first = [];
      let ci = 0;
      for (let c = 0; c < fixedCols; c++) {
        if (carry[c].remain > 0) {
          first.push(carry[c].text);
          carry[c].remain -= 1;
        } else {
          first.push(cells[ci]?.text ?? '');
          const rs = cells[ci]?.rowspan ?? 1;
          if (rs > 1) carry[c] = { text: cells[ci].text, remain: rs - 1 };
          ci++;
        }
      }
      const [model, version] = first;
      let rest = cells.slice(ci); // [sub-item, online inference, batch inference..., unit]
      if (rest.length < 2) continue;

      // Unit column: if this row has no standalone unit cell (hidden by rowspan), use the inherited value
      let unit;
      const lastCell = rest[rest.length - 1];
      if (/元\s*\//.test(lastCell.text)) {
        unit = lastCell.text;
        const rs = lastCell.rowspan;
        carryUnit = rs > 1 ? { text: unit, remain: rs - 1 } : { text: '', remain: 0 };
        rest = rest.slice(0, -1);
      } else if (carryUnit.remain > 0) {
        unit = carryUnit.text;
        carryUnit.remain -= 1;
        rest = rest.slice(0, -1); // the trailing '-' is a batch-inference placeholder, not a unit
      } else {
        unit = '';
      }

      const subitem = rest[0].text;
      const priceText = rest[onlineRel]?.text ?? '';
      const id = normalizeModelId(version || model);
      if (!id || id === '-') continue;
      const price = toPerMillion(pickPrice(priceText), unit);
      if (price == null) continue;

      // Convention: only fill existing models; take the first available price (lowest tier / peak tier); tiers are not overwritten by later rows
      let entry = result.get(id);
      if (!entry) {
        entry = { id, label: version || model, input: null, output: null, source: title };
        result.set(id, entry);
      }
      // Off-peak only acts as a fallback when no value exists; peak overrides a recorded off-peak value; nothing else is overwritten
      const peak = /高峰/.test(subitem);
      const off = isOffPeak(subitem);
      if (isInput(subitem)) {
        if (entry.input == null || (peak && !entry.peak)) entry.input = price;
        if (peak) entry.peak = true;
      } else if (isOutput(subitem)) {
        if (entry.output == null || (peak && !entry.peak)) entry.output = price;
      }
      if (off && entry.input == null) entry.input = price;
    }
  }
  return result;
}
