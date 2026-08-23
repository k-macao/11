import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildGeopoliticsReport,
  buildGeopoliticsSummary,
  buildPreviewDocument,
  collectIntel,
  GEOPOLITICS_TOPICS,
  lookbackLabel,
  needsWidening,
  nextLookback,
  parseRssItems,
  resolveLookback,
  sendToPushPlus,
} from '../scripts/push-geopolitics-brief.mjs';

function rssXml(title, link, source = '示例通讯社', publishedAt = 'Fri, 14 Aug 2026 08:00:00 GMT') {
  return `<rss><channel><item><title><![CDATA[${title}]]></title><link>${link}</link><source>${source}</source><pubDate>${publishedAt}</pubDate></item></channel></rss>`;
}

function fixtureFetcher(byTopicId) {
  return async (topic) => {
    const xml = byTopicId[topic.id];
    if (xml === undefined) throw new Error('新闻源 HTTP 503');
    return parseRssItems(xml, 64);
  };
}

describe('PushPlus geopolitics brief', () => {
  it('parses and decodes geopolitics RSS items', () => {
    const items = parseRssItems(`
      <rss><channel><item>
        <title><![CDATA[北约 &amp; 东翼态势]]></title>
        <link>https://example.com/story?a=1&amp;b=2</link>
        <source>示例通讯社</source>
        <pubDate>Fri, 14 Aug 2026 08:00:00 GMT</pubDate>
      </item></channel></rss>
    `);
    assert.deepEqual(items, [{
      title: '北约 & 东翼态势',
      link: 'https://example.com/story?a=1&b=2',
      source: '示例通讯社',
      publishedAt: 'Fri, 14 Aug 2026 08:00:00 GMT',
    }]);
  });

  it('validates the lookback window against the allowlist', () => {
    assert.equal(resolveLookback('6h'), '6h');
    assert.equal(resolveLookback('7d'), '7d');
    assert.equal(resolveLookback('30d'), '6h');
    assert.equal(resolveLookback(undefined), '6h');
    assert.equal(lookbackLabel('1d'), '近 24 小时');
    assert.equal(nextLookback('6h'), '12h');
    assert.equal(nextLookback('7d'), null);
  });

  it('collects theaters, dedupes cross-theater repeats, and isolates failed sources', async () => {
    const shared = rssXml('俄乌双方在顿巴斯交火，局势升级', 'https://example.com/donbas');
    const { sections } = await collectIntel(GEOPOLITICS_TOPICS.slice(0, 3), {
      perTopicLimit: 6,
      fetcher: fixtureFetcher({
        'russia-ukraine': shared + rssXml('基辅宣布新动员令', 'https://example.com/kyiv'),
        'middle-east': shared + rssXml('红海航线再度遇袭', 'https://example.com/redsea'),
        'taiwan-indopacific': undefined,
      }),
    });
    const [russia, middleEast, taiwan] = sections;
    assert.equal(russia.items.length, 2);
    // 同一标题在第二个板块命中时被跨板块去重，只保留该板块自己的新闻。
    assert.equal(middleEast.items.length, 1);
    assert.equal(middleEast.items[0].title, '红海航线再度遇袭');
    // 单一板块源失败不拖垮整份情报。
    assert.equal(taiwan.items.length, 0);
    assert.match(taiwan.error, /HTTP 503/);
  });

  it('flags sparse collections for window widening', async () => {
    const sparse = await collectIntel(GEOPOLITICS_TOPICS, {
      fetcher: fixtureFetcher({ 'russia-ukraine': rssXml('唯一一条', 'https://example.com/only') }),
    });
    assert.equal(needsWidening(sparse.sections), true);
    const rich = await collectIntel(GEOPOLITICS_TOPICS, {
      fetcher: fixtureFetcher(Object.fromEntries(GEOPOLITICS_TOPICS.map((topic, index) => [
        topic.id,
        GEOPOLITICS_TOPICS.map((_, story) => rssXml(`${topic.label}战报 ${story + 1}`, `https://example.com/${index}/${story}`)).join(''),
      ]))),
    });
    assert.equal(needsWidening(rich.sections), false);
  });

  it('renders the 章鱼 AI geopolitics long-form issue with the amber signal board', async () => {
    const { sections } = await collectIntel(GEOPOLITICS_TOPICS.slice(0, 3), {
      perTopicLimit: 6,
      fetcher: fixtureFetcher({
        'russia-ukraine': rssXml('俄乌战线 & <观察>', 'https://example.com/story?a=1&b=2', '通讯社甲'),
        'middle-east': rssXml('伊朗外长会晤斡旋方', 'https://example.com/tehran', '通讯社乙', 'Sat, 15 Aug 2026 09:30:00 GMT'),
        'taiwan-indopacific': undefined,
      }),
    });
    const focus = [
      { title: '伊朗外长会晤斡旋方', link: 'https://example.com/tehran', source: '通讯社乙', publishedAt: 'Sat, 15 Aug 2026 09:30:00 GMT' },
    ];
    const report = buildGeopoliticsReport({
      generatedAt: new Date('2026-08-14T08:00:00Z'),
      sections,
      focus,
      window: '6h',
    });

    assert.match(report, /data-geopolitics-template="octopus-geopolitics-longform"/);
    assert.match(report, /章鱼 AI 地缘政治情报/);
    assert.match(report, /只呈信号，不造叙事/);
    assert.match(report, /fm-hl">战场态势与外交博弈</);
    assert.match(report, /fm-chip">Claude</);
    assert.match(report, /fm-chip">Kimi</);
    assert.match(report, /情报总览/);
    assert.match(report, /焦点速递/);
    assert.match(report, /俄乌战局/);
    assert.match(report, /中东风云/);
    assert.match(report, /台海·印太/);
    assert.match(report, /该板块信源暂时不可用/);
    assert.match(report, /#ffb300/);
    assert.match(report, /俄乌战线 &amp; &lt;观察&gt;/);
    assert.match(report, /href="https:\/\/example\.com\/story\?a=1&amp;b=2"/);
    assert.match(report, /作者：章鱼 ai/);
    assert.match(report, /情报仅供研究参考/);
    assert.doesNotMatch(report, /金融雷达|市场行情|全网要闻|章鱼 AI 全景分析/);
    assert.doesNotMatch(report, /📈|🔥|⚠️/);
    assert.doesNotMatch(report, /#39ff14/);
  });

  it('keeps the maximum manual-run issue below the PushPlus 100,000-character member limit', () => {
    const sections = GEOPOLITICS_TOPICS.map((topic, index) => ({
      topic,
      error: '',
      items: Array.from({ length: 15 }, (_, story) => ({
        title: `${topic.label}第 ${story + 1} 条用于验证内容上限的地缘政治标题：${'停火、制裁与力量重新部署的连锁反应。'.repeat(14)}`,
        link: `https://example.com/geo/${index}/${story}?payload=${'x'.repeat(1_000)}`,
        source: 'World Monitor Geopolitics Desk '.repeat(8),
        publishedAt: '2026-08-14T08:00:00Z',
      })),
    }));
    const focus = sections[0].items.slice(0, 5);
    const report = buildGeopoliticsReport({
      generatedAt: new Date('2026-08-14T08:00:00Z'),
      sections,
      focus,
      window: '6h',
    });
    assert.ok(report.length <= 100_000, `maximum report is ${report.length} characters`);
  });

  it('does not emit unsafe headline links into the HTML issue', () => {
    const report = buildGeopoliticsReport({
      generatedAt: new Date('2026-08-14T08:00:00Z'),
      sections: [{
        topic: GEOPOLITICS_TOPICS[0],
        error: '',
        items: [{ title: '<script>alert(1)</script>', link: 'javascript:alert(1)', source: 'bad' }],
      }],
    });
    assert.match(report, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(report, /href="javascript:/);
    assert.doesNotMatch(report, /<script>/);
  });

  it('keeps a compact markdown version for the Actions run summary', () => {
    const summary = buildGeopoliticsSummary({
      generatedAt: new Date('2026-08-14T08:00:00Z'),
      sections: [{
        topic: GEOPOLITICS_TOPICS[0],
        error: '',
        items: [{ title: '俄乌战报', link: 'https://example.com', source: '通讯社' }],
      }],
      focus: [{ title: '俄乌战报', link: 'https://example.com', source: '通讯社' }],
      window: '6h',
      widened: true,
    });
    assert.match(summary, /# 章鱼 AI 地缘政治情报/);
    assert.match(summary, /监测窗口：近 6 小时（已自动放宽）/);
    assert.match(summary, /## 焦点速递/);
    assert.match(summary, /## 俄乌战局/);
    assert.match(summary, /\[俄乌战报\]\(https:\/\/example\.com\) · 通讯社/);
    assert.match(summary, /作者：章鱼 ai · 情报仅供研究参考。/);
  });

  it('wraps the PushPlus fragment in a standalone local preview document', () => {
    const preview = buildPreviewDocument('<div>issue</div>');
    assert.match(preview, /^<!doctype html>/);
    assert.match(preview, /<meta name="viewport"/);
    assert.match(preview, /<title>章鱼 AI 地缘政治情报<\/title>/);
    assert.doesNotMatch(preview, /PushPlus/);
    assert.match(preview, /<div>issue<\/div>/);
  });

  it('rejects oversized HTML before calling PushPlus', async () => {
    await assert.rejects(
      sendToPushPlus({ token: 'test-token', title: 'too large', content: 'x'.repeat(100_001) }),
      /超过 100000 字限制/,
    );
  });

  it('sends the geopolitics issue through the PushPlus HTML template', async () => {
    const originalFetch = globalThis.fetch;
    let request;
    globalThis.fetch = async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({ code: 200, msg: 'ok' }) };
    };

    try {
      await sendToPushPlus({
        token: 'test-token',
        title: '章鱼 AI 地缘政治情报 08.14',
        content: '<div>issue</div>',
        topic: 'geopolitics',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    const body = JSON.parse(request.options.body);
    assert.equal(request.url, 'https://www.pushplus.plus/send');
    assert.equal(body.template, 'html');
    assert.equal(body.content, '<div>issue</div>');
    assert.equal(body.topic, 'geopolitics');
  });
});
