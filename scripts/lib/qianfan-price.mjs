/**
 * 千帆「模型服务计费」页价格解析器（零依赖，纯函数）。
 *
 * 官网页面：https://cloud.baidu.com/doc/qianfan/s/wmh4sv6ya
 * 该页服务端渲染，价格是静态 HTML 表格，不需要浏览器。
 *
 * 表格特点：
 *  - 模型名/版本名/服务内容用 rowspan 跨多行，需要向下继承；
 *  - 「在线推理」列里有「活动价：X 原价：Y」或单个数字；
 *  - 子项区分 输入 / 输出 / 命中缓存，还可能带高峰/空闲时段、上下文分档；
 *  - 单位有「元/千tokens」「元/百万tokens」「元/页」等，统一换算成 元/百万 Token。
 *
 * 本模块只负责「解析 + 按口径选价」，不写文件、不碰数据库，方便单测。
 */

/** 归一化模型 id：小写、去空格，用于和预设 id 对齐 */
export function normalizeModelId(s) {
  return String(s ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

/** 把 HTML 单元格里的文本清洗成纯文本（去标签、去 &nbsp;、压缩空白） */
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
 * 从一个价格数字单元格里按口径取价。
 * 口径：活动价优先（活动价·高峰档）。
 *  - 「活动价：0.001 原价：0.002」→ 取 0.001
 *  - 「0.008」→ 取 0.008
 * 返回 number | null（非数字/占位符返回 null）
 */
export function pickPrice(text, { preferPromo = true } = {}) {
  const s = String(text ?? '');
  const promo = s.match(/活动价\s*[:：]\s*([0-9.]+)/);
  const regular = s.match(/原价\s*[:：]\s*([0-9.]+)/);
  let raw;
  if (preferPromo && promo) raw = promo[1];
  else if (regular) raw = regular[1];
  else {
    // 纯数字：排除占位符 -、--、元/页 等
    const plain = s.match(/(?:^|\s)([0-9]+(?:\.[0-9]+)?)(?=\s|$)/);
    raw = plain?.[1];
  }
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * 单位换算：把「元/千tokens」等换算成 元/百万 Token。
 *  - 元/千tokens  → ×1000
 *  - 元/百万tokens → ×1
 *  - 其它（元/页、元/次、元/张）→ 不适用，返回 null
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

/** 从 <tr> 里抽出所有 <td> 的 { html, attrs, rowspan } */
function cellsOf(tr) {
  return [...tr.matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/gi)].map((m) => {
    const attrs = m[1] ?? '';
    const rs = attrs.match(/rowspan\s*=\s*["']?(\d+)/i);
    return { text: cellText(m[2]), rowspan: rs ? Number(rs[1]) : 1 };
  });
}

/**
 * 解析「文本生成 / 深度思考」章节的按量后付费表格。
 * 前 3 列（模型名、版本名、服务内容）用 rowspan 计数向下继承；
 * 后续列每行都有。这样即使某行 td 数不同也能正确对齐。
 *
 * 返回 Map<modelId, { id, label, input, output, source }>，价格单位 元/百万 Token。
 * 口径：活动价优先 + 高峰档；只有一个时段的行直接采用；分档取第一个。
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

    // 表头：找到「在线推理」「单位」列的固定索引（按 td 相对前三列的位置）
    const headMatch = tableHtml.match(/<thead>([\s\S]*?)<\/thead>/i);
    const headers = headMatch
      ? [...headMatch[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cellText(m[1]))
      : ['模型名称', '版本名称', '服务内容', '子项', '在线推理', '批量推理', '单位'];
    const fixedCols = 3; // 模型名/版本名/服务内容
    const onlinePos = headers.findIndex((h) => h === '在线推理') - fixedCols; // 相对子项后的偏移：应为 1
    const unitHead = headers.findIndex((h) => h.includes('单位'));
    // 每行 td（去掉前3个继承列后）：[子项, 在线推理, 批量推理..., 单位]
    const onlineRel = onlinePos >= 0 ? onlinePos : 1;

    // rowspan 继承状态：前三列 + 单位列（单位列常与第一列同 rowspan，合并进末尾）
    const carry = [
      { text: '', remain: 0 },
      { text: '', remain: 0 },
      { text: '', remain: 0 },
    ];
    let carryUnit = { text: '', remain: 0 };

    const trs = tableHtml.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
    for (const tr of trs) {
      // 有些行漏写了 <tr>（如 DeepSeek 空闲时段的输入行），按 <td> 分组补救：
      // 这里直接以 cellsOf 的结果为准，缺失的行会被前面的 carry 吸收到下一行，
      // 官网偶发的 HTML 瑕疵不影响「取第一个可用价格」的结果。
      const cells = cellsOf(tr);
      if (!cells.length) continue;

      // 用 carry 填充前三列，剩下的是本行 td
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
      let rest = cells.slice(ci); // [子项, 在线推理, 批量推理..., 单位]
      if (rest.length < 2) continue;

      // 单位列：若本行没有独立的单位单元格（被 rowspan 隐藏），用继承值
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
        rest = rest.slice(0, -1); // 末尾的 '-' 是批量推理占位，不是单位
      } else {
        unit = '';
      }

      const subitem = rest[0].text;
      const priceText = rest[onlineRel]?.text ?? '';
      const id = normalizeModelId(version || model);
      if (!id || id === '-') continue;
      const price = toPerMillion(pickPrice(priceText), unit);
      if (price == null) continue;

      // 口径：只补现有模型，价格取第一个可用的（最低档/高峰档），分档不被后续覆盖
      let entry = result.get(id);
      if (!entry) {
        entry = { id, label: version || model, input: null, output: null, source: title };
        result.set(id, entry);
      }
      // 空闲档只在还没有值时兜底；高峰档优先于已记录的空闲档；其余不覆盖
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
