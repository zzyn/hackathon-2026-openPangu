import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "autoplan",
		compatibilityDate: "2026-12-16",
		entrypoint,
		// /api/* 交给 Worker，其余请求返回前端静态文件（Next.js 静态导出，见 vite.config.ts）
		assets: {
			runWorkerFirst: ["/api/*"],
			htmlHandling: "auto-trailing-slash",
			notFoundHandling: "404-page",
		},
		observability: {
			enabled: true,
			logs: { enabled: true },
		},
		env: {
			// SQLite 数据库：表结构与种子数据见 migrations/（由 scripts/build_d1_seed.py 从 Python 版生成）
			DB: bindings.d1({ name: "autoplan" }),
			// Workers AI 没有本地模拟，cf dev 时也调用远程模型（同样消耗每日免费额度）
			AI: bindings.ai({ dev: { remote: true } }),
			// Workers 免费版可用、支持 function calling、中文思考、单价最低的模型；换模型只需改这三项
			MODEL: bindings.text("@cf/zai-org/glm-4.7-flash"),
			MODEL_LABEL: bindings.text("GLM-4.7-Flash（Cloudflare Workers AI）"),
			MODEL_SHORT: bindings.text("GLM"),
			// 一次规划会多轮调用模型且工具结果较长，比差旅 Agent 更耗额度：每个 IP 每分钟最多 3 次
			RATE_LIMITER: bindings.rateLimit({
				namespace: "1003",
				simple: { limit: 3, period: 60 },
			}),
			// 高德 Web 服务 Key 与数字签名私钥：用 `cf workers secrets update` 存入，值不出现在代码与仓库中
			AMAP_KEY: bindings.secret(),
			AMAP_SECRET: bindings.secret(),
		},
		// 每 15 分钟分批刷新高德路程矩阵（缺失或超过一个月的才调用接口，平时基本不发请求）
		triggers: [triggers.scheduled({ schedule: "*/15 * * * *" })],
	},
});
