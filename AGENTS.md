# AGENTS.md

Cloudflare Worker（单个 ES 模块、无构建、无依赖、无 package.json）。所有运行时代码在 `src/index.js`，`src/icons.js` 只是由 `assets/favicon.svg` 生成的 base64 图标常量。部署方式只有 `wrangler deploy`。

## 硬规则

- 不要引入构建步骤、打包器、框架、npm 依赖或 `package.json`；改完直接能 `wrangler deploy`。
- `wrangler.toml` 被 gitignore，含部署环境的 account id、KV id、域名和 `BASE_URL`。不要把真实值写进任何被追踪的文件（代码、README、示例、提交信息）；新增绑定或变量时改 `wrangler.example.toml` 用占位值，并告诉用户同步到本地 `wrangler.toml`。
- 注册开关用 `env.ALLOW_REGISTRATION`（缺省开；`false`/`0`/`off`/`no` 关）：关时 `/register` GET/POST 均 403，`layout()`/`landingPage()`/`authPage()` 用参数 `regOpen` 隐藏注册入口。改动页面模板时别把注册链接写回死。
- 不把部署实例的域名写回代码：cron 用 `env.BASE_URL`，缺失时有意跳过同步而不是回退到硬编码地址。
- KV 就是数据库，key 布局（`user:` `sess:` `feed:` `rel:` `out:`；`err:` 已废弃，抓取错误写在 `rel:` 的 `error`/`errorAt` 字段。页面渲染别退回每项目两次 KV 读：free 档单次调用 50 subrequest，一个 feed 几十个项目会爆）不能随手改名或删除；改记录结构时读取端必须兼容旧记录，本项目没有迁移机制。
- 免费档 KV 每天 1000 次写。保留省写逻辑：`syncApp` 仅在签名变化时写 `rel:`，`buildFeed` 仅在 XML 变化时写 `out:`；不要改成每次全量重写。
- 预发布判定必须看机器生成的 tag（GitHub atom entry id 尾部，例如 `canary.20261217T064500Z-v1.0.6`），不能只看自由填写的 release 标题；不要把 `PRERELEASE_RE` 放宽成松散的 `\b` 匹配。
- 所有写入 HTML/XML 的用户数据必须经过 `esc()` / `cdata()`，不要直接拼进模板字符串。

## 代码地图

- `handle(request, env)` — 路由入口（图标、feed 输出、登录注册、dashboard、feed 管理页、`/api/search`、`/api/sync`、404）
- `PROVIDERS` — 5 个数据源（github / gitlab / codeberg / npm / packagist），每个含 `releases()` 和 `search()`
- `buildFeed(env, feed, origin)` — 合并条目、过滤预发布、生成 RSS 并缓存到 `out:<id>`
- `runSync(env, origin, opts)` / `syncApp(env, appKey)` — cron 每 tick 只同步 1 个应用（按时间槽轮转），再重建包含它的 feed
- `layout()` / `feedPage()` / `dashboardPage()` — 中文 UI 模板，样式在 `CSS` 常量里

## 验证（完成前必须跑）

```bash
node --check src/index.js && node --check src/icons.js   # 语法
wrangler deploy --dry-run                                # 打包 + 绑定表
```

行为改动再跑本地：

```bash
wrangler dev --port 8787 --ip 127.0.0.1                  # 后台起，等日志出现 Ready on
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/
curl --noproxy '*' -sS http://127.0.0.1:8787/cdn-cgi/local/scheduled   # 触发 cron
```

本机 curl 打回环必须带 `--noproxy '*'`；验完 kill 掉 dev server。仓库没有测试框架，不要自己引入。

## 坑

- `compatibility_date` 固定为 `2026-10-26`：本机 workerd 不接受更新日期，非必要不要改。
- 改了预发布过滤逻辑后，旧的 `out:<feedId>` 缓存不会自动重建；登录后 POST `/api/sync`（body `{"appKey":"github:<owner>/<repo>"}`）即可重建，或删掉 `out:` key 再 GET feed。KV 删写在边缘最多约 60 秒后才读到新值。
- `wrangler tail --format json` 输出是跨行 pretty-print 的多个 JSON 对象，不是每行一条。
- `background=true` 的终端不继承已 export 的环境变量（`CLOUDFLARE_API_TOKEN` 要在同一条命令里重新 export）。
