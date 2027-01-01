// worker.js 的行为: 签名、转哪些事件、先发再挂「排队中」、发不出去时 PR 上看得见、Re-run 照原来的输入再发。不联网 (fetch 换成假的)。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import worker, { CHECKS, CRONS, planEvent, readExternalId, startRun, writeExternalId } from "./worker.js";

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
const runsOf = (calls) => calls.filter((c) => c.path.endsWith("/dispatches")).map((c) => c.body.inputs);
const jobsOf = (calls) => runsOf(calls).map((i) => i.job).sort();
const checksOf = (calls) => calls.filter((c) => c.path === `repos/${REPO}/check-runs`).map((c) => c.body);

test("PR 开了、推了新的、重开: 每条 check 一轮, 另看一眼合并; 关了的、fork 来的不跑", () => {
  for (const action of ["opened", "synchronize", "reopened"]) {
    const rounds = planEvent("pull_request", pull(action), "MF");
    assert.deepEqual(rounds.map((r) => [r.inputs.job, r.sha]), [["verify", C], ["images", C], ["merge", undefined]]);
    assert.deepEqual(rounds[0].inputs, {
      source: "MF", job: "verify", args: JSON.stringify({ event: "pull_request", ref: C, pr: "7", pushed: "1765440000" }), title: "MF ccccccc PR#7 verify", group: "", timeout: "30", follow: "always",
    });
  }
  const fork = pull("opened");
  fork.pull_request.head.repo = { full_name: "someone/fork" };
  for (const [p, source, why] of [[pull("closed"), "MF"], [pull("labeled"), "MF"], [pull("synchronize", { state: "closed" }), "MF"], [fork, "MF", "fork 的代码不能拿着源仓库的 token 跑"], [pull("opened"), "../X", "路径不是两个字母的 source"]]) {
    assert.deepEqual(planEvent("pull_request", p, source).map((r) => r.inputs.job), ["merge"], why);
  }
  assert.deepEqual(planEvent("pull_request", pull("edited"), "MF"), []);
});

test("推默认分支转, 带推之前的头; 别的分支、删分支、别的事件不转", () => {
  const args = (p) => JSON.parse(planEvent("push", p, "MF")[0].inputs.args);
  assert.deepEqual(args(push()), { event: "push", ref: C, before: A, pushed: "1765440000" });
  assert.equal("before" in args(push({ before: "0".repeat(40) })), false);
  for (const p of [push({ ref: "refs/heads/feature" }), push({ deleted: true, after: "0".repeat(40) })]) assert.deepEqual(planEvent("push", p, "MF"), []);
  assert.deepEqual(planEvent("issues", { repository }, "MF"), []);
});

test("发到构建仓的 run.yml, 并在源仓库的提交上挂出两条排队中", async () => {
  const calls = fakeGithub();
  const resp = await send("pull_request", pull("synchronize"), { path: "/mf?only=verify" }); // 从前的参数还留在 webhook 的地址里: 不认它
  assert.equal(resp.status, 200);
  const sent = calls.filter((c) => c.path.endsWith("/dispatches"));
  assert.ok(sent.every((c) => c.path === "repos/t/build/actions/workflows/run.yml/dispatches" && c.token === "tok" && c.body.ref === "main"));
  assert.deepEqual(jobsOf(calls), ["images", "merge", "verify"]);
  assert.doesNotMatch(JSON.stringify(sent), /private-name|secret-branch/, "公开的 run 页上看得见: 不带源仓库与分支的名字");
  const checks = checksOf(calls);
  assert.deepEqual(checks.map((c) => [c.name, c.status, c.head_sha, c.details_url]), CHECKS.map((n) => [n, "queued", C, RUN]));
  assert.ok(calls.filter((c) => c.path.endsWith("check-runs")).every((c) => c.token === "app-token"));
  const mints = calls.filter((c) => c.path.endsWith("/access_tokens"));
  assert.deepEqual(mints.map((c) => c.body), [{ repositories: ["private-name"], permissions: { checks: "write" } }], "只换一次; token 收到一个仓库、一样权限");
  const [head, claims, sig] = mints[0].token.split(".");
  assert.ok(createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(createPublicKey(publicKey), sig, "base64url"), "App 的 JWT 用下载的 PKCS#1 私钥签得对");
  assert.equal(JSON.parse(Buffer.from(claims, "base64url")).iss, "7");
});

test("签名不对、ping、不转的事件、GET 都不发", async () => {
  const calls = fakeGithub();
  assert.equal((await send("push", push(), { secret: "wrong" })).status, 401);
  assert.equal((await send("ping", { zen: "x", repository })).status, 200);
  assert.equal((await send("pull_request", pull("edited"))).status, 204);
  assert.equal((await send("status", { repository, context: "build/x", state: "success" })).status, 204);
  assert.equal((await send("check_run", { action: "completed", repository, check_run: {} })).status, 204);
  assert.equal((await worker.fetch(new Request("https://relay.example/mf"), ENV)).status, 405);
  assert.equal(calls.length, 0);
});

test("发不出去: PR 上两条都是失败并写着原因, webhook 页也是红的", async () => {
  const calls = fakeGithub({ "/dispatches": [401, { message: "Bad credentials" }] });
  const resp = await send("push", push());
  assert.equal(resp.status, 502);
  assert.equal(calls.filter((c) => c.path.endsWith("/dispatches")).length, CHECKS.length, "4xx 重试也一样, 不重试");
  const checks = checksOf(calls);
  assert.deepEqual(checks.map((c) => [c.name, c.conclusion]), CHECKS.map((n) => [n, "failure"]));
  assert.match(checks[0].output.title, /^没能发到构建仓: HTTP 401 actions\/workflows\/run\.yml\/dispatches: .*Bad credentials/);
});

test("5xx 重试到成; 挂不上排队中不影响已发出去的那一轮, 回应里也不带源仓库的名字", async () => {
  const waits = [];
  let calls = fakeGithub({ "/dispatches": [[502, {}], [503, {}], [200, { html_url: RUN }]] });
  assert.deepEqual(await startRun(ENV, planEvent("push", push(), "MF")[0].inputs, { sleep: async (ms) => void waits.push(ms) }), { url: RUN });
  assert.deepEqual([calls.length, waits], [3, [300, 1000]]);
  calls = fakeGithub({ "check-runs": [403, { message: "no" }] });
  const resp = await send("push", push());
  assert.equal(resp.status, 200);
  const text = await resp.text();
  assert.match(text, /check failed: HTTP 403 check-runs/);
  assert.doesNotMatch(text, /private-name/);
});

test("check 记着的那一串: 与流水线那边写的一样 (jobs.py 的 to_external_id; 它的测试里是同样的两个例子), 读回来能原样再发", () => {
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  const [verify] = planEvent("pull_request", pull("opened", { head: { sha: a, repo: { full_name: REPO } } }), "MF");
  assert.equal(writeExternalId(verify.inputs, a), '{"source":"MF","job":"verify","args":{"event":"pull_request","ref":"@","pr":"7"},"title":"MF aaaaaaa PR#7 verify","timeout":"30","follow":"always"}');
  const images = planEvent("push", push({ before: b, after: a }), "MN")[1];
  assert.equal(writeExternalId(images.inputs, a), `{"source":"MN","job":"images","args":{"event":"push","ref":"@","before":"${b}"},"title":"MN aaaaaaa images","timeout":"30","follow":"always"}`);
  assert.deepEqual(readExternalId(writeExternalId(verify.inputs, a), a, { pushed: "1765440000" }), verify.inputs);
});

const [VERIFY, IMAGES] = planEvent("pull_request", pull("opened"), "MF").map((r) => r.inputs && writeExternalId(r.inputs, C));
const withoutTime = ({ args, ...rest }) => { const { pushed, ...more } = JSON.parse(args); assert.ok(Number(pushed) > 1765440000, "从点下去算起"); return { ...rest, args: more }; };

test("Re-run 一条: 照它记着的再发, 只跑它, 立刻又是排队中; 另记着的 (验的是哪个 main) 不带", async () => {
  const calls = fakeGithub();
  const external_id = JSON.stringify({ ...JSON.parse(VERIFY), main: A, again: "1" });
  await send("check_run", { action: "rerequested", repository, check_run: { name: "verify", head_sha: C, external_id, conclusion: "failure" } }, { path: "/" });
  assert.deepEqual(runsOf(calls).map(withoutTime), [{ source: "MF", job: "verify", args: { event: "pull_request", ref: C, pr: "7" }, title: "MF ccccccc PR#7 verify", group: "", timeout: "30", follow: "always" }]);
  assert.deepEqual(checksOf(calls).map((c) => [c.name, c.status, c.external_id]), [["verify", "queued", VERIFY]]);
});

test("Re-run 整组: 重跑没过的那几条, 都过了就全部重跑; 别的 App 的 check 不认", async () => {
  const runs = (verify) => [{ name: "images", head_sha: C, external_id: IMAGES, conclusion: "success" }, { name: "verify", head_sha: C, external_id: VERIFY, conclusion: verify }, { name: "x 日志", head_sha: C, external_id: "", conclusion: "neutral" }];
  for (const [verify, names] of [["failure", ["verify"]], ["success", ["images", "verify"]]]) {
    const calls = fakeGithub({ "/check-suites/5/check-runs": [200, { check_runs: runs(verify) }] });
    await send("check_suite", { action: "rerequested", repository, check_suite: { id: 5, head_sha: C } }, { path: "/" });
    assert.deepEqual([checksOf(calls).map((c) => c.name).sort(), jobsOf(calls)], [names, names]);
  }
});

test("构建失败的日志、每日升级那条点 Re-run: 照它记着的再来一轮, 那一轮自己会写, 不挂排队中", async () => {
  const build = { source: "MF", job: "build", args: { ref: "@", name: "k3s", code: "k3", attempt: "1" }, title: "MF ccccccc k3", group: "build-MF-@-k3", timeout: "300", follow: "always", arches: '["amd64", "arm64"]' };
  const daily = { source: "MF", job: "daily", title: "MF daily", group: "daily-MF", timeout: "30", follow: "failed" };
  for (const [name, told] of [["build/k3s 日志", build], ["每日升级", daily]]) {
    const calls = fakeGithub();
    assert.equal((await send("check_run", { action: "rerequested", repository, check_run: { name, head_sha: C, external_id: JSON.stringify(told), conclusion: "neutral" } }, { path: "/" })).status, 200);
    assert.deepEqual(runsOf(calls).map(withoutTime), [JSON.parse(JSON.stringify({ args: {}, ...told }).replaceAll("@", C))]);
    assert.equal(checksOf(calls).length, 0);
  }
});

test("check 上的按钮: 照 images 那一轮再发, 带上点的是哪个", async () => {
  const calls = fakeGithub();
  await send("check_run", { action: "requested_action", repository, requested_action: { identifier: "release" }, check_run: { name: "images", head_sha: C, external_id: IMAGES } }, { path: "/" });
  assert.deepEqual(runsOf(calls).map(withoutTime).map((i) => [i.source, i.job, i.args]), [["MF", "images", { event: "manual", ref: C, pr: "7", asked: "release" }]]);
  assert.deepEqual(checksOf(calls).map((c) => [c.name, c.status]), [["images", "queued"]]);
});

test("可能让 PR 变成能合、或不能合的: 起合并那一轮, 不在提交上挂东西", async () => {
  for (const [event, payload] of [["pull_request", pull("closed")], ["pull_request", pull("unlabeled")], ["status", { repository, context: "agent 改动已全部推送", state: "success" }], ["status", { repository, context: "先合并 x#3", state: "success" }]]) {
    const calls = fakeGithub();
    assert.equal((await send(event, payload, { path: "/mn" })).status, 200);
    assert.deepEqual([runsOf(calls).map((i) => [i.source, i.job, i.group]), calls.length], [[["MF", "merge", "merge"]], 1], "哪个源仓库来的都一样: 排在同一组里");
  }
  assert.equal((await send("status", { repository, context: "agent 改动已全部推送", state: "pending" })).status, 204);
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

test("发的 inputs 都是 run.yml 声明了的, 而它不认得任何一种 job (verify 与 trial 除外: 它们不给别的凭据)", async () => {
  const yml = readFileSync(new URL("../.github/workflows/run.yml", import.meta.url), "utf8");
  const declared = [...yml.slice(yml.indexOf("inputs:"), yml.indexOf("  schedule:")).matchAll(/^      (\w+):/gm)].map((m) => m[1]);
  const calls = fakeGithub();
  await send("pull_request", pull("opened"));
  const again = readExternalId('{"source":"MF","job":"build","title":"x","arches":"[]"}', C, {});
  for (const inputs of [...runsOf(calls), again]) assert.deepEqual(Object.keys(inputs).filter((name) => !declared.includes(name)), [], "多给一个没声明的 input, GitHub 整个拒绝 (422)");
  assert.deepEqual([...new Set([...yml.matchAll(/inputs\.job [!=]= '(\w+)'/g)].map((m) => m[1]))], ["verify", "trial"]);
  const isolated = yml.slice(yml.indexOf("\n  verify:"), yml.indexOf("\n  run:"));
  const given = [...isolated.matchAll(/secrets\.(\w+)|github\.token|permissions:/g)].map((m) => m[1] ?? m[0]);
  assert.deepEqual([...new Set(given)].sort(), ["CHECKS_APP_CLIENT_ID", "CHECKS_APP_KEY", "PAT_FOR_SRC_GD_DEV"], "跑的是没审过的代码: 推镜像的、起别的 run 的都不能发到那台机器上");
});

test("定时: 按点起 tick, 每天一次的那条带着 daily; 没起成, 控制台里是失败", async () => {
  const crons = [...readFileSync(new URL("./cloudflare.config.ts", import.meta.url), "utf8").matchAll(/schedule: "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(crons.includes(CRONS.daily), "cloudflare.config.ts 的 triggers 与 worker.js 的 CRONS 对不上: 上游升级再也不会跑");
  const calls = fakeGithub();
  for (const cron of crons) await worker.scheduled({ cron }, ENV);
  assert.deepEqual(runsOf(calls).map((i) => [i.job, i.args, i.group]), crons.map((cron) => (cron === CRONS.daily ? ["tick", '{"daily":"1"}', "daily"] : ["tick", "{}", "tick"])));
  fakeGithub({ "/dispatches": [403, { message: "no" }] });
  await assert.rejects(worker.scheduled({ cron: CRONS.daily }, ENV), /run\.yml: HTTP 403/);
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
