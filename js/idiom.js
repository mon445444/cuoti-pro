/**
 * 成语模块：PDF / 文本解析、条目整理、检索。
 * 纯前端：PDF 用 pdf.js（CDN 动态加载）抽文字，再按规则切成语条目；
 * 配置了 AI 接口时，可把整段文字交给模型做二次规整。
 */
import { apiEndpoint } from './analysis.js';

const PDFJS_VERSION = '4.6.82';
const PDFJS_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}`;

let pdfjsLoader = null;

export function loadPdfjs() {
  if (pdfjsLoader) return pdfjsLoader;
  pdfjsLoader = (async () => {
    const lib = await import(/* @vite-ignore */ `${PDFJS_BASE}/build/pdf.min.mjs`);
    lib.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}/build/pdf.worker.min.mjs`;
    return lib;
  })().catch((error) => {
    pdfjsLoader = null;
    throw new Error(`PDF 解析引擎加载失败（需要联网）：${error.message || error}`);
  });
  return pdfjsLoader;
}

/** 从 PDF 里逐页抽文字，保留换行 */
export async function extractPdfLayout(file, onProgress) {
  const pdfjs = await loadPdfjs();
  const buffer = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data: buffer }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i += 1) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const items = [];
    for (const item of content.items) {
      const str = String(item.str || '');
      if (!str.trim()) continue;
      const t = item.transform || [1, 0, 0, 1, 0, 0];
      items.push({
        str,
        x: t[4],
        y: t[5],
        w: Number(item.width) || 0
      });
    }
    pages.push({ page: i, items });
    if (typeof onProgress === 'function') onProgress(i, doc.numPages);
  }
  return pages;
}

export async function extractPdfText(file, onProgress) {
  const pdfjs = await loadPdfjs();
  const buffer = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data: buffer }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i += 1) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let line = '';
    const lines = [];
    for (const item of content.items) {
      const str = item.str || '';
      if (str.includes('\n')) {
        const parts = str.split('\n');
        line += parts[0];
        for (let k = 1; k < parts.length; k += 1) {
          lines.push(line);
          line = parts[k];
        }
      } else {
        line += str;
      }
      if (item.hasEOL) {
        lines.push(line);
        line = '';
      }
    }
    if (line.trim()) lines.push(line);
    pages.push({ page: i, text: lines.join('\n') });
    if (typeof onProgress === 'function') onProgress(i, doc.numPages);
  }
  return { pages, pageCount: doc.numPages, text: pages.map((p) => p.text).join('\n') };
}

export async function extractTextFile(file) {
  const text = await file.text();
  return { pages: [{ page: 1, text }], pageCount: 1, text };
}

/* ----------------------------- 条目整理 ----------------------------- */

const STOP_WORDS = new Set([
  '成语', '目录', '附录', '索引', '前言', '序言', '正文', '释义', '解释', '例句',
  '近义', '反义', '拼音', '用法', '辨析', '出处', '示例', '考点', '易错', '分类'
]);

const CJK4 = /^[\u4e00-\u9fa5]{4}$/;

function cleanLine(line) {
  return String(line || '')
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s·•\-—–]+/, '')
    .trim();
}

/** 去掉行首编号：1. / 12、/ （3）/ 三、 */
function stripNumbering(line) {
  return line
    .replace(/^[（(]\s*\d+\s*[）)]\s*/, '')
    .replace(/^\d+\s*[.、)．]\s*/, '')
    .replace(/^[一二三四五六七八九十百]+\s*[、.]\s*/, '')
    .trim();
}

const ENTRY_RE = /^([\u4e00-\u9fa5]{4})\s*(?:[（(]([^）)]{1,40})[）)])?\s*[：:\-—–]?\s*([\s\S]*)$/;

function looksLikeEntry(line) {
  const m = ENTRY_RE.exec(line);
  if (!m) return null;
  const [, word, bracket, rest] = m;
  if (STOP_WORDS.has(word)) return null;
  if (!CJK4.test(word)) return null;
  const tail = line.slice(word.length);
  // 四字后面必须是括号、冒号这类分隔符，或者整行只有这四个字（释义在下一行）
  const hasMark = /^[\s]*[（(【\[：:—–]/.test(tail);
  const bareWord = tail.trim().length === 0;
  if (!hasMark && !bareWord) return null;
  // 括号里不是拼音、后面又没跟冒号，多半是「事业单位 D 类」这类标题
  if (hasMark && bracket && !isPinyinLike(bracket)) {
    const after = tail.replace(/^[\s]*[（(][^）)]*[）)]\s*/, '');
    if (after.length > 0 && !/^[：:\-—–]/.test(after)) return null;
  }
  return { word, bracket: bracket || '', rest: (rest || '').trim() };
}

function splitMeaning(meaning) {
  let text = meaning;
  let example = '';
  const exampleMatch = /(?:例\s*句|示\s*例|用\s*法|例)\s*[:：]\s*([\s\S]+)$/.exec(text);
  if (exampleMatch) {
    example = exampleMatch[1].trim();
    text = text.slice(0, exampleMatch.index).trim();
  }
  return { meaning: text.replace(/^[：:\-—–]\s*/, '').trim(), example };
}

function isPinyinLike(value) {
  return value && /^[a-zA-Zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü\s'’,，·]+$/.test(value);
}

/**
 * 兜底：整段文字没有换行时，按「编号 + 成语 + （拼音）+ 冒号」就地切分。
 * 适合从 PDF 抽出的一整页连成一行的情形。
 */
function parseByInlinePattern(rawText) {
  const flat = String(rawText || '').replace(/\n+/g, ' ').replace(/\s+/g, ' ');
  const re = /(?:\d+\s*[.、]\s*)?([\u4e00-\u9fa5]{4})\s*(?:[（(]([^）)]{2,40})[）)])?\s*[：:]\s*/g;
  const marks = [];
  let match;
  while ((match = re.exec(flat)) !== null) {
    if (STOP_WORDS.has(match[1])) continue;
    marks.push({ word: match[1], bracket: match[2] || '', start: match.index, bodyStart: re.lastIndex });
    if (re.lastIndex <= match.index) re.lastIndex = match.index + 1;
  }
  const out = [];
  for (let i = 0; i < marks.length; i += 1) {
    const cur = marks[i];
    const end = i + 1 < marks.length ? marks[i + 1].start : flat.length;
    let body = flat.slice(cur.bodyStart, end).trim().replace(/\d+\s*[.、]\s*$/, '').trim();
    if (!body) continue;
    const { meaning, example } = splitMeaning(body);
    out.push({
      word: cur.word,
      pinyin: isPinyinLike(cur.bracket) ? cur.bracket.trim() : '',
      meaning: meaning.slice(0, 600),
      example: (example || '').slice(0, 300)
    });
  }
  return out;
}

/**
 * 把一段连续文本切成成语条目。
 * 支持：「成语 释义」「成语（pinyin）释义」「1. 成语：释义」等排版，
 * 也兼容整页被抽成一行、完全没有换行的情况。
 */
export function parseIdiomsFromText(rawText) {
  const text = String(rawText || '').replace(/\r/g, '');
  const lines = text.split('\n');
  const entries = [];
  let current = null;

  const push = () => {
    if (!current) return;
    const { meaning, example } = splitMeaning(current.meaning.join(' ').trim());
    const word = current.word;
    if (!CJK4.test(word)) {
      current = null;
      return;
    }
    entries.push({
      word,
      pinyin: isPinyinLike(current.bracket) ? current.bracket.trim() : '',
      meaning: meaning.slice(0, 600),
      example: (example || current.example || '').slice(0, 300)
    });
    current = null;
  };

  for (const rawLine of lines) {
    const line = cleanLine(stripNumbering(cleanLine(rawLine)));
    if (!line) continue;
    if (/^第\s*\d+\s*[页章]/.test(line)) continue;
    if (/^\d+$/.test(line)) continue;

    const hit = looksLikeEntry(line);
    if (hit) {
      push();
      current = { word: hit.word, bracket: hit.bracket, meaning: [hit.rest], example: '' };
      continue;
    }
    if (current) {
      // 续行：并入当前条目的释义，遇到明显的标题行就丢弃
      if (line.length > 60 && !/[\u4e00-\u9fa5]/.test(line)) continue;
      current.meaning.push(line);
    }
  }
  push();

  let result = entries;
  if (result.length < 2) {
    const inline = parseByInlinePattern(text);
    if (inline.length > result.length) result = inline;
  }

  // 去重（同一库里重复出现只留第一条，释义取更长的）
  const map = new Map();
  for (const item of result) {
    const key = item.word;
    const prev = map.get(key);
    if (!prev) map.set(key, item);
    else if ((item.meaning || '').length > (prev.meaning || '').length) map.set(key, item);
  }
  return [...map.values()];
}

/** 从 CSV / TSV 文本解析：成语,拼音,释义 */
export function parseIdiomsFromTable(rawText) {
  const rows = [];
  for (const raw of String(rawText || '').replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const cells = (line.includes('\t') ? line.split('\t') : line.split(/[,，]/)).map((c) => c.trim().replace(/^"|"$/g, ''));
    if (!cells.length) continue;
    const word = stripNumbering(cleanLine(cells[0]));
    if (!CJK4.test(word)) continue;
    const pinyin = /^[a-zA-Zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü\s]+$/.test(cells[1] || '') ? cells[1] : '';
    const meaning = (pinyin ? cells[2] : cells[1]) || '';
    rows.push({ word, pinyin, meaning: meaning.slice(0, 600), example: '' });
  }
  return rows;
}

/* ---------------------------- 表格识别 ---------------------------- */

const WORD_HEADER_RE = /^(词语|成语|词条|成语名|词目)$/;
const MEANING_HEADER_RE = /^(释义|解释|含义|意思|注释)$/;

function normHeader(text) {
  return String(text || '').replace(/[\s*＊]/g, '').trim();
}

/** 把同一 y 的文本块并成一行 */
function buildRows(items, tolerance = 5) {
  const rows = [];
  for (const item of items) {
    const text = String(item.str || '');
    if (!text.trim()) continue;
    let row = rows.find((r) => Math.abs(r.y - item.y) <= tolerance);
    if (!row) {
      row = { y: item.y, items: [] };
      rows.push(row);
    }
    row.items.push({ x: item.x, w: item.w || text.length * 8, text });
  }
  rows.sort((a, b) => b.y - a.y);
  for (const row of rows) row.items.sort((a, b) => a.x - b.x);
  return rows;
}

/** 行内相邻文本块合成单元格（间距小于 gap 视为同一格） */
function cellsOfRow(row, gap = 10) {
  const cells = [];
  for (const item of row.items) {
    const last = cells[cells.length - 1];
    if (last && item.x - last.xEnd < gap) {
      last.text += item.text;
      last.xEnd = Math.max(last.xEnd, item.x + item.w);
    } else {
      cells.push({ x: item.x, xEnd: item.x + item.w, text: item.text });
    }
  }
  for (const cell of cells) cell.text = cell.text.replace(/\s+/g, ' ').trim();
  return cells.filter((cell) => cell.text);
}

/** 找到表头行：同时出现「词语」和「释义」之类 */
function findHeaderRow(rows) {
  for (let i = 0; i < rows.length; i += 1) {
    const cells = cellsOfRow(rows[i]);
    const words = cells.map((c) => normHeader(c.text));
    if (words.some((w) => WORD_HEADER_RE.test(w)) && words.some((w) => MEANING_HEADER_RE.test(w))) {
      return { index: i, cells, headers: words };
    }
  }
  return null;
}

/** 按表头的左边界切列 */
function columnOf(x, boundaries) {
  let col = 0;
  for (let i = 0; i < boundaries.length; i += 1) {
    if (x >= boundaries[i] - 3) col = i + 1;
  }
  return col;
}

/**
 * 按坐标把表格页还原成 [{word, fields}]。
 * 思路：表头定列 → 词语列做行锚点 → 其它列按最近锚点归属，
 * 并兼容纵向合并单元格（组别/内容/强调）与单元格内换行。
 */
export function parseTableFromPageItems(pages) {
  let headers = null;
  let centers = [];
  let wordIdx = -1;
  let meaningIdx = -1;
  const entries = [];

  const colOf = (item) => {
    let best = 0;
    let bestDistance = Infinity;
    const center = item.x + (item.w || 0) / 2;
    for (let i = 0; i < centers.length; i += 1) {
      const distance = Math.abs(center - centers[i]);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    return best;
  };

  for (const page of pages) {
    let items = (page.items || []).slice();
    if (!items.length) continue;

    if (!headers) {
      const rows = buildRows(items);
      const header = findHeaderRow(rows);
      if (!header) return null;
      headers = header.headers;
      centers = header.cells.map((cell) => cell.x + (cell.w || 0) / 2);
      wordIdx = headers.findIndex((h) => WORD_HEADER_RE.test(h));
      meaningIdx = headers.findIndex((h) => MEANING_HEADER_RE.test(h));
      if (wordIdx < 0) return null;
      const headerY = rows[header.index].y;
      items = items.filter((item) => Math.abs(item.y - headerY) > 6);
    }
    if (!items.length) continue;

    // 1) 词语列做行锚点
    const anchors = [];
    for (const item of items) {
      if (colOf(item) !== wordIdx) continue;
      const text = String(item.str || '').trim();
      if (!/^[\u4e00-\u9fa5]/.test(text)) continue;
      let row = anchors.find((a) => Math.abs(a.y - item.y) <= 3);
      if (!row) {
        row = { y: item.y, parts: [] };
        anchors.push(row);
      }
      row.parts.push(item);
    }
    if (!anchors.length) continue;
    anchors.sort((a, b) => b.y - a.y);

    const ys = anchors.map((a) => a.y);
    const gaps = [];
    for (let i = 1; i < ys.length; i += 1) if (ys[i - 1] - ys[i] > 4) gaps.push(ys[i - 1] - ys[i]);
    gaps.sort((a, b) => a - b);
    const pitch = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 24;

    // 2) 按列收集文本块，并合并同一单元格内的换行/分片
    const byCol = headers.map(() => []);
    for (const item of items) {
      const text = String(item.str || '').trim();
      if (!text) continue;
      byCol[colOf(item)].push({ y: item.y, x: item.x, w: item.w || 0, text });
    }
    for (let c = 0; c < byCol.length; c += 1) {
      const arr = byCol[c].sort((a, b) => b.y - a.y || a.x - b.x);
      const tol = c < wordIdx ? pitch * 1.5 : pitch * 0.6;
      const merged = [];
      for (const cell of arr) {
        const last = merged[merged.length - 1];
        if (last && Math.abs(last.y - cell.y) <= tol) {
          last.text += cell.text;
          last.y = (last.y + cell.y) / 2;
        } else {
          merged.push({ ...cell });
        }
      }
      byCol[c] = merged;
    }

    // 3) 词前列取最近值（纵向合并的组别/内容靠此向下沿用）
    const nearestPre = (c, y) => {
      let best = null;
      let bestDistance = Infinity;
      for (const cell of byCol[c]) {
        const distance = Math.abs(cell.y - y);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = cell;
        }
      }
      return best ? best.text : '';
    };

    for (const anchor of anchors) {
      const word = anchor.parts
        .sort((a, b) => a.x - b.x)
        .map((part) => String(part.str || '').trim())
        .join('');
      if (!/^[\u4e00-\u9fa5]{2,10}(?:[\/／][\u4e00-\u9fa5]{2,10})?$/.test(word)) continue;

      const fields = {};
      for (let c = 0; c < headers.length; c += 1) {
        if (c === wordIdx) {
          fields[headers[c]] = word;
          continue;
        }
        if (c < wordIdx) {
          const value = nearestPre(c, anchor.y);
          if (value) fields[headers[c]] = value;
          continue;
        }
        const near = byCol[c].filter((cell) => Math.abs(cell.y - anchor.y) <= pitch * 0.55);
        if (near.length) fields[headers[c]] = near.map((cell) => cell.text).join('');
      }
      if (Object.keys(fields).length > 1) entries.push({ word, fields });
    }
  }

  if (!entries.length) return null;
  const map = new Map();
  for (const entry of entries) {
    if (!map.has(entry.word)) map.set(entry.word, entry);
  }
  return { headers, entries: [...map.values()] };
}

/** CSV / XLSX 二维数组：首行是表头 */
export function parseTableFromRows(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return null;
  const headerRow = rows[0].map((cell) => normHeader(cell));
  const wordIndex = headerRow.findIndex((h) => WORD_HEADER_RE.test(h));
  const meaningIndex = headerRow.findIndex((h) => MEANING_HEADER_RE.test(h));
  if (wordIndex < 0) return null;
  const headers = headerRow.map((h, i) => h || `列${i + 1}`);
  const carry = {};
  const entries = [];
  for (let r = 1; r < rows.length; r += 1) {
    const row = rows[r] || [];
    if (!row.some((cell) => String(cell || '').trim())) continue;
    const fields = {};
    headers.forEach((h, i) => {
      let value = String(row[i] == null ? '' : row[i]).replace(/\s+/g, ' ').trim();
      if (i < wordIndex) {
        if (!value && carry[h]) value = carry[h];
        else if (value) carry[h] = value;
      }
      if (value) fields[h] = value;
    });
    const word = (fields[headers[wordIndex]] || '').trim();
    if (/^[\u4e00-\u9fa5]{2,8}(?:[\/／][\u4e00-\u9fa5]{2,8})?$/.test(word)) {
      entries.push({ word, fields });
    } else if (!word && entries.length && meaningIndex >= 0) {
      const last = entries[entries.length - 1];
      const extra = fields[headers[meaningIndex]];
      if (extra) last.fields[headers[meaningIndex]] = (last.fields[headers[meaningIndex]] || '') + extra;
    }
  }
  return entries.length ? { headers, entries } : null;
}

const XLSX_CDN = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';

function loadXLSX() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('表格解析引擎加载超时，请联网后重试'));
      }
    }, 45000);
    script.src = XLSX_CDN;
    script.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (window.XLSX) resolve(window.XLSX);
      else reject(new Error('表格解析引擎加载失败'));
    };
    script.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('表格解析引擎下载失败，请联网后重试'));
    };
    document.head.appendChild(script);
  });
}

function parseCsvRows(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n').filter((line) => line.trim());
  return lines.map((line) => {
    const sep = line.includes('\t') ? '\t' : ',';
    return line.split(sep).map((cell) => cell.trim().replace(/^"|"$/g, ''));
  });
}

/** 统一入口：表格优先，其次按行切分 */
export async function parseIdiomFile(file, onProgress) {
  const name = String(file.name || '').toLowerCase();

  if (name.endsWith('.pdf') || file.type === 'application/pdf') {
    const pages = await extractPdfLayout(file, onProgress);
    const table = parseTableFromPageItems(pages);
    const text = pages
      .map((p) => buildRows(p.items).map((r) => r.items.map((i) => i.text).join('')).join('\n'))
      .join('\n');
    if (table) {
      return { table, entries: table.entries, headers: table.headers, pageCount: pages.length, rawText: text, kind: 'table' };
    }
    return { entries: parseIdiomsFromText(text), pageCount: pages.length, rawText: text, kind: 'pdf' };
  }

  if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
    const XLSX = await loadXLSX();
    const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const merged = [];
    for (const sheetName of workbook.SheetNames) {
      const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, blankrows: false });
      const parsed = parseTableFromRows(rows);
      if (parsed) merged.push(parsed);
    }
    if (!merged.length) throw new Error('表格里没找到「词语」表头，请确认第一行是表头');
    const headers = merged[0].headers;
    const entries = merged.flatMap((item) => item.entries);
    return { entries, headers, pageCount: workbook.SheetNames.length, rawText: '', kind: 'table' };
  }

  const { text, pageCount } = await extractTextFile(file);
  if (name.endsWith('.csv') || name.endsWith('.tsv')) {
    const table = parseTableFromRows(parseCsvRows(text));
    if (table) return { table, entries: table.entries, headers: table.headers, pageCount, rawText: text, kind: 'table' };
  }
  return { entries: parseIdiomsFromText(text), pageCount, rawText: text, kind: 'text' };
}

/* ------------------------- AI 二次规整（可选） ------------------------- */

function pickJsonArray(text) {
  const raw = String(text || '').replace(/```json/gi, '```').replace(/```/g, '');
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start === -1 || end <= start) return null;
  try {
    const arr = JSON.parse(raw.slice(start, end + 1));
    return Array.isArray(arr) ? arr : null;
  } catch (error) {
    return null;
  }
}

/**
 * 把一段原文交给多模态/文本模型，整理成标准条目。
 * 文本较长时由调用方分段传入。
 */
export async function refineTextWithAI(text, api, options = {}) {
  const endpoint = apiEndpoint(api?.baseUrl);
  if (!endpoint) throw new Error('尚未配置接口地址');
  if (!api?.model) throw new Error('尚未配置模型名称');

  const headers = { 'Content-Type': 'application/json' };
  if (api.apiKey) headers.Authorization = `Bearer ${api.apiKey}`;

  const prompt = [
    '下面是一份成语资料的文字，可能有排版错乱、断行、页眉页脚。',
    '请整理成成语条目数组，只输出 JSON 数组，不要 Markdown，不要解释。格式：',
    '[{"word":"四字成语","pinyin":"拼音（没有就空字符串）","meaning":"释义","example":"例句（没有就空字符串）"}]',
    '要求：word 必须是四字成语；释义保留原文要点，不要自己编；重复的只保留一条；无关内容（目录、页码、广告）丢弃。',
    '',
    String(text || '').slice(0, options.maxChars || 7000)
  ].join('\n');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: api.model,
        temperature: 0.1,
        max_tokens: 1024,
        messages: [{ role: 'user', content: prompt }]
      })
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`接口返回 ${response.status}${body ? `：${body.slice(0, 100)}` : ''}`);
    }
    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    const arr = pickJsonArray(typeof content === 'string' ? content : '');
    if (!arr) throw new Error('AI 没有返回可解析的条目');
    return arr
      .map((item) => ({
        word: cleanLine(item?.word || '').replace(/[^\u4e00-\u9fa5]/g, '').slice(0, 8),
        pinyin: cleanLine(item?.pinyin || ''),
        meaning: cleanLine(item?.meaning || '').slice(0, 600),
        example: cleanLine(item?.example || '').slice(0, 300)
      }))
      .filter((item) => CJK4.test(item.word));
  } catch (error) {
    if (String(error.name) === 'AbortError') throw new Error('AI 整理超时（120 秒）');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------ 检索 ------------------------------ */

/** 成语检索：完全匹配 > 前缀 > 包含（成语/拼音/释义） */
export function searchIdioms(list, query, limit = 60) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const scored = [];
  for (const item of list) {
    const word = String(item.word || '');
    const pinyin = String(item.pinyin || '').toLowerCase();
    const meaning = String(item.meaning || '');
    const fieldText = item.fields ? Object.values(item.fields).join(' ') : '';
    let score = -1;
    if (word === query) score = 0;
    else if (word.startsWith(query)) score = 1;
    else if (pinyin && pinyin.startsWith(q)) score = 2;
    else if (word.includes(query)) score = 3;
    else if (pinyin.includes(q)) score = 4;
    else if (meaning.toLowerCase().includes(q)) score = 5;
    else if (fieldText.toLowerCase().includes(q)) score = 6;
    if (score >= 0) scored.push({ item, score });
  }
  scored.sort((a, b) => a.score - b.score || String(a.item.word).localeCompare(String(b.item.word), 'zh'));
  return scored.slice(0, limit).map((s) => s.item);
}

export function filterIdiomList(list, query) {
  const q = String(query || '').trim();
  if (!q) return list;
  const result = searchIdioms(list, q, 100000);
  return result;
}

export function normalizeIdiomWord(value) {
  return String(value || '').replace(/[\s，。！？、；：“”"'（）()《》]/g, '').trim();
}
