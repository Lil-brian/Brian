const http = require('http');
const https = require('https');
const fs = require('fs/promises');
const fssync = require('fs');
const path = require('path');
const { URL } = require('url');

const port = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = path.join(__dirname, 'data', 'news-cache.json');

const FEEDS = [
  { source: 'Reuters World', url: 'https://feeds.reuters.com/reuters/worldNews', weight: 1.5 },
  { source: 'BBC World', url: 'http://feeds.bbci.co.uk/news/world/rss.xml', weight: 1.4 },
  { source: 'UN News', url: 'https://news.un.org/feed/subscribe/en/news/all/rss.xml', weight: 1.3 },
  { source: 'Al Jazeera', url: 'https://www.aljazeera.com/xml/rss/all.xml', weight: 1.2 },
  { source: 'NPR World', url: 'https://feeds.npr.org/1004/rss.xml', weight: 1.1 }
];

const IMPORTANT_KEYWORDS = [
  'war', 'conflict', 'ceasefire', 'election', 'summit', 'sanction', 'earthquake',
  'flood', 'hurricane', 'economy', 'inflation', 'central bank', 'china', 'us',
  'europe', 'russia', 'ukraine', 'gaza', 'israel', 'climate', 'security', 'trade',
  '联合国', '冲突', '停火', '大选', '地震', '经济', '通胀', '气候'
];

let memoryCache = { date: null, updatedAt: null, fallback: false, items: [] };

function today() {
  return new Date().toISOString().slice(0, 10);
}

function decodeXml(text = '') {
  return text
    .replace(/<!\[CDATA\[(.*?)\]\]>/gs, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function pickTag(block, tags) {
  for (const tag of tags) {
    const match = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    if (match) return decodeXml(match[1]);
  }
  return '';
}

function parseRss(xml, source, weight) {
  const items = [];
  const entries = xml.match(/<(item|entry)\b[\s\S]*?<\/(item|entry)>/gi) || [];

  for (const block of entries) {
    const title = pickTag(block, ['title']);
    const contentSnippet = pickTag(block, ['description', 'summary', 'content:encoded']);

    let link = '';
    const linkTag = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    if (linkTag) {
      link = decodeXml(linkTag[1]);
    } else {
      const hrefLink = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?/i);
      if (hrefLink) link = decodeXml(hrefLink[1]);
    }

    const isoDate = pickTag(block, ['pubDate', 'updated', 'published']);
    if (!title || !link) continue;

    items.push({
      title,
      link,
      source,
      isoDate,
      contentSnippet,
      score: scoreItem({ title, contentSnippet, isoDate }, weight)
    });
  }
  return items;
}

function scoreItem(item, sourceWeight) {
  const text = `${item.title} ${item.contentSnippet}`.toLowerCase();
  let score = sourceWeight;
  for (const keyword of IMPORTANT_KEYWORDS) {
    if (text.includes(keyword.toLowerCase())) score += 0.7;
  }
  const date = new Date(item.isoDate || Date.now());
  const hours = Math.max((Date.now() - date.getTime()) / 36e5, 0);
  score += Math.max(0, 24 - hours) * 0.03;
  return Number(score.toFixed(2));
}

function requestUrl(url, redirects = 2) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const req = client.get(url, { timeout: 10000, headers: { 'User-Agent': 'DailyNewsBot/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        const redirected = new URL(res.headers.location, url).toString();
        res.resume();
        resolve(requestUrl(redirected, redirects - 1));
        return;
      }

      if ((res.statusCode || 500) >= 400) {
        reject(new Error(`HTTP ${res.statusCode}`));
        res.resume();
        return;
      }

      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve(data));
    });

    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', reject);
  });
}

async function fetchFeedWithRetry(feed, retries = 2) {
  for (let i = 0; i <= retries; i += 1) {
    try {
      const xml = await requestUrl(feed.url);
      return parseRss(xml, feed.source, feed.weight);
    } catch (error) {
      if (i === retries) {
        console.error(`[feed-failed] ${feed.source}: ${error.message}`);
        return [];
      }
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  return [];
}

function normalizeNews(items) {
  const seen = new Set();
  return items
    .filter((it) => {
      const key = `${it.title.toLowerCase()}|${it.link}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 30);
}

async function readDiskCache() {
  try {
    const raw = await fs.readFile(DATA_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeDiskCache(payload) {
  await fs.mkdir(path.dirname(DATA_FILE), { recursive: true });
  await fs.writeFile(DATA_FILE, JSON.stringify(payload, null, 2), 'utf8');
}

async function buildDailyNews() {
  const date = today();
  if (memoryCache.date === date && memoryCache.items.length > 0) return memoryCache;

  const all = await Promise.all(FEEDS.map((feed) => fetchFeedWithRetry(feed)));
  const merged = normalizeNews(all.flat());

  if (merged.length === 0) {
    const disk = await readDiskCache();
    if (disk && Array.isArray(disk.items) && disk.items.length > 0) {
      memoryCache = { ...disk, updatedAt: new Date().toISOString(), fallback: true };
      return memoryCache;
    }
    throw new Error('No news available from feeds and cache.');
  }

  memoryCache = { date, updatedAt: new Date().toISOString(), fallback: false, items: merged };
  await writeDiskCache(memoryCache);
  return memoryCache;
}

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};

function sendJson(res, code, payload) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

async function serveStatic(reqPath, res) {
  const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  const filePath = path.join(PUBLIC_DIR, path.normalize(cleanPath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { message: 'Forbidden' });
    return;
  }
  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
    res.end(data);
  } catch {
    sendJson(res, 404, { message: 'Not found' });
  }
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host}`);

  if (urlObj.pathname === '/api/health') {
    sendJson(res, 200, { status: 'ok', time: new Date().toISOString() });
    return;
  }

  if (urlObj.pathname === '/api/news') {
    try {
      const data = await buildDailyNews();
      sendJson(res, 200, data);
    } catch (error) {
      sendJson(res, 503, { message: '新闻暂时不可用，请稍后再试。', error: error.message });
    }
    return;
  }

  await serveStatic(urlObj.pathname, res);
});

server.listen(port, async () => {
  console.log(`Daily world news server running at http://localhost:${port}`);
  if (!fssync.existsSync(path.join(__dirname, 'data'))) {
    await fs.mkdir(path.join(__dirname, 'data'), { recursive: true });
  }
  buildDailyNews().catch((e) => console.error('[initial-load]', e.message));
  setInterval(() => {
    memoryCache.date = null;
    buildDailyNews().catch((e) => console.error('[background-refresh]', e.message));
  }, 6 * 60 * 60 * 1000);
});
