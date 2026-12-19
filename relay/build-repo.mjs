// 构建仓 (worker 的 BUILD_REPO) 是谁: 部署时推出来, 不写死。换了账号、另建一个构建仓, 都不用改这里。
//   1. 环境变量 BUILD_REPO (要指到别处时才给, 例: Workers Builds 的 Build variables)
//   2. GITHUB_REPOSITORY (在 GitHub Actions 里跑时就是本仓库)
//   3. 本目录所在 git 仓库 origin 的地址 (手动部署的检出、Workers Builds 的检出)
// 都没有就报错: 不部署, 线上留着旧的一版。
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const NAME = /^[\w.-]+\/[\w.-]+$/;

export function fromRemote(url) {
  const m = /^(?:https?:\/\/(?:[^@/]*@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(url).trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

function originUrl() {
  const cwd = fileURLToPath(new URL(".", import.meta.url));
  return execFileSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

export function buildRepo(env = process.env, git = originUrl) {
  for (const key of ["BUILD_REPO", "GITHUB_REPOSITORY"]) {
    if (!env[key]) continue;
    if (!NAME.test(env[key])) throw new Error(`${key}=${JSON.stringify(env[key])} 不是 <账号>/<仓库>`);
    return env[key];
  }
  let url = "";
  try { url = git(); } catch { /* 不在 git 检出里 */ }
  const repo = fromRemote(url);
  if (repo) return repo;
  throw new Error("推不出构建仓: 不在 GitHub 仓库的 git 检出里 (origin 不是 github.com 的地址), 也没有 GITHUB_REPOSITORY。在 GitHub 上的检出里部署, 或给环境变量 BUILD_REPO=<账号>/<仓库>");
}
