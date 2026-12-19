import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "smart-ticket-triage",
		compatibilityDate: "2026-12-16",
		entrypoint,
		// /api/* 交给 Worker，其余请求直接返回静态页面（来自 ../code/static，见 vite.config.ts）
		assets: {
			runWorkerFirst: ["/api/*"],
		},
		observability: {
			enabled: true,
			logs: { enabled: true },
		},
		env: {
			// Workers AI 没有本地模拟，cf dev 时也调用远程模型（同样消耗每日免费额度）
			AI: bindings.ai({ dev: { remote: true } }),
			// Workers 免费版可用、中文推理、单价最低的模型；换模型只需改这三项
			MODEL: bindings.text("@cf/zai-org/glm-4.7-flash"),
			MODEL_LABEL: bindings.text("GLM-4.7-Flash（Cloudflare Workers AI）"),
			MODEL_SHORT: bindings.text("GLM"),
			// 每个 IP 每分钟最多 10 次分诊请求，保护每日免费额度
			RATE_LIMITER: bindings.rateLimit({
				namespace: "1001",
				simple: { limit: 10, period: 60 },
			}),
		},
	},
});
