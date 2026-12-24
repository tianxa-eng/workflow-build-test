// 转发服务 (Cloudflare Worker): 源仓库 (私有) 的 GitHub webhook -> 本仓库 (公开, 不计分钟) 的 run.yml。部署与排查见同目录 README.md。
//
// 只传话, 不认得流水线怎么走: 起哪一种 job、它的参数是什么意思都在 MA 的 tools/pipeline/jobs.py。这里知道的只有 "哪些事件值得起一轮" (planEvent):
//   PR 开了 / 推了新提交 / 重开、推默认分支   CHECKS 每条一轮, 并立刻在源仓库那个提交上挂出「排队中」—— 人推完一两秒就在 PR 页上看到在跑;
//                                             发不出去时它直接是失败, 写着原因, 不会"什么都没出现"。之后由那一轮接着写
//   可能让某个 PR 变成能合、或不能合的        合并那一轮 (PR 的任何变化; 会话写的状态变绿)
//   人在源仓库的 check 上点的 (App 的事件; 手动要做的都在那里点, 不用源仓库的 Actions, 也不用来本仓库)
//     Re-run     照那条 check 记着的 (external_id) 原样再发一轮; 点整组重跑的是没过的那几条
//     按钮       同上, 另把按钮的 identifier 当作 asked 带上
//   在某个提交上写了 ALERT_CONTEXT 这条状态   把它的描述与链接发到 Telegram 告警群。bot 的 token 只在这里: 本仓库公开, 源仓库的 Actions 可能没有分钟
//   到点 (cloudflare.config.ts 的 triggers)   tick 那一轮。不用 GitHub 自己的定时: 同一条每天一次的, 2026-12 的 14 次里晚了 4 到 20 小时才起
// fork 来的 PR 不转: 那一轮拿着读源仓库的 token 跑 PR 的代码。
//
// 它手里对源仓库只有一样权限: 写 check (那个 App 只有 Checks 权限, 读不到代码)。源仓库的名字只来自 webhook 的正文, 不写在这里 (本仓库公开);
// 哪个源仓库用路径认: webhook 的 Payload URL 是 https://<本服务>/mf -> source=MF。
//
// 环境 (cf workers secrets update; BUILD_REPO 是本仓库, 部署时由 build-repo.mjs 推出来):
//   WEBHOOK_SECRET   源仓库 webhook 与 App webhook 共用的 secret
//   DISPATCH_TOKEN   fine-grained PAT: 只给本仓库的 Actions: Read and write
//   CHECKS_APP_CLIENT_ID / CHECKS_APP_KEY   只有 Checks: Read and write 的 GitHub App 的 client ID 与一把私钥 (GitHub 下载的 PEM 原样)
//   TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID   告警用; 没给就不发
import { createHmac, createSign, timingSafeEqual } from "node:crypto";

const API = "https://api.github.com";
// 下面五个与 MA 的 tools/pipeline/ 约好 (names.py 与 jobs.py), 够不着那份代码, 只能照抄
export const CHECKS = ["verify", "images"]; // 推一次就有的 check, 也是 job 的名字
const ALERT_CONTEXT = "告警";
const SESSION_STATUS = /^(agent |agent\/|先合并 )/; // 会话写的状态: 变绿了没有别的事件会来说
const ANY_SOURCE = "MF"; // 不属于某一个源仓库的那几轮记在它名下
const MERGE = { source: ANY_SOURCE, job: "merge", args: "{}", title: "merge", group: "merge", timeout: "30", follow: "failed" };

const PUSHED_ACTIONS = new Set(["opened", "synchronize", "reopened"]);
const MERGE_ACTIONS = new Set([...PUSHED_ACTIONS, "closed", "labeled", "unlabeled", "ready_for_review"]);
const NO_COMMIT = "0".repeat(40);
export const CRONS = { daily: "47 15 * * *" }; // cloudflare.config.ts 的 triggers 里每天一次的那条; 别的都是自查 (导出的要是对象: Workers 的运行时不收字符串)
// GitHub 等 webhook 的回应最多 10 秒: 发 dispatch 连重试最多 DISPATCH_MS, 再留一次 TRY_MS 给挂 check
const TRY_MS = 3000;
const DISPATCH_MS = 6500;
const BACKOFF_MS = [0, 300, 1000];

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("only POST\n", { status: 405 });
    const body = await request.text();
    if (!isSigned(env.WEBHOOK_SECRET, body, request.headers.get("X-Hub-Signature-256") || "")) {
      return new Response("bad signature\n", { status: 401 });
    }
    const event = request.headers.get("X-GitHub-Event") || "";
    if (event === "ping") return new Response("pong\n");
    const payload = JSON.parse(body);
    if (event === "status" && payload.context === ALERT_CONTEXT) return sendAlert(env, payload);
    const repo = payload.repository.full_name;
    const token = once(() => mintChecksToken(env, repo));
    const rounds = event === "check_suite" ? await planSuite(payload, token) : planEvent(event, payload, new URL(request.url).pathname.slice(1).toUpperCase());
    if (!rounds.length) return new Response(null, { status: 204 });
    if (rounds.some((r) => r.sha)) token().catch(() => {}); // 与 dispatch 同时换 token; 换不来在 openCheck 里报
    const results = await Promise.all(rounds.map(async (round) => {
      const sent = await startRun(env, round.inputs);
      const shown = round.sha ? await openCheck(token, repo, round, sent) : "";
      return [sent.error ? `dispatch failed: ${sent.error}` : `dispatched: ${sent.url}`, ...(shown ? [`check failed: ${shown}`] : [])];
    }));
    const lines = results.flat(), bad = lines.filter((l) => !l.startsWith("dispatched"));
    if (bad.length) console.error(bad.join("; "));
    return new Response(lines.join("\n") + "\n", { status: bad.some((l) => l.startsWith("dispatch failed")) ? 502 : 200 });
  },

  async scheduled(event, env) {
    const daily = event.cron === CRONS.daily;
    const sent = await startRun(env, { source: ANY_SOURCE, job: "tick", args: JSON.stringify(daily ? { daily: "1" } : {}), title: daily ? "tick daily" : "tick", group: daily ? "daily" : "tick", timeout: "30", follow: "" });
    if (sent.error) throw new Error(`run.yml: ${sent.error}`); // 控制台 Cron Events 里这一次是失败; 20 分钟后还有下一次
  },
};

// 一轮 = { inputs, sha }: inputs 是 run.yml 的; 有 sha 的在那个提交上挂一条叫 inputs.job 的「排队中」。
export function planEvent(event, p, source) {
  if (event === "pull_request") return [...planPush(event, p, source), ...(MERGE_ACTIONS.has(p.action) ? [{ inputs: MERGE }] : [])];
  if (event === "push") return planPush(event, p, source);
  if (event === "status") return p.state === "success" && SESSION_STATUS.test(p.context) ? [{ inputs: MERGE }] : [];
  if (event !== "check_run" || !p.check_run.external_id) return [];
  if (p.action === "rerequested") return [repeatCheck(p.check_run)];
  if (p.action === "requested_action") return [repeatCheck(p.check_run, { event: "manual", asked: p.requested_action.identifier })];
  return [];
}

function planPush(event, p, source) {
  if (!/^[A-Z]{2}$/.test(source)) return [];
  let ref, args, pushed;
  if (event === "pull_request") {
    const pr = p.pull_request;
    if (!PUSHED_ACTIONS.has(p.action) || pr.state !== "open" || pr.head.repo?.full_name !== p.repository.full_name) return [];
    ref = pr.head.sha, args = { pr: String(pr.number) }, pushed = pr.updated_at;
  } else {
    if (p.ref !== `refs/heads/${p.repository.default_branch}` || p.deleted || p.after === NO_COMMIT) return [];
    ref = p.after, args = p.before === NO_COMMIT ? {} : { before: p.before }, pushed = p.repository.pushed_at;
  }
  return CHECKS.map((job) => ({
    sha: ref,
    inputs: {
      source, job, args: JSON.stringify({ event, ref, ...args, pushed: String(toSeconds(pushed)) }),
      title: [source, ref.slice(0, 7), ...(args.pr ? [`PR#${args.pr}`] : []), job].join(" "), group: "", timeout: "30", follow: "always",
    },
  }));
}

// 点整组重跑: 没过的那几条 (没有没过的就全部)。别的 App 的不认。
async function planSuite(p, token) {
  if (p.action !== "rerequested") return [];
  const { check_runs: runs } = await (await callGithub(await token(), "GET", `repos/${p.repository.full_name}/check-suites/${p.check_suite.id}/check-runs?per_page=100`)).json();
  const known = runs.filter((r) => CHECKS.includes(r.name) && r.external_id);
  const failed = known.filter((r) => !["success", "neutral", "skipped"].includes(r.conclusion));
  return (failed.length ? failed : known).map((r) => repeatCheck(r));
}

// 照一条 check 记着的再发一轮。extra: 参数里改掉的几样。不是每次推送都有的 (构建的日志、每日升级) 不挂「排队中」: 那一轮自己会写。
function repeatCheck(check, extra = {}) {
  const inputs = readExternalId(check.external_id, check.head_sha, { ...extra, pushed: String(now()) });
  return { inputs, ...(CHECKS.includes(check.name) ? { sha: check.head_sha } : {}) };
}

// check 的 external_id = 起那一轮的 inputs (空的与 pushed 省掉, 那个提交写成 "@"): 点 Re-run 时照它再发。写法与 jobs.py 的 to_external_id 一样。
export function writeExternalId(inputs, sha) {
  const { pushed, ...args } = JSON.parse(inputs.args);
  const told = { ...inputs, args: dropEmpty(args) };
  return JSON.stringify(dropEmpty(told)).replaceAll(sha, "@");
}
export function readExternalId(text, sha, extra) {
  const { source, job, args = {}, title, group = "", timeout = "30", follow = "", arches } = JSON.parse(text.replaceAll("@", sha));
  return { source, job, args: JSON.stringify({ ...args, ...extra }), title, group, timeout, follow, ...(arches && { arches }) }; // arches: 上次起了几种架构的机器, 重跑也要起齐
}
const dropEmpty = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v));

async function sendAlert(env, p) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return new Response("no telegram token: alert not sent\n", { status: 502 });
  const text = `${p.description}\n${p.target_url || ""}`;
  const resp = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", signal: AbortSignal.timeout(TRY_MS), headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
  });
  if (!resp.ok) console.error(`telegram HTTP ${resp.status}`);
  return new Response(resp.ok ? "alerted\n" : `telegram HTTP ${resp.status}\n`, { status: resp.ok ? 200 : 502 });
}

// 从 main 起本仓库的 run.yml, 一时的毛病重试。返回 { url } 或 { error }。
export async function startRun(env, inputs, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const deadline = Date.now() + DISPATCH_MS;
  let error = "";
  for (const wait of BACKOFF_MS) {
    if (wait) await sleep(wait);
    const left = deadline - Date.now();
    if (left < 500) break;
    try {
      const resp = await callGithub(env.DISPATCH_TOKEN, "POST", `repos/${env.BUILD_REPO}/actions/workflows/run.yml/dispatches`, { ref: "main", inputs, return_run_details: true }, Math.min(left, TRY_MS));
      return { url: (await resp.json().catch(() => ({}))).html_url || `https://github.com/${env.BUILD_REPO}/actions/workflows/run.yml` };
    } catch (e) {
      error = e.message;
      if (e.status >= 400 && e.status < 500 && e.status !== 429) break; // 权限、入口不在、inputs 不对: 重试也一样
    }
  }
  return { error };
}

// 在提交上挂出这一轮的 check: 发出去了是「排队中」, 没发出去是失败与原因。挂不上返回原因 (不影响已经发出去的那一轮: 它会自己建)。
async function openCheck(token, repo, round, sent) {
  const shape = sent.error
    ? { status: "completed", conclusion: "failure", output: { title: `没能发到构建仓: ${sent.error.slice(0, 120)}`, summary: "这一项没有跑。401/403 是转发服务的 DISPATCH_TOKEN 过期或权限不对; 404 是构建仓的 main 上没有 run.yml; 5xx 是 GitHub 一时的问题。修好后点上面的 Re-run。" } }
    : { status: "queued", details_url: sent.url, output: { title: "排队中: 已交给构建仓", summary: `[构建仓的这一轮](${sent.url})` } };
  try {
    await callGithub(await token(), "POST", `repos/${repo}/check-runs`, { name: round.inputs.job, head_sha: round.sha, external_id: writeExternalId(round.inputs, round.sha), ...shape });
    return "";
  } catch (e) {
    return e.message;
  }
}

// 以 App 的身份换一个只能写这个仓库的 check 的 token (一小时)。
export async function mintChecksToken(env, repo) {
  const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: String(env.CHECKS_APP_CLIENT_ID) })}`;
  const jwt = `${head}.${createSign("RSA-SHA256").update(head).sign(env.CHECKS_APP_KEY, "base64url")}`;
  const installation = await (await callGithub(jwt, "GET", `repos/${repo}/installation`)).json();
  const body = { repositories: [repo.split("/")[1]], permissions: { checks: "write" } };
  return (await (await callGithub(jwt, "POST", `app/installations/${installation.id}/access_tokens`, body)).json()).token;
}

async function callGithub(token, method, path, body, timeout = TRY_MS) {
  const resp = await fetch(`${API}/${path}`, {
    method,
    signal: AbortSignal.timeout(timeout),
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "src-event-relay" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (resp.ok) return resp;
  // 路径里有源仓库的名字: 报错只带接口那一段 (这段话会进 webhook 的回应与 Worker 的日志)
  throw Object.assign(new Error(`HTTP ${resp.status} ${path.replace(/^repos\/[^/]+\/[^/]+\//, "")}: ${(await resp.text()).slice(0, 160)}`), { status: resp.status });
}

function isSigned(secret, body, header) {
  if (!secret) return false;
  const want = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const got = Buffer.from(header);
  return want.length === got.length && timingSafeEqual(want, got);
}

const now = () => Math.floor(Date.now() / 1000);
const toSeconds = (t) => (typeof t === "number" ? t : Math.floor(Date.parse(t || "") / 1000) || now());

function once(make) {
  let made;
  return () => (made ??= make());
}
