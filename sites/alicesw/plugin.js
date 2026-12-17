(function () {
'use strict';

// 爱丽丝书屋（www.alicesw.com）：Next.js App Router 小说站，页面均服务端渲染。
//
// 列表：/search?q= 关键字搜索、/search?sort=latest 最新、/search?category= 分类、
//       /rankings?tab=hot&period=day|week|month 热度榜、/rankings?tab=quality 好评榜。
// 书页：/books/{book_no}，RSC 数据（self.__next_f.push）里带 initialBook（含内部 book_id）
//       与 initialChapters；首屏目录只渲染前 10 章、RSC 里也只有前 20 章。
// 目录：站点自身前端用的 /api/v1/books/{book_id}/chapters，一次请求返回全书章节，
//       这是唯一能拿全目录的入口（失败时回退 RSC + DOM 的前 20 章，不影响单章阅读）。
// 正文：2026-12-16 改版后 /read/{chapter_no} 不再服务端渲染（只剩 reader-loading 骨架）。
//       正文改走 GET /api/v1/chapters/{chapter_no}：先 POST /api/v1/reader/ticket 用签名换
//       X-Reader-Token，再带 X-Reader-Shield: 1 取数据；content_encoded 是 RC4 变体
//       （key = "nb-rs-v1:" + content_nonce + ":" + token）的 base64，解出来是纯文本。
// 排序：分类页原站有 综合排序/最多阅读/最多收藏/字数最多/最近更新/最新上架（?sort=），
//       还有状态（?status=published|completed）与来源（?original=1）。
//
// type=novel：App 调用 detail() 拿书与章节表，再调 textChapter(id, chapterId) 拿 {title, paragraphs}。
const BASE = 'https://www.alicesw.com';
const UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36';
const PAGE_SIZE = 30;
const CATALOG_PAGE_SIZE = 1000;
const TTL = 10 * 60 * 1000;
const LIMIT = 16;

const FEEDS = [
  {key: 'home', label: '推荐首页', path: '/', paged: false},
  {key: 'latest', label: '最新更新', path: '/search', paged: true, defaultSort: 'latest'},
  {key: 'day', label: '日热榜', path: '/rankings?tab=hot&period=day', paged: false},
  {key: 'week', label: '周热榜', path: '/rankings?tab=hot&period=week', paged: false},
  {key: 'month', label: '月热榜', path: '/rankings?tab=hot&period=month', paged: false},
  {key: 'quality', label: '好评榜', path: '/rankings?tab=quality', paged: false},
];

// 分类来自站点 /api/v1/categories，id 稳定；新增分类时这里补一行即可。
const CATEGORIES = [
  [17, '校园'], [18, '玄幻'], [19, '乡村'], [20, '都市'], [21, '乱伦'], [22, '武侠'],
  [23, '系统'], [24, '穿越'], [25, '科幻'], [26, '明星'], [27, '同人'], [28, '奇幻'],
  [29, '经典'], [30, '耽美'], [2, '堕落'], [3, '纯爱'], [4, '重口'], [5, '反差'],
  [6, '凌辱'], [7, '百合'], [10, '伪娘'], [11, '媚黑'], [12, 'NTR'], [13, '熟女'],
  [14, '其他'], [15, '调教'], [16, '言情'],
];

const SORT_VALUES = [
  {value: 'relevance', label: '综合排序'},
  {value: 'popular', label: '最多阅读'},
  {value: 'favorites', label: '最多收藏'},
  {value: 'words', label: '字数最多'},
  {value: 'latest', label: '最近更新'},
  {value: 'newest', label: '最新上架'},
];
const SORT_KEYS = SORT_VALUES.map(row => row.value);
const STATUS_VALUES = [
  {value: '', label: '全部'},
  {value: 'published', label: '连载中'},
  {value: 'completed', label: '已完结'},
];
const ORIGIN_VALUES = [
  {value: '', label: '全部'},
  {value: '1', label: '原创'},
];
const CATEGORY_OPTIONS = [
  {key: 'sort', label: '排序', type: 'select', default: 'relevance', values: SORT_VALUES},
  {key: 'status', label: '状态', type: 'select', default: '', values: STATUS_VALUES},
  {key: 'original', label: '来源', type: 'select', default: '', values: ORIGIN_VALUES},
];
const LATEST_OPTIONS = [
  {key: 'sort', label: '排序', type: 'select', default: 'latest', values: SORT_VALUES},
  {key: 'status', label: '状态', type: 'select', default: '', values: STATUS_VALUES},
  {key: 'original', label: '来源', type: 'select', default: '', values: ORIGIN_VALUES},
];
FEEDS.find(row => row.key === 'latest').options = LATEST_OPTIONS;

CATEGORIES.forEach(([id, label]) => {
  FEEDS.push({key: 'cat' + id, label, path: '/search', paged: true, categoryId: id, options: CATEGORY_OPTIONS});
});

const STATUS_TEXT = {serializing: '连载中', finished: '完结', completed: '完结', paused: '停更'};

// 目录按书缓存，避免每次翻章都重新拉一遍。
const catalogs = new Map();
const chapters = new Map();

function squash(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function textOf(node) {
  return node ? squash(Park.html.text(node)) : '';
}

function attr(node, name) {
  if (!node || typeof node.getAttribute !== 'function') return '';
  const value = node.getAttribute(name);
  return value == null ? '' : String(value);
}

// 封面在 CDN 上是 application/octet-stream，回源到站点自己的 media 接口才是 image/webp。
function mediaAbs(value) {
  const raw = squash(value);
  if (!raw) return '';
  const cdn = /^https?:\/\/img\.[a-z0-9-]*cdn\.com\/api\/v1\/media\/t\/\d+\/([0-9a-f]{16,64})$/i.exec(raw);
  if (cdn) return BASE + '/api/v1/media/' + cdn[1].toLowerCase();
  if (raw.startsWith('//')) return 'https:' + raw;
  if (/^https?:\/\//i.test(raw)) return raw;
  return BASE + (raw.charAt(0) === '/' ? raw : '/' + raw);
}

function pageNumber(value) {
  return Math.max(1, Math.floor(Number(value) || 1));
}

// App 可能传纯 id，也可能回传整条链接，两种都认
function bookNoOf(value) {
  const raw = squash(value);
  const matched = /\/books\/(\d{1,12})/.exec(raw) || /^(\d{1,12})\/?$/.exec(raw);
  return matched ? matched[1] : '';
}

function chapterNoOf(value) {
  const raw = squash(value);
  const matched = /\/read\/(\d{1,14})/.exec(raw) || /^(\d{1,14})\/?$/.exec(raw);
  return matched ? matched[1] : '';
}

// 卡片上的「作者／分类／字数」在不同版式里有的带 class、有的只有文字标签，统一按标签找。
function labelled(root, label) {
  if (!root || typeof root.querySelectorAll !== 'function') return '';
  const nodes = Array.from(root.querySelectorAll('span, p, div, li, a'));
  for (const node of nodes) {
    const text = squash(node.textContent || '');
    if (!text.startsWith(label)) continue;
    const inner = node.querySelector('span[data-zh-skip]');
    const value = inner ? squash(inner.textContent) : squash(text.slice(label.length));
    if (value) return value;
  }
  return '';
}

function wordLabel(count) {
  const total = Number(count) || 0;
  if (total <= 0) return '';
  if (total >= 10000) return (Math.round(total / 1000) / 10) + '万字';
  return total + '字';
}

function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > LIMIT) map.delete(map.keys().next().value);
  return value;
}

async function getHtml(app, path, timeout) {
  let html;
  try {
    html = await app.http.text(BASE + path, {
      timeout: timeout || 25000,
      headers: {
        'User-Agent': UA,
        Referer: BASE + '/',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Accept: 'text/html,application/xhtml+xml',
      },
    });
  } catch (error) {
    if (error && (error.code === 'NOT_FOUND' || error.status === 404)) {
      throw Park.error('NOT_FOUND', '作品不存在或已下架');
    }
    throw Park.error('NETWORK', '网络连接失败，请稍后重试');
  }
  if (!html || html.length < 80) throw Park.error('PARSE', '站点返回内容为空');
  return html;
}

async function getJson(app, path) {
  try {
    return await app.http.json(BASE + path, {
      timeout: 25000,
      headers: {'User-Agent': UA, Referer: BASE + '/', Accept: 'application/json'},
    });
  } catch (_) {
    return null;
  }
}

// 把 Next.js 的 RSC 分片拼回原始数据流，再按 key 取完整 JSON 值。
function flightOf(html) {
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let match;
  let buf = '';
  while ((match = re.exec(html))) {
    try {
      buf += JSON.parse(match[1]);
    } catch (_) {
      // 分片切在转义中间时跳过，不影响后续分片
    }
  }
  return buf;
}

function valueOf(buf, key) {
  if (!buf) return null;
  const at = buf.indexOf('"' + key + '":');
  if (at < 0) return null;
  let start = at + key.length + 3;
  while (start < buf.length && /\s/.test(buf[start])) start++;
  const open = buf[start];
  const close = open === '{' ? '}' : open === '[' ? ']' : '';
  if (!close) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < buf.length; i++) {
    const char = buf[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === open) depth++;
    else if (char === close) {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(buf.slice(start, i + 1));
        } catch (_) {
          return null;
        }
      }
    }
  }
  return null;
}

function cardOf(anchor) {
  const href = attr(anchor, 'href');
  const matched = /^\/books\/(\d{1,12})\/?$/.exec(href);
  if (!matched) return null;
  const id = matched[1];
  const box = anchor.closest('article, li, .book-feature, .featured-book, .book-strip-item') || anchor;
  const image = anchor.querySelector('img') || (box !== anchor ? box.querySelector('img') : null);
  const cover = image ? mediaAbs(attr(image, 'src') || attr(image, 'data-src')) : '';
  const title = squash(attr(image, 'alt')) ||
    textOf((box !== anchor ? box : anchor).querySelector('.book-title, h3, h2')) ||
    textOf(anchor);
  if (!title) return null;
  const metaNode = box.querySelector('.book-feature__meta, .featured-book__meta, .book-meta');
  const metaText = textOf(metaNode);
  const author = squash(textOf(box.querySelector('.book-feature__author')).replace(/^作者[：:]\s*/, '')) ||
    labelled(metaNode, '作者');
  const statusHit = /(连载中|已完结|完结|停更)/.exec(metaText);
  const status = squash(textOf(box.querySelector('.book-meta__status')).replace(/^·\s*/, '').split('·')[0]) ||
    (statusHit ? statusHit[1] : '');
  const wordHit = /(\d+(?:\.\d+)?万字|\d+字)/.exec(metaText);
  const words = textOf(box.querySelector('.book-meta__words')).replace(/^·\s*/, '') ||
    (wordHit ? wordHit[1] : '');
  return {
    id,
    title,
    cover,
    coverAspect: 3 / 4,
    mediaKind: 'novel',
    url: BASE + '/books/' + id,
    ...(author ? {author} : {}),
    ...(author || words || status
      ? {subtitle: [author, [words, status].filter(Boolean).join(' · ')].filter(Boolean).join(' · ')}
      : {}),
  };
}

function cardsOf(doc) {
  const out = [];
  const seen = new Set();
  const anchors = Array.from(doc.querySelectorAll('a[href^="/books/"]'));
  for (const anchor of anchors) {
    const item = cardOf(anchor);
    if (!item || seen.has(item.id) || !item.cover) continue;
    seen.add(item.id);
    out.push(item);
  }
  // 榜单预览位没有封面，整页都没有封面时才退而取标题列表
  if (!out.length) {
    for (const anchor of anchors) {
      const item = cardOf(anchor);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

function hasNextPage(doc, page, paged) {
  if (!paged) return false;
  const next = 'page=' + (page + 1);
  return Array.from(doc.querySelectorAll('a[href*="page="]'))
    .some(node => attr(node, 'href').includes(next));
}

function chapterRowsOfDom(doc) {
  const out = [];
  const seen = new Set();
  Array.from(doc.querySelectorAll('a[data-chapter-row]')).forEach(anchor => {
    const matched = /\/read\/(\d+)/.exec(attr(anchor, 'href'));
    const title = textOf(anchor.querySelector('.ChapterList_title')) || textOf(anchor);
    if (!matched || seen.has(matched[1]) || !title) return;
    seen.add(matched[1]);
    out.push({id: matched[1], title});
  });
  return out;
}

function dedupeRows(rows) {
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

// 站点前端自己用的目录接口，一次拿全书；失败时调用方用 RSC/DOM 的前 20 章兜底。
async function catalogOf(app, internalId, fallback) {
  const numeric = Number(internalId) || 0;
  if (!numeric) return fallback;
  const key = 'catalog:' + numeric;
  const hit = catalogs.get(key);
  if (hit && Date.now() - hit.time < TTL) return hit.rows;
  const rows = [];
  const seen = new Set();
  // 长书可能被服务端截断，按页续取，直到没有新行
  for (let page = 1; page <= 30; page++) {
    const data = await getJson(app, '/api/v1/books/' + numeric + '/chapters?page=' + page + '&page_size=' + CATALOG_PAGE_SIZE);
    const list = data && Array.isArray(data.data) ? data.data : (Array.isArray(data) ? data : []);
    if (!list.length) break;
    let added = 0;
    for (const row of list) {
      const id = String((row && (row.chapter_no || row.id)) || '');
      const title = squash(row && (row.display_title || row.title));
      if (!/^\d+$/.test(id) || !title || seen.has(id)) continue;
      seen.add(id);
      rows.push({id, title});
      added++;
    }
    if (list.length < CATALOG_PAGE_SIZE || !added) break;
  }
  if (!rows.length) return fallback;
  return remember(catalogs, key, {time: Date.now(), rows}).rows;
}

function blocksOf(root) {
  const blocks = [];
  const push = value => {
    const text = squash(value);
    if (!text) return;
    const last = blocks[blocks.length - 1];
    if (last && last.type === 'text' && last.text === text) return;
    blocks.push({type: 'text', text});
  };
  const imageOf = node => {
    const tag = String((node && node.tagName) || '').toLowerCase();
    const image = tag === 'img' ? node : (node && typeof node.querySelector === 'function' ? node.querySelector('img') : null);
    if (!image) return '';
    return mediaAbs(attr(image, 'data-src') || attr(image, 'src'));
  };
  const walk = node => {
    Array.from((node && node.children) || []).forEach(child => {
      const tag = String((child && child.tagName) || '').toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript') return;
      if (tag === 'img') {
        const src = imageOf(child);
        if (src) blocks.push({type: 'image', url: src});
        return;
      }
      if (tag === 'br' || tag === 'hr') return;
      if (typeof child.hasAttribute === 'function' && child.hasAttribute('data-indent-line')) {
        const src = imageOf(child);
        if (src) blocks.push({type: 'image', url: src});
        push(textOf(child));
        return;
      }
      if (child.children && child.children.length) {
        const before = blocks.length;
        walk(child);
        if (blocks.length === before) push(textOf(child));
        return;
      }
      push(textOf(child));
    });
  };
  walk(root);
  return blocks;
}

// ---- 阅读票据：2026-12-16 改版后正文接口的准入 ----
// 页面 JS 的算法：FNV-1a 32 位两轮哈希得到 sig，nonce 随机 16 位十六进制，ts 为秒。
const READER_CLIENT = 'web-reader-1';
const readerTicket = {token: '', expiresAt: 0};

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i) & 255;
    hash = Math.imul(hash, 0x1000193) >>> 0;
  }
  return hash >>> 0;
}

function readerProof(ts, nonce) {
  const first = fnv1a('nb-rtk-v1:' + READER_CLIENT + ':' + ts + ':' + nonce);
  const second = fnv1a('nb-rtk-v1#:' + nonce + ':' + ts + ':' + READER_CLIENT + ':' + first.toString(16));
  return first.toString(16).padStart(8, '0') + second.toString(16).padStart(8, '0');
}

function randomNonce() {
  let bytes = null;
  try { bytes = Park.crypto.randomBytes(8); } catch (_) { bytes = null; }
  if (!bytes || !bytes.length) {
    bytes = [];
    for (let i = 0; i < 8; i += 1) bytes.push(Math.floor(Math.random() * 256));
  }
  return Array.from(bytes).map(byte => (Number(byte) & 255).toString(16).padStart(2, '0')).join('');
}

async function getReaderTicket(app, force) {
  const now = Date.now();
  if (!force && readerTicket.token && now < readerTicket.expiresAt - 60000) return readerTicket.token;
  const ts = Math.floor(now / 1000);
  const nonce = randomNonce();
  let res;
  try {
    res = await app.http.post(BASE + '/api/v1/reader/ticket', {
      json: {ts, nonce, sig: readerProof(ts, nonce)},
      headers: {'X-Reader-Client': READER_CLIENT, Accept: 'application/json', Referer: BASE + '/read/'},
      timeout: 15000,
    });
  } catch (_) {
    throw Park.error('NETWORK', '网络连接失败，请稍后重试');
  }
  let payload = null;
  try { payload = typeof res.json === 'function' ? res.json() : JSON.parse(res.body); } catch (_) { payload = null; }
  const data = (payload && (payload.data || payload)) || {};
  const token = data.token || '';
  if (!res.ok || !token) throw Park.error('PARSE', '阅读票据获取失败');
  const ttl = Number(data.expires_in) || 1200;
  readerTicket.token = token;
  readerTicket.expiresAt = now + ttl * 1000;
  return token;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i += 1) table[B64_ALPHABET.charCodeAt(i)] = i;
  return table;
})();

function base64Bytes(input) {
  const text = String(input || '').replace(/\s+/g, '');
  if (!text) return new Uint8Array(0);
  const pick = i => {
    const code = text.charCodeAt(i);
    return code < 128 ? B64_INDEX[code] : -1;
  };
  let pad = 0;
  if (text.charCodeAt(text.length - 1) === 61) pad += 1;
  if (text.charCodeAt(text.length - 2) === 61) pad += 1;
  const size = (text.length * 3 >> 2) - pad;
  const out = new Uint8Array(size);
  let at = 0;
  for (let i = 0; i < text.length; i += 4) {
    const a = pick(i);
    const b = pick(i + 1);
    const c = i + 2 < text.length && text.charCodeAt(i + 2) !== 61 ? pick(i + 2) : 0;
    const d = i + 3 < text.length && text.charCodeAt(i + 3) !== 61 ? pick(i + 3) : 0;
    if (a < 0 || b < 0 || c < 0 || d < 0) throw Park.error('PARSE', '章节内容解码失败');
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    if (at < size) out[at++] = (n >> 16) & 255;
    if (at < size) out[at++] = (n >> 8) & 255;
    if (at < size) out[at++] = n & 255;
  }
  return out;
}

function utf8Bytes(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      cp = ((cp - 0xd800) << 10) + (text.charCodeAt(i + 1) - 0xdc00) + 0x10000;
      i += 1;
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return Uint8Array.from(out);
}

function utf8Text(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const b0 = bytes[i++];
    if (b0 < 0x80) out += String.fromCharCode(b0);
    else if ((b0 & 0xe0) === 0xc0) out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++] & 63));
    else if ((b0 & 0xf0) === 0xe0) {
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63));
    } else {
      const cp = (((b0 & 0x07) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

function rc4Bytes(data, pass) {
  const key = utf8Bytes(pass);
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + s[i] + (key.length ? key[i % key.length] : 0)) & 255;
    const t = s[i]; s[i] = s[j]; s[j] = t;
  }
  let i2 = 0; j = 0;
  // 站点实现 KSA 后先空转 256 步再开始异或，这里照抄才能解对
  for (let k = 0; k < 256; k += 1) {
    i2 = (i2 + 1) & 255; j = (j + s[i2]) & 255;
    const t = s[i2]; s[i2] = s[j]; s[j] = t;
  }
  const out = new Uint8Array(data.length);
  for (let k = 0; k < data.length; k += 1) {
    i2 = (i2 + 1) & 255; j = (j + s[i2]) & 255;
    const t = s[i2]; s[i2] = s[j]; s[j] = t;
    out[k] = data[k] ^ s[(s[i2] + s[j]) & 255];
  }
  return out;
}

function decodeChapterContent(encoded, nonce, token) {
  return utf8Text(rc4Bytes(base64Bytes(encoded), 'nb-rs-v1:' + nonce + ':' + token));
}

function splitParagraphs(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .split(/\n+/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

async function readChapter(app, chapterNo) {
  const key = 'chapter:' + chapterNo;
  const hit = chapters.get(key);
  if (hit && Date.now() - hit.time < TTL) return hit.value;

  const request = token => app.http.get(BASE + '/api/v1/chapters/' + chapterNo, {
    headers: {
      'X-Reader-Token': token,
      'X-Reader-Shield': '1',
      Accept: 'application/json',
      Referer: BASE + '/read/' + chapterNo,
    },
    timeout: 20000,
  });

  let token = await getReaderTicket(app, false);
  let res = await request(token);
  if (res.status === 403) {
    let code = '';
    try { code = (JSON.parse(res.body) || {}).code || ''; } catch (_) { code = ''; }
    if (code === 'READER_TICKET_REQUIRED') {
      token = await getReaderTicket(app, true);
      res = await request(token);
    }
  }
  if (res.status === 404) throw Park.error('NOT_FOUND', '章节不存在');
  if (!res.ok) throw Park.error('HTTP', '站点返回 HTTP {status}', {status: res.status, params: {status: res.status}});

  let payload = null;
  try { payload = typeof res.json === 'function' ? res.json() : JSON.parse(res.body); } catch (_) { payload = null; }
  const data = payload && payload.data;
  if (!data) throw Park.error('PARSE', '章节数据无效');
  if (data.can_read === false) throw Park.error('LOGIN_REQUIRED', '该章节需要登录或购买后才能阅读');

  let text = typeof data.content === 'string' ? data.content : '';
  if (!text && data.content_encoded && data.content_nonce) {
    text = decodeChapterContent(data.content_encoded, data.content_nonce, token);
  }
  if (!text) throw Park.error('PARSE', '章节内容为空');
  if (/<[a-z][^>]*>/i.test(text)) text = Park.html.text(Park.html.parse(text));

  const paragraphs = splitParagraphs(text);
  if (!paragraphs.length) throw Park.error('PARSE', '章节内容为空');
  const chapter = data.chapter || {};
  const title = squash(chapter.display_title || chapter.title) || ('第' + chapterNo + '章');
  const value = {title, paragraphs, blocks: paragraphs.map(t => ({type: 'text', text: t}))};
  return remember(chapters, key, {time: Date.now(), value}).value;
}

async function bookPage(app, bookNo) {
  const html = await getHtml(app, '/books/' + bookNo);
  const doc = Park.html.parse(html);
  const buf = flightOf(html);
  const meta = valueOf(buf, 'initialBook') || {};
  const listRow = valueOf(buf, 'initialChapters');
  const book = Object.assign({}, meta, {initialChapters: Array.isArray(listRow) ? listRow : []});
  return {doc, book};
}

async function loadDetail(app, bookNo) {
  if (!bookNo) throw Park.error('NOT_FOUND', '作品不存在或已下架');
  const {doc, book} = await bookPage(app, bookNo);
  const heading = doc.querySelector('h1[data-zh-skip], h1');
  const ogTitle = doc.querySelector('meta[property="og:title"]');
  const ogImage = doc.querySelector('meta[property="og:image"]');
  const title = squash(book.title) || textOf(heading) || attr(ogTitle, 'content');
  if (!title) throw Park.error('NOT_FOUND', '作品不存在或已下架');

  const coverNode = doc.querySelector('.book-cover img');
  const cover = mediaAbs(book.cover_url) ||
    (coverNode ? mediaAbs(attr(coverNode, 'src')) : '') ||
    mediaAbs(attr(ogImage, 'content'));
  const author = squash(book.author_name) || textOf(doc.querySelector('a[href*="scope=author"]'));
  const summary = squash(book.summary) || textOf(doc.querySelector('p#book-summary'));
  const status = STATUS_TEXT[String(book.status || '')] || '';
  const words = wordLabel(book.total_words);

  const tags = [];
  const addTag = name => {
    const value = squash(name);
    if (value && !tags.includes(value)) tags.push(value);
  };
  if (Array.isArray(book.tags)) book.tags.forEach(addTag);
  if (!tags.length) {
    Array.from(doc.querySelectorAll('a[href^="/search?tag="]'))
      .forEach(node => addTag(attr(node, 'title') || textOf(node)));
  }

  const fallback = [];
  if (Array.isArray(book.initialChapters)) {
    for (const row of book.initialChapters) {
      const value = String((row && (row.chapter_no || row.id)) || '');
      const name = squash(row && (row.display_title || row.title));
      if (/^\d+$/.test(value) && name) fallback.push({id: value, title: name});
    }
  }
  const domRows = chapterRowsOfDom(doc);
  const rows = await catalogOf(app, book.id, dedupeRows(fallback.concat(domRows)));

  return {
    id: bookNo,
    title,
    ...(author ? {author} : {}),
    ...(author ? {authors: [author]} : {}),
    cover,
    coverAspect: 3 / 4,
    url: BASE + '/books/' + bookNo,
    ...(summary ? {description: summary.slice(0, 600)} : {}),
    ...(words ? {wordCount: Number(book.total_words) || 0} : {}),
    ...(status ? {statusText: status} : {}),
    ...(book.created_at ? {publishedAt: String(book.created_at).slice(0, 10)} : {}),
    ...(book.updated_at ? {updatedAt: String(book.updated_at).slice(0, 10)} : {}),
    views: Number(book.views_count) || 0,
    likes: Number(book.favorites_count) || 0,
    tags: tags.length
      ? [{namespace: 'tag', label: '标签', tags: tags.slice(0, 20).map(name => ({name, keyword: name}))}]
      : [],
    mediaKind: 'novel',
    language: 'zh',
    chapters: rows,
    ...(rows.length ? {singleChapterId: rows[0].id} : {}),
  };
}


Park.register({
  key: 'alicesw',
  name: '爱丽丝书屋',
  version: '0.3.0',
  minAppVersion: '0.15.0',
  apiVersion: 2,
  engine: 'novel',
  type: 'novel',
  category: 'novel',
  color: '#8E6CEF',
  language: 'zh',
  homepage: BASE,
  description: '爱丽丝书屋：中文成人小说站，27 个分类 + 推荐/最新/三榜浏览，支持搜索、全书目录与章节阅读',
  domains: ['alicesw.com', 'www.alicesw.com'],
  linkPatterns: ['alicesw\\.com/books/(\\d+)'],
  idPattern: '^(\\d{1,12})$',
  idExample: '282978',
  imageHeaders: {Referer: BASE + '/', 'User-Agent': UA},
  network: {
    mode: 'auto',
    vpnHint: false,
    headers: {'User-Agent': UA, Referer: BASE + '/', 'Accept-Language': 'zh-CN,zh;q=0.9'},
  },
  defaultFeed: 'home',
  feeds: FEEDS.map(feed => ({
    key: feed.key,
    label: feed.label,
    ...(feed.options ? {options: feed.options} : {}),
  })),
  searchFilters: [
    {key: 'sort', label: '排序', type: 'select', default: 'relevance', values: SORT_VALUES},
    {key: 'status', label: '状态', type: 'select', default: '', values: STATUS_VALUES},
    {key: 'original', label: '来源', type: 'select', default: '', values: ORIGIN_VALUES},
  ],
  searchHint: '搜索书名、作者或简介；也可以直接粘贴 /books/ 作品链接',

  async feed(key, request = {}) {
    const feed = FEEDS.find(row => row.key === key) || FEEDS[0];
    const page = pageNumber(request.page);
    let path = feed.path;
    if (feed.paged) {
      const options = request.options || {};
      const params = [];
      if (feed.categoryId !== undefined) params.push('category=' + feed.categoryId);
      const sort = SORT_KEYS.includes(options.sort) ? options.sort : (feed.defaultSort || '');
      if (sort) params.push('sort=' + encodeURIComponent(sort));
      if (options.status === 'published' || options.status === 'completed') params.push('status=' + options.status);
      if (options.original === '1') params.push('original=1');
      if (page > 1) params.push('page=' + page);
      if (params.length) path = feed.path + '?' + params.join('&');
    }
    const doc = Park.html.parse(await getHtml(this, path));
    const items = cardsOf(doc);
    const more = items.length > 0 && hasNextPage(doc, page, feed.paged);
    return {items, page, hasNext: more, ...(more ? {cursor: String(page + 1)} : {})};
  },

  async search(request = {}) {
    const keyword = squash(request.keyword);
    const page = pageNumber(request.page);
    if (!keyword) return {items: [], page: 1, hasNext: false};
    const filters = request.filters || {};
    const params = ['q=' + encodeURIComponent(keyword)];
    if (SORT_KEYS.includes(filters.sort)) params.push('sort=' + filters.sort);
    if (filters.status === 'published' || filters.status === 'completed') params.push('status=' + filters.status);
    if (filters.original === '1') params.push('original=1');
    if (page > 1) params.push('page=' + page);
    const doc = Park.html.parse(await getHtml(this, '/search?' + params.join('&')));
    const items = cardsOf(doc);
    const more = items.length > 0 && hasNextPage(doc, page, true);
    return {items, page, hasNext: more, ...(more ? {cursor: String(page + 1)} : {})};
  },

  async detail(id) {
    return loadDetail(this, bookNoOf(id));
  },

  // novel 阅读器走这里：返回纯字符串段落
  async textChapter(id, chapterId) {
    const bookNo = bookNoOf(id);
    let chapterNo = chapterNoOf(chapterId);
    if (!chapterNo) {
      if (!bookNo) throw Park.error('NOT_FOUND', '章节为空');
      const book = await loadDetail(this, bookNo);
      if (!book.chapters || !book.chapters.length) throw Park.error('NOT_FOUND', '该作品暂无章节');
      chapterNo = book.chapters[0].id;
    }
    const value = await readChapter(this, chapterNo);
    const paragraphs = value.paragraphs;
    if (!paragraphs.length) throw Park.error('PARSE', '正文为空');
    return {
      title: value.title || chapterNo,
      paragraphs,
      blocks: value.blocks,
    };
  },

  // 兼容旧接口：部分阅读器仍会调 chapter()
  async chapter(id, chapterId) {
    const value = await this.textChapter(id, chapterId);
    return {blocks: value.blocks, content: value.blocks, paragraphs: value.paragraphs, pages: [], title: value.title};
  },

  async random() {
    const page = 1 + Math.floor(Math.random() * 80);
    let doc;
    try {
      doc = Park.html.parse(await getHtml(this, '/search?sort=latest&page=' + page));
    } catch (_) {
      doc = Park.html.parse(await getHtml(this, '/search?sort=latest'));
    }
    const items = cardsOf(doc);
    if (!items.length) throw Park.error('NOT_FOUND', '没有找到可推荐的作品');
    return items[Math.floor(Math.random() * items.length)].id;
  },

  i18n: {
    'zh-Hant': {
      '爱丽丝书屋：中文成人小说站，27 个分类 + 推荐/最新/三榜浏览，支持搜索、全书目录与章节阅读': '愛麗絲書屋：中文成人小說站，27 個分類＋推薦／最新／三榜瀏覽，支援搜尋、全書目錄與章節閱讀',
      '推荐首页': '推薦首頁', '最新更新': '最新更新', '日热榜': '日熱榜', '周热榜': '週熱榜',
      '月热榜': '月熱榜', '好评榜': '好評榜', '作品不存在或已下架': '作品不存在或已下架',
      '网络连接失败，请稍后重试': '網路連線失敗，請稍後重試', '站点返回内容为空': '網站傳回內容為空',
      '章节内容为空': '章節內容為空', '章节不存在': '章節不存在', '该作品暂无章节': '該作品暫無章節',
      '章节为空': '章節為空', '正文为空': '正文為空',
      '该章节需要登录或购买后才能阅读': '該章節需要登入或購買後才能閱讀',
      '没有找到可推荐的作品': '沒有找到可推薦的作品', '相关度': '相關度', '排序': '排序',
      '综合排序': '綜合排序', '最多阅读': '最多閱讀', '最多收藏': '最多收藏', '字数最多': '字數最多',
      '最近更新': '最近更新', '最新上架': '最新上架', '状态': '狀態', '来源': '來源', '全部': '全部',
      '原创': '原創', '已完结': '已完結',
      '阅读票据获取失败': '閱讀票據取得失敗', '章节数据无效': '章節資料無效', '章节内容解码失败': '章節內容解碼失敗',
    },
    'en': {
      '爱丽丝书屋：中文成人小说站，27 个分类 + 推荐/最新/三榜浏览，支持搜索、全书目录与章节阅读': 'Alice Library: Chinese adult fiction with 27 categories, feeds, rankings, search and full catalog',
      '推荐首页': 'Home', '最新更新': 'Latest', '日热榜': 'Daily', '周热榜': 'Weekly',
      '月热榜': 'Monthly', '好评榜': 'Top rated', '连载中': 'Ongoing', '完结': 'Completed', '停更': 'Paused',
      '作品不存在或已下架': 'This work does not exist or has been removed',
      '网络连接失败，请稍后重试': 'Network error, please try again later',
      '站点返回内容为空': 'The site returned an empty page', '章节内容为空': 'This chapter is empty',
      '章节不存在': 'Chapter not found', '该作品暂无章节': 'This work has no chapters yet',
      '章节为空': 'Chapter is empty', '正文为空': 'Chapter text is empty',
      '该章节需要登录或购买后才能阅读': 'This chapter requires sign-in or purchase',
      '没有找到可推荐的作品': 'Nothing to recommend right now', '相关度': 'Relevance', '排序': 'Sort',
      '综合排序': 'Relevance', '最多阅读': 'Most read', '最多收藏': 'Most favorited', '字数最多': 'Longest',
      '最近更新': 'Recently updated', '最新上架': 'Newest', '状态': 'Status', '来源': 'Source', '全部': 'All',
      '原创': 'Original', '已完结': 'Completed',
      '阅读票据获取失败': 'Failed to get the reader ticket', '章节数据无效': 'Invalid chapter data',
      '章节内容解码失败': 'Failed to decode chapter content',
    },
    'ja': {
      '爱丽丝书屋：中文成人小说站，27 个分类 + 推荐/最新/三榜浏览，支持搜索、全书目录与章节阅读': 'アリス書庫：中国語のアダルト小説サイト。27 分類・ランキング・検索・全目次・章読みに対応',
      '推荐首页': 'おすすめ', '最新更新': '最新', '日热榜': '日間', '周热榜': '週間',
      '月热榜': '月間', '好评榜': '高評価', '连载中': '連載中', '完结': '完結', '停更': '休載',
      '作品不存在或已下架': '作品が存在しないか削除されました',
      '网络连接失败，请稍后重试': '通信エラーです。しばらくしてからお試しください',
      '站点返回内容为空': 'サイトが空のページを返しました', '章节内容为空': 'この章は空です',
      '章节不存在': '章が存在しません', '该作品暂无章节': 'この作品にはまだ章がありません',
      '章节为空': '章が空です', '正文为空': '本文が空です',
      '该章节需要登录或购买后才能阅读': 'この章はログインまたは購入が必要です',
      '没有找到可推荐的作品': 'おすすめできる作品がありません', '相关度': '関連度', '排序': '並び替え',
      '综合排序': 'おすすめ順', '最多阅读': '読まれた順', '最多收藏': 'お気に入り順', '字数最多': '文字数順',
      '最近更新': '更新が近い', '最新上架': '新着', '状态': '状態', '来源': '出典', '全部': 'すべて',
      '原创': 'オリジナル', '已完结': '完結',
      '阅读票据获取失败': '閲覧チケットの取得に失敗しました', '章节数据无效': '章データが無効です',
      '章节内容解码失败': '章の内容を復号できませんでした',
    },
    'ko': {
      '爱丽丝书屋：中文成人小说站，27 个分类 + 推荐/最新/三榜浏览，支持搜索、全书目录与章节阅读': '앨리스 서재: 중국어 성인 소설 사이트. 27개 분류, 랭킹, 검색, 전체 목차와 장 읽기 지원',
      '推荐首页': '추천', '最新更新': '최신', '日热榜': '일간', '周热榜': '주간',
      '月热榜': '월간', '好评榜': '호평', '连载中': '연재중', '完结': '완결', '停更': '휴재',
      '作品不存在或已下架': '작품이 없거나 삭제되었습니다',
      '网络连接失败，请稍后重试': '네트워크 오류입니다. 잠시 후 다시 시도해 주세요',
      '站点返回内容为空': '사이트가 빈 페이지를 반환했습니다', '章节内容为空': '이 장은 비어 있습니다',
      '章节不存在': '장이 없습니다', '该作品暂无章节': '이 작품에는 아직 장이 없습니다',
      '章节为空': '장이 비어 있습니다', '正文为空': '본문이 비어 있습니다',
      '该章节需要登录或购买后才能阅读': '이 장은 로그인 또는 구매가 필요합니다',
      '没有找到可推荐的作品': '추천할 작품이 없습니다', '相关度': '관련도', '排序': '정렬',
      '综合排序': '종합순', '最多阅读': '많이 읽음', '最多收藏': '많이 즐겨찾기', '字数最多': '글자수 최다',
      '最近更新': '최근 업데이트', '最新上架': '최신 등록', '状态': '상태', '来源': '출처', '全部': '전체',
      '原创': '오리지널', '已完结': '완결',
      '阅读票据获取失败': '리더 티켓을 받지 못했습니다', '章节数据无效': '장 데이터가 없습니다',
      '章节内容解码失败': '장 내용을 디코딩하지 못했습니다',
    },
  },
});
})();
