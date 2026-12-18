# ReleaseFeeds

Versionfeeds.com 的自托管替代品：把多个开源项目的版本发布合成一根 RSS，跑在 Cloudflare Workers 上（免费档）。

单文件 Worker，无构建步骤，无依赖：一个 KV 名字空间存全部状态，cron 定时抓取，自带中文网页界面（注册/登录、建 feed、搜索添加项目、导入依赖文件、复制订阅地址）。

## 组成

- `src/index.js` — 全部代码（路由、登录、RSS 生成、5 个数据源的抓取、定时同步）
- `wrangler.example.toml` — 配置样例：KV 绑定 `KV`、cron `*/5 * * * *`、`BASE_URL`

数据都在 KV 里：

| key | 内容 |
| --- | --- |
| `user:<email>` | 用户（盐 + SHA-256 哈希） |
| `sess:<sid>` | 会话（30 天） |
| `feed:<uuid>` | feed 配置：标题/描述/应用列表/是否含预发布 |
| `rel:<provider>:<id>` | 单个应用最近抓到的发布记录（最多 20 条）；抓取失败时同一对象上带 `error`/`errorAt` 字段（写进同一 key，避免每项目多一次 KV 读） |
| `out:<feed uuid>` | 生成好的 RSS XML（内容不变时不重写，省 KV 写配额） |

## 数据源

- GitHub：`https://github.com/<owner>/<repo>/releases.atom`，没有 release 时退回 `tags.atom`
- GitLab：`https://gitlab.com/<path>/-/releases.atom`
- Codeberg：`https://codeberg.org/<owner>/<repo>/releases.atom`
- npm：registry packument，按 `time` 排序
- Packagist：`https://repo.packagist.org/p2/<vendor>/<name>.json`

预发布判定看版本/tag 里的标记（alpha、beta、rc、preview、dev、canary、nightly 等），GitHub 的 tag 从 entry id 里取，不依赖自由填写的 release 标题；feed 关掉「包含预发布」时这些条目会被过滤掉。

## 定时同步

cron 每 5 分钟跑一次，按时间槽轮转（`Math.floor(Date.now()/300000) % apps.length`）只同步 **一个** 应用，
再重建包含它的 feed —— 这样单次调用 CPU 远低于免费档 10ms 上限。15 个应用的完整一轮约 75 分钟。
没有游标 key，不需要为游标消耗 KV 写。

## 部署

```bash
# 1. 建 KV 名字空间，记下输出里的 id
wrangler kv namespace create releasefeeds

# 2. 复制配置并填入 id；BASE_URL 改成你部署后的公开地址
cp wrangler.example.toml wrangler.toml
$EDITOR wrangler.toml

# 3. 部署（首次部署后地址会打印在输出里，回填 BASE_URL 再部署一次）
wrangler deploy
```

- 本地账密体系只认 KV 里的用户，没有初始化账号：部署完直接打开首页注册即可
- 要关闭注册：在 `[vars]` 里设 `ALLOW_REGISTRATION = "false"`，`/register` 会返回 403 且页面隐藏注册入口（默认开启）
- `BASE_URL` 必须设置，否则 cron 会跳过同步（RSS 里的自链接需要它）
- 想用自己的域名：取消 `wrangler.toml` 里 `routes` 的注释，改成你的域名，同名 zone 需已托管在同一个 Cloudflare 账号下

本地调试：`wrangler dev --port 8787 --ip 127.0.0.1`，触发 cron：`curl http://127.0.0.1:8787/cdn-cgi/local/scheduled`。

兼容日期 `2026-10-26` 是本机 workerd 能接受的上限，`wrangler dev` 会拒绝更新的日期。

## 手动同步

登录后 POST `/api/sync`，body `{"count":1,"start":0}`：`start` 指定应用下标（不传则按时间槽选）。

## License

MIT
