# 转发服务 (src-event-relay)

Cloudflare Worker: 源仓库 (私有) 的 GitHub webhook → 本仓库的 [`src-event.yml`](../.github/workflows/src-event.yml)。收到就发, 并立刻在源仓库的那个提交上挂出
「排队中」的 check。人在源仓库里点 Re-run、点 check 上的按钮, 也经它变成本仓库的一轮; 源仓库写的告警由它发到 Telegram; 每天一次的上游升级与每 20 分钟一次的自查
也由它按点起 (GitHub 自己的定时会晚几个小时)。做什么、为什么都在 [`worker.js`](worker.js) 的文件头。

代码放在这里 (公开仓), 不放源仓库: Cloudflare 从 Git 自动部署时只需要读本仓库。源仓库的名字不写进来, 只出现在 webhook 的正文里。

| 文件 | 用途 |
|---|---|
| `worker.js` | 全部逻辑 |
| `cloudflare.config.ts` | 部署配置 (cf 读它); `vite.config.mts` 是打包, `package.json` 锁着 cf 与打包用的版本 |
| `build-repo.mjs` | 部署时推出构建仓是谁 (worker 的 `BUILD_REPO`): 先看环境变量 `BUILD_REPO`, 再看 `GITHUB_REPOSITORY`, 再看 git 的 origin; 推不出就不部署。不写死, 换账号、另建构建仓都不用改 |
| `worker.test.mjs` | 行为测试 (`node --test`), 改了由 `relay-test.yml` 跑 |

## 部署
- 手动: 在本目录 `npm ci`, 再 `npx cf deploy` (第一次先 `npx cf auth login`, 没有浏览器的机器加 `--no-browser`; 或者给 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`)。
- 自动: Cloudflare 控制台 → 这个 Worker → Settings → Builds, 连上本仓库, Root directory 填 `relay`, Deploy command 填 `npx cf deploy`; 开着非 main 分支的构建时, 那边的命令 (Non-production branch deploy command 或 Preview command) 填 `npx cf deploy --dry-run`: 只打包、核配置, 不上传。不用 `npx cf previews deploy`: 它不收带定时 (`triggers`) 的配置, 直接报错。控制台给的默认命令在这里都会失败。依赖由 Builds 自己装 (`npm clean-install`), Build command 留空。
- 只核不发: `npx cf deploy --dry-run`, 不用登录 (`relay-test.yml` 每次都跑)。
- 报 `Unknown file extension ".ts"`: 这台机器的 Node 不会直接跑 `.ts` (cf 读 `cloudflare.config.ts` 靠它)。系统包管理器装的 Node 常这样, 如 Ubuntu 软件源的 `nodejs`; `node -p process.config.variables.node_use_amaro` 打出 `false` 就是。不用换系统的 Node, 借一个官方的跑: `npx -y node@24 node_modules/cf/bin/cf deploy` (打包时 cf 起的子进程也用它)。登录与存机密不读这个文件, 在本目录以外跑、加上 `--worker src-event-relay` 即可。
- 机密 (`npx cf workers secrets update <名> --type secret_text`, 值从标准输入给或在提示里粘贴; Worker 名从 `cloudflare.config.ts` 读), 每个只存在这里一处。`cf deploy` 不动已有的机密:

| 名 | 是什么 |
|---|---|
| `WEBHOOK_SECRET` | 源仓库的 webhook 与下面那个 App 的 webhook 都填它 (`openssl rand -hex 32`) |
| `DISPATCH_TOKEN` | fine-grained PAT: 只选本仓库, 只要 Actions: Read and write。要用拥有本仓库的账号建 (协作者的账号选不到它) |
| `CHECKS_APP_CLIENT_ID` / `CHECKS_APP_KEY` | GitHub App 的 Client ID 与一把私钥 (下载的 PEM 原样)。App 的权限只有 Checks: Read and write, 装在源仓库上, 要用拥有源仓库的账号建 (私有的 App 只能装在自己账号上); 它的 webhook 填 `https://<本服务>/` (点 Re-run 与按钮经它) |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | 告警用的 bot 与群; 不给就不告警 |

- 源仓库的 webhook: Payload URL `https://<本服务>/<source 的小写>` (如 `/mf`; 不出镜像的加 `?only=verify`), Content type `application/json`, 事件选 Pull requests、Pushes 与 Statuses。

加一个源仓库: 本仓库加 secret `SRC_REPO_<SOURCE>`, 那个 App 装上它, 它挂上 webhook; 这里不用改。

## 出事时
- 某次事件没收到、没发出去: 20 分钟内自查 (`src-cron.yml`) 会补发。它整个不在: GitHub 自己的定时也起 `src-cron.yml`, 不丢事件, 但要晚几个小时。
- 源仓库的提交上两条 check 是失败, 标题「没能发到构建仓」: 标题里有 GitHub 的回应 (401/403 是 `DISPATCH_TOKEN` 过期或权限不对, 404 是 `src-event.yml` 不在 main 上)。修好后点 Re-run。
- 连 check 都没有: 看源仓库 Settings → Webhooks → Recent Deliveries 那一次的回应正文 (401 是 `WEBHOOK_SECRET` 对不上; `checks failed: …` 是 App 的私钥或安装不对), 在那里点 Redeliver 重发。
- 实时日志: `npx cf observability tail --worker src-event-relay`; 历史: 控制台 → 这个 Worker → Logs。
