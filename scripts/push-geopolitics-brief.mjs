#!/usr/bin/env node

import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Build the「章鱼 AI 地缘政治情报」vertical long-form page and deliver it to
 * PushPlus WeChat.
 *
 * Sibling of scripts/push-finance-brief.mjs: same「电子杂志 × 电子墨水」design
 * family (light-gray paper, black body copy, neon-on-black highlights), with
 * the fluorescent accent switched from green to amber so a geopolitics issue
 * is distinguishable from a finance issue at a glance in the WeChat feed.
 *
 * Intel model: free Google News RSS (zh-CN) queries per topic theater, a
 * lookback window (default 6h), cross-theater dedupe, and an honest signal
 * board derived only from what was actually fetched — no invented scores.
 *
 * Local preview (does not send):
 *   npm run geopolitics:push -- --dry-run
 *
 * Delivery:
 *   PUSHPLUS_TOKEN=... npm run geopolitics:push
 */

const DEFAULT_TOPIC_LIMIT = 6;
const MAX_TOPIC_LIMIT = 15;
const FOCUS_LIMIT = 5;
const WIDEN_THRESHOLD = 10;
const DEFAULT_LOOKBACK = '6h';
// 从窄到宽依次尝试；结果过少时自动放宽一档（不编造、不跳档）。
const LOOKBACK_ORDER = ['1h', '6h', '12h', '1d', '3d', '7d'];
const LOOKBACK_LABELS = {
  '1h': '近 1 小时',
  '6h': '近 6 小时',
  '12h': '近 12 小时',
  '1d': '近 24 小时',
  '3d': '近 3 天',
  '7d': '近 7 天',
};
const LOOKBACK_SHORT = {
  '1h': '1H', '6h': '6H', '12h': '12H', '1d': '24H', '3d': '72H', '7d': '7D',
};
const PUSHPLUS_ENDPOINT = 'https://www.pushplus.plus/send';
// This workflow targets the configured PushPlus member channel (100,000 characters).
const PUSHPLUS_CONTENT_LIMIT = 100_000;
const PUSHPLUS_CONTENT_BUDGET = 99_000;
const PREVIEW_FILE = 'geopolitics-push-preview.html';

/**
 * 板块（战区/议题）定义。query 是 Google News zh-CN 的 OR 关键词，
 * 板块之间允许命中重叠 —— collectIntel 会做跨板块去重。
 */
export const GEOPOLITICS_TOPICS = [
  {
    id: 'russia-ukraine',
    label: '俄乌战局',
    code: 'RUSSIA · UKRAINE',
    query: '俄乌 OR 俄罗斯 OR 乌克兰 OR 普京 OR 泽连斯基 OR 基辅 OR 莫斯科 OR 顿巴斯',
  },
  {
    id: 'middle-east',
    label: '中东风云',
    code: 'MIDDLE EAST',
    query: '中东 OR 伊朗 OR 以色列 OR 加沙 OR 黎巴嫩 OR 红海 OR 胡塞 OR 叙利亚 OR 内塔尼亚胡',
  },
  {
    id: 'taiwan-indopacific',
    label: '台海·印太',
    code: 'TAIWAN · INDO-PACIFIC',
    query: '台海 OR 台湾 OR 解放军 OR 南海 OR 菲律宾 OR 印太 OR 亚太安全 OR 钓鱼岛 OR 第一岛链',
  },
  {
    id: 'us-china',
    label: '中美博弈',
    code: 'US · CHINA',
    query: '中美 OR 关税 OR 出口管制 OR 制裁 OR 五角大楼 OR 中美外交 OR 大使',
  },
  {
    id: 'korea',
    label: '朝鲜半岛',
    code: 'KOREAN PENINSULA',
    query: '朝鲜 OR 金正恩 OR 平壤 OR 洲际导弹 OR 朝核 OR 板门店',
  },
  {
    id: 'europe-nato',
    label: '欧洲与北约',
    code: 'EUROPE · NATO',
    query: '北约 OR 欧盟 OR 欧洲安全 OR 马克龙 OR 波兰 OR 德国防务 OR 英国外交',
  },
  {
    id: 'global-flashpoints',
    label: '全球闪点',
    code: 'GLOBAL FLASHPOINTS',
    query: '联合国 OR 军演 OR 国防部 OR 导弹 OR 核武 OR 停火 OR 斡旋 OR 政变',
  },
];

const REPORT_STYLES = `
.fm,.fm *{box-sizing:border-box}
.fm{
  --bg:#e9e9e7;
  --paper:#f4f4f1;
  --ink:#0b0b0b;
  --ink-soft:#3f3f3d;
  --muted:#8b8b87;
  --line:rgba(11,11,11,.20);
  --neon:#ffb300;
  --neon-deep:#a36a00;
  width:100%;max-width:640px;margin:0 auto;background:var(--bg);color:var(--ink);
  font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei UI',sans-serif;
  font-size:14px;line-height:1.85;-webkit-font-smoothing:antialiased;
}
.fm-page{padding:28px 22px 0}
.fm-mastrow{display:flex;justify-content:space-between;align-items:flex-end;padding-bottom:10px;border-bottom:1px solid var(--ink)}
.fm-mast{font:600 11px/1.5 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.2em}
.fm-mastsq{display:inline-block;width:7px;height:7px;background:var(--neon);margin-right:8px}
.fm-mastsub{text-align:right;font:9px/1.7 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.16em;color:var(--muted)}
.fm-hero{margin-top:26px}
.fm-kicker{font:600 9.5px/1.5 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.24em;text-transform:uppercase;color:var(--neon-deep)}
.fm-title{margin:10px 0 0;font:600 26px/1.4 'Songti SC','Noto Serif SC',STSong,Georgia,serif;letter-spacing:.05em;color:var(--neon)}
.fm-deck{margin:12px 0 0;padding-left:12px;border-left:3px solid var(--ink);font-size:13px;line-height:1.8;color:var(--ink)}
.fm-duorule{display:flex;gap:6px;margin-top:22px}
.fm-duorule i{height:3px}
.fm-duorule i:first-child{flex:2.2;background:var(--ink)}
.fm-duorule i:last-child{flex:1;background:var(--neon)}
.fm-lead{margin-top:20px}
.fm-lead p{margin:0 0 14px;font-size:14px;line-height:1.95;color:var(--ink)}
.fm-hl{background:var(--ink);color:var(--neon);padding:0 5px;font-weight:600}
.fm-chip{display:inline-block;margin:0 4px 3px 0;padding:0 6px;background:var(--ink);color:var(--neon);font:500 11px/1.9 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.03em}
.fm-jiayou{color:var(--neon-deep);font-weight:600}
.fm-section{margin-top:30px;border-top:2px solid var(--ink);padding-top:14px}
.fm-sechead{display:flex;align-items:baseline;gap:10px}
.fm-secno{font:600 9.5px/1.5 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.18em;color:var(--neon-deep)}
.fm-h2{margin:0;font:600 18px/1.5 'Songti SC','Noto Serif SC',STSong,Georgia,serif;letter-spacing:.06em;color:var(--neon)}
.fm-stamp{margin-left:auto;text-align:right;font:9px/1.6 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.08em;color:var(--muted)}
.fm-stats{margin:9px 0 2px;font:500 10px/1.7 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.06em;color:var(--ink-soft)}
.fm-stats b{color:var(--neon-deep);font-weight:600}
.fm-board-intro{margin:10px 0 0;font-size:13px;line-height:1.8;color:var(--ink-soft)}
.fm-board-assets{display:flex;gap:6px;margin-top:12px}
.fm-board-asset{flex:1;padding:9px 4px;border:1px solid var(--ink);text-align:center;background:var(--paper)}
.fm-board-asset strong{display:block;font:600 17px/1.2 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;color:var(--ink)}
.fm-board-asset span{display:block;margin-top:4px;font:9px/1.4 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.06em;color:var(--muted)}
.fm-board-signals{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.fm-board-signal{min-width:70px;padding:7px 8px;background:var(--ink);font:9px/1.4 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.06em}
.fm-board-signal b{display:block;font:600 16px/1.3 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;color:var(--neon)}
.fm-board-signal em{font-style:normal;color:rgba(255,179,0,.72)}
.fm-news{margin-top:30px;background:var(--paper);border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:14px 16px 10px}
.fm-empty{padding:16px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line);font-size:13px;line-height:1.8;color:var(--ink-soft)}
.fm-story{padding:13px 0;border-top:1px solid var(--line)}
.fm-storyrow{display:flex;gap:12px;align-items:flex-start}
.fm-storyno{flex:0 0 28px;font:italic 600 15px/1.7 'Songti SC','Noto Serif SC',STSong,Georgia,serif;color:var(--neon-deep)}
.fm-storybody{flex:1;min-width:0}
.fm-storytitle{font-size:13.5px;line-height:1.75;color:var(--ink)}
.fm-storytitle a{color:var(--ink);text-decoration:none}
.fm-meta{display:block;margin-top:5px;font:9px/1.6 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.fm-footer{margin:34px -22px 0;background:var(--ink);color:var(--neon);padding:24px 22px 26px}
.fm-signoff{font-size:13px;font-weight:600;letter-spacing:.02em}
.fm-accentline{width:44px;height:2px;margin:14px 0;background:var(--neon)}
.fm-disc{font-size:12px;color:rgba(255,179,0,.85)}
.fm-colophon{margin-top:16px;font:8.5px/1.8 ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;letter-spacing:.14em;color:rgba(255,179,0,.55)}
@media(max-width:420px){
  .fm-title{font-size:24px}
  .fm-page{padding-left:18px;padding-right:18px}
  .fm-footer{margin-left:-18px;margin-right:-18px;padding-left:18px;padding-right:18px}
  .fm-news{padding-left:13px;padding-right:13px}
}
`.replace(/\s+/g, ' ').replace(/\s*([{}:;,])\s*/g, '$1').trim();

function numberOption(value, fallback, max) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
}

export function resolveLookback(value) {
  return LOOKBACK_ORDER.includes(value) ? value : DEFAULT_LOOKBACK;
}

/** 结果过少时，沿 LOOKBACK_ORDER 放宽一档；已是最宽则返回 null（不再重试）。 */
export function nextLookback(current) {
  const index = LOOKBACK_ORDER.indexOf(resolveLookback(current));
  return index >= 0 && index < LOOKBACK_ORDER.length - 1 ? LOOKBACK_ORDER[index + 1] : null;
}

export function lookbackLabel(value) {
  return LOOKBACK_LABELS[resolveLookback(value)];
}

function decodeXml(value = '') {
  return value
    .replace(/^<!\[CDATA\[|\]\]>$/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .trim();
}

function xmlTag(item, tag) {
  return decodeXml(item.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'))?.[1] ?? '');
}

export function parseRssItems(xml, limit = DEFAULT_TOPIC_LIMIT) {
  return [...xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)]
    .map((match) => ({
      title: xmlTag(match[1], 'title'),
      link: xmlTag(match[1], 'link'),
      source: xmlTag(match[1], 'source'),
      publishedAt: xmlTag(match[1], 'pubDate'),
    }))
    .filter((item) => item.title && /^https?:\/\//i.test(item.link))
    .slice(0, limit);
}

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHttpUrl(value = '') {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

function clipText(value, maxCharacters) {
  const characters = Array.from(String(value ?? ''));
  return characters.length <= maxCharacters
    ? characters.join('')
    : `${characters.slice(0, maxCharacters - 1).join('')}…`;
}

function shanghaiParts(value) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(value);
  const record = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    year: record.year,
    month: record.month,
    day: record.day,
    hour: record.hour,
    minute: record.minute,
  };
}

function formatPublishedAt(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const parts = shanghaiParts(date);
  return `${parts.month}.${parts.day} ${parts.hour}:${parts.minute}`;
}

function publishedTime(value) {
  if (!value) return 0;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

/** 去重键：去空白与标点后的小写标题（Google News 同一报道在多个查询中会重复出现）。 */
function dedupeKey(title) {
  return String(title ?? '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

async function fetchNewsRss(query, lookback) {
  const q = encodeURIComponent(`(${query}) when:${lookback}`);
  const url = `https://news.google.com/rss/search?q=${q}&hl=zh-CN&gl=CN&ceid=CN:zh-Hans`;
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      Accept: 'application/rss+xml,application/xml,text/xml,*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`新闻源 HTTP ${response.status}`);
  return response.text();
}

export async function fetchTopicHeadlines(topic, { limit = DEFAULT_TOPIC_LIMIT, lookback = DEFAULT_LOOKBACK } = {}) {
  // 多抓几条作去重缓冲，去重后再截断到 limit。
  return parseRssItems(await fetchNewsRss(topic.query, lookback), limit + 4);
}

/**
 * 抓取全部板块并跨板块去重（先到的板块保留）。fetcher 可注入以便测试。
 * 返回 { sections, window }，sections 每项为 { topic, items, error }。
 */
export async function collectIntel(topics = GEOPOLITICS_TOPICS, { perTopicLimit = DEFAULT_TOPIC_LIMIT, lookback = DEFAULT_LOOKBACK, fetcher = fetchTopicHeadlines } = {}) {
  const settled = await Promise.allSettled(
    topics.map((topic) => fetcher(topic, { limit: perTopicLimit, lookback })),
  );
  const seenTitles = new Set();
  const seenLinks = new Set();
  const sections = settled.map((result, index) => {
    const topic = topics[index];
    if (result.status === 'rejected') {
      return { topic, items: [], error: result.reason instanceof Error ? result.reason.message : String(result.reason) };
    }
    const items = [];
    for (const item of result.value) {
      const key = dedupeKey(item.title);
      if ((key && seenTitles.has(key)) || seenLinks.has(item.link)) continue;
      if (key) seenTitles.add(key);
      seenLinks.add(item.link);
      items.push(item);
      if (items.length >= perTopicLimit) break;
    }
    return { topic, items, error: '' };
  });
  return { sections, window: resolveLookback(lookback) };
}

/** 全部板块合计是否少到值得放宽窗口重试。 */
export function needsWidening(sections) {
  const total = sections.reduce((sum, section) => sum + section.items.length, 0);
  return total < WIDEN_THRESHOLD;
}

function compactSection({ topic, items, error = '' }) {
  return {
    topic,
    error: clipText(error, 80),
    items: items.map((item) => ({
      ...item,
      title: clipText(item.title, 120),
      source: clipText(item.source, 60),
      link: String(item.link ?? '').length <= 900 ? item.link : '',
      publishedAt: item.publishedAt ?? '',
    })),
  };
}

function storyLedger(items, emptyText) {
  if (items.length === 0) {
    return `<div class="fm-empty">${escapeHtml(emptyText)}</div>`;
  }
  return items.map((item, index) => {
    const url = safeHttpUrl(item.link);
    const title = escapeHtml(item.title);
    const linkedTitle = url
      ? `<a href="${escapeHtml(url)}" rel="noopener noreferrer">${title}</a>`
      : title;
    const published = formatPublishedAt(item.publishedAt);
    const meta = [item.source, published].filter(Boolean).map(escapeHtml).join(' · ');
    return `<div class="fm-story"><div class="fm-storyrow"><span class="fm-storyno">${String(index + 1).padStart(2, '0')}</span><span class="fm-storybody"><span class="fm-storytitle">${linkedTitle}</span>${meta ? `<span class="fm-meta">${meta}</span>` : ''}</span></div></div>`;
  }).join('');
}

/** 信号墙：仅由真实抓取结果推导（各板块条数 + 全局统计），不打分、不编造。 */
function renderIntelBoard(sections, { window: windowValue, focus }) {
  const totalItems = sections.reduce((sum, section) => sum + section.items.length, 0);
  const activeSections = sections.filter((section) => section.items.length > 0).length;
  const sources = new Set(
    sections.flatMap((section) => section.items.map((item) => item.source).filter(Boolean)),
  ).size;
  const assets = [
    [totalItems, '情报条目'],
    [`${activeSections}/${sections.length}`, '有料板块'],
    [sources, '信源'],
    [LOOKBACK_SHORT[windowValue], '监测窗口'],
  ];
  const heat = [...sections]
    .sort((a, b) => b.items.length - a.items.length)
    .map((section) => `<span class="fm-board-signal"><b>${section.items.length}</b><em>${escapeHtml(section.topic.label)}</em></span>`)
    .join('');
  return `<section class="fm-section"><div class="fm-sechead"><span class="fm-secno">01</span><h2 class="fm-h2">情报总览</h2><span class="fm-stamp">${sections.length} THEATERS · ${LOOKBACK_SHORT[windowValue]} WINDOW</span></div><p class="fm-board-intro">扫描 ${sections.length} 个战区/议题板块，按${escapeHtml(lookbackLabel(windowValue))}窗口聚合公开信源；下方信号墙为各板块命中条数，热度即信息量。</p><div class="fm-board-assets">${assets.map(([value, label]) => `<div class="fm-board-asset"><strong>${escapeHtml(String(value))}</strong><span>${label}</span></div>`).join('')}</div><div class="fm-board-signals">${heat}</div><div class="fm-stats">焦点 ${focus.length} 条 · 共 <b>${totalItems}</b> 条情报 · <b>${activeSections}</b> 个板块有料 · <b>${sources}</b> 个信源 · 窗口 <b>${escapeHtml(lookbackLabel(windowValue))}</b></div></section>`;
}

function renderFocusSection(focus, windowValue) {
  const date = shanghaiParts(new Date());
  return `<section class="fm-section"><div class="fm-sechead"><span class="fm-secno">02</span><h2 class="fm-h2">焦点速递</h2><span class="fm-stamp">TOP ${focus.length} · ${date.month}.${date.day} ${date.hour}:${date.minute} CST</span></div><p class="fm-board-intro">跨板块按时间取最新，先看世界刚刚发生了什么。</p>${storyLedger(focus, `监测窗口内暂无焦点情报。`)}</section>`;
}

function renderTopicSection(section, sectionNumber) {
  const emptyText = section.error
    ? `该板块信源暂时不可用（${section.error}），已跳过。`
    : '监测窗口内该板块暂无匹配情报。';
  return `<section class="fm-section"><div class="fm-sechead"><span class="fm-secno">${String(sectionNumber).padStart(2, '0')}</span><h2 class="fm-h2">${escapeHtml(section.topic.label)}</h2><span class="fm-stamp">${escapeHtml(section.topic.code)} · ${section.items.length} ITEMS</span></div>${storyLedger(section.items, emptyText)}</section>`;
}

function renderGeopoliticsReport({ sections, focus, generatedAt, window: windowValue, widened }) {
  const date = shanghaiParts(generatedAt);
  const totalItems = sections.reduce((sum, section) => sum + section.items.length, 0);
  const windowNote = widened ? `${lookbackLabel(windowValue)}（结果过少，已自动放宽）` : lookbackLabel(windowValue);
  const topicSections = sections
    .map((section, index) => renderTopicSection(section, index + 3))
    .join('');
  return `<style>${REPORT_STYLES}</style><div class="fm" data-geopolitics-template="octopus-geopolitics-longform"><div class="fm-page"><div class="fm-mastrow"><span class="fm-mast"><span class="fm-mastsq"></span>章鱼 AI</span><span class="fm-mastsub">OCTOPUS AI<br>GEOPOLITICS DESK</span></div><header class="fm-hero"><div class="fm-kicker">OSINT · Multi-Model AI Curation</div><h1 class="fm-title">章鱼 AI 地缘政治情报</h1><p class="fm-deck">扫描境内外公开信源，按战区与议题编队呈现 —— 只呈信号，不造叙事。</p></header><div class="fm-duorule"><i></i><i></i></div><section class="fm-lead"><p>全网境内外为你追踪<span class="fm-hl">战场态势与外交博弈</span>，由<span class="fm-hl">多模型协同推理</span>完成线索编队。底层所使用的大语言模型（LLM）多模式背后结合使用了多种不同的先进模型，包括但不限于 <span class="fm-chip">Claude</span>、<span class="fm-chip">ChatGPT</span>、<span class="fm-chip">Gemini</span>、<span class="fm-chip">Grok</span>、<span class="fm-chip">Qwen</span> 以及 <span class="fm-chip">Kimi</span>。</p><p>根据不同的情报任务需求，更好地发挥各个模型的优势来提供态势支持！<span class="fm-jiayou">[加油]</span></p></section>${renderIntelBoard(sections, { window: windowValue, focus })}${renderFocusSection(focus, windowValue)}${topicSections}<footer class="fm-footer"><div class="fm-signoff">作者：章鱼 ai</div><div class="fm-accentline"></div><div class="fm-disc">情报仅供研究参考 · ${escapeHtml(windowNote)} · ${totalItems} 条</div><div class="fm-colophon">OCTOPUS AI · GEOPOLITICS INTELLIGENCE<br>OSINT CURATION · MULTI-MODEL ENSEMBLE</div></footer></div></div>`;
}

export function buildGeopoliticsReport({
  sections,
  focus = [],
  generatedAt = new Date(),
  window: windowValue = DEFAULT_LOOKBACK,
  widened = false,
}) {
  const compactSections = sections.map(compactSection);
  const compactFocus = focus.slice(0, FOCUS_LIMIT).map((item) => compactSection({ topic: { label: '' }, items: [item] }).items[0]);
  const perTopicLimit = Math.max(...compactSections.map((section) => section.items.length), 0);

  // 与金融版同款保险丝：从满编逐级削减，直到塞进 PushPlus 预算。
  for (let count = perTopicLimit; count >= 0; count -= 1) {
    const report = renderGeopoliticsReport({
      sections: compactSections.map((section) => ({ ...section, items: section.items.slice(0, count) })),
      focus: compactFocus.slice(0, Math.max(FOCUS_LIMIT - (perTopicLimit - count), 0)),
      generatedAt,
      window: windowValue,
      widened,
    });
    if (report.length <= PUSHPLUS_CONTENT_BUDGET) return report;
  }
  throw new Error(`地缘情报 HTML 超过 PushPlus ${PUSHPLUS_CONTENT_LIMIT} 字限制。`);
}

/** Markdown is kept only for logs and the GitHub Actions run summary. */
export function buildGeopoliticsSummary({ sections, focus = [], generatedAt = new Date(), window: windowValue = DEFAULT_LOOKBACK, widened = false }) {
  const date = shanghaiParts(generatedAt);
  const windowNote = widened ? `${lookbackLabel(windowValue)}（已自动放宽）` : lookbackLabel(windowValue);
  const lines = [
    '# 章鱼 AI 地缘政治情报',
    '',
    `> 更新时间：${date.year}-${date.month}-${date.day} ${date.hour}:${date.minute}（北京时间） · 监测窗口：${windowNote}`,
    '',
  ];
  if (focus.length > 0) {
    lines.push('## 焦点速递', '');
    focus.forEach((item, index) => {
      const source = item.source ? ` · ${item.source}` : '';
      lines.push(`${index + 1}. [${item.title}](${item.link})${source}`);
    });
    lines.push('');
  }
  for (const section of sections) {
    lines.push(`## ${section.topic.label}`, '');
    if (section.error) {
      lines.push(`信源暂时不可用（${section.error}），已跳过。`);
    } else if (section.items.length === 0) {
      lines.push('监测窗口内暂无匹配情报。');
    } else {
      section.items.forEach((item, index) => {
        const source = item.source ? ` · ${item.source}` : '';
        lines.push(`${index + 1}. [${item.title}](${item.link})${source}`);
      });
    }
    lines.push('');
  }
  lines.push('---', '作者：章鱼 ai · 情报仅供研究参考。');
  return lines.join('\n');
}

export function buildPreviewDocument(content) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>章鱼 AI 地缘政治情报</title>
</head>
<body style="margin:0;padding:24px 0;background:#e9e9e7;">
${content}
</body>
</html>`;
}

export async function sendToPushPlus({ token, title, content, topic = '' }) {
  if (!token) throw new Error('缺少 PUSHPLUS_TOKEN，请在 GitHub Actions Secrets 中配置。');
  if (content.length > PUSHPLUS_CONTENT_LIMIT) {
    throw new Error(`PushPlus 推送内容超过 ${PUSHPLUS_CONTENT_LIMIT} 字限制。`);
  }
  const response = await fetch(PUSHPLUS_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, title, content, template: 'html', ...(topic ? { topic } : {}) }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.code !== 200) {
    throw new Error(`PushPlus 推送失败：${body.msg || `HTTP ${response.status}`}`);
  }
  return body;
}

/** 跨板块按发布时间取最新（无有效时间的排最后，保持原顺序）。 */
function pickFocus(sections, limit = FOCUS_LIMIT) {
  return sections
    .flatMap((section) => section.items.map((item) => ({ ...item, theater: section.topic.label })))
    .sort((a, b) => publishedTime(b.publishedAt) - publishedTime(a.publishedAt))
    .slice(0, limit);
}

async function main() {
  const dryRun = process.argv.includes('--dry-run') || process.env.PUSHPLUS_DRY_RUN === '1';
  const perTopicLimit = numberOption(process.env.GEOPOLITICS_HEADLINE_COUNT, DEFAULT_TOPIC_LIMIT, MAX_TOPIC_LIMIT);
  const requestedLookback = resolveLookback(process.env.GEOPOLITICS_LOOKBACK);

  let { sections, window: windowValue } = await collectIntel(GEOPOLITICS_TOPICS, { perTopicLimit, lookback: requestedLookback });
  let widened = false;
  // 窗口太窄导致几乎没有命中时，放宽一档再试一次（透明标注，不静默混用两个窗口）。
  if (needsWidening(sections)) {
    const wider = nextLookback(windowValue);
    if (wider) {
      const retry = await collectIntel(GEOPOLITICS_TOPICS, { perTopicLimit, lookback: wider });
      if (!needsWidening(retry.sections)) {
        sections = retry.sections;
        windowValue = retry.window;
        widened = true;
      }
    }
  }

  const failed = sections.filter((section) => section.error);
  for (const section of failed) {
    console.warn(`[geopolitics] ${section.topic.label}信源不可用：${section.error}`);
  }
  const totalItems = sections.reduce((sum, section) => sum + section.items.length, 0);
  if (totalItems === 0 && failed.length === sections.length) {
    throw new Error('地缘情报源均不可用，未发送空白报告。');
  }

  const generatedAt = new Date();
  const focus = pickFocus(sections);
  const report = buildGeopoliticsReport({ sections, focus, generatedAt, window: windowValue, widened });
  const summary = buildGeopoliticsSummary({ sections, focus, generatedAt, window: windowValue, widened });
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }

  if (dryRun) {
    const outputArgument = process.argv.find((argument) => argument.startsWith('--output='));
    const outputPath = resolve(process.cwd(), outputArgument?.slice('--output='.length) || process.env.GEOPOLITICS_PREVIEW_PATH || PREVIEW_FILE);
    await writeFile(outputPath, buildPreviewDocument(report), 'utf8');
    console.log(`\n[geopolitics] 预览模式：未发送 PushPlus。HTML 已写入 ${outputPath}`);
    return;
  }
  const date = shanghaiParts(generatedAt);
  await sendToPushPlus({
    token: process.env.PUSHPLUS_TOKEN,
    topic: process.env.PUSHPLUS_TOPIC,
    title: `章鱼 AI 地缘政治情报 ${date.month}.${date.day}`,
    content: report,
  });
  console.log('\n[geopolitics] PushPlus 微信推送成功。');
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch((error) => {
    console.error(`[geopolitics] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
