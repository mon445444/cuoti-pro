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

/** 统一入口：根据文件类型选解析方式 */
export async function parseIdiomFile(file, onProgress) {
  const name = String(file.name || '').toLowerCase();
  if (name.endsWith('.pdf') || file.type === 'application/pdf') {
    const { text, pageCount } = await extractPdfText(file, onProgress);
    const entries = parseIdiomsFromText(text);
    return { entries, pageCount, rawText: text, kind: 'pdf' };
  }
  const { text, pageCount } = await extractTextFile(file);
  const isTable = name.endsWith('.csv') || name.endsWith('.tsv') || (text.includes('\t') || /,|，/.test(text.split('\n')[0] || ''));
  return {
    entries: isTable ? parseIdiomsFromTable(text) : parseIdiomsFromText(text),
    pageCount,
    rawText: text,
    kind: isTable ? 'table' : 'text'
  };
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
    let score = -1;
    if (word === query) score = 0;
    else if (word.startsWith(query)) score = 1;
    else if (pinyin && pinyin.startsWith(q)) score = 2;
    else if (word.includes(query)) score = 3;
    else if (pinyin.includes(q)) score = 4;
    else if (meaning.toLowerCase().includes(q)) score = 5;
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
