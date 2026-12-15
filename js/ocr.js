/**
 * 图片识别模块：两条通道
 *  - ai    ：走「设置」里配置的 OpenAI 兼容接口，用多模态模型直接输出结构化字段
 *  - local ：浏览器内 Tesseract.js 识别，图片不出本机
 * 两条通道都返回统一结构：{ stem, answer, analysis, knowledgePoints, engine }
 */
import { apiEndpoint } from './analysis.js';

const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';

export const OCR_ENGINES = [
  {
    key: 'ai',
    label: 'AI 多模态',
    hint: '调用设置里的视觉模型，能直接拆出题干、选项、答案和解析，准确率最高；图片会发送到该接口。'
  },
  {
    key: 'local',
    label: '本地 OCR',
    hint: '浏览器内 Tesseract 识别，图片不上传；首次使用需联网下载中文语言包（约 15MB），印刷体可用，手写基本识别不出。'
  }
];

export function aiConfigured(api) {
  return Boolean(api && String(api.baseUrl || '').trim() && String(api.model || '').trim());
}

export function readAsDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(blob);
  });
}

function pickJson(text) {
  if (!text) return null;
  const raw = String(text).replace(/```json/gi, '```').replace(/```/g, '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch (error) {
    return null;
  }
}

function clean(value) {
  return String(value == null ? '' : value).replace(/\r/g, '').trim();
}

function buildVisionPrompt(subject, moduleName) {
  const where = [subject, moduleName].filter(Boolean).join(' / ');
  return [
    `你是事业单位 D 类公考（职测 + 综应）的错题整理助手。${where ? `本题大致属于：${where}。` : ''}`,
    '请识别图片里的这一道题，只输出一个 JSON 对象，不要 Markdown，不要额外解释。字段要求：',
    '1. stem：完整题干。保留材料、设问和选项（选项按 A. B. C. D. 分行书写）；只去掉题号、页码、机构水印等无关内容。',
    '2. answer：正确答案。选择题给「字母 + 选项内容」；主观题给参考答案的要点（分条）。',
    '3. analysis：图片里的解析/解答原文要点；图片没有解析就返回空字符串，禁止自己编答案解释。',
    '4. knowledgePoints：本题考点，1-3 个，用考试常用术语（如「比重」「削弱加强」「班级管理」）。',
    '识别不出的个别字用「□」占位，整段看不清就留空，禁止猜测补写。',
    '输出格式：{"stem":"","answer":"","analysis":"","knowledgePoints":[]}'
  ].join('\n');
}

/** 联网识别：OpenAI 兼容多模态调用 */
export async function recognizeWithAI(blob, api, context = {}) {
  const endpoint = apiEndpoint(api.baseUrl);
  if (!endpoint) throw new Error('尚未配置接口地址');
  if (!api.model) throw new Error('尚未配置模型名称');
  if (!navigator.onLine) throw new Error('当前离线，无法调用接口');

  const dataUrl = await readAsDataURL(blob);
  const prompt = buildVisionPrompt(context.subject, context.module);
  const headers = { 'Content-Type': 'application/json' };
  if (api.apiKey) headers.Authorization = `Bearer ${api.apiKey}`;

  const call = async (messages) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90000);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({ model: api.model, temperature: 0.1, max_tokens: 1600, messages })
      });
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        const error = new Error(`接口返回 ${response.status}${body ? `：${body.slice(0, 120)}` : ''}`);
        error.status = response.status;
        throw error;
      }
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      return typeof content === 'string' ? content : Array.isArray(content) ? content.map((p) => p?.text || '').join('') : '';
    } finally {
      clearTimeout(timer);
    }
  };

  let text = '';
  try {
    text = await call([
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUrl } }
        ]
      }
    ]);
  } catch (error) {
    if (String(error.name) === 'AbortError') throw new Error('接口超时（90 秒）');
    // 少数兼容服务（如 Ollama）只认 images 字段，换个写法再试一次
    const base64 = dataUrl.split(',')[1] || '';
    text = await call([{ role: 'user', content: prompt, images: [base64] }]);
  }

  const parsed = pickJson(text);
  if (!parsed) throw new Error('AI 未返回可解析的结果，可能这个模型不支持看图');
  const result = {
    stem: clean(parsed.stem),
    answer: clean(parsed.answer),
    analysis: clean(parsed.analysis),
    knowledgePoints: Array.isArray(parsed.knowledgePoints)
      ? parsed.knowledgePoints.map((x) => clean(x)).filter(Boolean).slice(0, 4)
      : [],
    engine: 'ai',
    model: api.model
  };
  if (!result.stem && !result.answer) throw new Error('AI 没认出题目内容，换张更清晰的图试试');
  return result;
}

/* ---------------------------- 本地 Tesseract ---------------------------- */

let tesseractLoader = null;

function loadTesseract() {
  if (typeof window !== 'undefined' && window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tesseractLoader) {
    tesseractLoader = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        tesseractLoader = null;
        reject(new Error('OCR 引擎加载超时，请检查网络后重试，或改用 AI 识别'));
      }, 45000);
      script.src = TESSERACT_CDN;
      script.async = true;
      script.onload = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (window.Tesseract) resolve(window.Tesseract);
        else reject(new Error('OCR 引擎加载失败'));
      };
      script.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        tesseractLoader = null;
        reject(new Error('OCR 引擎下载失败，请联网后重试，或改用 AI 识别'));
      };
      document.head.appendChild(script);
    });
  }
  return tesseractLoader;
}

/** 清理 Tesseract 输出的中文文本：去掉汉字间多余空格、压缩空行 */
function tidyText(text) {
  return String(text || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .map((line) => line.replace(/([\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '$1'))
    .join('\n');
}

const ANSWER_HEAD = /^[\s【\[]*(参考)?答案[\s】\]]*[:：]?/;
const ANALYSIS_HEAD = /^[\s【\[]*(答案)?(解析|解答|分析|点拨|考点)[\s】\]]*[:：]?/;

/** 本地识别结果没有结构化字段，用行首标记粗拆题干 / 答案 / 解析 */
function splitLocalText(text) {
  const lines = tidyText(text).split('\n').filter(Boolean);
  if (!lines.length) return { stem: '', answer: '', analysis: '' };
  let cut = lines.findIndex((line) => ANSWER_HEAD.test(line) || ANALYSIS_HEAD.test(line));
  if (cut <= 0) return { stem: lines.join('\n'), answer: '', analysis: '' };

  const stem = lines.slice(0, cut).join('\n');
  const rest = lines.slice(cut);
  let analysisAt = rest.findIndex((line, index) => index > 0 && ANALYSIS_HEAD.test(line));
  if (analysisAt === -1) analysisAt = rest.findIndex((line) => ANALYSIS_HEAD.test(line));
  const answerLines = analysisAt > 0 ? rest.slice(0, analysisAt) : rest;
  const analysisLines = analysisAt > 0 ? rest.slice(analysisAt) : [];
  return {
    stem,
    answer: answerLines.join('\n').replace(ANSWER_HEAD, '').trim(),
    analysis: analysisLines.join('\n').replace(ANALYSIS_HEAD, '').trim()
  };
}

export async function recognizeWithLocal(blob, context = {}) {
  const Tesseract = await loadTesseract();
  const result = await Tesseract.recognize(blob, 'chi_sim+eng', {
    logger: (m) => {
      if (typeof context.onProgress === 'function' && m && m.status) {
        context.onProgress(m.status === 'recognizing text' ? Math.round((m.progress || 0) * 100) : null);
      }
    }
  });
  const text = tidyText(result?.data?.text || '');
  if (!text.trim()) throw new Error('没识别出文字，换个角度或提高清晰度再试');
  const parts = splitLocalText(text);
  return { ...parts, knowledgePoints: [], engine: 'local', raw: text };
}

export async function recognizeImage(blob, options = {}) {
  const engine = options.engine === 'local' ? 'local' : 'ai';
  if (engine === 'ai') return recognizeWithAI(blob, options.api || {}, options);
  return recognizeWithLocal(blob, options);
}

/** 把识别结果拼成「正确答案 / 参考要点」文本框里的内容 */
export function composeAnswerText(result) {
  const answer = clean(result?.answer);
  const analysis = clean(result?.analysis);
  if (!answer && !analysis) return clean(result?.raw);
  const blocks = [];
  if (answer) blocks.push(`【答案】${answer}`);
  if (analysis) blocks.push(`【解析】${analysis}`);
  return blocks.join('\n\n');
}

/** 题干：AI 直接给 stem；本地 OCR 的 raw 已在 stem 里 */
export function composeStemText(result) {
  return clean(result?.stem) || clean(result?.raw);
}
