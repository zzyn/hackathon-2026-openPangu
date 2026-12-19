import workersLint from "@cloudflare/oxlint-config/vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [cloudflare()],
	// 前端为 Next.js 静态导出（cd ../code/web && pnpm build），与 Python 版共用同一份产物
	publicDir: "../code/web/out",
	fmt: { useTabs: true },
	lint: {
		extends: [workersLint],
		env: workersLint.env,
		ignorePatterns: workersLint.ignorePatterns,
		options: { typeAware: true, typeCheck: true },
		overrides: [
			{
				// 工具结果、页面确认字段与 Python 版的 dict 一一对应，本就是任意 JSON（读取时用 prop() 收窄），
				// 因此允许 Record<string, unknown>；filter().map() 链式写法与 Python 列表推导一一对应，便于对照
				files: ["src/**", "test/**"],
				rules: {
					"quality/no-unsafe-dictionary-type": "off",
					"quality/no-array-filter-map": "off",
				},
			},
			{
				// `import * as entrypoint` lets defineConfig infer the Worker's types.
				// cf only reads the entrypoint's path and doesn't load the module.
				files: ["cloudflare.config.ts"],
				rules: { "import/no-namespace": "off" },
			},
			{
				// Workers Logs captures console output from the Worker.
				files: ["src/**"],
				rules: {
					"no-console": ["error", { allow: ["log", "warn", "error"] }],
				},
			},
		],
	},
});
