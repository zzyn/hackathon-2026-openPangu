import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "travel-plan-agent",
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
			// Workers 免费版可用、支持 function calling、中文思考、单价最低的模型；换模型只需改这三项
			MODEL: bindings.text("@cf/zai-org/glm-4.7-flash"),
			MODEL_LABEL: bindings.text("GLM-4.7-Flash（Cloudflare Workers AI）"),
			MODEL_SHORT: bindings.text("GLM"),
			// 一次规划会多轮调用模型，比分诊台更耗额度：每个 IP 每分钟最多 5 次
			RATE_LIMITER: bindings.rateLimit({
				namespace: "1002",
				simple: { limit: 5, period: 60 },
			}),
		},
	},
});
