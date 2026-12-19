// 转发服务 (Cloudflare Worker): 源仓库 (私有) 的 GitHub webhook -> 本仓库 (公开, 不计分钟) 的 src-event.yml。部署与排查见同目录 README.md。
//
// 收到 PR 开了 / 推了新提交 / 重开、推默认分支: 发 workflow_dispatch, 并立刻在源仓库那个提交上挂出 CHECKS 两条「排队中」——
// 人推完一两秒就在 PR 页上看到在跑; 发不出去时这两条直接是失败, 写着原因, 不会"什么都没出现"。之后由 src-event.yml 里源仓库的钩子接着写。
// 人在源仓库的 check 上点的 (GitHub App 的事件; 手动要做的都在那里点, 不用源仓库的 Actions, 也不用来本仓库):
//   Re-run (check_run / check_suite rerequested)   照那条 check 记的输入 (external_id) 再发一次, 只跑点的那条;
//                                                  构建失败的日志那条 (external_id 是 "build <run id>", 源仓库的 report.py 写的) 就重跑那次构建里没过的 job
//   按钮 (requested_action)                        identifier 当作 images 发一轮 manual (按钮由源仓库的 event.py 挂)
// 可能让某个 PR 变成能合的 (PR 关了、换了标签、不再是草稿; 会话写的状态变绿): 让 MERGE_SOURCE 那个源仓库看一眼 (event=merge, 规则在它的 merge.py)。
// 源仓库在某个提交上写了 ALERT_CONTEXT 这条状态: 把它的描述与链接发到 Telegram 告警群。bot 的 token 只在这里: 本仓库公开, 源仓库的 Actions 可能没有分钟。
// fork 来的 PR 不转: 那边的 run 拿着读写源仓库的 token 跑 PR 的代码。
// 定时 (cloudflare.config.ts 的 triggers): 按点起 src-cron.yml。不用 GitHub 自己的定时: 同一条每天一次的定时, 2026-12 的 14 次里晚了 4 到 20 小时才起。
//
// 它手里对源仓库只有一样权限: 写 check (那个 App 只有 Checks 权限, 读不到代码)。源仓库的名字只来自 webhook 的正文, 不写在这里 (本仓库公开);
// 哪个源仓库用路径认: webhook 的 Payload URL 是 https://<本服务>/mf -> src-event.yml 的 source=MF; 只要一条 check 的加上 ?only=verify。
//
// 环境 (cf workers secrets update; BUILD_REPO 是本仓库, 部署时由 build-repo.mjs 推出来):
//   WEBHOOK_SECRET   源仓库 webhook 与 App webhook 共用的 secret
//   DISPATCH_TOKEN   fine-grained PAT: 只给本仓库的 Actions: Read and write
//   CHECKS_APP_CLIENT_ID / CHECKS_APP_KEY   只有 Checks: Read and write 的 GitHub App 的 client ID 与一把私钥 (GitHub 下载的 PEM 原样)
//   TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID   告警用; 没给就不发
import { createHmac, createSign, timingSafeEqual } from "node:crypto";

const API = "https://api.github.com";
export const CHECKS = ["images", "verify"]; // 与 src-event.yml 的 job 同名 (tests 核)
const PR_ACTIONS = new Set(["opened", "synchronize", "reopened"]);
const MERGE_ACTIONS = new Set(["closed", "labeled", "unlabeled", "ready_for_review"]);
const MERGE_SOURCE = "MF"; // 管合并的那个源仓库 (src-event.yml 的 then-merge 也写着它)
const ALERT_CONTEXT = "告警"; // 源仓库 image_versions.py 的同名常量
const SESSION_STATUS = /^(agent |agent\/|先合并 )/; // 会话 (不经本仓库的 run) 写的状态: 变绿了没有别的事件会来说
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
    const url = new URL(request.url);
    const source = url.pathname.slice(1).toUpperCase();
    const only = url.searchParams.get("only"); // 这个源仓库只要一条 check (不出镜像的: ?only=verify)
    if (event === "status" && payload.context === ALERT_CONTEXT) return sendAlert(env, payload);
    const build = event === "check_run" && payload.action === "rerequested" && /^build (\d+)$/.exec(payload.check_run.external_id || "");
    if (build) return rerunBuild(env, build[1]);
    const token = once(() => mintChecksToken(env, payload.repository.full_name));
    const round = planPush(event, payload, source, only ? [only] : CHECKS) || planMerge(event, payload) || planButton(event, payload) || (await planRerun(event, payload, token));
    if (!round) return new Response(null, { status: 204 });
    if (round.names.length) token().catch(() => {}); // 与 dispatch 同时换 token; 换不来在 openChecks 里报
    const sent = await dispatch(env, round);
    const shown = round.names.length ? await openChecks(token, payload.repository.full_name, round, sent) : "";
    const lines = [sent.error ? `dispatch failed: ${sent.error}` : `dispatched: ${sent.url}`, ...(shown ? [`checks failed: ${shown}`] : [])];
    if (sent.error || shown) console.error(lines.join("; "));
    return new Response(lines.join("\n") + "\n", { status: sent.error ? 502 : 200 });
  },

  async scheduled(event, env) {
    const sent = await startWorkflow(env, "src-cron.yml", { daily: String(event.cron === CRONS.daily) });
    if (sent.error) throw new Error(`src-cron.yml: ${sent.error}`); // 控制台 Cron Events 里这一次是失败; 20 分钟后还有下一次
  },
};

// 一轮 = { source, event, ref, pr, base, before, pushed, names }: names 是要跑的 check; 不转的事件 null。
export function planPush(event, p, source, names = CHECKS) {
  if (!/^[A-Z]{2}$/.test(source)) return null;
  if (event === "pull_request") {
    const pr = p.pull_request;
    if (!PR_ACTIONS.has(p.action) || pr.state !== "open" || pr.head.repo?.full_name !== p.repository.full_name) return null;
    return { source, event, ref: pr.head.sha, pr: String(pr.number), base: pr.base.sha, before: "", pushed: toSeconds(pr.updated_at), names };
  }
  if (event === "push") {
    if (p.ref !== `refs/heads/${p.repository.default_branch}` || p.deleted || p.after === NO_COMMIT) return null;
    return { source, event, ref: p.after, pr: "", base: "", before: p.before === NO_COMMIT ? "" : p.before, pushed: toSeconds(p.repository.pushed_at), names };
  }
  return null;
}

// 一次合并扫描 (不看是哪个 PR: 那边每次从头看一遍)。
export function planMerge(event, p) {
  const may = (event === "pull_request" && MERGE_ACTIONS.has(p.action)) || (event === "status" && p.state === "success" && SESSION_STATUS.test(p.context));
  return may ? { source: MERGE_SOURCE, event: "merge", ref: "main", pr: "", base: "", before: "", pushed: now(), names: [] } : null;
}

// check 上的按钮: 在那个提交上发一轮 manual。
export function planButton(event, p) {
  if (event !== "check_run" || p.action !== "requested_action") return null;
  const { source } = readRound(p.check_run.external_id || "");
  return { source, event: "manual", ref: p.check_run.head_sha, pr: "", base: "", before: "", images: p.requested_action.identifier, pushed: now(), names: ["images"] };
}

// Re-run: 点一条 check 重跑那一条, 点整组重跑都没过的那几条 (没有没过的就全部)。不对应某次推送的 (如每日升级) 照它的事件从 main 再来一次。
export async function planRerun(event, p, token) {
  if (p.action !== "rerequested") return null;
  let runs = [];
  if (event === "check_run") runs = [p.check_run];
  if (event === "check_suite") {
    const got = await (await callGithub(await token(), "GET", `repos/${p.repository.full_name}/check-suites/${p.check_suite.id}/check-runs?per_page=100`)).json();
    runs = got.check_runs;
  }
  if (event === "check_run" && p.check_run.external_id && !CHECKS.includes(p.check_run.name)) {
    const { source, event: task } = readRound(p.check_run.external_id);
    return { source, event: task, ref: "main", pr: "", base: "", before: "", pushed: now(), names: [] };
  }
  const known = runs.filter((r) => CHECKS.includes(r.name) && r.external_id);
  if (!known.length) return null;
  const failed = known.filter((r) => !["success", "neutral", "skipped"].includes(r.conclusion));
  const names = [...new Set((failed.length ? failed : known).map((r) => r.name))];
  return { ...readRound(known[0].external_id), ref: known[0].head_sha, pushed: now(), names };
}

async function sendAlert(env, p) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return new Response("no telegram token: alert not sent\n", { status: 502 });
  const text = `${p.description}\n${p.target_url || ""}`;
  const resp = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", signal: AbortSignal.timeout(TRY_MS), headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
  });
  if (!resp.ok) console.error(`telegram HTTP ${resp.status}`);
  return new Response(resp.ok ? "alerted\n" : `telegram HTTP ${resp.status}\n`, { status: resp.ok ? 200 : 502 });
}

async function rerunBuild(env, id) {
  try {
    await callGithub(env.DISPATCH_TOKEN, "POST", `repos/${env.BUILD_REPO}/actions/runs/${id}/rerun-failed-jobs`);
    return new Response(`rerunning build ${id}\n`);
  } catch (e) {
    console.error(e.message);
    return new Response(`rerun failed: ${e.message}\n`, { status: 502 });
  }
}

// 记在 check 的 external_id 里, Re-run 时照它再发 (短: 只有重建不出来的那几样)
export const writeRound = (r) => [r.source, r.event, r.pr || "-", r.base || "-", r.before || "-"].join(" ");
export function readRound(text) {
  const [source, event, pr, base, before] = text.split(" ").map((v) => (v === "-" ? "" : v));
  return { source, event, pr, base, before };
}

export async function dispatch(env, round, opts) {
  const inputs = {
    source: round.source, event: round.event, ref: round.ref, short: round.ref.slice(0, 7), pr: round.pr, base: round.base, before: round.before, images: round.images || "",
    pushed: String(round.pushed), only: round.names.length === 1 && round.event !== "manual" ? round.names[0] : "",
  };
  return startWorkflow(env, "src-event.yml", inputs, opts);
}

// 从 main 起本仓库的一个 workflow, 一时的毛病重试。返回 { url } 或 { error }。
async function startWorkflow(env, file, inputs, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const deadline = Date.now() + DISPATCH_MS;
  let error = "";
  for (const wait of BACKOFF_MS) {
    if (wait) await sleep(wait);
    const left = deadline - Date.now();
    if (left < 500) break;
    try {
      const resp = await callGithub(env.DISPATCH_TOKEN, "POST", `repos/${env.BUILD_REPO}/actions/workflows/${file}/dispatches`, { ref: "main", inputs, return_run_details: true }, Math.min(left, TRY_MS));
      return { url: (await resp.json().catch(() => ({}))).html_url || `https://github.com/${env.BUILD_REPO}/actions/workflows/${file}` };
    } catch (e) {
      error = e.message;
      if (e.status >= 400 && e.status < 500 && e.status !== 429) break; // 权限、入口不在、inputs 不对: 重试也一样
    }
  }
  return { error };
}

// 在提交上挂出这一轮的 check: 发出去了是「排队中」, 没发出去是失败与原因。挂不上返回原因 (不影响已经发出去的那一轮: 钩子会自己建)。
export async function openChecks(token, repo, round, sent) {
  const shape = sent.error
    ? { status: "completed", conclusion: "failure", output: { title: `没能发到构建仓: ${sent.error.slice(0, 120)}`, summary: "这个提交没有跑检查, 也没有发构建。401/403 是转发服务的 DISPATCH_TOKEN 过期或权限不对; 404 是构建仓的 main 上没有 src-event.yml; 5xx 是 GitHub 一时的问题。修好后点上面的 Re-run。" } }
    : { status: "queued", details_url: sent.url, output: { title: "排队中: 已交给构建仓", summary: `[构建仓的这一轮](${sent.url})` } };
  try {
    const bearer = await token();
    await Promise.all(round.names.map((name) => callGithub(bearer, "POST", `repos/${repo}/check-runs`, { name, head_sha: round.ref, external_id: writeRound(round), ...shape })));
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
