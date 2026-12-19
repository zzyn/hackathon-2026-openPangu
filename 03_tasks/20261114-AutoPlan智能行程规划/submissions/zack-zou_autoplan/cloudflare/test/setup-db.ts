/** 测试用：在本地模拟的 D1 中按顺序执行全部迁移，与线上 `cf d1 migrations apply` 的结果一致。 */
import { env } from "cloudflare:workers";
import schemaAndSeed from "../migrations/0001_schema_and_seed.sql?raw";
import liveWeather from "../migrations/0002_live_weather.sql?raw";
import amapRoutes from "../migrations/0003_amap_routes.sql?raw";
import originCities from "../migrations/0004_origin_cities.sql?raw";
import guangzhou from "../migrations/0005_guangzhou_destination.sql?raw";
import osmFacilities from "../migrations/0006_osm_facilities.sql?raw";

let applied = false;

export async function applyMigrations(): Promise<void> {
	if (applied) {
		return;
	}
	for (const migration of [
		schemaAndSeed,
		liveWeather,
		amapRoutes,
		originCities,
		guangzhou,
		osmFacilities,
	]) {
		const statements = migration
			.split(/;\s*\n/)
			.map((s) => s.replaceAll(/^--.*$/gm, "").trim())
			.filter(Boolean);
		await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
	}
	applied = true;
}
