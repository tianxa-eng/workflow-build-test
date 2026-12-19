// 转发服务 (worker.js) 的部署配置, 由 cf 读 (`cf deploy`); 步骤与要的 secret 见 README.md
import { bindings, defineConfig, triggers } from "cf/config";
import { buildRepo } from "./build-repo.mjs";

export default defineConfig({
	worker: {
		name: "src-event-relay",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "worker.js",
		observability: { enabled: true },
		// 每天一次上游升级 (15:47 UTC); 每 20 分钟自查一次 (worker.js 的 scheduled -> src-cron.yml)
		triggers: [triggers.scheduled({ schedule: "47 15 * * *" }), triggers.scheduled({ schedule: "*/20 * * * *" })],
		env: {
			BUILD_REPO: bindings.text(buildRepo()), // 本仓库: 部署时推出来, 怎么推见 build-repo.mjs
		},
	},
});
