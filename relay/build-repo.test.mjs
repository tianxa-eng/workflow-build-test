// 构建仓的名字 (worker 的 BUILD_REPO) 不写死: 部署时由 build-repo.mjs 从「代码是从哪个仓库来的」推出来, cloudflare.config.ts 只调它。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildRepo, fromRemote } from "./build-repo.mjs";

test("远端地址的各种写法都认出 <账号>/<仓库>; 地址里带的凭据不留下", () => {
  for (const url of [
    "https://github.com/acme/build.git",
    "https://github.com/acme/build",
    "https://x-access-token:ghs_secret@github.com/acme/build.git",
    "git@github.com:acme/build.git",
    "ssh://git@github.com/acme/build",
    "https://github.com/acme/build/\n",
  ]) assert.equal(fromRemote(url), "acme/build", url);
});

test("不是 GitHub 的、认不出的远端: 不猜", () => {
  for (const url of ["https://gitlab.com/acme/build.git", "/tmp/build", "", "https://github.com/acme"]) assert.equal(fromRemote(url), undefined, url);
});

test("先认明说的 BUILD_REPO, 再认 GitHub Actions 的 GITHUB_REPOSITORY, 最后看 git 的 origin", () => {
  const git = () => "https://github.com/from/git.git";
  assert.equal(buildRepo({ BUILD_REPO: "said/so", GITHUB_REPOSITORY: "gha/repo" }, git), "said/so");
  assert.equal(buildRepo({ GITHUB_REPOSITORY: "gha/repo" }, git), "gha/repo");
  assert.equal(buildRepo({}, git), "from/git");
});

test("推不出来就不部署 (线上留着旧的一版), 报错写着怎么补, 不带凭据", () => {
  const noGit = () => { throw new Error("fatal: not a git repository"); };
  assert.throws(() => buildRepo({}, noGit), /推不出构建仓.*BUILD_REPO/s);
  assert.throws(() => buildRepo({}, () => "https://tok@gitlab.com/a/b"), (e) => /推不出构建仓/.test(e.message) && !e.message.includes("tok@"));
  assert.throws(() => buildRepo({ BUILD_REPO: "not a repo" }, () => ""), /BUILD_REPO/);
});

test("cloudflare.config.ts 不写死构建仓, BUILD_REPO 由 build-repo.mjs 给", () => {
  const cfg = readFileSync(new URL("./cloudflare.config.ts", import.meta.url), "utf8");
  assert.doesNotMatch(cfg, /bindings\.text\("[^"]*\/[^"]*"\)/, "BUILD_REPO 又写成了字面量");
  assert.match(cfg, /BUILD_REPO: bindings\.text\(buildRepo\(\)\)/);
});
