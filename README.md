# 爱丽丝书屋（alicesw.com）站点插件

按 `HSwupolkt/hentaipark-site-plugins` 的 apiVersion 2 约定，为 https://www.alicesw.com 写的一个小说站适配器。

```text
alicesw-plugin/
├── index.json              # 插件清单（App 导入这个地址）
└── sites/
    └── alicesw/plugin.js   # 站点适配器
```

## 怎么用

1. 把这个目录推到你的 GitHub 仓库（公开仓库即可，App 走 raw 地址拉取）。
2. 编辑 `index.json`，把 `url` 里的 `USER/REPO` 换成你的用户名和仓库名。
3. 在 App 里导入 `index.json` 的 raw 地址：

```text
https://raw.githubusercontent.com/<你的用户名>/<仓库名>/refs/heads/main/index.json
```

如果你已经有别人的聚合索引，只想要这一条：把 `index.json` 里 `sources[0]` 整项粘到你的 `sources` 数组里即可。

## 改脚本后必须同步 sha256

App 会校验脚本哈希，`plugin.js` 改一个字节，`index.json` 里的 `sha256` 就失效了。改完重新算：

```bash
shasum -a 256 sites/alicesw/plugin.js
```

把结果填回 `index.json` 的 `sha256` 字段。`key`、`file`、`url` 三处的 slug 必须都是 `alicesw`。

## 数据来源

| 用途 | 入口 |
| --- | --- |
| 栏目 | `/`、`/search?sort=latest`、`/rankings?tab=hot&period=day\|week\|month`、`/rankings?tab=quality` |
| 搜索 | `/search?q=关键字&page=N` |
| 书详情 | `/books/{book_no}`（服务端渲染 + RSC `initialBook`） |
| 目录 | `/api/v1/books/{book_id}/chapters`（站点前端自己用的接口，一次拿全书） |
| 正文 | `/read/{chapter_no}`，段落是 `article` 里的 `div[data-indent-line]` |
| 封面 | `img.321cdn.com` 的缩略图自动回源成 `www.alicesw.com/api/v1/media/{hash}`，返回 `image/webp` |

## 已知边界

- **目录接口**：首屏只渲染前 10 章、RSC 里只有前 20 章，拿全书目录只能走站点自己的 `/api/v1`。该站 `robots.txt` 对爬虫 `Disallow: /api/`，本插件是替用户读目录的一次性请求，不做批量抓取。如果站方改了这个接口，`catalog` 会自动退回 RSC + DOM 的前 20 章，单章阅读不受影响。
- **章节返回结构**：`chapter()` 同时给了 `blocks`（文本块数组）和空的 `pages`（图片页数组）。文本小说按 `blocks` 渲染；如果你的 App 版本只认 `pages`，章节页会显示为空，需要按 App 的实际约定调整。
- **登录/付费章**：免费章直接可读；遇到需登录或购买的章节会抛 `LOGIN_REQUIRED`。
- **站点改版**：解析主要靠稳定的全局 class（`book-feature`、`featured-book`、`book-cover`、`ChapterList`）和属性（`data-indent-line`、`data-chapter-row`、`data-detail-block`），CSS Module 的哈希后缀不影响；但站点若改版式或换 Next.js 数据格式，`initialBook` 的读取可能失效（有 DOM 兜底）。

## 免责

仅供个人阅读使用。内容版权归原作者与站点所有，插件不存储、不转发任何正文。
