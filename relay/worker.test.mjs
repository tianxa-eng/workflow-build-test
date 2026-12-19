// worker.js 的行为: 签名、转哪些事件、先发再挂「排队中」、发不出去时 PR 上看得见、Re-run 照原来的输入再发。不联网 (fetch 换成假的)。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import worker, { CHECKS, CRONS, dispatch, planPush, readRound, writeRound } from "./worker.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const REPO = "o/private-name";
const ENV = { WEBHOOK_SECRET: "s3cret", DISPATCH_TOKEN: "tok", BUILD_REPO: "t/build", CHECKS_APP_CLIENT_ID: "7", CHECKS_APP_KEY: privateKey };
const [A, B, C] = ["a", "b", "c"].map((x) => x.repeat(40));
const RUN = "https://github.com/t/build/actions/runs/42";
const repository = { full_name: REPO, default_branch: "main", pushed_at: 1765440000 };
const pull = (action, extra = {}) => ({
  action, repository,
  pull_request: { number: 7, state: "open", updated_at: "2025-12-11T08:00:00Z", head: { sha: C, ref: "secret-branch", repo: { full_name: REPO } }, base: { sha: B }, ...extra },
});
const push = (extra = {}) => ({ repository, ref: "refs/heads/main", before: A, after: C, deleted: false, ...extra });

function send(event, payload, { secret = ENV.WEBHOOK_SECRET, path = "/mf" } = {}) {
  const body = JSON.stringify(payload);
  const sig = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  return worker.fetch(new Request(`https://relay.example${path}`, { method: "POST", body, headers: { "X-GitHub-Event": event, "X-Hub-Signature-256": sig } }), ENV);
}

// 假的 GitHub: 记下每次调用; answers 里按路径的一段给出 [状态码, 正文] (没给就是成功)
function fakeGithub(answers = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const path = url.replace("https://api.github.com/", "");
    calls.push({ method: init.method, path, token: init.headers.Authorization.slice(7), body: init.body ? JSON.parse(init.body) : null });
    const hit = Object.entries(answers).find(([part]) => path.includes(part));
    const [status, body] = hit ? (Array.isArray(hit[1][0]) ? hit[1][Math.min(calls.filter((c) => c.path.includes(hit[0])).length, hit[1].length) - 1] : hit[1])
      : path.endsWith("/dispatches") ? [200, { html_url: RUN }] : path.endsWith("/installation") ? [200, { id: 99 }] : path.endsWith("/access_tokens") ? [201, { token: "app-token" }] : [201, {}];
    return new Response(JSON.stringify(body ?? {}), { status });
  };
  return calls;
}
const checksOf = (calls) => calls.filter((c) => c.path === `repos/${REPO}/check-runs`).map((c) => c.body);

test("PR 开了、推了新的、重开都转; 别的动作、关了的、fork 来的不转", () => {
  for (const action of ["opened", "synchronize", "reopened"]) {
    assert.deepEqual(planPush("pull_request", pull(action), "MF"), { source: "MF", event: "pull_request", ref: C, pr: "7", base: B, before: "", pushed: 1765440000, names: CHECKS });
  }
  assert.equal(planPush("pull_request", pull("closed"), "MF"), null);
  assert.equal(planPush("pull_request", pull("labeled"), "MF"), null);
  assert.equal(planPush("pull_request", pull("synchronize", { state: "closed" }), "MF"), null);
  const fork = pull("opened");
  fork.pull_request.head.repo = { full_name: "someone/fork" };
  assert.equal(planPush("pull_request", fork, "MF"), null, "fork 的代码不能拿着源仓库的 token 跑");
  assert.equal(planPush("pull_request", pull("opened"), "../X"), null, "路径不是两个字母的 source");
});

test("只要一条 check 的源仓库: 只挂、只跑那一条", async () => {
  const calls = fakeGithub();
  await send("pull_request", pull("opened"), { path: "/ma?only=verify" });
  const { inputs } = calls.find((c) => c.path.endsWith("/dispatches")).body;
  assert.deepEqual([inputs.source, inputs.only, checksOf(calls).map((c) => c.name)], ["MA", "verify", ["verify"]]);
});

test("推默认分支转, 带推之前的头; 别的分支、删分支、别的事件不转", () => {
  const round = planPush("push", push(), "MF");
  assert.deepEqual([round.event, round.ref, round.before, round.pushed], ["push", C, A, 1765440000]);
  assert.equal(planPush("push", push({ before: "0".repeat(40) }), "MF").before, "");
  assert.equal(planPush("push", push({ ref: "refs/heads/feature" }), "MF"), null, "分支的推送由它的 PR 事件转");
  assert.equal(planPush("push", push({ deleted: true, after: "0".repeat(40) }), "MF"), null);
  assert.equal(planPush("issues", { repository }, "MF"), null);
});

test("发到构建仓的 src-event.yml, 并在源仓库的提交上挂出两条排队中", async () => {
  const calls = fakeGithub();
  const resp = await send("pull_request", pull("synchronize"));
  assert.equal(resp.status, 200);
  const [sent] = calls.filter((c) => c.path.endsWith("/dispatches"));
  assert.equal(sent.path, "repos/t/build/actions/workflows/src-event.yml/dispatches");
  assert.equal(sent.token, "tok");
  assert.deepEqual(sent.body.inputs, { source: "MF", event: "pull_request", ref: C, short: C.slice(0, 7), pr: "7", base: B, before: "", images: "", pushed: "1765440000", only: "" });
  assert.doesNotMatch(JSON.stringify(sent.body), /private-name|secret-branch/, "inputs 在公开的 run 页上看得见: 不带源仓库与分支的名字");
  const checks = checksOf(calls);
  assert.deepEqual(checks.map((c) => [c.name, c.status, c.head_sha, c.details_url]), CHECKS.map((n) => [n, "queued", C, RUN]));
  assert.ok(calls.filter((c) => c.path.endsWith("check-runs")).every((c) => c.token === "app-token"));
  const mint = calls.find((c) => c.path.endsWith("/access_tokens"));
  assert.deepEqual(mint.body, { repositories: ["private-name"], permissions: { checks: "write" } }, "token 收到一个仓库、一样权限");
  const [head, claims, sig] = mint.token.split(".");
  assert.ok(createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(createPublicKey(publicKey), sig, "base64url"), "App 的 JWT 用下载的 PKCS#1 私钥签得对");
  assert.equal(JSON.parse(Buffer.from(claims, "base64url")).iss, "7");
});

test("签名不对、ping、不转的事件、GET 都不发", async () => {
  const calls = fakeGithub();
  assert.equal((await send("push", push(), { secret: "wrong" })).status, 401);
  assert.equal((await send("ping", { zen: "x", repository })).status, 200);
  assert.equal((await send("pull_request", pull("edited"))).status, 204);
  assert.equal((await send("status", { repository, context: "public-build/x", state: "success" })).status, 204);
  assert.equal((await send("check_run", { action: "completed", repository, check_run: {} })).status, 204);
  assert.equal((await worker.fetch(new Request("https://relay.example/mf"), ENV)).status, 405);
  assert.equal(calls.length, 0);
});

test("发不出去: PR 上两条都是失败并写着原因, webhook 页也是红的", async () => {
  const calls = fakeGithub({ "/dispatches": [401, { message: "Bad credentials" }] });
  const resp = await send("push", push());
  assert.equal(resp.status, 502);
  assert.equal(calls.filter((c) => c.path.endsWith("/dispatches")).length, 1, "4xx 重试也一样, 不重试");
  const checks = checksOf(calls);
  assert.deepEqual(checks.map((c) => [c.name, c.conclusion]), CHECKS.map((n) => [n, "failure"]));
  assert.match(checks[0].output.title, /^没能发到构建仓: HTTP 401 actions\/workflows\/src-event\.yml\/dispatches: .*Bad credentials/);
});

test("5xx 重试到成; 挂不上排队中不影响已发出去的那一轮, 回应里也不带源仓库的名字", async () => {
  const waits = [];
  let calls = fakeGithub({ "/dispatches": [[502, {}], [503, {}], [200, { html_url: RUN }]] });
  const round = { ...planPush("push", push(), "MF") };
  assert.deepEqual(await dispatch(ENV, round, { sleep: async (ms) => void waits.push(ms) }), { url: RUN });
  assert.deepEqual([calls.length, waits], [3, [300, 1000]]);
  calls = fakeGithub({ "check-runs": [403, { message: "no" }] });
  const resp = await send("push", push());
  assert.equal(resp.status, 200);
  const text = await resp.text();
  assert.match(text, /checks failed: HTTP 403 check-runs/);
  assert.doesNotMatch(text, /private-name/);
});

test("Re-run 一条: 照那条 check 记的输入再发, 只跑它, 立刻又是排队中", async () => {
  const before = planPush("pull_request", pull("opened"), "MF");
  const external_id = writeRound(before);
  assert.ok(external_id.length < 120);
  assert.deepEqual(readRound(external_id), { source: "MF", event: "pull_request", pr: "7", base: B, before: "" });
  const calls = fakeGithub();
  await send("check_run", { action: "rerequested", repository, check_run: { name: "verify", head_sha: C, external_id, conclusion: "failure" } }, { path: "/" });
  const { inputs } = calls.find((c) => c.path.endsWith("/dispatches")).body;
  assert.deepEqual([inputs.source, inputs.event, inputs.ref, inputs.pr, inputs.base, inputs.only], ["MF", "pull_request", C, "7", B, "verify"]);
  assert.deepEqual(checksOf(calls).map((c) => [c.name, c.status, c.external_id]), [["verify", "queued", external_id]]);
});

test("Re-run 整组: 重跑没过的那几条, 都过了就全部重跑; 别的 App 的 check 不认", async () => {
  const external_id = writeRound(planPush("push", push(), "MF"));
  const runs = (verify) => [{ name: "images", head_sha: C, external_id, conclusion: "success" }, { name: "verify", head_sha: C, external_id, conclusion: verify }, { name: "x 日志", head_sha: C, external_id: "", conclusion: "neutral" }];
  for (const [verify, names] of [["failure", ["verify"]], ["success", CHECKS]]) {
    const calls = fakeGithub({ "/check-suites/5/check-runs": [200, { check_runs: runs(verify) }] });
    await send("check_suite", { action: "rerequested", repository, check_suite: { id: 5, head_sha: C } }, { path: "/" });
    assert.deepEqual(checksOf(calls).map((c) => c.name), names);
    assert.equal(calls.find((c) => c.path.endsWith("/dispatches")).body.inputs.before, A);
  }
});

test("构建失败的日志那条点 Re-run: 重跑那次构建里没过的 job, 不起新的一轮", async () => {
  const calls = fakeGithub();
  const check_run = { name: "public-build/k3s 日志", head_sha: C, external_id: "build 42", conclusion: "neutral" };
  assert.equal((await send("check_run", { action: "rerequested", repository, check_run }, { path: "/" })).status, 200);
  assert.deepEqual(calls.map((c) => [c.method, c.path, c.token]), [["POST", "repos/t/build/actions/runs/42/rerun-failed-jobs", "tok"]]);
  fakeGithub({ "/rerun-failed-jobs": [403, { message: "This workflow is already running" }] });
  const resp = await send("check_run", { action: "rerequested", repository, check_run }, { path: "/" });
  assert.deepEqual([resp.status, /already running/.test(await resp.text())], [502, true]);
});

test("可能让 PR 变成能合的: 让管合并的源仓库看一眼, 不在提交上挂东西", async () => {
  for (const [event, payload] of [["pull_request", pull("closed")], ["pull_request", pull("unlabeled")], ["status", { repository, context: "agent 改动已全部推送", state: "success" }], ["status", { repository, context: "先合并 x#3", state: "success" }]]) {
    const calls = fakeGithub();
    assert.equal((await send(event, payload, { path: "/mn" })).status, 200);
    const { inputs } = calls.find((c) => c.path.endsWith("/dispatches")).body;
    assert.deepEqual([inputs.source, inputs.event, inputs.ref, calls.length], ["MF", "merge", "main", 1]);
  }
  assert.equal((await send("status", { repository, context: "agent 改动已全部推送", state: "pending" })).status, 204);
});

test("check 上的按钮: 在那个提交上发一轮 manual, images 又是排队中", async () => {
  const external_id = writeRound(planPush("push", push(), "MF"));
  const calls = fakeGithub();
  await send("check_run", { action: "requested_action", repository, requested_action: { identifier: "release-refresh" }, check_run: { name: "images", head_sha: C, external_id } }, { path: "/" });
  const { inputs } = calls.find((c) => c.path.endsWith("/dispatches")).body;
  assert.deepEqual([inputs.source, inputs.event, inputs.ref, inputs.images, inputs.only], ["MF", "manual", C, "release-refresh", ""]);
  assert.deepEqual(checksOf(calls).map((c) => [c.name, c.status]), [["images", "queued"]]);
});

test("每日升级那条点 Re-run: 从 main 再来一次", async () => {
  const calls = fakeGithub();
  await send("check_run", { action: "rerequested", repository, check_run: { name: "每日升级", head_sha: C, external_id: "MF daily - - -", conclusion: "failure" } }, { path: "/" });
  const { inputs } = calls.find((c) => c.path.endsWith("/dispatches")).body;
  assert.deepEqual([inputs.source, inputs.event, inputs.ref, checksOf(calls).length], ["MF", "daily", "main", 0]);
});

test("源仓库写的告警状态发到 Telegram; 没配 token 时 webhook 页是红的", async () => {
  const payload = { repository, context: "告警", state: "success", description: "构建失败: x @ abc · 原因", target_url: "https://github.com/o/r/runs/1" };
  const sent = [];
  globalThis.fetch = async (url, init) => (sent.push([url, JSON.parse(init.body)]), new Response("{}"));
  Object.assign(ENV, { TELEGRAM_BOT_TOKEN: "bot", TELEGRAM_CHAT_ID: "-1" });
  assert.equal((await send("status", payload)).status, 200);
  assert.deepEqual(sent, [["https://api.telegram.org/botbot/sendMessage", { chat_id: "-1", text: "构建失败: x @ abc · 原因\nhttps://github.com/o/r/runs/1" }]]);
  delete ENV.TELEGRAM_BOT_TOKEN;
  assert.equal((await send("status", payload)).status, 502);
});

test("两条 check 的名字就是 src-event.yml 的两个 job, 发的 inputs 它都声明了", async () => {
  const yml = readFileSync(new URL("../.github/workflows/src-event.yml", import.meta.url), "utf8");
  for (const name of CHECKS) assert.match(yml, new RegExp(`^  ${name}:$`, "m"));
  const declared = [...yml.slice(yml.indexOf("inputs:"), yml.indexOf("\npermissions:")).matchAll(/^      (\w+):/gm)].map((m) => m[1]);
  const calls = fakeGithub();
  await send("push", push());
  assert.deepEqual(Object.keys(calls.find((c) => c.path.endsWith("/dispatches")).body.inputs).sort(), declared.sort(), "多给一个没声明的 input, GitHub 整个拒绝 (422)");
});

test("定时: 按点起 src-cron.yml, 每天一次的那条是上游升级; 没起成, 控制台里是失败", async () => {
  const crons = [...readFileSync(new URL("./cloudflare.config.ts", import.meta.url), "utf8").matchAll(/schedule: "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(crons.includes(CRONS.daily), "cloudflare.config.ts 的 triggers 与 worker.js 的 CRONS 对不上: 上游升级再也不会跑");
  const calls = fakeGithub();
  for (const cron of crons) await worker.scheduled({ cron }, ENV);
  assert.deepEqual(calls.map((c) => [c.path, c.token, c.body.ref, c.body.inputs]), crons.map((cron) => ["repos/t/build/actions/workflows/src-cron.yml/dispatches", "tok", "main", { daily: String(cron === CRONS.daily) }]));
  const yml = readFileSync(new URL("../.github/workflows/src-cron.yml", import.meta.url), "utf8");
  assert.match(yml, /^      daily:$/m, "多给一个没声明的 input, GitHub 整个拒绝 (422)");
  fakeGithub({ "/dispatches": [403, { message: "no" }] });
  await assert.rejects(worker.scheduled({ cron: CRONS.daily }, ENV), /src-cron\.yml: HTTP 403/);
});

test("部署工具只用 cf: 本目录与 workflow 里不再有 Wrangler (它的配置、依赖、命令都不认 cloudflare.config.ts)", () => {
  const here = new URL("./", import.meta.url), flows = new URL("../.github/workflows/", import.meta.url);
  assert.ok(!existsSync(new URL("wrangler.toml", here)), "wrangler.toml 还在: cf 不读它, 改了也不生效");
  const files = [
    ...readdirSync(here).filter((f) => f !== "worker.test.mjs" && /\.(js|mjs|ts|mts|json|md|toml)$/.test(f)).map((f) => new URL(f, here)),
    ...readdirSync(flows).map((f) => new URL(f, flows)),
  ];
  const left = files.filter((u) => /wrangler/i.test(readFileSync(u, "utf8"))).map((u) => u.pathname.split("/").slice(-2).join("/"));
  assert.deepEqual(left, [], "还提到 Wrangler");
});
