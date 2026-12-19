/** 测试用：在本地模拟的 D1 中执行迁移（建表 + 种子数据），与线上 `cf d1 migrations apply` 的结果一致。 */
import { env } from "cloudflare:workers";
import migration from "../migrations/0001_schema_and_seed.sql?raw";

let applied = false;

export async function applyMigrations(): Promise<void> {
	if (applied) {
		return;
	}
	const statements = migration
		.split(/;\s*\n/)
		.map((s) => s.replaceAll(/^--.*$/gm, "").trim())
		.filter(Boolean);
	await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
	applied = true;
}
