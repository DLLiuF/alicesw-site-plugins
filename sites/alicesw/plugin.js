(function () {
'use strict';

// 爱丽丝书屋（www.alicesw.com）：Next.js App Router 小说站，页面均为服务端渲染。
//
// 列表：/search?q= 关键字搜索、/search?sort=latest 最新、/search?tag= 标签、
//       /rankings?tab=hot&period=day|week|month 热度榜、/rankings?tab=quality 好评榜。
// 书页：/books/{book_no}，RSC 数据（self.__next_f.push）里带 initialBook（含内部 book_id）
//       与 initialChapters；首屏目录只渲染前 10 章、RSC 里也只有前 20 章。
// 目录：站点自身前端用的 /api/v1/books/{book_id}/chapters，一次请求返回全书章节，
//       这是唯一能拿全目录的入口（失败时回退 RSC + DOM 前 20 章，不影响单章阅读）。
// 正文：/read/{chapter_no} 服务端渲染，段落节点是 article 内的 div[data-indent-line]。
const BASE = 'https://www.alicesw.com';
const UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36';
const PAGE_SIZE = 30;
const CATALOG_PAGE_SIZE = 1000;
const TTL = 10 * 60 * 1000;
const LIMIT = 16;

const FEEDS = [
  {key: 'home', label: '推荐首页', path: '/', paged: false},
  {key: 'latest', label: '最新更新', path: '/search?sort=latest', paged: true},
  {key: 'day', label: '日热榜', path: '/rankings?tab=hot&period=day', paged: false},
  {key: 'week', label: '周热榜', path: '/rankings?tab=hot&period=week', paged: false},
  {key: 'month', label: '月热榜', path: '/rankings?tab=hot&period=month', paged: false},
  {key: 'quality', label: '好评榜', path: '/rankings?tab=quality', paged: false},
];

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

function remember(key, value) {
  catalogs.delete(key);
  catalogs.set(key, value);
  while (catalogs.size > LIMIT) catalogs.delete(catalogs.keys().next().value);
  return value;
}

async function getHtml(app, path) {
  let html;
  try {
    html = await app.http.text(BASE + path, {
      timeout: 25000,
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
  const author = textOf(box.querySelector('.book-feature__author')) || labelled(metaNode, '作者');
  const category = textOf(box.querySelector('.book-meta__category')) || labelled(metaNode, '分类');
  const statusHit = /(连载中|已完结|完结|停更)/.exec(metaText);
  const status = textOf(box.querySelector('.book-meta__status')).replace(/^·\s*/, '') ||
    (statusHit ? statusHit[1] : '');
  const wordHit = /(\d+(?:\.\d+)?万字|\d+字)/.exec(metaText);
  const words = textOf(box.querySelector('.book-meta__words')).replace(/^·\s*/, '') ||
    (wordHit ? wordHit[1] : '');
  const subtitle = [author, category, [words, status].filter(Boolean).join(' · ')]
    .filter(Boolean).join(' · ') || metaText;
  const names = [];
  Array.from(box.querySelectorAll('.work-tag, [data-tag="true"]')).forEach(node => {
    const label = squash(attr(node, 'title')) || textOf(node);
    if (label && !names.includes(label)) names.push(label);
  });
  return {
    id,
    title,
    subtitle,
    cover,
    coverAspect: 0.71,
    mediaKind: 'article',
    url: BASE + '/books/' + id,
    tags: names.length
      ? [{namespace: 'tag', label: '标签', tags: names.slice(0, 12).map(name => ({name, keyword: name}))}]
      : [],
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

function chapterRows(book) {
  const rows = Array.isArray(book && book.initialChapters) ? book.initialChapters : [];
  const out = [];
  for (const row of rows) {
    const id = String((row && (row.chapter_no || row.id)) || '');
    const title = squash(row && (row.display_title || row.title));
    if (/^\d+$/.test(id) && title) out.push({id, title});
  }
  return out;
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

// 站点前端自己用的目录接口，一次拿全书；失败时调用方用 RSC/DOM 的前 20 章兜底。
async function catalogOf(app, internalId, fallback) {
  const numeric = Number(internalId) || 0;
  if (!numeric) return fallback;
  const key = 'catalog:' + numeric;
  const hit = catalogs.get(key);
  if (hit && Date.now() - hit.time < TTL) return hit.rows;
  const rows = [];
  const seen = new Set();
  // 长书可能被服务端截断，按页续取，直到没有新行或凑齐总章数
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
  remember(key, {time: Date.now(), rows});
  return rows;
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

async function readChapter(app, chapterNo) {
  const key = 'chapter:' + chapterNo;
  const hit = chapters.get(key);
  if (hit && Date.now() - hit.time < TTL) return hit.value;
  const html = await getHtml(app, '/read/' + chapterNo);
  const doc = Park.html.parse(html);
  const article = doc.querySelector('article') || doc.querySelector('[data-indent-line]');
  const blocks = article ? blocksOf(article) : [];
  if (!blocks.length) {
    if (/登录后|本章未完|购买本章|付费阅读/.test(html)) throw Park.error('LOGIN_REQUIRED', '该章节需要登录或购买后才能阅读');
    throw Park.error('PARSE', '章节内容为空');
  }
  const title = textOf(doc.querySelector('header h2, h2[data-zh-skip], h2'));
  const value = {title, blocks};
  chapters.delete(key);
  chapters.set(key, {time: Date.now(), value});
  while (chapters.size > LIMIT) chapters.delete(chapters.keys().next().value);
  return value;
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

Park.register({
  key: 'alicesw',
  name: '爱丽丝书屋',
  version: '0.1.0',
  minAppVersion: '0.13.3',
  apiVersion: 2,
  type: 'article',
  category: 'feed',
  color: '#8E6CEF',
  language: 'zh',
  homepage: BASE,
  description: '爱丽丝书屋：中文成人小说站，支持推荐/最新/三榜浏览、关键字与标签搜索、全书目录与章节阅读',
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
  feeds: FEEDS.map(feed => ({key: feed.key, label: feed.label})),
  searchFilters: [{
    key: 'sort', label: '排序', type: 'select', default: 'relevance',
    values: [{value: 'relevance', label: '相关度'}, {value: 'latest', label: '最新更新'}],
  }],
  searchHint: '搜索书名、作者或简介；也可以直接粘贴 /books/ 作品链接',

  async feed(key, request = {}) {
    const feed = FEEDS.find(row => row.key === key) || FEEDS[0];
    const page = pageNumber(request.page);
    let path = feed.path;
    if (feed.paged && page > 1) path += (path.indexOf('?') < 0 ? '?' : '&') + 'page=' + page;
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
    if (filters.sort === 'latest') params.push('sort=latest');
    if (page > 1) params.push('page=' + page);
    const doc = Park.html.parse(await getHtml(this, '/search?' + params.join('&')));
    const items = cardsOf(doc);
    const more = items.length > 0 && hasNextPage(doc, page, true);
    return {items, page, hasNext: more, ...(more ? {cursor: String(page + 1)} : {})};
  },

  async detail(id) {
    const bookNo = squash(id);
    if (!/^\d{1,12}$/.test(bookNo)) throw Park.error('NOT_FOUND', '作品不存在或已下架');
    const {doc, book} = await bookPage(this, bookNo);
    const heading = doc.querySelector('h1[data-zh-skip], h1');
    const ogTitle = doc.querySelector('meta[property="og:title"]');
    const ogImage = doc.querySelector('meta[property="og:image"]');
    const title = squash(book.title) || textOf(heading) || attr(ogTitle, 'content');
    if (!title) throw Park.error('NOT_FOUND', '作品不存在或已下架');

    const coverNode = doc.querySelector('.book-cover img, img[alt="' + title.replace(/"/g, '') + '"]');
    const cover = mediaAbs(book.cover_url) || (coverNode ? mediaAbs(attr(coverNode, 'src')) : '') || mediaAbs(attr(ogImage, 'content'));
    const author = squash(book.author_name) || textOf(doc.querySelector('a[href*="scope=author"]'));
    const category = squash(book.category_name) || textOf(doc.querySelector('a[href^="/search?category="]'));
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
      Array.from(doc.querySelectorAll('a[href^="/search?tag="]')).forEach(node => addTag(attr(node, 'title') || textOf(node)));
    }

    const fallback = chapterRows(book);
    const domRows = chapterRowsOfDom(doc);
    if (domRows.length > fallback.length) fallback.push(...domRows);
    const rows = await catalogOf(this, book.id, dedupeRows(fallback));

    let content = [];
    if (rows.length) {
      try {
        content = (await readChapter(this, rows[0].id)).blocks;
      } catch (_) {
        content = [];
      }
    }

    return {
      id: bookNo,
      title,
      subtitle: [author, category, [words, status].filter(Boolean).join(' · ')].filter(Boolean).join(' · '),
      cover,
      coverAspect: 0.71,
      mediaKind: 'article',
      language: 'zh',
      description: summary,
      url: BASE + '/books/' + bookNo,
      authors: author ? [author] : [],
      ...(words ? {wordCount: Number(book.total_words) || 0} : {}),
      ...(book.created_at ? {publishedAt: String(book.created_at).slice(0, 10)} : {}),
      ...(book.updated_at ? {updatedAt: String(book.updated_at).slice(0, 10)} : {}),
      views: Number(book.views_count) || 0,
      likes: Number(book.favorites_count) || 0,
      tags: tags.length
        ? [{namespace: 'tag', label: '标签', tags: tags.slice(0, 20).map(name => ({name, keyword: name}))}]
        : [],
      chapters: rows,
      content,
    };
  },

  async chapter(id, chapterId) {
    const bookNo = squash(id);
    let chapterNo = squash(chapterId);
    if (!chapterNo || chapterNo === '_') {
      const rows = await this.detail(bookNo).then(book => book.chapters, () => []);
      if (!rows.length) throw Park.error('NOT_FOUND', '该作品暂无章节');
      chapterNo = rows[0].id;
    }
    if (!/^\d{1,14}$/.test(chapterNo)) throw Park.error('NOT_FOUND', '章节不存在');
    const value = await readChapter(this, chapterNo);
    return {blocks: value.blocks, content: value.blocks, pages: [], title: value.title};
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
      '爱丽丝书屋：中文成人小说站，支持推荐/最新/三榜浏览、关键字与标签搜索、全书目录与章节阅读': '愛麗絲書屋：中文成人小說站，支援推薦／最新／三榜瀏覽、關鍵字與標籤搜尋、全書目錄與章節閱讀',
      '推荐首页': '推薦首頁', '最新更新': '最新更新', '日热榜': '日熱榜', '周热榜': '週熱榜',
      '月热榜': '月熱榜', '好评榜': '好評榜', '作品不存在或已下架': '作品不存在或已下架',
      '网络连接失败，请稍后重试': '網路連線失敗，請稍後重試', '站点返回内容为空': '網站傳回內容為空',
      '章节内容为空': '章節內容為空', '章节不存在': '章節不存在', '该作品暂无章节': '該作品暫無章節',
      '该章节需要登录或购买后才能阅读': '該章節需要登入或購買後才能閱讀',
      '没有找到可推荐的作品': '沒有找到可推薦的作品', '相关度': '相關度', '排序': '排序',
    },
    'en': {
      '爱丽丝书屋：中文成人小说站，支持推荐/最新/三榜浏览、关键字与标签搜索、全书目录与章节阅读': 'Alice Library: Chinese adult fiction with feeds, rankings, search, full catalog and chapter reading',
      '推荐首页': 'Home', '最新更新': 'Latest', '日热榜': 'Daily', '周热榜': 'Weekly',
      '月热榜': 'Monthly', '好评榜': 'Top rated', '连载中': 'Ongoing', '完结': 'Completed', '停更': 'Paused',
      '作品不存在或已下架': 'This work does not exist or has been removed',
      '网络连接失败，请稍后重试': 'Network error, please try again later',
      '站点返回内容为空': 'The site returned an empty page', '章节内容为空': 'This chapter is empty',
      '章节不存在': 'Chapter not found', '该作品暂无章节': 'This work has no chapters yet',
      '该章节需要登录或购买后才能阅读': 'This chapter requires sign-in or purchase',
      '没有找到可推荐的作品': 'Nothing to recommend right now', '相关度': 'Relevance', '排序': 'Sort',
    },
    'ja': {
      '爱丽丝书屋：中文成人小说站，支持推荐/最新/三榜浏览、关键字与标签搜索、全书目录与章节阅读': 'アリス書庫：中国語のアダルト小説サイト。ランキング・検索・全目次・章読みに対応',
      '推荐首页': 'おすすめ', '最新更新': '最新', '日热榜': '日間', '周热榜': '週間',
      '月热榜': '月間', '好评榜': '高評価', '连载中': '連載中', '完结': '完結', '停更': '休載',
      '作品不存在或已下架': '作品が存在しないか削除されました',
      '网络连接失败，请稍后重试': '通信エラーです。しばらくしてからお試しください',
      '站点返回内容为空': 'サイトが空のページを返しました', '章节内容为空': 'この章は空です',
      '章节不存在': '章が存在しません', '该作品暂无章节': 'この作品にはまだ章がありません',
      '该章节需要登录或购买后才能阅读': 'この章はログインまたは購入が必要です',
      '没有找到可推荐的作品': 'おすすめできる作品がありません', '相关度': '関連度', '排序': '並び替え',
    },
    'ko': {
      '爱丽丝书屋：中文成人小说站，支持推荐/最新/三榜浏览、关键字与标签搜索、全书目录与章节阅读': '앨리스 서재: 중국어 성인 소설 사이트. 추천, 랭킹, 검색, 전체 목차와 장 읽기 지원',
      '推荐首页': '추천', '最新更新': '최신', '日热榜': '일간', '周热榜': '주간',
      '月热榜': '월간', '好评榜': '호평', '连载中': '연재중', '完结': '완결', '停更': '휴재',
      '作品不存在或已下架': '작품이 없거나 삭제되었습니다',
      '网络连接失败，请稍后重试': '네트워크 오류입니다. 잠시 후 다시 시도해 주세요',
      '站点返回内容为空': '사이트가 빈 페이지를 반환했습니다', '章节内容为空': '이 장은 비어 있습니다',
      '章节不存在': '장이 없습니다', '该作品暂无章节': '이 작품에는 아직 장이 없습니다',
      '该章节需要登录或购买后才能阅读': '이 장은 로그인 또는 구매가 필요합니다',
      '没有找到可推荐的作品': '추천할 작품이 없습니다', '相关度': '관련도', '排序': '정렬',
    },
  },
});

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
})();
