/** 测试用的假 Open-Meteo：按请求的城市数返回从 start 开始的 16 天逐日预报，并记录调用次数。 */
import { addDays, isoDate, parseIsoDate } from "../src/util.ts";

// 第 1 天小雨、第 2 天晴、其余多云；风速 30 km/h 对应 5 级
const CODES = [61, 0, 2];

export function fakeOpenMeteo(start: string): {
	fetcher: (url: string) => Promise<Response>;
	calls: () => number;
} {
	let count = 0;
	const first = parseIsoDate(start) ?? 0;
	const fetcher = async (url: string): Promise<Response> => {
		count += 1;
		const n = (new URL(url).searchParams.get("latitude") ?? "").split(",").length;
		const days = Array.from({ length: 16 }, (_, i) => isoDate(addDays(first, i)));
		const location = {
			timezone: "Asia/Shanghai",
			daily: {
				time: days,
				weather_code: days.map((_, i) => CODES[Math.min(i, 2)]),
				temperature_2m_max: days.map(() => 8.6),
				temperature_2m_min: days.map(() => -1.4),
				precipitation_probability_max: days.map((_, i) => (i === 0 ? 80 : 5)),
				wind_speed_10m_max: days.map(() => 30),
			},
		};
		return Response.json(n === 1 ? location : Array.from({ length: n }, () => location));
	};
	return { fetcher, calls: () => count };
}
